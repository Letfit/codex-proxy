@echo off
chcp 65001 >nul
title Codex + Proxy

echo.
echo   ========================================
echo     Codex + Proxy Launcher
echo   ========================================
echo.

REM Check if proxy is already running
netstat -ano | findstr ":18888" | findstr "LISTENING" >nul
if %errorlevel% neq 0 (
    echo   Starting proxy...
    start "Codex Proxy" /MIN node proxy.js
    timeout /t 2 /nobreak >nul
    echo   Proxy started
) else (
    echo   Proxy already running
)

echo.
echo   Starting Codex...
echo.
codex %*
