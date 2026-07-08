# ═══════════════════════════════════════════════════════════
#  NodeHost Connect v2 — Windows installer
#  One-liner (PowerShell as Administrator):
#    $env:NODEHOST_KEY="YOUR_KEY"; irm https://raw.githubusercontent.com/simonikirilov/nodehost-agent/main/connect.ps1 | iex
#  Does: NVIDIA check -> Node.js -> agent download -> auto-start
#        at logon -> starts earning. Docker Desktop advisory.
# ═══════════════════════════════════════════════════════════
$ErrorActionPreference = "Stop"
$AGENT_URL   = "https://raw.githubusercontent.com/simonikirilov/nodehost-agent/main/nodehost-agent.js"
$INSTALL_DIR = "$env:USERPROFILE\.nodehost"
$TASK_NAME   = "NodeHostAgent"

function Say($msg, $color="Gray") { Write-Host "  $msg" -ForegroundColor $color }
Write-Host ""
Say "NodeHost Connect v2" "Blue"
Say "-------------------" "DarkGray"

# ── Key ──
$KEY = $env:NODEHOST_KEY
if (-not $KEY -and $args.Count -gt 0) { $KEY = $args[0] }
if (-not $KEY) {
  Say "X  No account key. Get it from your NodeHost dashboard, then:" "Red"
  Say '   $env:NODEHOST_KEY="YOUR_KEY"; irm <this url> | iex' "Yellow"
  exit 1
}

# ── Admin check (needed for auto-start + GPU power control) ──
$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
           ).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) {
  Say "!  Please run PowerShell AS ADMINISTRATOR (right-click -> Run as administrator)." "Yellow"
  Say "   Needed once: auto-start setup + thermal protection rights." "DarkGray"
  exit 1
}

# ── 1. NVIDIA GPU ──
Say "1. Checking NVIDIA GPU..." "Cyan"
try {
  $gpu = (& nvidia-smi --query-gpu=name --format=csv,noheader 2>$null | Select-Object -First 1).Trim()
  if (-not $gpu) { throw "no gpu" }
  Say "   OK  $gpu" "Green"
} catch {
  Say "X  nvidia-smi not found. Install NVIDIA drivers first: nvidia.com/drivers" "Red"
  exit 1
}

# ── 2. Node.js ──
Say "2. Checking Node.js..." "Cyan"
$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) {
  Say "   Installing Node.js LTS via winget..." "DarkGray"
  try {
    winget install --id OpenJS.NodeJS.LTS --silent --accept-package-agreements --accept-source-agreements | Out-Null
    $env:Path = [Environment]::GetEnvironmentVariable("Path","Machine") + ";" + [Environment]::GetEnvironmentVariable("Path","User")
    $node = Get-Command node -ErrorAction SilentlyContinue
  } catch {}
  if (-not $node) {
    Say "X  Could not auto-install Node. Install manually: nodejs.org (LTS), then re-run." "Red"
    exit 1
  }
}
Say ("   OK  Node " + (& node --version)) "Green"

# ── 3. Agent download ──
Say "3. Downloading NodeHost agent..." "Cyan"
New-Item -ItemType Directory -Force -Path $INSTALL_DIR | Out-Null
Invoke-WebRequest -UseBasicParsing -Uri $AGENT_URL -OutFile "$INSTALL_DIR\nodehost-agent.js"
Say "   OK  agent installed to $INSTALL_DIR" "Green"

# ── 4. Docker Desktop (needed to RUN jobs; monitoring works without) ──
Say "4. Checking Docker Desktop..." "Cyan"
$docker = Get-Command docker -ErrorAction SilentlyContinue
if ($docker) { Say "   OK  Docker present" "Green" }
else {
  Say "   !  Docker Desktop not found - your machine will MONITOR + qualify," "Yellow"
  Say "      but needs Docker to run paid jobs. Install: docker.com/products/docker-desktop" "Yellow"
  Say "      (enable WSL2 backend during setup; reboot after)" "DarkGray"
}

# ── 5. Auto-start at logon (Task Scheduler) ──
Say "5. Setting up auto-start..." "Cyan"
Unregister-ScheduledTask -TaskName $TASK_NAME -Confirm:$false -ErrorAction SilentlyContinue
$action  = New-ScheduledTaskAction -Execute "$($node.Source)" -Argument "`"$INSTALL_DIR\nodehost-agent.js`" $KEY" -WorkingDirectory $INSTALL_DIR
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit (New-TimeSpan -Days 3650)
Register-ScheduledTask -TaskName $TASK_NAME -Action $action -Trigger $trigger -Settings $settings -RunLevel Highest -Force | Out-Null
Say "   OK  agent auto-starts every time you log in" "Green"

# ── 6. Start NOW ──
Say "6. Starting agent..." "Cyan"
Start-ScheduledTask -TaskName $TASK_NAME
Start-Sleep -Seconds 3
Say "   OK  running in background" "Green"

Write-Host ""
Say "DONE. Your machine is connecting to NodeHost." "Green"
Say "Watch it live in your dashboard: nodehost.tech (My Machines)" "Gray"
Say "Approval within 24h during early access - then it earns automatically." "Gray"
Write-Host ""
Say "Useful later:" "DarkGray"
Say "  Status:  Get-ScheduledTask NodeHostAgent" "DarkGray"
Say "  Stop:    Stop-ScheduledTask NodeHostAgent" "DarkGray"
Say "  Logs:    the agent reports to your dashboard - no terminal needed" "DarkGray"
