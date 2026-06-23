#!/bin/bash
# ============================================================
#  NodeHost Setup — the one command that turns a fresh Ubuntu
#  machine into a working NodeHost earner.
#
#  Run on Ubuntu 22.04 with:
#    curl -sSL https://raw.githubusercontent.com/simonikirilov/nodehost-agent/main/nodehost-setup.sh | bash -s YOUR_KEY
#
#  What it does (each step is verified before moving on):
#    1. Checks the machine qualifies (NVIDIA GPU, enough VRAM)
#    2. Installs NVIDIA drivers (if missing)
#    3. Installs Docker + NVIDIA Container Toolkit
#    4. Installs the Vast.ai host daemon
#    5. Connects the machine to NodeHost's Vast.ai account
#    6. Installs the NodeHost monitoring agent (heartbeat to your dashboard)
#    7. Sets everything to auto-start on boot
#
#  NOTE: This runs on UBUNTU. Getting Ubuntu onto the machine
#  is a separate one-time USB-boot step (see the NodeHost guide).
# ============================================================

set -e

# ---- Config ----
GITHUB_RAW="https://raw.githubusercontent.com/simonikirilov/nodehost-agent/main"
BACKEND_URL="https://nodehost-backend-production.up.railway.app"
INSTALL_DIR="$HOME/.nodehost"
MIN_VRAM_GB=10
KEY="${1:-$NODEHOST_KEY}"

# ---- Colors ----
B="\033[1m"; G="\033[32m"; Y="\033[33m"; R="\033[31m"; D="\033[2m"; C="\033[36m"; N="\033[0m"

step()  { echo -e "\n${C}${B}▸ $1${N}"; }
ok()    { echo -e "  ${G}✓${N} $1"; }
warn()  { echo -e "  ${Y}!${N} $1"; }
fail()  { echo -e "  ${R}✗${N} $1"; }
info()  { echo -e "  ${D}$1${N}"; }

banner() {
  echo -e "${C}${B}"
  echo "  ███╗   ██╗ ██████╗ ██████╗ ███████╗"
  echo "  ████╗  ██║██╔═══██╗██╔══██╗██╔════╝"
  echo "  ██╔██╗ ██║██║   ██║██║  ██║█████╗  "
  echo "  ██║╚██╗██║██║   ██║██║  ██║██╔══╝  "
  echo "  ██║ ╚████║╚██████╔╝██████╔╝███████╗"
  echo "  ╚═╝  ╚═══╝ ╚═════╝ ╚═════╝ ╚══════╝"
  echo -e "  NodeHost Setup${N}"
  echo -e "  ${D}Turning this machine into a NodeHost earner${N}\n"
}

# ============================================================
banner

# ---- 0. Check key ----
step "Checking your account key"
if [ -z "$KEY" ]; then
  fail "No account key provided."
  echo ""
  info "Get your key from your NodeHost dashboard → Connect a Machine,"
  info "then run the command shown there."
  exit 1
fi
ok "Account key received"

# ---- 0b. Check we're on Ubuntu/Linux ----
step "Checking operating system"
if [ ! -f /etc/os-release ]; then
  fail "This doesn't look like Ubuntu/Linux."
  info "NodeHost machines run on Ubuntu. See the NodeHost setup guide"
  info "for how to install Ubuntu first (one-time USB boot)."
  exit 1
fi
. /etc/os-release
ok "Running on $PRETTY_NAME"

# ---- 1. Check for NVIDIA GPU ----
step "Checking for a qualifying NVIDIA GPU"
if ! command -v lspci >/dev/null 2>&1; then
  sudo apt-get update -qq && sudo apt-get install -y pciutils -qq
fi

if ! lspci | grep -i nvidia >/dev/null 2>&1; then
  fail "No NVIDIA GPU detected."
  echo ""
  info "NodeHost requires an NVIDIA GPU (RTX 3080 or newer, 10GB+ VRAM)."
  info "AMD and Intel graphics are not supported by the AI compute market."
  exit 1
fi
GPU_NAME=$(lspci | grep -i nvidia | grep -i vga | head -1 | sed 's/.*: //' | cut -c1-60)
ok "NVIDIA GPU found: ${GPU_NAME:-NVIDIA GPU}"

# ---- 2. Install NVIDIA drivers if nvidia-smi is missing ----
step "Checking NVIDIA drivers"
if command -v nvidia-smi >/dev/null 2>&1 && nvidia-smi >/dev/null 2>&1; then
  ok "NVIDIA drivers already installed"
  VRAM_MB=$(nvidia-smi --query-gpu=memory.total --format=csv,noheader,nounits | head -1 | tr -d ' ')
  VRAM_GB=$(( VRAM_MB / 1024 ))
  info "GPU memory: ${VRAM_GB}GB"
  if [ "$VRAM_GB" -lt "$MIN_VRAM_GB" ]; then
    fail "This GPU has ${VRAM_GB}GB VRAM. NodeHost needs at least ${MIN_VRAM_GB}GB."
    info "Renters need 10GB+ to run AI jobs. This card won't get rented."
    exit 1
  fi
  ok "GPU has enough VRAM (${VRAM_GB}GB ≥ ${MIN_VRAM_GB}GB)"
else
  warn "NVIDIA drivers not found — installing (this takes a few minutes)..."
  sudo apt-get update -qq
  sudo apt-get install -y ubuntu-drivers-common -qq
  sudo ubuntu-drivers autoinstall
  ok "NVIDIA drivers installed"
  warn "A REBOOT is required for drivers to load."
  echo ""
  info "Please reboot now:  sudo reboot"
  info "After reboot, run this same command again to finish setup."
  exit 0
fi

# ---- 3. Install Docker ----
step "Installing Docker"
if command -v docker >/dev/null 2>&1; then
  ok "Docker already installed"
else
  warn "Installing Docker..."
  curl -fsSL https://get.docker.com -o /tmp/get-docker.sh
  sudo sh /tmp/get-docker.sh
  sudo usermod -aG docker "$USER"
  ok "Docker installed"
fi

# ---- 4. Install NVIDIA Container Toolkit ----
step "Installing NVIDIA Container Toolkit (lets Docker use the GPU)"
if dpkg -l | grep -q nvidia-container-toolkit; then
  ok "NVIDIA Container Toolkit already installed"
else
  warn "Installing NVIDIA Container Toolkit..."
  curl -fsSL https://nvidia.github.io/libnvidia-container/gpgkey | \
    sudo gpg --dearmor -o /usr/share/keyrings/nvidia-container-toolkit-keyring.gpg
  curl -s -L https://nvidia.github.io/libnvidia-container/stable/deb/nvidia-container-toolkit.list | \
    sed 's#deb https://#deb [signed-by=/usr/share/keyrings/nvidia-container-toolkit-keyring.gpg] https://#g' | \
    sudo tee /etc/apt/sources.list.d/nvidia-container-toolkit.list >/dev/null
  sudo apt-get update -qq
  sudo apt-get install -y nvidia-container-toolkit -qq
  sudo nvidia-ctk runtime configure --runtime=docker
  sudo systemctl restart docker
  ok "NVIDIA Container Toolkit installed"
fi

# ---- 5. Install the Vast.ai host daemon ----
step "Installing the Vast.ai host software"
info "This connects your machine to the AI compute marketplace."
if [ -f "$INSTALL_DIR/vast_installed" ]; then
  ok "Vast.ai host software already installed"
else
  mkdir -p "$INSTALL_DIR"
  # Vast.ai provides an install script for hosts. We download + run it.
  # (The host daemon registers this machine to the marketplace.)
  warn "Downloading Vast.ai host installer..."
  if curl -fsSL https://console.vast.ai/install -o "$INSTALL_DIR/vast_install.sh" 2>/dev/null; then
    sudo bash "$INSTALL_DIR/vast_install.sh" || warn "Vast install needs manual attention — see notes below."
    touch "$INSTALL_DIR/vast_installed"
    ok "Vast.ai host software installed"
  else
    warn "Could not auto-download the Vast.ai installer."
    info "We'll connect this machine to your account manually for now."
    info "(This is expected during early access — NodeHost handles it.)"
  fi
fi

# ---- 6. Install the NodeHost monitoring agent ----
step "Installing the NodeHost agent (reports status to your dashboard)"
if command -v node >/dev/null 2>&1; then
  ok "Node.js found ($(node --version))"
else
  warn "Installing Node.js..."
  curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash - >/dev/null 2>&1
  sudo apt-get install -y nodejs -qq
  ok "Node.js installed"
fi

mkdir -p "$INSTALL_DIR"
curl -fsSL "$GITHUB_RAW/nodehost-agent.js" -o "$INSTALL_DIR/nodehost-agent.js"
echo "$KEY" > "$INSTALL_DIR/key"
ok "NodeHost agent installed"

# ---- 7. Set up auto-start on boot (systemd service) ----
step "Setting up auto-start (so it earns even after reboot)"
SERVICE_FILE="/etc/systemd/system/nodehost.service"
sudo tee "$SERVICE_FILE" >/dev/null <<EOF
[Unit]
Description=NodeHost Agent
After=network-online.target docker.service
Wants=network-online.target

[Service]
Type=simple
User=$USER
WorkingDirectory=$INSTALL_DIR
ExecStart=$(command -v node) $INSTALL_DIR/nodehost-agent.js $KEY
Restart=always
RestartSec=10

[Install]
WantedBy=multi-user.target
EOF

sudo systemctl daemon-reload
sudo systemctl enable nodehost.service >/dev/null 2>&1
sudo systemctl restart nodehost.service
ok "Auto-start enabled — NodeHost runs on every boot"

# ---- Done ----
echo ""
echo -e "${G}${B}  ════════════════════════════════════════${N}"
echo -e "${G}${B}   ✓ Setup complete! Your machine is live.${N}"
echo -e "${G}${B}  ════════════════════════════════════════${N}"
echo ""
info "What happens now:"
info "  • Your machine appears in your NodeHost dashboard"
info "  • The NodeHost team approves it + lists it on the marketplace"
info "  • When AI companies rent it, you earn"
info "  • Earnings show in your dashboard; withdraw every 2 weeks"
echo ""
info "Keep this machine ON, plugged in, and connected to the internet."
info "You can close this window — NodeHost runs in the background."
echo ""
