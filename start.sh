#!/usr/bin/env bash
# ════════════════════════════════════════════════════════════════
# ZombieCoder — Mission Barisal · Gateway Server — Linux launcher
# Usage:  ./start.sh            (first run copies .env from example)
# ════════════════════════════════════════════════════════════════
set -euo pipefail
cd "$(dirname "$0")"

bold()  { printf '\033[1m%s\033[0m\n' "$*"; }
info()  { printf '\033[36m%s\033[0m\n' "$*"; }
warn()  { printf '\033[33m %s\033[0m\n' "$*"; }

NODE_VER="$(node -v 2>/dev/null || true)"
if [ -z "$NODE_VER" ]; then
  warn "Node.js not found. Install Node >= 24 first:"
  echo "   curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash -"
  echo "   sudo apt-get install -y nodejs"
  exit 1
fi
MAJOR="${NODE_VER#v}"; MAJOR="${MAJOR%%.*}"
if [ "$MAJOR" -lt 24 ]; then
  warn "Node $NODE_VER — Node 24+ is required (node:sqlite, zero-dependency DB)."
  exit 1
fi
info "✓ Node $NODE_VER"

# Ollama (optional - local models only; cloud providers work without it).
OLLAMA_BASE_VAL="$(grep -E '^OLLAMA_BASE=' .env 2>/dev/null | cut -d= -f2- | tr -d '"' || true)"
OLLAMA_BASE_VAL="${OLLAMA_BASE_VAL:-http://localhost:11434/v1}"
if command -v ollama >/dev/null 2>&1; then
  if ! curl -sf "${OLLAMA_BASE_VAL%/v1}/v1/models" >/dev/null 2>&1; then
    warn "ollama is installed but not running -> local models unavailable."
    warn "   start it: ollama serve   (or pull a model: ollama pull lfm3:1.7b)"
  else
    info "✓ ollama reachable (lfm3:1.7b = $("${OLLAMA_LIST:-ollama list}" --format json 2>/dev/null | grep -c llama3.2 || echo "?") )"
  fi
fi

# First run: create .env from .env.example and print the keys to fill.
if [ ! -f .env ]; then
  cp .env.example .env
  warn ".env was created from .env.example — add your keys now:"
  warn "   nano .env   ->   then run ./start.sh again"
  echo
fi

info "Booting ZombieCoder (PORT=$(grep -E '^PORT=' .env 2>/dev/null | cut -d= -f2 || echo 3000)) ..."
exec node start.js --start-all -s