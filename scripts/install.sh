#!/usr/bin/env bash
# ZombieCoder one-command installer / updater (Linux).
#
# Fresh install (no checkout yet):
#   curl -fsSL https://raw.githubusercontent.com/sahonsrabon40-design/zombie/main/scripts/install.sh | bash
#
# Update: run exactly the same command again. An existing install is
# updated in place; .env, data/, logs/, cache/ and locks/ are never
# overwritten by the update step.
#
# From a checkout:
#   bash scripts/install.sh [--dir DIR] [--branch BRANCH]
#                           [--skip-caddy] [--no-start] [--yes]
#                           [--dry-run] [--force] [--check] [--help]
#
# Environment overrides:
#   ZC_INSTALL_DIR  install directory (default: ~/zombiecoder, or the
#                   checkout this script / the current directory is in)
#   ZC_REPO_URL     git repository to clone
#   ZC_TARBALL_URL  tarball fallback URL
#   ZC_BRANCH       branch to install/update (default: main)
#   ZC_NO_GIT=1     skip git and use the tarball path
#
# Fallbacks, in order: git clone -> tarball via curl -> wget;
# tar extraction; a failed git update
# keeps the existing code and still runs setup (never reset --hard).
# The actual machine setup is delegated to scripts/setup.sh so there
# is one setup implementation, not two.
set -uo pipefail

DEFAULT_REPO_URL="https://github.com/sahonsrabon40-design/zombie.git"
REPO_URL="${ZC_REPO_URL:-$DEFAULT_REPO_URL}"
BRANCH="${ZC_BRANCH:-main}"
TARBALL_URL="${ZC_TARBALL_URL:-}"
INSTALL_DIR_INPUT="${ZC_INSTALL_DIR:-}"
DRY_RUN=0
CHECK=0
FORCE=0
ASSUME_YES=0
SKIP_CADDY=0
SKIP_START=0
ORIGINAL_CWD="$(pwd)"
TMP_ROOT=""
UPDATE_WARNING=""

usage() {
  cat <<'EOF'
ZombieCoder installer / updater

Usage:
  curl -fsSL https://raw.githubusercontent.com/sahonsrabon40-design/zombie/main/scripts/install.sh | bash
  bash scripts/install.sh [options]

Running the same command again updates an existing install in place.
The update never overwrites .env, data/, logs/, cache/ or locks/.

Options:
  --dir DIR       install/update directory
                  (default: current checkout, else ~/zombiecoder)
  --branch NAME   git branch (default: main, or $ZC_BRANCH)
  --skip-caddy    pass through to setup: gateway only, no Caddy edge
  --no-start      pass through to setup: configure + seed, do not start
  --yes, -y       non-interactive setup
  --dry-run       print the install/update plan, change nothing
  --check         read-only check (existing install: setup --check)
  --force         back up a blocking directory / diverged checkout
                  (preserving .env + runtime data) and reinstall
  --skip-kde      accepted for compatibility; KDE is not installed
  -h, --help      show this help

Environment:
  ZC_INSTALL_DIR  same as --dir
  ZC_REPO_URL     git repository URL
  ZC_TARBALL_URL  tarball fallback URL
  ZC_BRANCH       same as --branch
  ZC_NO_GIT=1     use the tarball path even when git exists
EOF
}

step() { echo; echo "== $* =="; }
ok() { echo "OK   $*"; }
warn() { echo "WARN $*" >&2; }
plan() { echo "PLAN $*"; }
fail() { echo "FAIL $*" >&2; exit 1; }
have() { command -v "$1" >/dev/null 2>&1; }

while [ "$#" -gt 0 ]; do
  case "$1" in
    --dir)
      [ "$#" -ge 2 ] || { echo "--dir needs a value" >&2; usage >&2; exit 2; }
      INSTALL_DIR_INPUT="$2"; shift 2 ;;
    --dir=*) INSTALL_DIR_INPUT="${1#--dir=}"; shift ;;
    --branch)
      [ "$#" -ge 2 ] || { echo "--branch needs a value" >&2; usage >&2; exit 2; }
      BRANCH="$2"; shift 2 ;;
    --branch=*) BRANCH="${1#--branch=}"; shift ;;
    --skip-caddy) SKIP_CADDY=1; shift ;;
    --no-start) SKIP_START=1; shift ;;
    --yes|-y) ASSUME_YES=1; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    --check) CHECK=1; DRY_RUN=1; shift ;;
    --force) FORCE=1; shift ;;
    --skip-kde)
      warn "--skip-kde accepted for compatibility; this installer does not install KDE"
      shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done

case "$BRANCH" in
  ""|-*|*..*|*[[:space:]]*) fail "invalid branch name: $BRANCH" ;;
esac
case "$REPO_URL" in
  ""|-*|*[[:space:]]*) fail "invalid repository URL" ;;
esac
if [ -z "$TARBALL_URL" ]; then
  TARBALL_URL="https://codeload.github.com/sahonsrabon40-design/zombie/tar.gz/refs/heads/$BRANCH"
fi

is_install_tree() {
  [ -n "$1" ] && [ -f "$1/api.js" ] && [ -f "$1/scripts/setup.sh" ]
}

absolute_path() {
  case "$1" in
    /*) printf '%s\n' "$1" ;;
    "~") printf '%s\n' "${HOME:-$ORIGINAL_CWD}" ;;
    "~/"*) printf '%s/%s\n' "${HOME:-$ORIGINAL_CWD}" "${1#~/}" ;;
    *) printf '%s/%s\n' "$ORIGINAL_CWD" "$1" ;;
  esac
}

script_root() {
  local src="${BASH_SOURCE[0]:-}" dir
  [ -n "$src" ] && [ -f "$src" ] || return 1
  dir="$(cd "$(dirname "$src")/.." 2>/dev/null && pwd)" || return 1
  is_install_tree "$dir" || return 1
  printf '%s\n' "$dir"
}

choose_install_dir() {
  local root
  if [ -n "$INSTALL_DIR_INPUT" ]; then
    absolute_path "$INSTALL_DIR_INPUT"
    return
  fi
  if is_install_tree "$ORIGINAL_CWD"; then
    printf '%s\n' "$ORIGINAL_CWD"
    return
  fi
  if root="$(script_root)"; then
    printf '%s\n' "$root"
    return
  fi
  if [ -n "${HOME:-}" ] && [ -d "$HOME" ] && [ -w "$HOME" ]; then
    printf '%s/zombiecoder\n' "$HOME"
  else
    warn "HOME is unset or not writable; falling back to $ORIGINAL_CWD/zombiecoder"
    printf '%s/zombiecoder\n' "$ORIGINAL_CWD"
  fi
}

INSTALL_DIR="$(choose_install_dir)"
# Trim a trailing slash (but keep "/" itself recognizable so the
# safety check below can refuse it).
while [ "${#INSTALL_DIR}" -gt 1 ] && [ "${INSTALL_DIR%/}" != "$INSTALL_DIR" ]; do
  INSTALL_DIR="${INSTALL_DIR%/}"
done
case "$INSTALL_DIR" in
  ""|"/"|"$HOME") fail "refusing unsafe install directory: ${INSTALL_DIR:-<empty>}" ;;
esac

cleanup_tmp() {
  if [ -n "$TMP_ROOT" ] && [ -d "$TMP_ROOT" ] && [ "${ZC_KEEP_TMP:-0}" != "1" ]; then
    rm -rf "$TMP_ROOT"
  fi
}
trap cleanup_tmp EXIT

make_tmp() {
  if [ -z "$TMP_ROOT" ]; then
    TMP_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/zombiecoder-install.XXXXXX")" \
      || fail "cannot create a temporary directory"
  fi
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
  if have tar && tar -xzf "$archive" -C "$dest" 2>/dev/null; then
    return 0
  fi
  warn "cannot extract $archive (tar failed)"
  return 1
}

locate_tree() {
  # Print the extracted tree root (the archive may wrap everything in
  # one top-level directory, as GitHub tarballs do).
  local base="$1" child
  if is_install_tree "$base"; then printf '%s\n' "$base"; return 0; fi
  for child in "$base"/*; do
    if [ -d "$child" ] && is_install_tree "$child"; then
      printf '%s\n' "$child"
      return 0
    fi
  done
  return 1
}

fetch_tarball_tree() {
  # Sets FETCHED_TREE to a validated extracted tree inside TMP_ROOT.
  make_tmp
  local archive="$TMP_ROOT/source.tar.gz" raw="$TMP_ROOT/extract"
  step "Downloading tarball (fallback path)"
  echo "url=$TARBALL_URL"
  download_file "$TARBALL_URL" "$archive" || return 1
  rm -rf "$raw"
  extract_archive "$archive" "$raw" || { warn "tarball extraction failed"; return 1; }
  FETCHED_TREE="$(locate_tree "$raw")" || { warn "tarball does not contain api.js + scripts/setup.sh"; return 1; }
  ok "tarball ready: $FETCHED_TREE"
}

fetch_git_tree() {
  local dest="$TMP_ROOT/clone"
  step "Cloning $REPO_URL (branch $BRANCH)"
  rm -rf "$dest"
  if git clone --depth 1 --branch "$BRANCH" -- "$REPO_URL" "$dest"; then
    is_install_tree "$dest" || { warn "clone does not contain api.js + scripts/setup.sh"; return 1; }
    FETCHED_TREE="$dest"
    ok "clone ready"
    return 0
  fi
  warn "git clone failed"
  return 1
}

fetch_tree() {
  make_tmp
  FETCHED_TREE=""
  if [ "${ZC_NO_GIT:-0}" = "1" ] || [ "${ZC_NO_GIT:-0}" = "true" ]; then
    warn "ZC_NO_GIT set; using the tarball path"
  elif have git; then
    if fetch_git_tree; then return 0; fi
    warn "falling back to the tarball"
  else
    warn "git not found; falling back to the tarball"
  fi
  fetch_tarball_tree
}

dir_is_empty() {
  [ -d "$1" ] && [ -z "$(find "$1" -mindepth 1 -maxdepth 1 -print -quit 2>/dev/null)" ]
}

move_tree_into_place() {
  # move_tree_into_place TREE TARGET — TARGET absent or an empty dir.
  local tree="$1" target="$2" parent entry
  parent="$(dirname "$target")"
  mkdir -p "$parent" || fail "cannot create $parent (choose another --dir)"
  if [ -d "$target" ]; then
    dir_is_empty "$target" || fail "$target exists and is not empty"
    # Move contents (including dotfiles) into the empty directory.
    for entry in "$tree"/* "$tree"/.[!.]* "$tree"/..?*; do
      [ -e "$entry" ] || [ -L "$entry" ] || continue
      mv "$entry" "$target/" || fail "cannot move $(basename "$entry") into $target"
    done
    rmdir "$tree" 2>/dev/null || true
  else
    mv "$tree" "$target" || fail "cannot move the new tree into $target"
  fi
}

backup_path() {
  printf '%s.bak.%s.%s\n' "$1" "$(date +%Y%m%d-%H%M%S)" "$$"
}

preserve_copy() {
  # preserve_copy FROM_DIR TO_DIR — copy runtime state that an update
  # must never overwrite.
  local from="$1" to="$2" name
  mkdir -p "$to" || return 1
  for name in .env data logs cache locks; do
    if [ -e "$from/$name" ] || [ -L "$from/$name" ]; then
      cp -a "$from/$name" "$to/" || return 1
    fi
  done
}

fresh_install() {
  step "Fresh install -> $INSTALL_DIR"
  fetch_tree || fail "download failed. Manual fallback: git clone $REPO_URL \"$INSTALL_DIR\" && cd \"$INSTALL_DIR\" && bash scripts/setup.sh"
  move_tree_into_place "$FETCHED_TREE" "$INSTALL_DIR"
  ok "installed into $INSTALL_DIR"
}

force_reinstall() {
  # Back up the whole blocking/diverged directory, reinstall fresh,
  # then restore .env + runtime data over the new tree.
  local backup preserved
  make_tmp
  preserved="$TMP_ROOT/preserved"
  backup="$(backup_path "$INSTALL_DIR")"
  step "Force reinstall (backup: $backup)"
  preserve_copy "$INSTALL_DIR" "$preserved" || fail "cannot preserve .env/runtime data"
  mv "$INSTALL_DIR" "$backup" || fail "cannot move $INSTALL_DIR aside"
  if ! fetch_tree; then
    warn "download failed; restoring the previous directory"
    mv "$backup" "$INSTALL_DIR" || fail "restore failed; previous directory is at $backup"
    fail "download failed. Manual fallback: git clone $REPO_URL \"$INSTALL_DIR\" && cd \"$INSTALL_DIR\" && bash scripts/setup.sh"
  fi
  move_tree_into_place "$FETCHED_TREE" "$INSTALL_DIR"
  # Restore preserved runtime state (replaces anything the fresh
  # tree shipped under those names).
  local name
  for name in .env data logs cache locks; do
    if [ -e "$preserved/$name" ] || [ -L "$preserved/$name" ]; then
      rm -rf "$INSTALL_DIR/$name"
      cp -a "$preserved/$name" "$INSTALL_DIR/" || fail "cannot restore $name"
    fi
  done
  ok "reinstalled; previous directory kept at $backup"
}

update_git() {
  local current
  step "Updating git checkout in $INSTALL_DIR"
  current="$(git -C "$INSTALL_DIR" rev-parse --abbrev-ref HEAD 2>/dev/null || echo "")"
  if [ "$current" != "$BRANCH" ]; then
    warn "checkout is on '${current:-detached HEAD}', requested branch is '$BRANCH'"
    if ! git -C "$INSTALL_DIR" checkout "$BRANCH"; then
      UPDATE_WARNING="could not switch to branch $BRANCH; existing code kept"
      warn "$UPDATE_WARNING"
      return 0
    fi
  fi
  if git -C "$INSTALL_DIR" pull --ff-only origin "$BRANCH"; then
    ok "git update complete (fast-forward only; .env and runtime data untouched)"
  elif [ "$FORCE" = 1 ]; then
    warn "git update failed; --force given, reinstalling with backup"
    force_reinstall
  else
    UPDATE_WARNING="git pull --ff-only failed (local changes or diverged history); existing code kept, setup will still run. Re-run with --force to back up and reinstall."
    warn "$UPDATE_WARNING"
  fi
}

update_tarball() {
  local entry name staged old
  step "Updating tarball install in $INSTALL_DIR"
  fetch_tarball_tree || fail "tarball download failed; existing install left untouched. Manual fallback: git clone $REPO_URL and copy it over, preserving .env and data/"
  # Replace top-level entries one by one. Preserved names are never
  # touched; stale top-level entries that the new tree no longer
  # ships are left in place (safe option, documented in the README).
  for entry in "$FETCHED_TREE"/* "$FETCHED_TREE"/.[!.]* "$FETCHED_TREE"/..?*; do
    [ -e "$entry" ] || [ -L "$entry" ] || continue
    name="$(basename "$entry")"
    case "$name" in
      .env|data|logs|cache|locks|.git) continue ;;
    esac
    staged="$INSTALL_DIR/.zc-update-$name-$$"
    old="$INSTALL_DIR/.zc-old-$name-$$"
    rm -rf "$staged" "$old"
    cp -a "$entry" "$staged" || fail "cannot stage $name; update stopped, existing files kept where possible"
    if [ -e "$INSTALL_DIR/$name" ] || [ -L "$INSTALL_DIR/$name" ]; then
      mv "$INSTALL_DIR/$name" "$old" || fail "cannot move old $name aside"
    fi
    if ! mv "$staged" "$INSTALL_DIR/$name"; then
      [ -e "$old" ] && mv "$old" "$INSTALL_DIR/$name"
      fail "cannot install new $name; previous version restored"
    fi
    rm -rf "$old"
  done
  ok "tarball update complete (.env, data/, logs/, cache/, locks/ preserved)"
}

setup_args() {
  SETUP_ARGS=()
  [ "$SKIP_CADDY" = 1 ] && SETUP_ARGS+=(--skip-caddy)
  [ "$SKIP_START" = 1 ] && SETUP_ARGS+=(--no-start)
  if [ "$ASSUME_YES" = 1 ]; then
    SETUP_ARGS+=(--yes)
  elif [ ! -t 0 ]; then
    # curl | bash: stdin is the script pipe, prompts cannot be
    # answered. One-command installs are non-interactive by design.
    warn "stdin is not a terminal; running setup with --yes"
    SETUP_ARGS+=(--yes)
  fi
}

run_setup() {
  setup_args
  step "Running setup in $INSTALL_DIR"
  echo "bash scripts/setup.sh ${SETUP_ARGS[*]:-}"
  ( cd "$INSTALL_DIR" && bash scripts/setup.sh ${SETUP_ARGS[@]+"${SETUP_ARGS[@]}"} )
  local rc=$?
  if [ "$rc" -ne 0 ]; then
    fail "setup failed (exit $rc). Fix the reported problem, then re-run: cd \"$INSTALL_DIR\" && bash scripts/setup.sh"
  fi
}

env_port() {
  local value=""
  if [ -f "$INSTALL_DIR/.env" ]; then
    value="$(grep -E '^PORT=' "$INSTALL_DIR/.env" 2>/dev/null | tail -1 | cut -d= -f2- | tr -d '"\r ' || true)"
  fi
  case "$value" in ''|*[!0-9]*) echo 5050 ;; *) echo "$value" ;; esac
}

print_final() {
  local port
  port="$(env_port)"
  step "Done"
  [ -n "$UPDATE_WARNING" ] && warn "$UPDATE_WARNING"
  echo "  Install dir: $INSTALL_DIR"
  echo "  Home:        http://127.0.0.1:$port/"
  echo "  Chat:        http://127.0.0.1:$port/chat"
  echo "  Admin:       http://127.0.0.1:$port/admin (loopback only)"
  echo "  Next: log in on the home page and change the seeded default"
  echo "        password immediately (boot + admin panel warn until then)."
  echo "  Update: run the same install command again."
}

# ── main ────────────────────────────────────────────────────────────
step "ZombieCoder installer"
echo "install-dir=$INSTALL_DIR branch=$BRANCH repo=$REPO_URL"

if is_install_tree "$INSTALL_DIR"; then
  if [ -d "$INSTALL_DIR/.git" ] && [ "${ZC_NO_GIT:-0}" != "1" ] && [ "${ZC_NO_GIT:-0}" != "true" ] && have git; then
    MODE="update-git"
  else
    MODE="update-tarball"
  fi
elif [ -e "$INSTALL_DIR" ] && ! dir_is_empty "$INSTALL_DIR"; then
  MODE="blocked"
else
  MODE="fresh"
fi
echo "mode=$MODE"

if [ "$DRY_RUN" = 1 ]; then
  case "$MODE" in
    fresh)
      plan "clone $REPO_URL (branch $BRANCH) to a temp dir, validate, move into $INSTALL_DIR"
      plan "fallbacks: no git/clone failure -> tarball $TARBALL_URL via curl/wget"
      ;;
    update-git)
      plan "git pull --ff-only origin $BRANCH in $INSTALL_DIR (never reset --hard; failure keeps existing code)"
      ;;
    update-tarball)
      plan "download $TARBALL_URL, replace top-level entries in $INSTALL_DIR, preserving .env data/ logs/ cache/ locks/"
      ;;
    blocked)
      plan "$INSTALL_DIR exists and is not a ZombieCoder install; refusing to overwrite (use --dir, or --force to back it up and reinstall)"
      ;;
  esac
  plan "then: bash scripts/setup.sh in $INSTALL_DIR (skip-caddy=$SKIP_CADDY no-start=$SKIP_START yes=$ASSUME_YES)"
  if [ "$CHECK" = 1 ] && is_install_tree "$INSTALL_DIR"; then
    step "Read-only setup check"
    ( cd "$INSTALL_DIR" && bash scripts/setup.sh --check ) \
      || fail "setup --check failed"
    echo "INSTALL_CHECK_OK installer=ok"
  else
    echo "INSTALL_DRY_RUN_OK nothing was changed"
    [ "$CHECK" = 1 ] && echo "INSTALL_CHECK_OK installer=ok (plan only; not installed yet)"
  fi
  exit 0
fi

case "$MODE" in
  fresh) fresh_install ;;
  update-git) update_git ;;
  update-tarball) update_tarball ;;
  blocked)
    if [ "$FORCE" = 1 ]; then
      force_reinstall
    else
      fail "$INSTALL_DIR exists and is not a ZombieCoder install (no api.js + scripts/setup.sh). Choose another --dir, move it aside, or re-run with --force to back it up and reinstall."
    fi
    ;;
esac

is_install_tree "$INSTALL_DIR" || fail "install tree is incomplete at $INSTALL_DIR"
run_setup
print_final
echo "INSTALL_OK dir=$INSTALL_DIR"
