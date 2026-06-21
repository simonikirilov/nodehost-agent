# NodeHost Connect — Windows install script
# Run via: irm https://raw.githubusercontent.com/simonikirilov/nodehost-agent/main/connect.ps1 | iex
# Or with key: $env:NODEHOST_KEY="YOUR_KEY"; irm https://raw.githubusercontent.com/simonikirilov/nodehost-agent/main/connect.ps1 | iex
#
# This script:
#   1. Checks for Node.js (installs if missing, via winget)
#   2. Downloads the NodeHost agent
#   3. Runs it with the user's key

$ErrorActionPreference = "Stop"

# ─── Config ───────────────────────────────────────────────
# Where the agent file lives (raw URL). Update to your GitHub raw URL.
$AGENT_URL = "https://raw.githubusercontent.com/simonikirilov/nodehost-agent/main/nodehost-agent.js"
$INSTALL_DIR = "$env:USERPROFILE\.nodehost"

# Key can come from argument or environment variable
$KEY = $env:NODEHOST_KEY
if (-not $KEY -and $args.Count -gt 0) { $KEY = $args[0] }

Write-Host ""
Write-Host "  NodeHost Connect" -ForegroundColor Blue
Write-Host "  ----------------" -ForegroundColor DarkGray
Write-Host ""

# ─── 1. Check key ─────────────────────────────────────────
if (-not $KEY) {
    Write-Host "  X  No account key provided." -ForegroundColor Red
    Write-Host ""
    Write-Host "     Get your key from your NodeHost dashboard, then run:" -ForegroundColor Gray
    Write-Host '     $env:NODEHOST_KEY="YOUR_KEY"; irm https://YOUR_HOST/connect.ps1 | iex' -ForegroundColor Cyan
    Write-Host ""
    return
}

# ─── 2. Check / install Node.js ───────────────────────────
Write-Host "  * Checking for Node.js..." -ForegroundColor Cyan
$nodeOk = $false
try {
    $nodeVersion = node --version 2>$null
    if ($nodeVersion) { $nodeOk = $true; Write-Host "  + Node.js $nodeVersion found" -ForegroundColor Green }
} catch { }

if (-not $nodeOk) {
    Write-Host "  * Node.js not found. Installing via winget..." -ForegroundColor Yellow
    try {
        winget install -e --id OpenJS.NodeJS.LTS --accept-source-agreements --accept-package-agreements
        Write-Host "  + Node.js installed. You may need to close and reopen PowerShell." -ForegroundColor Green
    } catch {
        Write-Host "  X  Could not auto-install Node.js." -ForegroundColor Red
        Write-Host "     Please install it manually from https://nodejs.org then run this again." -ForegroundColor Gray
        return
    }
}

# ─── 3. Download the agent ────────────────────────────────
Write-Host "  * Downloading NodeHost agent..." -ForegroundColor Cyan
if (-not (Test-Path $INSTALL_DIR)) { New-Item -ItemType Directory -Path $INSTALL_DIR -Force | Out-Null }
$agentPath = "$INSTALL_DIR\nodehost-agent.js"
try {
    Invoke-RestMethod -Uri $AGENT_URL -OutFile $agentPath
    Write-Host "  + Agent downloaded" -ForegroundColor Green
} catch {
    Write-Host "  X  Could not download the agent from $AGENT_URL" -ForegroundColor Red
    return
}

# ─── 4. Run the agent ─────────────────────────────────────
Write-Host ""
Write-Host "  Starting NodeHost agent..." -ForegroundColor Blue
Write-Host ""
node $agentPath $KEY
