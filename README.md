# Codex Proxy

Translate OpenAI Responses API to Chat Completions API — a local proxy that lets [Codex CLI](https://github.com/openai/codex) work with **any** OpenAI-compatible Chat Completions API.

## Why

Codex CLI uses `POST /v1/responses` (OpenAI Responses API), but most third-party APIs only support `POST /v1/chat/completions`. This proxy sits between them, translating both requests and responses on the fly.

## Features

- **Full protocol translation** — Responses API ↔ Chat Completions (streaming + non-streaming)
- **Function calling** — tool calls translated bidirectionally
- **Session continuity** — tracks `previous_response_id` for multi-turn conversations
- **Upstream proxy support** — routes through HTTP CONNECT tunnel (e.g. Clash, Squid) for firewalled targets
- **Built-in config UI** — visit `http://127.0.0.1:18888` to change settings
- **Zero dependencies** — pure Node.js built-in modules only
- **Transparent pass-through** — non-Responses endpoints (`/v1/models`, etc.) forwarded untouched

## Quick Start

```bash
# Clone & run
git clone https://github.com/Letfit/codex-proxy.git
cd codex-proxy

# Start with env vars
CODEX_PROXY_TARGET=https://your-api.com/v1 \
CODEX_PROXY_KEY=sk-xxx \
node proxy.js
```

Or via CLI flags:

```bash
node proxy.js \
  --port=18888 \
  --target=https://your-api.com/v1 \
  --key=sk-xxx \
  --upstream-proxy=http://127.0.0.1:7890
```

Then configure Codex CLI to use the proxy:

```toml
# ~/.codex/config.toml
[model_providers.custom]
base_url = "http://127.0.0.1:18888/v1"
wire_api = "responses"
```

Or set env vars:

```bash
export OPENAI_BASE_URL=http://127.0.0.1:18888/v1
export OPENAI_API_KEY=any-value
codex
```

## Configuration

| Source | Variable / Flag | Example |
|--------|----------------|---------|
| Env | `CODEX_PROXY_PORT` | `18888` |
| Env | `CODEX_PROXY_TARGET` | `https://api.openai.com/v1` |
| Env | `CODEX_PROXY_KEY` | `sk-...` |
| Env | `CODEX_PROXY_UPSTREAM` | `http://127.0.0.1:7890` |
| CLI | `--port` | `18888` |
| CLI | `--target` | `https://api.openai.com/v1` |
| CLI | `--key` | `sk-...` |
| CLI | `--upstream-proxy` | `http://127.0.0.1:7890` |
| UI | `http://127.0.0.1:18888/config` | Web config page |

Config is persisted to `config.json` in the proxy directory.

## How It Works

```
Codex CLI                     Proxy                        API
───────                       ─────                        ───
POST /v1/responses ──────→  convertRequest()  ──────→  POST /v1/chat/completions
  { input, tools, ... }      → messages array               { messages, tools, ... }

SSE response ←──────────  convertStream()  ←──────────  SSE response
  response.created            Chat delta →                   { choices[0].delta }
  response.output_text.delta  Responses event
  response.completed

POST /v1/models ─────────→  forwardRequest() ─────────→  GET /v1/models
  (passthrough)              transparent proxy              (passthrough)
```

## Compile to Standalone Binary

```bash
npm install -g @yao-pkg/pkg
pkg proxy.js --target node24-win-x64 --output proxy.exe
```

No Node.js required on target machine. See [scripts/](scripts/) for platform helpers.

## License

MIT
