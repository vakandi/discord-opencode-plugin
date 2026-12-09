#!/usr/bin/env bash
# Clean restart of the Discord voice daemon.
#
# Why this exists: the plugin spawns a daemon on demand, so after a crash or a
# code change several daemons can race for 127.0.0.1:8789 (EADDRINUSE), one of
# them holds the HTTP port while another holds the voice gateway, and the
# receive pipeline ends up half-dead (speech starts, no utterance ever closes).
# Deleting runtime.json alone makes it worse: the plugin cannot find the token
# and keeps spawning new daemons.
#
# This script kills every daemon and ASR server, waits for the port, removes
# the stale runtime file, starts exactly one daemon, and waits until it answers
# /status with a token. It never touches config, logs or model files.
#
# Usage:
#   ./scripts/restart-voice.sh                  # restart, no voice join
#   ./scripts/restart-voice.sh --agent gilfoyle # restart and set the agent
#   ./scripts/restart-voice.sh --join           # restart and join voice (live)
#   ./scripts/restart-voice.sh --agent elia --join
#   ./scripts/restart-voice.sh --owner ses_...  # bind the OpenCode session
#                                               # (else read from /status, and
#                                               # without it turns are dropped)
set -euo pipefail
IFS=$'\n\t'

PORT="${DISCORD_VOICE_PORT:-8789}"
export DISCORD_VOICE_PORT="$PORT"
STATE_DIR="${HOME}/.opencode/discord-voice"
RUNTIME="${STATE_DIR}/runtime.json"
LOG="${STATE_DIR}/daemon.log"
DOH="${STATE_DIR}/doh-dns.cjs"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
STARTUP_TIMEOUT="${DISCORD_VOICE_STARTUP_TIMEOUT:-40}"

AGENT=""
JOIN=0
OWNER="${DISCORD_VOICE_OWNER:-}"
while [[ $# -gt 0 ]]; do
  case "$1" in
    --agent) AGENT="${2:-}"; shift 2 ;;
    --owner) OWNER="${2:-}"; shift 2 ;;
    --join) JOIN=1; shift ;;
    -h|--help) sed -n '2,20p' "${BASH_SOURCE[0]}"; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 1 ;;
  esac
done

log()  { printf '[restart] %s\n' "$*" >&2; }
die()  { printf '[restart] ERROR %s\n' "$*" >&2; exit 1; }

# Node 24 is the runtime pin: the daemon uses APIs missing from the default v20.
NODE=""
for candidate in /opt/homebrew/opt/node@24/bin/node "$(command -v node || true)"; do
  if [[ -n "$candidate" && -x "$candidate" ]]; then
    major="$("$candidate" -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
    if [[ "$major" -ge 22 ]]; then NODE="$candidate"; break; fi
  fi
done
[[ -n "$NODE" ]] || die "node >= 22 not found (expected /opt/homebrew/opt/node@24/bin/node)"
log "node: $NODE ($("$NODE" --version))"

# `|| true` matters: with pipefail, an empty `lsof` result would otherwise make
# the assignment fail and `set -e` would abort the restart halfway.
port_owner() { lsof -nP -iTCP:"$PORT" -sTCP:LISTEN -t 2>/dev/null | head -1 || true; }

# 0. Remember which OpenCode session owns the wake word.
#
# /start binds `owner` from the sessionID the plugin sends. A daemon started by
# hand therefore has owner=null, and the plugin drops every turn it receives
# (observed 2026-12-09: utterances transcribed, wake=true, nothing ever spoken).
# The owner survives only in the running daemon's /status, so read it before the
# kill and feed it back into /start. --owner or DISCORD_VOICE_OWNER wins.
if [[ -z "$OWNER" && -s "$RUNTIME" ]]; then
  prev_token="$("$NODE" -e 'const d=require(process.argv[1]);process.stdout.write(String(d.token||""))' "$RUNTIME" 2>/dev/null || true)"
  if [[ -n "$prev_token" ]]; then
    OWNER="$(curl -fsS -m 2 -H "x-token: $prev_token" "http://127.0.0.1:${PORT}/status" 2>/dev/null \
      | "$NODE" -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(String(JSON.parse(s).owner||""))}catch{}})' || true)"
  fi
fi
if [[ -n "$OWNER" ]]; then
  log "owner carried over: $OWNER"
else
  log "WARNING: no session owner — turns will be transcribed but not injected."
  log "         bind it with: /voice-join from the OpenCode session, or --owner ses_..."
fi

# 1. Stop every daemon and ASR server.
#
# "Kill once, then check" is not enough: every OpenCode plugin instance spawns a
# daemon on demand, so another session can win the port in the middle of this
# step (observed 2026-12-09: four survivors and a non-zero exit while the bot
# was simply offline). The loop kills, waits, and kills the pid that holds the
# port, until the port is free. Only a port that stays taken is fatal.
stopped=0
for round in $(seq 1 6); do
  pkill -9 -f "daemon/src/index.mjs" 2>/dev/null || true
  pkill -9 -f "asr-server" 2>/dev/null || true
  sleep 1
  owner="$(port_owner)"
  if [[ -z "$owner" ]]; then
    stopped=1
    break
  fi
  log "round $round: port $PORT still held by pid $owner, killing it"
  kill -9 "$owner" 2>/dev/null || true
  sleep 1
done
owner="$(port_owner)"
[[ -z "$owner" ]] || die "port $PORT still held by pid $owner after 6 rounds"

# Leftover pids that do not hold the port are harmless: a --no-join daemon exits
# on EADDRINUSE. Report them instead of failing the restart.
remaining="$(pgrep -f 'daemon/src/index.mjs' | wc -l | tr -d ' ' || true)"
remaining="${remaining:-0}"
[[ "$remaining" = "0" ]] || log "note: $remaining daemon process(es) still exiting (port is free)"
log "all daemons and ASR servers stopped, port $PORT free"

# 2. Drop the stale runtime file. Written again by the daemon we start below.
rm -f "$RUNTIME"

# 3. Start exactly one daemon. --no-join: the caller decides when to join.
preload=()
[[ -f "$DOH" ]] && preload=(--require "$DOH")
mkdir -p "$STATE_DIR"
# bash 3.2 (macOS default) fails on an empty array under `set -u`.
( cd "$ROOT" && nohup "$NODE" ${preload[@]+"${preload[@]}"} daemon/src/index.mjs --no-join >>"$LOG" 2>&1 & )
log "daemon starting (no-join), log: $LOG"

# 4. Wait for runtime.json (written only once the HTTP port is ours).
for _ in $(seq 1 $((STARTUP_TIMEOUT * 4))); do
  [[ -s "$RUNTIME" ]] && break
  sleep 0.25
done
[[ -s "$RUNTIME" ]] || die "runtime.json never appeared; check $LOG"

TOKEN="$("$NODE" -e 'const d=require(process.argv[1]);process.stdout.write(String(d.token||""))' "$RUNTIME")"
[[ -n "$TOKEN" ]] || die "runtime.json has no token"

# 5. Wait for /status to answer with that token.
status=""
for _ in $(seq 1 $((STARTUP_TIMEOUT * 4))); do
  status="$(curl -fsS -m 2 -H "x-token: $TOKEN" "http://127.0.0.1:${PORT}/status" 2>/dev/null || true)"
  [[ -n "$status" ]] && break
  sleep 0.25
done
[[ -n "$status" ]] || die "daemon HTTP did not answer on port $PORT; check $LOG"

# 6. Wait for the ASR server, otherwise voice joins silently deaf.
asr_mode=""
for _ in $(seq 1 $((STARTUP_TIMEOUT * 4))); do
  asr_mode="$("$NODE" "$ROOT/scripts/voice-status.mjs" --field asr 2>/dev/null || true)"
  [[ "$asr_mode" = "server" ]] && break
  sleep 0.5
done
if [[ "$asr_mode" != "server" ]]; then
  log "WARNING: ASR mode is '${asr_mode:-none}' — transcription may be disabled until it responds"
fi

# 7. Optional agent identity + wake word (also applies the guild avatar/nick).
if [[ -n "$AGENT" ]]; then
  agent_reply="$(curl -fsS -m 30 -X POST "http://127.0.0.1:${PORT}/agent" \
    -H "x-token: $TOKEN" -H 'content-type: application/json' \
    -d "{\"agent\":\"${AGENT}\"}" 2>/dev/null || true)"
  if [[ -z "$agent_reply" ]]; then
    log "WARNING: /agent $AGENT did not answer"
  else
    log "agent: $(printf '%s' "$agent_reply" | "$NODE" "$ROOT/scripts/voice-status.mjs" --field agent 2>/dev/null || echo unparseable)"
  fi
fi

# 8. Optional join, in live mode, in the channel where W currently sits.
if [[ "$JOIN" = "1" ]]; then
  body="{\"mode\":\"live\""
  [[ -n "$AGENT" ]] && body="${body},\"agent\":\"${AGENT}\""
  [[ -n "$OWNER" ]] && body="${body},\"sessionID\":\"${OWNER}\""
  body="${body}}"
  join_reply="$(curl -fsS -m 60 -X POST "http://127.0.0.1:${PORT}/start" \
    -H "x-token: $TOKEN" -H 'content-type: application/json' -d "$body" 2>/dev/null || true)"
  [[ -n "$join_reply" ]] || die "join failed: /start did not answer"
  log "joined: $(printf '%s' "$join_reply" | "$NODE" "$ROOT/scripts/voice-status.mjs" --field join 2>/dev/null || echo unparseable)"
fi

# 9. Final report — the helper refetches /status, so it shows the state after
# the agent and join calls, not the one from before them.
"$NODE" "$ROOT/scripts/voice-status.mjs"
