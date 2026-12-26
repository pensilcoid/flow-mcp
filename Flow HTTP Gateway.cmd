@echo off
setlocal enabledelayedexpansion
rem Klik dua kali untuk menjalankan Google Flow Streamable HTTP MCP Gateway (port 8788)
rem dan otomatis mengaktifkan Tailscale Funnel untuk akses dari Gemini Web App / Antigravity Cloud.
cd /d "%~dp0"
if not defined FLOW_MCP_OUTPUT set "FLOW_MCP_OUTPUT=D:\Projects\flow-mcp-out"
if not defined FLOW_MCP_HTTP_PORT set "FLOW_MCP_HTTP_PORT=8788"

if not exist "%FLOW_MCP_OUTPUT%" mkdir "%FLOW_MCP_OUTPUT%"
if not exist dist call npm run build

where tailscale >nul 2>nul
if %errorlevel%==0 (
  echo Mengaktifkan Tailscale Funnel ke port %FLOW_MCP_HTTP_PORT%...
  tailscale funnel --bg %FLOW_MCP_HTTP_PORT%
  echo.
  echo Status Tailscale Funnel:
  tailscale funnel status
  echo.
) else (
  echo [INFO] Perintah 'tailscale' tidak ditemukan di PATH.
  echo        Gateway tetap berjalan lokal di http://127.0.0.1:%FLOW_MCP_HTTP_PORT%/mcp
  echo        Instal Tailscale untuk Windows lalu jalankan: tailscale funnel --bg %FLOW_MCP_HTTP_PORT%
  echo.
)

node dist\http-mcp.js
pause
