/**
 * Codex Responses API → Chat Completions API 协议转换代理
 *
 * Codex CLI 强制使用 POST /v1/responses 接口，
 * 本代理将其转换为 POST /v1/chat/completions 格式，
 * 并将响应转回 Responses API 格式。
 *
 * 用法:
 *   node proxy.js [--port PORT] [--target BASE_URL] [--key API_KEY]
 *
 * 环境变量:
 *   CODEX_PROXY_PORT    - 代理监听端口 (默认 18888)
 *   CODEX_PROXY_TARGET  - 目标 API 地址 (默认 http://127.0.0.1:11434/v1)
 *   CODEX_PROXY_KEY     - 目标 API Key
 */

const http = require("http");
const https = require("https");
const fs = require("fs");
const path = require("path");

// ── 配置文件路径 ────────────────────────────────────────────
// pkg 打包时 __dirname 指向虚拟快照，用 exe 所在目录
const BASE_DIR = process.pkg ? path.dirname(process.execPath) : __dirname;
const CONFIG_PATH = path.join(BASE_DIR, "config.json");

function loadConfig() {
  try {
    if (fs.existsSync(CONFIG_PATH)) {
      return JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
    }
  } catch {}
  return {};
}

function saveConfig(cfg) {
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2), "utf8");
}

const savedConfig = loadConfig();

// ── 配置 ────────────────────────────────────────────────────
const PORT = parseInt(process.env.CODEX_PROXY_PORT || process.argv.find(a => a.startsWith("--port="))?.split("=")[1] || savedConfig.port || "18888", 10);
const TARGET_BASE = process.env.CODEX_PROXY_TARGET || process.argv.find(a => a.startsWith("--target="))?.split("=")[1] || savedConfig.target || "http://127.0.0.1:11434/v1";
const API_KEY = process.env.CODEX_PROXY_KEY || process.argv.find(a => a.startsWith("--key="))?.split("=")[1] || savedConfig.key || "";
const UPSTREAM_PROXY = process.env.CODEX_PROXY_UPSTREAM || process.argv.find(a => a.startsWith("--upstream-proxy="))?.split("=")[1] || savedConfig.upstreamProxy || "";

// 持久化当前配置
let currentConfig = { port: PORT, target: TARGET_BASE, key: API_KEY, upstreamProxy: UPSTREAM_PROXY };
saveConfig(currentConfig);

const TARGET_URL = new URL(TARGET_BASE.endsWith("/v1") ? TARGET_BASE : TARGET_BASE + "/v1");

// ── 会话存储 (处理 previous_response_id) ─────────────────────
// Codex 用 previous_response_id 维护对话上下文，
// Chat Completions 需要全量 messages，所以我们在这里保存历史。
const sessions = new Map();

function getSession(responseId) {
  if (!responseId) return { messages: [] };
  return sessions.get(responseId) || { messages: [] };
}

function saveSession(responseId, session) {
  sessions.set(responseId, session);
  // 简单清理: 超过1000个会话时清理最旧的
  if (sessions.size > 1000) {
    const firstKey = sessions.keys().next().value;
    sessions.delete(firstKey);
  }
}

// ── 请求转换: Responses API → Chat Completions API ──────────
function flattenContent(content) {
  // 将 Responses API 的 content 格式转换为 Chat Completions 的 content
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return String(content || "");
  // [{"type":"input_text","text":"..."}, ...] → 拼接为字符串
  return content
    .map(c => {
      if (typeof c === "string") return c;
      if (c.type === "input_text" || c.type === "output_text" || c.type === "text") return c.text || "";
      return "";
    })
    .join("");
}

function convertRequest(responsesBody) {
  const messages = [];

  // 1. instructions → system message
  if (responsesBody.instructions) {
    messages.push({ role: "system", content: responsesBody.instructions });
  }

  // 2. 从会话恢复历史
  const prevId = responsesBody.previous_response_id;
  const session = getSession(prevId);
  if (session.messages.length > 0) {
    messages.push(...session.messages);
  }

  // 3. input → messages
  const input = responsesBody.input;
  if (typeof input === "string") {
    messages.push({ role: "user", content: input });
  } else if (Array.isArray(input)) {
    for (const item of input) {
      if (typeof item === "string") {
        messages.push({ role: "user", content: item });
      } else if (item.type === "message" && item.role) {
        // Responses API 消息格式: {type:"message", role:"user", content:[...]}
        messages.push({ role: item.role, content: flattenContent(item.content) });
      } else if (item.role) {
        // 已有 role，展平 content
        messages.push({ role: item.role, content: flattenContent(item.content) });
      } else if (item.type === "function_call") {
        messages.push({
          role: "assistant",
          tool_calls: [{
            id: item.call_id,
            type: "function",
            function: {
              name: item.name,
              arguments: item.arguments
            }
          }]
        });
      } else if (item.type === "function_call_output") {
        messages.push({
          role: "tool",
          tool_call_id: item.call_id,
          content: item.output
        });
      } else if (item.content !== undefined) {
        // content part
        messages.push({ role: "user", content: item.content || item });
      }
    }
  }

  // 4. 构建 Chat Completions 请求
  const chatRequest = {
    model: responsesBody.model || "gpt-4o",
    messages,
  };

  if (responsesBody.max_output_tokens) chatRequest.max_tokens = responsesBody.max_output_tokens;
  if (responsesBody.temperature !== undefined) chatRequest.temperature = responsesBody.temperature;
  if (responsesBody.top_p !== undefined) chatRequest.top_p = responsesBody.top_p;
  if (responsesBody.stop) chatRequest.stop = responsesBody.stop;
  if (responsesBody.tools) chatRequest.tools = responsesBody.tools;
  if (responsesBody.tool_choice) chatRequest.tool_choice = responsesBody.tool_choice;
  if (responsesBody.stream !== undefined) chatRequest.stream = responsesBody.stream;
  if (responsesBody.parallel_tool_calls !== undefined) chatRequest.parallel_tool_calls = responsesBody.parallel_tool_calls;
  if (responsesBody.reasoning) chatRequest.reasoning_effort = responsesBody.reasoning.effort;

  // openai-beta header 相关参数透传
  if (responsesBody.metadata) chatRequest.metadata = responsesBody.metadata;
  if (responsesBody.store !== undefined) chatRequest.store = responsesBody.store;

  return { chatRequest, messages, prevId };
}

// ── 响应转换: Chat Completions → Responses API (非流式) ────
function convertResponse(chatResponse, newResponseId, originalModel) {
  const choice = chatResponse.choices?.[0];
  const message = choice?.message || {};

  const output = [];

  // 文本内容
  if (message.content) {
    output.push({
      type: "message",
      id: "msg_" + randomId(),
      status: "completed",
      role: "assistant",
      content: [
        {
          type: "output_text",
          text: message.content,
          annotations: []
        }
      ]
    });
  }

  // 工具调用
  if (message.tool_calls) {
    for (const tc of message.tool_calls) {
      output.push({
        type: "function_call",
        id: "fc_" + randomId(),
        call_id: tc.id,
        name: tc.function.name,
        arguments: tc.function.arguments,
        status: "completed"
      });
    }
  }

  return {
    id: newResponseId,
    object: "response",
    created_at: Math.floor(Date.now() / 1000),
    status: "completed",
    model: originalModel || chatResponse.model,
    output,
    usage: chatResponse.usage || null,
    parallel_tool_calls: true,
  };
}

// ── HTTP CONNECT 隧道代理 ──────────────────────────────────
function connectTunnel(proxyUrl, hostname, port) {
  return new Promise((resolve, reject) => {
    const pu = new URL(proxyUrl);
    const opts = {
      hostname: pu.hostname,
      port: pu.port || 3128,
      method: "CONNECT",
      path: `${hostname}:${port}`,
      headers: { "Host": `${hostname}:${port}` },
    };
    const req = http.request(opts);
    req.on("connect", (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        reject(new Error(`Proxy CONNECT failed: ${res.statusCode}`));
        return;
      }
      resolve(socket);
    });
    req.on("error", reject);
    req.end();
  });
}

// ── HTTP 转发 ──────────────────────────────────────────────
function forwardRequest(method, path, headers, body) {
  return new Promise(async (resolve, reject) => {
    const targetUrl = new URL(path, TARGET_URL);
    const isHttps = targetUrl.protocol === "https:";
    const transport = isHttps ? https : http;

    const reqHeaders = { ...headers };
    delete reqHeaders.host;
    delete reqHeaders.connection;
    delete reqHeaders["transfer-encoding"];

    if (API_KEY) {
      reqHeaders["authorization"] = `Bearer ${API_KEY}`;
    }
    reqHeaders["content-type"] = "application/json";

    const bodyStr = typeof body === "string" ? body : JSON.stringify(body);
    reqHeaders["content-length"] = Buffer.byteLength(bodyStr);

    const options = {
      hostname: targetUrl.hostname,
      port: targetUrl.port || (isHttps ? 443 : 80),
      path: targetUrl.pathname + targetUrl.search,
      method,
      headers: reqHeaders,
    };

    // 如果有上游代理且目标是 HTTPS，通过 CONNECT 隧道
    if (UPSTREAM_PROXY && isHttps) {
      try {
        const socket = await connectTunnel(UPSTREAM_PROXY, options.hostname, options.port);
        options.socket = socket;
        options.agent = false;
      } catch (e) {
        reject(e);
        return;
      }
    }

    const req = transport.request(options, (res) => {
      resolve({ res, reqHeaders, bodyStr, options });
    });

    req.on("error", reject);
    req.write(bodyStr);
    req.end();
  });
}

// ── 工具函数 ───────────────────────────────────────────────
function randomId() {
  return Math.random().toString(36).substring(2, 15) + Math.random().toString(36).substring(2, 15);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        resolve(null);
      }
    });
    req.on("error", reject);
  });
}

// ── Config UI HTML ──────────────────────────────────────────
function getConfigHtml() {
  return `<!DOCTYPE html>
<html lang="zh">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Codex Proxy 配置</title>
<style>
* { margin: 0; padding: 0; box-sizing: border-box; }
body { font-family: -apple-system, system-ui, sans-serif; background: #0d1117; color: #c9d1d9; display: flex; justify-content: center; align-items: center; min-height: 100vh; }
.card { background: #161b22; border: 1px solid #30363d; border-radius: 12px; padding: 32px; width: 100%; max-width: 480px; }
h1 { font-size: 20px; margin-bottom: 4px; color: #58a6ff; }
.sub { font-size: 13px; color: #8b949e; margin-bottom: 24px; }
label { display: block; font-size: 13px; font-weight: 600; margin-bottom: 4px; color: #c9d1d9; }
input, select { width: 100%; padding: 10px 12px; border: 1px solid #30363d; border-radius: 6px; background: #0d1117; color: #c9d1d9; font-size: 14px; margin-bottom: 16px; outline: none; transition: border-color .2s; }
input:focus { border-color: #58a6ff; }
.btn { width: 100%; padding: 10px; border: none; border-radius: 6px; font-size: 14px; font-weight: 600; cursor: pointer; transition: opacity .2s; }
.btn-save { background: #238636; color: #fff; }
.btn-save:hover { opacity: 0.85; }
.btn-test { background: #21262d; color: #c9d1d9; border: 1px solid #30363d; margin-top: 8px; }
.toast { position: fixed; top: 20px; right: 20px; padding: 12px 20px; border-radius: 6px; font-size: 14px; opacity: 0; transform: translateY(-20px); transition: all .3s; z-index: 999; }
.toast.show { opacity: 1; transform: translateY(0); }
.toast.ok { background: #238636; color: #fff; }
.toast.err { background: #da3633; color: #fff; }
.status { font-size: 12px; color: #8b949e; margin-top: 12px; text-align: center; }
</style>
</head>
<body>
<div class="card">
  <h1>⚙️ Codex Proxy 配置</h1>
  <p class="sub">协议转换代理 · Responses API → Chat Completions</p>
  
  <label>监听端口</label>
  <input id="port" type="number" value="${PORT}" placeholder="18888">
  
  <label>目标 API 地址</label>
  <input id="target" type="text" value="${TARGET_BASE}" placeholder="https://api.example.com/v1">
  
  <label>API Key</label>
  <input id="key" type="password" value="${API_KEY ? '••••••••' : ''}" placeholder="sk-...">
  <p style="font-size:11px;color:#8b949e;margin:-12px 0 16px">留空保持现有 Key · 输入新值覆盖</p>
  
  <label>上游代理（梯子）</label>
  <input id="upstream" type="text" value="${UPSTREAM_PROXY}" placeholder="http://127.0.0.1:7890">
  
  <button class="btn btn-save" onclick="save()">💾 保存配置</button>
  <button class="btn btn-test" onclick="testConn()">🔍 测试连接</button>
  <p class="status" id="status"></p>
</div>
<div class="toast" id="toast"></div>
<script>
async function save() {
  const cfg = {
    port: document.getElementById('port').value,
    target: document.getElementById('target').value,
    key: document.getElementById('key').value,
    upstreamProxy: document.getElementById('upstream').value
  };
  try {
    const r = await fetch('/api/config', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(cfg) });
    const j = await r.json();
    if (j.ok) showToast('✅ ' + j.message, 'ok');
    else showToast('❌ ' + j.message, 'err');
    loadConfig();
  } catch(e) { showToast('❌ 保存失败: ' + e.message, 'err'); }
}

async function loadConfig() {
  try {
    const r = await fetch('/api/config');
    const c = await r.json();
    document.getElementById('port').value = c.port;
    document.getElementById('target').value = c.target;
    document.getElementById('key').value = c.hasKey ? '••••••••' : '';
    document.getElementById('upstream').value = c.upstreamProxy || '';
    document.getElementById('status').textContent = '当前: ' + c.target;
  } catch(e) {}
}

async function testConn() {
  const btn = event.target;
  btn.textContent = '⏳ 测试中...';
  btn.disabled = true;
  try {
    const r = await fetch('/v1/models');
    const j = await r.json();
    if (j.data) {
      showToast('✅ 连接成功！可用模型: ' + j.data.map(m=>m.id).join(', '), 'ok');
    } else if (j.error) {
      showToast('⚠️ ' + j.error.message, 'err');
    } else {
      showToast('✅ 连接成功', 'ok');
    }
  } catch(e) {
    showToast('❌ 连接失败: ' + e.message, 'err');
  }
  btn.textContent = '🔍 测试连接';
  btn.disabled = false;
}

function showToast(msg, type) {
  const t = document.getElementById('toast');
  t.textContent = msg;
  t.className = 'toast ' + type + ' show';
  setTimeout(() => t.className = 'toast', 3000);
}

loadConfig();
</script>
</body>
</html>`;
}

// ── 主服务器 ───────────────────────────────────────────────
const server = http.createServer(async (req, res) => {
  // CORS 预检
  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "access-control-allow-origin": "*",
      "access-control-allow-methods": "GET,POST,OPTIONS",
      "access-control-allow-headers": "*",
    });
    res.end();
    return;
  }

  const fullPath = req.url;

  // ── Config UI 路由 ───────────────────────────────────────
  if (fullPath === "/" || fullPath === "/config") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "access-control-allow-origin": "*" });
    res.end(getConfigHtml());
    return;
  }

  if (fullPath === "/api/config" && req.method === "GET") {
    res.writeHead(200, { "content-type": "application/json", "access-control-allow-origin": "*" });
    res.end(JSON.stringify({ port: PORT, target: TARGET_BASE, key: API_KEY ? API_KEY.slice(0,8) + "..." : "", upstreamProxy: UPSTREAM_PROXY, hasKey: !!API_KEY }));
    return;
  }

  if (fullPath === "/api/config" && req.method === "POST") {
    try {
      const cfg = await readBody(req);
      if (cfg.target) currentConfig.target = cfg.target;
      if (cfg.key && cfg.key !== "••••••••") currentConfig.key = cfg.key;
      if (cfg.upstreamProxy !== undefined) currentConfig.upstreamProxy = cfg.upstreamProxy;
      if (cfg.port) currentConfig.port = parseInt(cfg.port, 10);
      saveConfig(currentConfig);
      res.writeHead(200, { "content-type": "application/json", "access-control-allow-origin": "*" });
      res.end(JSON.stringify({ ok: true, message: "配置已保存，请重启代理生效" }));
    } catch (e) {
      res.writeHead(400, { "content-type": "application/json", "access-control-allow-origin": "*" });
      res.end(JSON.stringify({ ok: false, message: e.message }));
    }
    return;
  }

  console.log(`[${new Date().toISOString()}] ${req.method} ${fullPath}`);

  try {
    const body = await readBody(req);

    // ── /v1/responses → /v1/chat/completions ────────────────
    if (fullPath === "/v1/responses" || fullPath.startsWith("/v1/responses")) {
      if (!body) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "Invalid JSON body" } }));
        return;
      }

      const { chatRequest, messages, prevId } = convertRequest(body);
      const responseId = "resp_" + randomId();
      const msgId = "msg_" + randomId();
      const isStream = body.stream === true;

      console.log(`  → converting to chat/completions (stream=${isStream}, messages=${chatRequest.messages.length}, prevId=${prevId || "none"})`);
      // DEBUG: 打印最后一条用户消息
      const lastUserMsg = [...chatRequest.messages].reverse().find(m => m.role === "user");
      if (lastUserMsg) console.log(`  → last user msg: ${JSON.stringify(lastUserMsg).slice(0, 300)}`);

      // 转发到 Chat Completions
      const { res: upstream } = await forwardRequest(
        "POST",
        "/v1/chat/completions",
        req.headers,
        chatRequest
      );

      if (isStream) {
        // 流式响应
        res.writeHead(upstream.statusCode, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
          "connection": "keep-alive",
          "access-control-allow-origin": "*",
        });

        let fullContent = "";
        let buffer = "";
        let fullDelta = {
          role: "assistant",
          content: "",
          tool_calls: [],
        };
        let started = false;

        // 发送 response.created 事件
        res.write(`event: response.created\r\ndata: ${JSON.stringify({
          type: "response.created",
          response: { id: responseId, object: "response", status: "in_progress", model: body.model, output: [] }
        })}\r\n\r\n`);

        // 发送 output_item.added 事件（Codex 必须）
        res.write(`event: response.output_item.added\r\ndata: ${JSON.stringify({
          type: "response.output_item.added",
          output_index: 0,
          item: { type: "message", id: msgId, role: "assistant", status: "in_progress", content: [] }
        })}\r\n\r\n`);

        // 发送 content_part.added 事件（Codex 必须）
        res.write(`event: response.content_part.added\r\ndata: ${JSON.stringify({
          type: "response.content_part.added",
          item_id: msgId,
          output_index: 0,
          content_index: 0,
          part: { type: "output_text", text: "", annotations: [] }
        })}\r\n\r\n`);

        upstream.on("data", (chunk) => {
          buffer += chunk.toString();

          // 解析 SSE 行
          const lines = buffer.split("\n");
          buffer = lines.pop() || "";

          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed || !trimmed.startsWith("data:")) continue;

            const data = trimmed.slice(5).trim();
            if (data === "[DONE]") {
              // 发送完成事件序列
              const completedText = fullDelta.content || "";
              res.write(`event: response.output_text.done\r\ndata: ${JSON.stringify({
                type: "response.output_text.done",
                item_id: msgId,
                output_index: 0,
                content_index: 0,
                text: completedText
              })}\r\n\r\n`);
              res.write(`event: response.content_part.done\r\ndata: ${JSON.stringify({
                type: "response.content_part.done",
                item_id: msgId,
                output_index: 0,
                content_index: 0,
                part: { type: "output_text", text: completedText, annotations: [] }
              })}\r\n\r\n`);
              res.write(`event: response.output_item.done\r\ndata: ${JSON.stringify({
                type: "response.output_item.done",
                output_index: 0,
                item: { type: "message", id: msgId, role: "assistant", status: "completed", content: [{ type: "output_text", text: completedText, annotations: [] }] }
              })}\r\n\r\n`);
              res.write(`event: response.completed\r\ndata: ${JSON.stringify({
                type: "response.completed",
                response: { id: responseId, object: "response", status: "completed", model: body.model }
              })}\r\n\r\n`);
              res.write(`data: [DONE]\r\n\r\n`);
              continue;
            }

            try {
              const parsed = JSON.parse(data);
              const delta = parsed.choices?.[0]?.delta;

              if (!delta) continue;

              // 跳过纯 role delta（无内容）
              if (delta.role && !delta.content && !delta.tool_calls && !delta.function_call) continue;

              // 累积内容
              if (delta.content) {
                fullDelta.content += delta.content;
                fullContent += delta.content;
                res.write(`event: response.output_text.delta\r\ndata: ${JSON.stringify({
                  type: "response.output_text.delta",
                  item_id: msgId,
                  output_index: 0,
                  content_index: 0,
                  delta: delta.content,
                })}\r\n\r\n`);
              }

              // 累积并发送 tool_calls
              if (delta.tool_calls) {
                for (const tc of delta.tool_calls) {
                  let existing = fullDelta.tool_calls.find(t => t.index === tc.index);
                  if (!existing) {
                    existing = { index: tc.index, id: tc.id || "", type: "function", function: { name: tc.function?.name || "", arguments: "" } };
                    fullDelta.tool_calls.push(existing);
                  }
                  if (tc.id) existing.id = tc.id;
                  if (tc.function?.name) existing.function.name = tc.function.name;
                  if (tc.function?.arguments) {
                    existing.function.arguments += tc.function.arguments;
                    res.write(`event: response.function_call_arguments.delta\r\ndata: ${JSON.stringify({
                      type: "response.function_call_arguments.delta",
                      item_id: existing.id,
                      output_index: fullDelta.tool_calls.indexOf(existing),
                      delta: tc.function.arguments,
                    })}\r\n\r\n`);
                  }
                }
              }
            } catch (e) {
              // 忽略解析错误
            }
          }
        });

        upstream.on("end", () => {
          // 保存会话
          const session = getSession(prevId);
          const newMessages = [...session.messages, ...messages];
          
          if (fullDelta.content) {
            newMessages.push({ role: "assistant", content: fullDelta.content });
          }
          if (fullDelta.tool_calls.length > 0) {
            const toolCalls = fullDelta.tool_calls
              .filter(t => t.id)
              .map(t => ({
                id: t.id,
                type: "function",
                function: t.function,
              }));
            if (toolCalls.length > 0) {
              newMessages.push({ role: "assistant", tool_calls: toolCalls, content: fullDelta.content || null });
            }
          }
          
          saveSession(responseId, { messages: newMessages });
          res.end();
        });

        upstream.on("error", (err) => {
          console.error("  upstream stream error:", err.message);
          res.end();
        });
      } else {
        // 非流式响应
        const chunks = [];
        upstream.on("data", (c) => chunks.push(c));
        
        upstream.on("end", () => {
          const responseBody = Buffer.concat(chunks).toString("utf8");
          console.log("  ← upstream status:", upstream.statusCode);
          console.log("  ← upstream body (first 500):", responseBody.slice(0, 500));
          let chatResponse;
          try {
            chatResponse = JSON.parse(responseBody);
          } catch (e) {
            console.log("  ← parse error:", e.message);
            res.writeHead(502, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: { message: "Invalid upstream response: " + responseBody.slice(0, 200) } }));
            return;
          }

          const responsesResponse = convertResponse(chatResponse, responseId, body.model);

          // 保存会话
          const session = getSession(prevId);
          const choice = chatResponse.choices?.[0];
          const newMessages = [...session.messages, ...messages];
          if (choice?.message) {
            newMessages.push(choice.message);
          }
          saveSession(responseId, { messages: newMessages });

          res.writeHead(upstream.statusCode, {
            "content-type": "application/json",
            "access-control-allow-origin": "*",
          });
          res.end(JSON.stringify(responsesResponse));
        });

        upstream.on("error", (err) => {
          console.error("  upstream error:", err.message);
          res.writeHead(502, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { message: `Upstream error: ${err.message}` } }));
        });
      }
      return;
    }

    // ── 透明代理其他路径 (models 列表等) ─────────────────────
    const { res: upstream, options, reqHeaders, bodyStr } = await forwardRequest(
      req.method,
      fullPath,
      req.headers,
      body
    );

    res.writeHead(upstream.statusCode, {
      ...Object.fromEntries(
        Object.entries(upstream.headers).filter(([k]) =>
          !["transfer-encoding", "content-encoding"].includes(k.toLowerCase())
        )
      ),
      "access-control-allow-origin": "*",
    });

    upstream.pipe(res);
    upstream.on("error", (err) => {
      console.error("  upstream error:", err.message);
      if (!res.headersSent) {
        res.writeHead(502);
      }
      res.end();
    });
  } catch (err) {
    console.error("  proxy error:", err.message);
    if (!res.headersSent) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: `Proxy error: ${err.message}` } }));
    }
  }
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`\n🔀 Codex Proxy running on http://127.0.0.1:${PORT}`);
  console.log(`   Target: ${TARGET_URL.origin}${TARGET_URL.pathname}`);
  if (UPSTREAM_PROXY) console.log(`   Via upstream proxy: ${UPSTREAM_PROXY}`);
  console.log(`   Config UI: http://127.0.0.1:${PORT}/config`);
  console.log(`   Responses API → Chat Completions API\n`);
  console.log(`   设置 Codex CLI 使用:`);
  console.log(`     export OPENAI_BASE_URL=http://127.0.0.1:${PORT}/v1`);
  console.log(`     export OPENAI_API_KEY=any-value\n`);
});
