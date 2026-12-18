#!/usr/bin/env bash
# ZombieCoder setup (Linux) — Phase AY, hardened in Phase AZ.
#
#   bash scripts/setup.sh              full setup: Node 24+, Caddy proxy,
#                                      Caddyfile, .env, DB seed, start
#   bash scripts/setup.sh --dry-run    print the plan, change nothing
#   bash scripts/setup.sh --check      same as --dry-run
#   bash scripts/setup.sh --yes        non-interactive (assume yes)
#   bash scripts/setup.sh --skip-caddy do not install/configure Caddy
#   bash scripts/setup.sh --no-start   configure + seed, do not start
#   bash scripts/setup.sh --help       all options + fallback behaviour
#
# Style follows the old zombiebd installer: check first, install only
# what is missing, never overwrite an existing .env, never print a
# secret value, idempotent — safe to run again. Fallbacks wherever a
# step can get stuck: downloads via curl -> wget with
# retries; Node official tarball (checksum verified) -> package
# manager; Caddy package manager -> user-local binary under ~/.local
# -> gateway-only mode with the direct URL printed; a busy gateway
# port is reported (change PORT in .env), never killed. Actual
# package installation and the TLS handshake are UNVERIFIED on the
# development host (no Caddy there); dry-run + fixture paths are the
# verified parts.
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT" || exit 1

DRY_RUN=0
ASSUME_YES=0
SKIP_CADDY=0
SKIP_START=0

usage() {
  cat <<'EOF'
ZombieCoder setup

Usage:
  bash scripts/setup.sh [options]

Options:
  --dry-run     print the plan, change nothing
  --check       same as --dry-run (read-only)
  --yes, -y     non-interactive (assume yes to install prompts)
  --skip-caddy  gateway only: do not install/configure the Caddy edge
  --no-start    configure + seed the DB via boot, do not stay running
  -h, --help    show this help

What it does, in order:
  1. Node.js 24+ — use an existing one, else official tarball into
     ~/.local (checksum verified), else the package manager.
  2. .env — created from .env.example only when missing; an existing
     .env is never overwritten.
  3. Caddy — package manager (apt/dnf/pacman) when sudo exists, else
     a user-local binary under ~/.local/bin; if Caddy cannot be
     installed, setup continues gateway-only and prints the direct
     gateway URL plus how to add Caddy later.
  4. Caddyfile rendered from deploy/templates via
     scripts/caddy-render.js (admin stays loopback-only at the edge).
  5. DB seeded by gateway boot (default accounts create-if-missing),
     gateway started, /health awaited, URLs printed.

Fallbacks: downloads retry via curl -> wget; extraction
via tar; a busy gateway port is reported with the
PORT setting to change — other processes are never killed.
EOF
}

for arg in "$@"; do
  case "$arg" in
    --dry-run|--check) DRY_RUN=1 ;;
    --yes|-y) ASSUME_YES=1 ;;
    --skip-caddy) SKIP_CADDY=1 ;;
    --no-start) SKIP_START=1 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "unknown option: $arg" >&2; usage >&2; exit 2 ;;
  esac
done

step() { echo; echo "== $* =="; }
ok() { echo "OK   $*"; }
warn() { echo "WARN $*" >&2; }
fail() { echo "FAIL $*" >&2; exit 1; }
have() { command -v "$1" >/dev/null 2>&1; }
plan() { echo "PLAN $*"; }

as_root() {
  if [ "$(id -u)" -eq 0 ]; then "$@"; else sudo "$@"; fi
}
can_root() {
  [ "$(id -u)" -eq 0 ] || have sudo
}
confirm() {
  [ "$ASSUME_YES" = 1 ] && return 0
  [ "$DRY_RUN" = 1 ] && return 0
  if [ ! -t 0 ]; then
    warn "non-interactive stdin; not assuming yes (re-run with --yes to allow installs)"
    return 1
  fi
  printf '%s [y/N] ' "$1"
  read -r answer || return 1
  case "$answer" in y|Y|yes|YES) return 0 ;; *) return 1 ;; esac
}

detect_pm() {
  if have apt-get; then echo apt; return; fi
  if have dnf; then echo dnf; return; fi
  if have pacman; then echo pacman; return; fi
  echo none
}
PM="$(detect_pm)"

run_root_timeout() {
  local secs="$1"; shift
  if have timeout; then
    as_root timeout "$secs" "$@"
  else
    as_root "$@"
  fi
}

pkg_update() {
  case "$PM" in
    apt) run_root_timeout 600 env DEBIAN_FRONTEND=noninteractive apt-get update ;;
    dnf) run_root_timeout 600 dnf makecache -y ;;
    pacman) run_root_timeout 600 pacman -Sy --noconfirm ;;
    *) return 1 ;;
  esac
}

pkg_install() {
  # pkg_install <apt-name> <dnf-name> <pacman-name>
  case "$PM" in
    apt) run_root_timeout 900 env DEBIAN_FRONTEND=noninteractive apt-get install -y \
           -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold "$1" ;;
    dnf) run_root_timeout 900 dnf install -y "$2" ;;
    pacman) run_root_timeout 900 pacman -Sy --noconfirm "$3" ;;
    *) return 1 ;;
  esac
}

env_value() {
  # env_value KEY DEFAULT — read .env without sourcing it (values may
  # contain angle-bracket placeholders that break bash source).
  local value=""
  if [ -f .env ]; then
    value="$(grep -E "^$1=" .env 2>/dev/null | tail -1 | cut -d= -f2- | tr -d '"\r' | sed 's/^ *//; s/ *$//' || true)"
  fi
  if [ -n "$value" ]; then echo "$value"; else echo "$2"; fi
}

download_file() {
  # download_file URL DEST — curl, else wget; 3 tries.
  local url="$1" dest="$2" attempt timeout="${ZC_DOWNLOAD_TIMEOUT:-300}"
  for attempt in 1 2 3; do
    if have curl; then
      curl -fL --connect-timeout 15 --max-time "$timeout" -o "$dest" "$url" && return 0
    elif have wget; then
      wget --timeout=30 --tries=1 -O "$dest" "$url" && return 0
    else
      warn "no curl or wget available to download $url"
      return 1
    fi
    warn "download attempt $attempt failed: $url"
    [ "$attempt" -lt 3 ] && sleep "$attempt"
  done
  return 1
}

extract_archive() {
  # extract_archive ARCHIVE DESTDIR — tar only.
  local archive="$1" dest="$2"
  mkdir -p "$dest" || return 1
  if have tar && tar -xf "$archive" -C "$dest" 2>/dev/null; then
    return 0
  fi
  warn "cannot extract $archive (tar failed)"
  return 1
}

checksum_ok() {
  # checksum_ok EXPECTED_SHA256 FILE
  local expected="$1" file="$2" actual=""
  if have sha256sum; then
    actual="$(sha256sum "$file" | awk '{print $1}')"
  elif have shasum; then
    actual="$(shasum -a 256 "$file" | awk '{print $1}')"
  else
    warn "no sha256 tool available (sha256sum/shasum)"
    return 1
  fi
  [ -n "$actual" ] && [ "$actual" = "$expected" ]
}

user_local_base() {
  # Where user-local installs go: ~/.local, else <repo>/runtime when
  # HOME is unset or not writable.
  if [ -n "${HOME:-}" ] && [ -d "$HOME" ] && [ -w "$HOME" ]; then
    echo "$HOME/.local"
  else
    warn "HOME is unset or not writable; using $ROOT/runtime for user-local installs"
    echo "$ROOT/runtime"
  fi
}

# ── Node.js 24+ ────────────────────────────────────────────────────
NODE_BIN=""
node_ok() {
  [ -n "$1" ] && [ -x "$1" ] &&
    "$1" -e 'process.exit(Number(process.versions.node.split(".")[0])>=24?0:1)' 2>/dev/null
}
find_node() {
  local candidate
  for candidate in "$(command -v node 2>/dev/null || true)" \
      "${HOME:-}/.local/node-v24/bin/node" "$ROOT/runtime/node-v24/bin/node" \
      "$ROOT/runtime/node/bin/node"; do
    if node_ok "$candidate"; then
      NODE_BIN="$candidate"
      return 0
    fi
  done
  return 1
}

install_node_tarball() {
  # Official tarball into ~/.local with checksum verification —
  # distro-independent (distro nodejs packages are often older).
  local arch base sums_file ver tmp expected dir
  case "$(uname -m)" in
    x86_64|amd64) arch="linux-x64" ;;
    aarch64|arm64) arch="linux-arm64" ;;
    armv7l) arch="linux-armv7l" ;;
    *) warn "unsupported CPU architecture: $(uname -m)"; return 1 ;;
  esac
  base="$(user_local_base)"
  tmp="$(mktemp -d)" || return 1
  sums_file="$tmp/SHASUMS256.txt"
  if ! download_file "https://nodejs.org/dist/latest-v24.x/SHASUMS256.txt" "$sums_file"; then
    warn "cannot reach nodejs.org"
    rm -rf "$tmp"; return 1
  fi
  ver="$(grep -oE 'node-v24\.[0-9]+\.[0-9]+-'"$arch"'\.tar\.xz' "$sums_file" | head -1)"
  if [ -z "$ver" ]; then
    warn "no Node 24 tarball for $arch"
    rm -rf "$tmp"; return 1
  fi
  if ! download_file "https://nodejs.org/dist/latest-v24.x/$ver" "$tmp/$ver"; then
    warn "Node.js download failed"
    rm -rf "$tmp"; return 1
  fi
  expected="$(awk -v f="$ver" '$2==f{print $1}' "$sums_file")"
  if [ -z "$expected" ] || ! checksum_ok "$expected" "$tmp/$ver"; then
    warn "Node.js checksum verification failed"
    rm -rf "$tmp"; return 1
  fi
  ok "Node.js tarball checksum verified ($ver)"
  mkdir -p "$base" "$tmp/extract" || { rm -rf "$tmp"; return 1; }
  if ! extract_archive "$tmp/$ver" "$tmp/extract"; then
    warn "Node.js unpack failed (tar unavailable or failed)"
    rm -rf "$tmp"; return 1
  fi
  dir="$(basename "$ver" .tar.xz)"
  rm -rf "$base/$dir"
  mv "$tmp/extract/$dir" "$base/$dir" || { rm -rf "$tmp"; return 1; }
  ln -sfn "$base/$dir" "$base/node-v24" || true
  rm -rf "$tmp"
  NODE_BIN="$base/$dir/bin/node"
  export PATH="$base/$dir/bin:$PATH"
  node_ok "$NODE_BIN"
}

install_node_package() {
  if [ "$PM" = "none" ] || ! can_root; then
    warn "package-manager Node fallback unavailable (pm=$PM, sudo=$(can_root && echo yes || echo no))"
    return 1
  fi
  step "Installing Node.js via $PM (fallback)"
  pkg_update || warn "package index update failed; trying install anyway"
  pkg_install nodejs nodejs nodejs || { warn "package-manager nodejs install failed"; return 1; }
  if find_node; then
    return 0
  fi
  warn "package-manager Node is missing or older than 24: $(node -v 2>/dev/null || echo none)"
  return 1
}

ensure_node() {
  if find_node; then ok "Node $("$NODE_BIN" -v) at $NODE_BIN"; return; fi
  if [ "$DRY_RUN" = 1 ]; then
    plan "Node.js 24+ missing -> official tarball to ~/.local (checksum verified; arch x64/arm64), fallback: package-manager nodejs with >=24 version check"
    NODE_BIN="node"
    return
  fi
  confirm "Node.js 24+ not found. Download and install it to ~/.local?" \
    || fail "Node.js 24+ is required (re-run with --yes for non-interactive install)"
  step "Installing Node.js 24 (official tarball, checksum verified)"
  if install_node_tarball; then
    ok "Node $("$NODE_BIN" -v) at $NODE_BIN"
    return
  fi
  warn "tarball Node install failed; trying the package manager"
  if install_node_package; then
    ok "Node $("$NODE_BIN" -v) at $NODE_BIN"
    return
  fi
  fail "could not install Node.js 24+. Install it manually (https://nodejs.org), then re-run: bash scripts/setup.sh"
}

# ── Caddy proxy ────────────────────────────────────────────────────
CADDY_BIN=""
find_caddy() {
  local candidate
  for candidate in "$(command -v caddy 2>/dev/null || true)" \
      "${HOME:-}/.local/bin/caddy" "$ROOT/runtime/bin/caddy" /usr/local/bin/caddy; do
    if [ -n "$candidate" ] && [ -x "$candidate" ]; then
      CADDY_BIN="$candidate"
      return 0
    fi
  done
  return 1
}

install_caddy_package() {
  case "$PM" in
    apt)
      # Official Caddy apt repository.
      pkg_update || { warn "apt-get update failed"; return 1; }
      pkg_install debian-keyring debian-archive-keyring apt-transport-https || return 1
      pkg_install curl curl curl || true
      pkg_install gpg gnupg gnupg || true
      local tmp
      tmp="$(mktemp -d)" || return 1
      download_file 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' "$tmp/caddy.key" \
        || { rm -rf "$tmp"; warn "Caddy signing key download failed"; return 1; }
      download_file 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' "$tmp/caddy.list" \
        || { rm -rf "$tmp"; warn "Caddy apt source download failed"; return 1; }
      as_root gpg --dearmor --yes -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg < "$tmp/caddy.key" \
        || { rm -rf "$tmp"; warn "Caddy signing key install failed"; return 1; }
      as_root install -m 644 "$tmp/caddy.list" /etc/apt/sources.list.d/caddy-stable.list \
        || { rm -rf "$tmp"; warn "Caddy apt source install failed"; return 1; }
      rm -rf "$tmp"
      pkg_update || { warn "apt-get update failed after adding the Caddy repository"; return 1; }
      pkg_install caddy caddy caddy || { warn "Caddy apt install failed"; return 1; }
      ;;
    dnf)
      pkg_install 'dnf-command(copr)' 'dnf-command(copr)' 'dnf-command(copr)' || return 1
      run_root_timeout 300 dnf copr enable -y @caddy/caddy || { warn "Caddy copr enable failed"; return 1; }
      pkg_install caddy caddy caddy || { warn "Caddy dnf install failed"; return 1; }
      ;;
    pacman)
      pkg_install caddy caddy caddy || { warn "Caddy pacman install failed"; return 1; }
      ;;
    *)
      warn "no supported package manager (apt/dnf/pacman)"
      return 1
      ;;
  esac
}

install_caddy_user() {
  # User-local Caddy binary under ~/.local/bin (no sudo). Source:
  # CADDY_DOWNLOAD_URL override, else the latest GitHub release asset.
  local arch base tmp url archive extracted binary
  case "$(uname -m)" in
    x86_64|amd64) arch="amd64" ;;
    aarch64|arm64) arch="arm64" ;;
    armv7l) arch="armv7" ;;
    *) warn "unsupported CPU architecture for user-local Caddy: $(uname -m)"; return 1 ;;
  esac
  base="$(user_local_base)"
  tmp="$(mktemp -d)" || return 1
  url="${CADDY_DOWNLOAD_URL:-}"
  if [ -z "$url" ]; then
    if ! download_file "https://api.github.com/repos/caddyserver/caddy/releases/latest" "$tmp/release.json"; then
      warn "cannot query the latest Caddy release"
      rm -rf "$tmp"; return 1
    fi
    url="$(grep -oE 'https://[^"]*linux_'"$arch"'\.tar\.gz' "$tmp/release.json" | head -1)"
    if [ -z "$url" ]; then
      warn "no Caddy linux_$arch release asset found"
      rm -rf "$tmp"; return 1
    fi
  fi
  archive="$tmp/caddy-download"
  if ! download_file "$url" "$archive"; then
    warn "Caddy download failed: $url"
    rm -rf "$tmp"; return 1
  fi
  mkdir -p "$base/bin" || { rm -rf "$tmp"; return 1; }
  extracted="$tmp/extract"
  if extract_archive "$archive" "$extracted" && [ -f "$extracted/caddy" ]; then
    binary="$extracted/caddy"
  elif [ -f "$archive" ]; then
    binary="$archive"  # direct binary download
  else
    rm -rf "$tmp"; return 1
  fi
  install -m 755 "$binary" "$base/bin/caddy" || { rm -rf "$tmp"; return 1; }
  rm -rf "$tmp"
  CADDY_BIN="$base/bin/caddy"
  export PATH="$base/bin:$PATH"
  if "$CADDY_BIN" version >/dev/null 2>&1; then
    ok "Caddy installed user-locally: $CADDY_BIN ($("$CADDY_BIN" version 2>/dev/null | head -1))"
    warn "add $base/bin to your shell PATH to call caddy directly"
    return 0
  fi
  warn "user-local Caddy binary does not run on this machine"
  return 1
}

ensure_caddy() {
  if [ "$SKIP_CADDY" = 1 ]; then warn "--skip-caddy: Caddy not installed or configured (gateway-only)"; return; fi
  if find_caddy; then ok "Caddy present: $CADDY_BIN ($("$CADDY_BIN" version 2>/dev/null | head -1))"; return; fi
  if [ "$DRY_RUN" = 1 ]; then
    plan "Caddy missing -> package manager via $PM when sudo exists, else user-local binary under ~/.local/bin, else gateway-only with the direct URL printed"
    return
  fi
  if ! confirm "Caddy proxy not found. Install it (package manager or ~/.local/bin)?"; then
    warn "Caddy skipped; gateway will run without the TLS edge (gateway-only)"
    SKIP_CADDY=1
    return
  fi
  if can_root && [ "$PM" != "none" ]; then
    step "Installing Caddy via $PM"
    if install_caddy_package && find_caddy; then
      ok "Caddy installed: $CADDY_BIN"
      return
    fi
    warn "package-manager Caddy install failed; trying a user-local binary"
  else
    warn "no sudo or no supported package manager; trying a user-local Caddy binary"
  fi
  step "Installing Caddy user-locally (~/.local/bin)"
  if install_caddy_user; then
    return
  fi
  warn "Caddy could not be installed; continuing gateway-only."
  warn "Add Caddy later: install it by any method, then re-run: bash scripts/setup.sh"
  SKIP_CADDY=1
}

# ── .env ───────────────────────────────────────────────────────────
ensure_env() {
  if [ -f .env ]; then ok ".env exists (kept, never overwritten)"; return; fi
  if [ "$DRY_RUN" = 1 ]; then plan ".env missing -> create from .env.example (chmod 600)"; return; fi
  [ -f .env.example ] || fail ".env.example missing"
  cp .env.example .env || fail "cannot create .env"
  chmod 600 .env || true
  ok ".env created from .env.example — set provider keys and ADMIN_EMAIL/ADMIN_PASSWORD before going live"
}

# ── Caddyfile from the existing edge template ──────────────────────
RENDERED_CADDYFILE=""
render_caddyfile() {
  if [ "$SKIP_CADDY" = 1 ]; then return; fi
  RENDERED_CADDYFILE="$ROOT/deploy/Caddyfile.local"
  if [ "$DRY_RUN" = 1 ]; then
    plan "render Caddyfile from deploy/templates via scripts/caddy-render.js -> deploy/Caddyfile.local; install to /etc/caddy/Caddyfile when permitted, else run Caddy with the rendered file"
    return
  fi
  step "Rendering Caddyfile from the edge template"
  mkdir -p "$ROOT/deploy" logs
  "$NODE_BIN" scripts/caddy-render.js --out "$RENDERED_CADDYFILE" >/dev/null \
    || fail "Caddyfile render failed"
  ok "Caddyfile rendered: $RENDERED_CADDYFILE"
  if [ -n "$CADDY_BIN" ]; then
    "$CADDY_BIN" validate --config "$RENDERED_CADDYFILE" --adapter caddyfile >/dev/null 2>&1 \
      || fail "Caddyfile validation failed"
    ok "Caddyfile valid"
  fi
  if can_root && confirm "Install the rendered Caddyfile to /etc/caddy/Caddyfile?"; then
    as_root mkdir -p /etc/caddy || fail "cannot create /etc/caddy"
    if [ -f /etc/caddy/Caddyfile ]; then
      as_root cp /etc/caddy/Caddyfile "/etc/caddy/Caddyfile.bak.$(date +%Y%m%d-%H%M%S)" \
        || fail "Caddyfile backup failed"
    fi
    as_root install -m 644 "$RENDERED_CADDYFILE" /etc/caddy/Caddyfile \
      || fail "Caddyfile install failed"
    ok "/etc/caddy/Caddyfile updated"
  else
    warn "Caddyfile left at $RENDERED_CADDYFILE (Caddy will run with this file directly)"
  fi
}

# ── DB seed via boot + start ───────────────────────────────────────
health_ok() {
  local port="$1"
  if [ -x "$NODE_BIN" ]; then
    ZC_HEALTH_PORT="$port" "$NODE_BIN" -e '
      const port = process.env.ZC_HEALTH_PORT;
      fetch("http://127.0.0.1:" + port + "/health", { signal: AbortSignal.timeout(1000) })
        .then((r) => process.exit(r.status === 200 ? 0 : 1))
        .catch(() => process.exit(1));
    ' >/dev/null 2>&1 && return 0
    return 1
  fi
  if have curl; then
    curl -fsS --max-time 1 "http://127.0.0.1:$port/health" >/dev/null 2>&1
    return $?
  fi
  if have wget; then
    wget -q -T 1 -O /dev/null "http://127.0.0.1:$port/health" >/dev/null 2>&1
    return $?
  fi
  return 1
}

port_busy() {
  local port="$1"
  if [ -x "$NODE_BIN" ]; then
    ZC_HEALTH_PORT="$port" "$NODE_BIN" -e '
      const net = require("node:net");
      const socket = net.connect(Number(process.env.ZC_HEALTH_PORT), "127.0.0.1");
      socket.setTimeout(1000);
      socket.on("connect", () => { socket.destroy(); process.exit(0); });
      socket.on("timeout", () => { socket.destroy(); process.exit(1); });
      socket.on("error", () => process.exit(1));
    ' >/dev/null 2>&1
    return $?
  fi
  (exec 3<>"/dev/tcp/127.0.0.1/$port") >/dev/null 2>&1
}

wait_health() {
  local port="$1" tries="${2:-60}" i
  for i in $(seq 1 "$tries"); do
    health_ok "$port" && return 0
    sleep 1
  done
  return 1
}

start_caddy() {
  if [ "$SKIP_CADDY" = 1 ] || [ -z "$CADDY_BIN" ]; then return; fi
  step "Starting Caddy"
  if have systemctl && can_root && [ "$CADDY_BIN" = "$(command -v caddy 2>/dev/null || true)" ]; then
    if as_root systemctl enable --now caddy >/dev/null 2>&1; then
      as_root systemctl reload caddy >/dev/null 2>&1 || true
      ok "Caddy service enabled"
      return
    fi
    warn "systemctl could not start caddy; falling back to running it directly"
  fi
  if [ -n "$RENDERED_CADDYFILE" ] && [ -f "$RENDERED_CADDYFILE" ]; then
    mkdir -p logs
    nohup "$CADDY_BIN" run --config "$RENDERED_CADDYFILE" --adapter caddyfile >>logs/setup-caddy.log 2>&1 &
    local caddy_pid=$!
    sleep 1
    if kill -0 "$caddy_pid" 2>/dev/null; then
      ok "Caddy starting in background (pid $caddy_pid, log: logs/setup-caddy.log)"
    else
      warn "Caddy exited immediately (see logs/setup-caddy.log); continuing gateway-only"
      SKIP_CADDY=1
    fi
  else
    warn "no rendered Caddyfile available; continuing gateway-only"
    SKIP_CADDY=1
  fi
}

seed_and_start() {
  local port
  port="$(env_value PORT 5050)"
  case "$port" in
    ''|*[!0-9]*) fail "PORT in .env is not a number: $port" ;;
  esac
  if [ "$DRY_RUN" = 1 ]; then
    plan "check port $port: reuse a healthy gateway, report a busy non-gateway port (change PORT in .env; never kill other processes)"
    plan "seed DB via gateway boot (default admin/user created only when missing)"
    if [ "$SKIP_START" = 0 ]; then
      plan "start gateway (node start.js --start-all -s) and wait for GET /health on port $port"
      [ "$SKIP_CADDY" = 0 ] && plan "start Caddy (systemctl when available, else caddy run with the rendered file; failure continues gateway-only)"
    fi
    return
  fi
  mkdir -p logs
  if health_ok "$port"; then
    ok "gateway already answering on port $port (left running; DB already seeded)"
    [ "$SKIP_START" = 0 ] && start_caddy
    return
  fi
  if port_busy "$port"; then
    fail "port $port is already in use by something that is not this gateway. Change PORT in .env (the env port is the only port), or stop that process yourself, then re-run: bash scripts/setup.sh"
  fi
  if [ "$SKIP_START" = 1 ]; then
    step "Seeding DB via boot (no start)"
    # Boot once and stop after health: the seed (providers, agents,
    # services, default accounts) is the boot itself.
    PORT="$port" "$NODE_BIN" api.js >logs/setup-seed.log 2>&1 &
    local seed_pid=$!
    if wait_health "$port" 30; then
      kill "$seed_pid" 2>/dev/null || true
      wait "$seed_pid" 2>/dev/null || true
      ok "DB seeded (log: logs/setup-seed.log)"
    else
      kill "$seed_pid" 2>/dev/null || true
      tail -20 logs/setup-seed.log >&2 || true
      fail "gateway did not answer /health on port $port during seeding (see logs/setup-seed.log)"
    fi
    return
  fi
  step "Starting gateway"
  nohup "$NODE_BIN" start.js --start-all -s >>logs/setup-gateway.log 2>&1 &
  ok "gateway starting in background (pid $!, log: logs/setup-gateway.log)"
  if ! wait_health "$port" 60; then
    tail -20 logs/setup-gateway.log >&2 || true
    fail "gateway did not answer /health on port $port (see logs/setup-gateway.log)"
  fi
  ok "gateway healthy (DB seeded by boot)"
  start_caddy
}

print_urls() {
  local port host https_port
  port="$(env_value PORT 5050)"
  host="$(env_value MAIN_HOST localhost)"
  https_port="$(env_value CADDY_HTTPS_PORT 443)"
  step "URLs"
  echo "  Home:   http://127.0.0.1:$port/"
  echo "  Chat:   http://127.0.0.1:$port/chat"
  echo "  Admin:  http://127.0.0.1:$port/admin   (loopback only — the Caddy edge 404s /admin)"
  echo "  Health: http://127.0.0.1:$port/health"
  if [ "$SKIP_CADDY" = 0 ]; then
    echo "  Edge:   https://$host:$https_port/   (Caddy TLS; admin stays loopback-only)"
  else
    echo "  Edge:   gateway-only (no Caddy). Direct gateway URL above;"
    echo "          add Caddy later by re-running: bash scripts/setup.sh"
  fi
  echo "  Login:  email + password on the home page (admin -> /admin, user -> /chat)."
  echo "          Change the seeded default password immediately — boot and the"
  echo "          admin panel warn until you do."
}

# ── main ───────────────────────────────────────────────────────────
step "ZombieCoder setup"
echo "root=$ROOT package-manager=$PM dry-run=$DRY_RUN"
ensure_node
ensure_env
ensure_caddy
render_caddyfile
seed_and_start
print_urls
if [ "$DRY_RUN" = 1 ]; then
  echo "SETUP_DRY_RUN_OK nothing was changed"
else
  echo "SETUP_OK"
fi
