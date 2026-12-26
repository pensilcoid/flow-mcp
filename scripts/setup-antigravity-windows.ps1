<#
.SYNOPSIS
  Setup otomatis Google Flow MCP (flow-mcp) di Windows 10/11 untuk Antigravity Desktop App & Gemini Web App.

.DESCRIPTION
  Skrip ini idempoten (aman dijalankan berulang kali):
  1. Memeriksa Node.js (>= 22), Google Chrome, dan Tailscale.
  2. Menyiapkan folder output (default: D:\Projects\flow-mcp-out).
  3. Menjalankan npm install & npm run build di folder repositori.
  4. Menggabungkan konfigurasi MCP "google-flow" ke %USERPROFILE%\.gemini\config\mcp_config.json
     tanpa menghapus MCP server lain yang sudah ada.
#>
[CmdletBinding()]
param(
  [string]$OutputDir = "D:\Projects\flow-mcp-out",
  [string]$ServerName = "google-flow",
  [switch]$SkipBuild,
  [switch]$SkipUserEnv
)

$ErrorActionPreference = "Stop"

$RepoDir = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$EntryJs = Join-Path $RepoDir "dist\index.js"
$AntigravityConfigDir = Join-Path $env:USERPROFILE ".gemini\config"
$McpConfigPath = Join-Path $AntigravityConfigDir "mcp_config.json"

Write-Host ""
Write-Host "=== Setup Google Flow MCP (Windows) ===" -ForegroundColor Cyan
Write-Host "Repo Directory   : $RepoDir"
Write-Host "Output Directory : $OutputDir"
Write-Host ""

# 1. Cek Node.js >= 22
$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
  throw "Node.js tidak ditemukan di PATH. Instal Node.js 22 LTS atau lebih baru dari https://nodejs.org/"
}
$nodeVerRaw = (& node -v).Trim()
$nodeMajor = [int]($nodeVerRaw.TrimStart("v").Split(".")[0])
if ($nodeMajor -lt 22) {
  throw "Versi Node.js Anda $nodeVerRaw. Diperlukan Node.js >= 22."
}
Write-Host "[OK] Node.js $nodeVerRaw ditemukan." -ForegroundColor Green

# 2. Cek Google Chrome
$chromeCandidates = @(
  $env:FLOW_MCP_CHROME,
  "C:\Program Files\Google\Chrome\Application\chrome.exe",
  "C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
  $(if ($env:LOCALAPPDATA) { Join-Path $env:LOCALAPPDATA "Google\Chrome\Application\chrome.exe" })
) | Where-Object { $_ -and (Test-Path $_) }

if ($chromeCandidates.Count -gt 0) {
  Write-Host "[OK] Google Chrome ditemukan: $($chromeCandidates[0])" -ForegroundColor Green
} else {
  Write-Warning "Google Chrome tidak ditemukan di lokasi standar. Instal Google Chrome atau set variabel FLOW_MCP_CHROME."
}

# 3. Cek Tailscale
$tailscaleCmd = Get-Command tailscale -ErrorAction SilentlyContinue
$tailscaleHost = $null
if ($tailscaleCmd) {
  Write-Host "[OK] Tailscale CLI ditemukan." -ForegroundColor Green
  try {
    $tsJson = & tailscale status --json 2>$null | ConvertFrom-Json
    if ($tsJson.Self -and $tsJson.Self.DNSName) {
      $tailscaleHost = $tsJson.Self.DNSName.TrimEnd(".")
      Write-Host "[OK] Hostname Tailscale: $tailscaleHost" -ForegroundColor Green
    }
  } catch {
    Write-Warning "Tailscale terinstal tetapi status belum terbaca. Pastikan aplikasi Tailscale sedang berjalan dan sudah login."
  }
} else {
  Write-Warning "Tailscale CLI tidak ditemukan di PATH. Untuk akses dari Gemini Web App / Antigravity Cloud, instal Tailscale Windows terlebih dahulu."
}

# 4. Pastikan folder output ada
if (-not (Test-Path $OutputDir)) {
  New-Item -ItemType Directory -Path $OutputDir -Force | Out-Null
  Write-Host "[OK] Folder output dibuat: $OutputDir" -ForegroundColor Green
} else {
  Write-Host "[OK] Folder output siap: $OutputDir" -ForegroundColor Green
}

# Set user-level FLOW_MCP_OUTPUT agar Flow Studio / Login / CLI konsisten memakai folder output yang sama
if (-not $SkipUserEnv) {
  [Environment]::SetEnvironmentVariable("FLOW_MCP_OUTPUT", $OutputDir, "User")
  $env:FLOW_MCP_OUTPUT = $OutputDir
  Write-Host "[OK] Environment variable User FLOW_MCP_OUTPUT=$OutputDir disimpan." -ForegroundColor Green
}

# 5. npm install & npm run build
if (-not $SkipBuild) {
  Push-Location $RepoDir
  try {
    Write-Host "Menjalankan npm install..." -ForegroundColor Yellow
    & npm install
    if ($LASTEXITCODE -ne 0) { throw "npm install gagal (exit code $LASTEXITCODE)." }

    Write-Host "Menjalankan npm run build..." -ForegroundColor Yellow
    & npm run build
    if ($LASTEXITCODE -ne 0) { throw "npm run build gagal (exit code $LASTEXITCODE)." }
  } finally {
    Pop-Location
  }
  Write-Host "[OK] Build berhasil: $EntryJs" -ForegroundColor Green
}

# 6. Merge konfigurasi ke %USERPROFILE%\.gemini\config\mcp_config.json
if (-not (Test-Path $AntigravityConfigDir)) {
  New-Item -ItemType Directory -Path $AntigravityConfigDir -Force | Out-Null
}

$configObj = $null
if (Test-Path $McpConfigPath) {
  $raw = Get-Content -Path $McpConfigPath -Raw -Encoding UTF8
  if ($raw.Trim().Length -gt 0) {
    $backupPath = "$McpConfigPath.bak"
    Copy-Item -Path $McpConfigPath -Destination $backupPath -Force
    $configObj = $raw | ConvertFrom-Json
  }
}

if (-not $configObj) {
  $configObj = [PSCustomObject]@{}
}
if (-not ($configObj.PSObject.Properties.Name -contains "mcpServers") -or -not $configObj.mcpServers) {
  $configObj | Add-Member -NotePropertyName "mcpServers" -NotePropertyValue ([PSCustomObject]@{}) -Force
}

$serverEntry = [PSCustomObject]@{
  command = "node"
  args    = @($EntryJs)
  env     = [PSCustomObject]@{
    FLOW_MCP_OUTPUT = $OutputDir
  }
}

$configObj.mcpServers | Add-Member -NotePropertyName $ServerName -NotePropertyValue $serverEntry -Force

$jsonOut = $configObj | ConvertTo-Json -Depth 10
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::WriteAllText($McpConfigPath, "$jsonOut`n", $utf8NoBom)

Write-Host "[OK] Konfigurasi Antigravity MCP diperbarui: $McpConfigPath" -ForegroundColor Green

Write-Host ""
Write-Host "=== Langkah Berikutnya ===" -ForegroundColor Cyan
Write-Host "1. Login ke Google Flow (cukup sekali):"
Write-Host "   Klik dua kali 'Flow Login.cmd' di $RepoDir"
Write-Host "   Login akun Google Anda di jendela Chrome yang terbuka, buka 1 project di flow.google.com, lalu biarkan terbuka."
Write-Host ""
Write-Host "2. Gunakan di Antigravity Desktop App (Local stdio):"
Write-Host "   - Buka Antigravity Desktop App (Settings -> General -> Interface Layout = Software Engineering)."
Write-Host "   - Restart Antigravity jika sudah terbuka sebelumnya."
Write-Host "   - Ketik di chat: 'Check my Flow session'"
Write-Host ""
Write-Host "3. Gunakan di Gemini Web App / Antigravity Cloud (Tailscale Funnel + OAuth 2.1):"
Write-Host "   - Pastikan Tailscale Funnel aktif di Tailnet ACL Anda."
Write-Host "   - Klik dua kali 'Flow HTTP Gateway.cmd' (menjalankan port 8788 + tailscale funnel --bg 8788)."
if ($tailscaleHost) {
  Write-Host "   - URL MCP Anda : https://$tailscaleHost/mcp" -ForegroundColor Green
} else {
  Write-Host "   - URL MCP Anda : https://<nama-pc>.<tailnet>.ts.net/mcp"
}
Write-Host "   - Di gemini.google.com: Settings -> Connected Apps -> Custom apps -> Add a custom app -> tempel URL MCP."
Write-Host "   - Masukkan OAuth Gateway PIN yang muncul di jendela terminal Flow HTTP Gateway."
Write-Host ""
