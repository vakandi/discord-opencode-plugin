# PROJECT KNOWLEDGE BASE

**Generated:** 2026-11-30
**Commit:** 50cbc6e
**Branch:** main

## OVERVIEW
Discord voice bridge for **OpenCode V2**. The bot joins a voice channel, transcribes every
speaker locally on the Mac GPU (Parakeet Ultra GGUF, Metal), injects completed human turns into
a bound OpenCode session, and speaks **only** through the `voice_speak` tool. Three processes:
OpenCode plugin (Bun), Node 24 daemon (Discord gateway, VAD, TTS), Rust ASR server (Metal).

## STRUCTURE
```
discord-opencode-plugin/
├── plugin/          OpenCode V2 plugin (TS) — tools, commands, daemon lifecycle, SSE -> session
├── daemon/          Node 24 sidecar — gateway, voice receive, VAD, wake, TTS, local HTTP/SSE
│   └── scripts/     edge_stream.py (edge-tts -> MP3 chunks on stdout)
├── asr-server/      Rust Metal ASR server (transcribe-cpp, Parakeet Ultra)
├── bin/cli.mjs      npm CLI — install / upgrade / status / uninstall / doctor
├── lib/             CLI internals (opencode.json edits, npm registry, paths)
├── web/             Next.js landing page, static export (`output: 'export'` -> web/out)
├── test/            node:test suites (transcript, vad) — import daemon modules directly
├── config.example.json   tracked mirror; real config lives outside the repo
├── sync.sh          installs plugin into ~/.config/opencode/plugins-v2/discord-voice
└── PLAN.md          design decisions, measured latencies, milestones, risks
```

Data flow: Discord voice → daemon (opus decode, ffmpeg 48k→16k mono, energy VAD) →
asr-server → transcript buffer → SSE `turn`/`partial` → plugin → `ctx.session.prompt` →
agent → `voice_speak` tool → daemon `/speak` → edge-tts → Discord.

## WHERE TO LOOK
| Task | Location |
|------|----------|
| Add/modify a slash command or agent tool | `plugin/src/index.ts` |
| Voice join, receive, segmentation, playback, barge-in | `daemon/src/voice.mjs` |
| Rolling buffer, wake word, turn aggregation, stop phrases | `daemon/src/transcript.mjs` |
| ASR client, partial/final decode, Handy fallback | `daemon/src/asr.mjs` |
| TTS synthesis/streaming | `daemon/src/tts.mjs`, `daemon/scripts/edge_stream.py` |
| HTTP API + SSE | `daemon/src/http.mjs` |
| Config defaults, tokens, Parakeet model resolution | `daemon/src/config.mjs` |
| ASR engine / HTTP contract | `asr-server/src/main.rs` |
| Deploy the plugin to the live OpenCode install | `sync.sh` |
| Why a choice was made (latencies, alternatives) | `PLAN.md` |

## CODE MAP
| Symbol / unit | Type | Location | Role |
|---|---|---|---|
| `default { id, setup(ctx) }` | plugin object | `plugin/src/index.ts` | registers 7 commands + 7 tools |
| `Voice` | class | `daemon/src/voice.mjs` | gateway, join, per-user PCM, VAD, playback |
| `Transcript` | class | `daemon/src/transcript.mjs` | live/wake/off, wake match, turn batching |
| `AsrClient` | class | `daemon/src/asr.mjs` | spawns/health-checks asr-server, Handy fallback |
| `createServer` | function | `daemon/src/http.mjs` | localhost API, token auth, SSE `/events` |
| `loadConfig` / `saveConfig` | functions | `daemon/src/config.mjs` | deep-merge defaults, 0600 writes |
| HTTP handler | fn | `asr-server/src/main.rs` | `/health`, `/transcribe`, `/shutdown` |

## CONVENTIONS
- **Pure ESM**: root and plugin `"type": "module"`; daemon files are `.mjs`.
- **Node 24 required at runtime** (README pins `/opt/homebrew/opt/node@24/bin/node`).
  `engines` says `>=22.12` but the default `node` on this Mac is v20 — run Node 24 explicitly.
- Tests use built-in `node:test` + `node:assert/strict`; **no test dependencies**.
- Config is out-of-repo: real file `~/.config/opencode/discord-voice.json`, only
  `config.example.json` is tracked. `saveConfig` writes mode `0600`.
- Secrets: Discord token from `DISCORD_BOT_TOKEN` or
  `~/.config/mcp/mcp_servers.json` → `mcpServers['discord-server-mcp'].env`. Never in repo.
- Runtime discovery: `~/.opencode/discord-voice/runtime.json` (port + daemon/ASR tokens, 0600).
- HTTP errors are `{"ok":false,"error":"..."}`; success `ok:true`. Logs go to stderr.
- `plugin/` in this repo is a **source tree**; `sync.sh install` rsyncs it to
  `~/.config/opencode/plugins-v2/discord-voice/plugin` and rewrites `opencode.json`.

## ANTI-PATTERNS (THIS PROJECT)
- **No second TTS path.** Never parse assistant text or auto-speak replies. `voice_speak` is
  the only speech path.
- **Never segment on Discord `speaking stop`** — it is unreliable under DAVE. Energy VAD with
  400 ms hangover only.
- **Partials never wake the agent.** Only a finished `turn` becomes a prompt.
- **Never commit the Discord token** or the real config/runtime JSON.
- **Never load Qwen3-ASR alongside Parakeet** — one model per ASR process.
- **No auto-join at OpenCode startup** (`autoJoin: false`); `/voice-start` is explicit.

## COMMANDS
```bash
/opt/homebrew/opt/node@24/bin/node --version   # runtime pin (default node is v20)
npm install
npm run build:asr        # cargo release build -> asr-server/target/release/asr-server
npm run daemon           # run daemon standalone
npm test                 # node --test test/*.test.mjs
./sync.sh install        # copy plugin + register in opencode.json
./sync.sh check          # verify installed copy, repo.json, config entry
./sync.sh restart-daemon # stop daemon so next voice command starts fresh
```

## NPM PACKAGE (`discord-opencode-live`)
The repo root **is** the published package: `bin/cli.mjs` is the entry, `files` in
`package.json` is an explicit allowlist (never `plugin/` or `daemon/` as a directory —
that pulls in nested `node_modules`). `postinstall` only self-registers when
`npm_config_global=true`, so a dev `npm install` is a no-op.

```bash
npx discord-opencode-live            # install: global npm install + register + seed config
npx discord-opencode-live upgrade    # read latest from npm, reinstall, re-register
npx discord-opencode-live status     # version, registration, config, ASR, daemon
npx discord-opencode-live doctor     # ffmpeg, cargo, cmake, python3, edge-tts
npm pack && npm publish --access public
```

## WEB
```bash
cd web && PATH="/opt/homebrew/opt/node@24/bin:$PATH" npm run build   # -> web/out
```
Static export only: no API routes, no middleware, no `next/image` optimisation, no
`next/font/google`. Vercel builds from `web/` with output `out`.

## NOTES
- `asr-server/target/`, `node_modules/`, `plugin/node_modules/` are generated — ignore them.
- The ASR binary is **not** shipped by `sync.sh`; build it in-repo on each machine.
- Daemon and ASR server bind localhost only; ASR `127.0.0.1` is hardcoded.
- Git history is a single commit; expect a large uncommitted working tree during development.
- Live end-to-end voice test (join → turn → `voice_speak` → barge-in) is still unproven;
  unit/integration coverage stops at VAD + transcript.
