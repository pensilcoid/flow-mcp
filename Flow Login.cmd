@echo off
rem Klik dua kali untuk membuka jendela Chrome khusus Google Flow dan login satu kali.
cd /d "%~dp0"
if not defined FLOW_MCP_OUTPUT set "FLOW_MCP_OUTPUT=D:\Projects\flow-mcp-out"
if not exist dist call npm run build
echo Membuka Chrome khusus Google Flow (CDP port 9333)...
echo Silakan login ke akun Google Anda, buka atau buat satu project di flow.google.com, lalu biarkan jendela Chrome tetap terbuka.
node dist\login.js
pause
