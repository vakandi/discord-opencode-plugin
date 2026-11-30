#!/usr/bin/env bash
set -euo pipefail
IFS=$'\n\t'

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEST="${DISCORD_VOICE_PLUGIN_DIR:-$HOME/.config/opencode/plugins-v2/discord-voice}"
CONFIG="${OPENCODE_CONFIG:-$HOME/.config/opencode/opencode.json}"
SRC_PLUGIN="$REPO/plugin"
DST_PLUGIN="$DEST/plugin"
MODE="${1:-install}"

log() { printf '[sync] %s\n' "$*" >&2; }
die() { printf '[sync] ERROR: %s\n' "$*" >&2; exit 1; }

usage() {
  cat >&2 <<EOF
Usage: ./sync.sh [install|check|restart-daemon]

  install         copy plugin/ to $DST_PLUGIN and point opencode.json at it (default)
  check           verify the installed copy, repo.json and opencode.json entry
  restart-daemon  stop the running daemon so the next voice command starts it fresh
EOF
}

[[ -f "$SRC_PLUGIN/index.js" ]] || die "missing $SRC_PLUGIN/index.js"
[[ -f "$SRC_PLUGIN/src/index.ts" ]] || die "missing $SRC_PLUGIN/src/index.ts"

install_plugin() {
  command -v rsync >/dev/null 2>&1 || die "rsync is required"
  mkdir -p "$DST_PLUGIN"
  log "copying $SRC_PLUGIN -> $DST_PLUGIN"
  rsync -a --delete \
    --exclude 'node_modules/' \
    --exclude '*.log' \
    --exclude 'repo.json' \
    "$SRC_PLUGIN/" "$DST_PLUGIN/"
  python3 - "$REPO" "$DST_PLUGIN/repo.json" <<'PY'
import json, sys
repo, out = sys.argv[1], sys.argv[2]
with open(out, "w") as fh:
    json.dump({"repoRoot": repo}, fh)
    fh.write("\n")
PY
  log "wrote $DST_PLUGIN/repo.json"
}

update_config() {
  python3 - "$CONFIG" "$SRC_PLUGIN" "$DST_PLUGIN" <<'PY'
import json, os, sys
config_path, src_plugin, dst_plugin = sys.argv[1], sys.argv[2], sys.argv[3]
src_url = "file://" + os.path.abspath(src_plugin)
dst_url = "file://" + os.path.abspath(dst_plugin)
if not os.path.exists(config_path):
    print(f"[sync] ERROR: config not found: {config_path}", file=sys.stderr)
    raise SystemExit(1)
with open(config_path) as fh:
    raw = fh.read()
if dst_url in raw:
    print(f"[sync] config already points at {dst_url}")
    raise SystemExit(0)
if src_url in raw:
    with open(config_path, "w") as fh:
        fh.write(raw.replace(src_url, dst_url))
    print(f"[sync] config updated: {src_url} -> {dst_url}")
    raise SystemExit(0)
data = json.loads(raw)
plugins = data.setdefault("plugins", [])
if dst_url not in plugins:
    plugins.append(dst_url)
with open(config_path, "w") as fh:
    json.dump(data, fh, indent=2)
    fh.write("\n")
print(f"[sync] config appended: {dst_url}")
PY
}

check_install() {
  [[ -f "$DST_PLUGIN/index.js" ]] || die "installed index.js missing"
  [[ -f "$DST_PLUGIN/src/index.ts" ]] || die "installed src/index.ts missing"
  [[ -f "$DST_PLUGIN/repo.json" ]] || die "installed repo.json missing"
  python3 - "$DST_PLUGIN/repo.json" "$REPO" <<'PY'
import json, sys
meta = json.load(open(sys.argv[1]))
repo = sys.argv[2]
if meta.get("repoRoot") != repo:
    raise SystemExit(f"repo.json points at {meta.get('repoRoot')!r}, expected {repo!r}")
print(f"[sync] repo.json -> {repo}")
PY
  python3 - "$CONFIG" "$DST_PLUGIN" <<'PY'
import os, sys
config_path, dst_plugin = sys.argv[1], sys.argv[2]
url = "file://" + os.path.abspath(dst_plugin)
raw = open(config_path).read()
if url not in raw:
    raise SystemExit(f"config does not reference {url}")
print(f"[sync] config -> {url}")
PY
  if command -v bun >/dev/null 2>&1; then
    local out
    out="$(mktemp -d)"
    bun build "$DST_PLUGIN/src/index.ts" --target=bun --outdir="$out" >/dev/null
    rm -rf "$out"
    log "installed plugin transpiles with bun"
  fi
}

restart_daemon() {
  local runtime="$HOME/.opencode/discord-voice/runtime.json"
  [[ -f "$runtime" ]] || { log "no daemon runtime file"; return 0; }
  local pid
  pid="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["pid"])' "$runtime")"
  if kill -0 "$pid" 2>/dev/null; then
    kill -TERM "$pid"
    log "stopped daemon pid $pid; next voice command starts it"
  else
    log "daemon pid $pid is not running"
  fi
}

case "$MODE" in
  install)
    install_plugin
    update_config
    check_install
    log "done. Edit the repo freely; run ./sync.sh when you want the live plugin updated."
    ;;
  check)
    check_install
    ;;
  restart-daemon)
    restart_daemon
    ;;
  -h|--help|help)
    usage
    ;;
  *)
    usage
    die "unknown mode: $MODE"
    ;;
esac
