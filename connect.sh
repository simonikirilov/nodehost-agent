#!/bin/bash
# NodeHost Connect — Mac / Linux install script
# Run via: curl -sSL https://raw.githubusercontent.com/simonikirilov/nodehost-agent/main/connect.sh | bash -s YOUR_KEY
#
# This script:
#   1. Checks for Node.js (tells you how to install if missing)
#   2. Downloads the NodeHost agent
#   3. Runs it with your key

set -e

AGENT_URL="https://raw.githubusercontent.com/simonikirilov/nodehost-agent/main/nodehost-agent.js"
INSTALL_DIR="$HOME/.nodehost"
KEY="${1:-$NODEHOST_KEY}"

echo ""
echo "  NodeHost Connect"
echo "  ----------------"
echo ""

# 1. Check key
if [ -z "$KEY" ]; then
  echo "  ✗  No account key provided."
  echo ""
  echo "     Get your key from your NodeHost dashboard, then run:"
  echo "     curl -sSL $AGENT_URL | bash -s YOUR_KEY"
  echo ""
  exit 1
fi

# 2. Check Node.js
echo "  • Checking for Node.js..."
if command -v node >/dev/null 2>&1; then
  echo "  ✓ Node.js $(node --version) found"
else
  echo "  ✗ Node.js not found."
  echo "    Install it from https://nodejs.org (LTS), then run this again."
  echo "    On Mac with Homebrew: brew install node"
  exit 1
fi

# 3. Download the agent
echo "  • Downloading NodeHost agent..."
mkdir -p "$INSTALL_DIR"
if curl -sSL "$AGENT_URL" -o "$INSTALL_DIR/nodehost-agent.js"; then
  echo "  ✓ Agent downloaded"
else
  echo "  ✗ Could not download the agent."
  exit 1
fi

# 4. Run it
echo ""
echo "  Starting NodeHost agent..."
echo ""
node "$INSTALL_DIR/nodehost-agent.js" "$KEY"
