# PROJECT KNOWLEDGE BASE

**Generated:** 2026-11-30
**Commit:** 5b408c7
**Branch:** main

## OVERVIEW
Discord voice bridge for **OpenCode V2**. The bot joins a voice channel, transcribes every
speaker locally (Parakeet Ultra GGUF, Metal), injects wake-addressed turns into a bound OpenCode
session, and speaks **only** through `voice_speak`. Three processes: OpenCode plugin (Bun), Node
24 daemon (gateway, VAD, TTS), Rust ASR server (Metal). The wake word is the agent's name, set at
`/voice-start`/`voice_join` (Gilfoyle → "Gilfoyle" + ASR spellings like "Guilfoy"). The plugin
registers the `discord-voice-session` skill and, if the host has no skill with that name, an
OpenCode port of `team-mode`. Team mode (`teamMode`/`teamSize`, default ON/2) makes the voice
agent delegate medium/large work to subagents through a filesystem mailbox while the main
session stays available for speech.

## STRUCTURE
```
discord-opencode-plugin/
├── plugin/          OpenCode V2 plugin (TS) — commands, tools, skill, SSE -> session
├── daemon/          Node 24 sidecar — gateway, VAD, wake, TTS, local HTTP/SSE
├── asr-server/      Rust Metal ASR (transcribe-cpp, Parakeet Ultra)
├── bin/ + lib/      npm CLI (install/upgrade/status/doctor) + internals
├── data/avatars/    per-agent bot photos; generated initials fallback when absent
├── data/voices/     Chatterbox clone references (repo data, not plugin code)
├── web/             Next.js landing page, static export -> web/out
├── test/            node:test suites (transcript, vad, channel)
├── config.example.json   tracked mirror; real config outside the repo
├── sync.sh          installs plugin into ~/.config/opencode/plugins-v2/discord-voice
└── PLAN.md          design decisions, latencies, milestones, risks
```

Data flow: Discord voice → daemon (opus, ffmpeg 48k→16k, energy VAD) → asr-server → transcript
buffer → wake gate → SSE `turn`/`partial` → plugin → `ctx.session.prompt` → agent → `voice_speak`
→ daemon `/speak` → edge-tts → Discord. Only a wake-addressed turn is injected; every plugin
instance consumes the same broadcast, so `/claim` lets the first claimant inject and the rest
drop it. The buffer is bounded by time/entries/chars; important evicted lines move to `notes`.

## WHERE TO LOOK
| Task | Location |
|------|----------|
| Add/modify a slash command or agent tool | `plugin/src/index.ts` |
| TUI picker commands (`/voice-reset-agent`) | `tui.tsx`, `~/.config/opencode/cli.json` |
| Voice join, receive, VAD, playback, cross-guild owner lookup | `daemon/src/voice.mjs` |
| Rolling buffer, wake word, turn aggregation, compaction, notes | `daemon/src/transcript.mjs` |
| Dynamic wake word (agent name, variants, first-sound guard) | `daemon/src/transcript.mjs`, `daemon/src/http.mjs` (`/start`), `plugin/src/index.ts` (`start`) |
| Agent voice protocol | `plugin/skills/discord-voice-session/SKILL.md` |
| Team mode (ON/OFF, subagent protocol, mailbox) | `plugin/skills/team-mode/SKILL.md`, `daemon/src/http.mjs` (`/team`), `plugin/src/index.ts` (`teamProtocol`) |
| Per-agent guild identity (nickname + per-server avatar) | `daemon/src/identity.mjs`, `data/avatars/`, `daemon/src/http.mjs` (`/start`, `/agent`) |
| ASR client, partial/final decode (no external fallback) | `daemon/src/asr.mjs` |
| Photo/video display, timed delete (`discord_show`) | `daemon/src/show.mjs` |
| Native Discord Go Live, VLC + Accessibility (`discord_golive`) | `tools/native-share/`, `plugin/src/index.ts` (`goliveSummary`, `runCommand`) |
| Soundboard list/play (`discord_soundboard`) | `daemon/src/voice.mjs` (`soundboardList`, `soundboardPlay`), `daemon/src/http.mjs` (`/soundboard`) |
| TTS synthesis/streaming | `daemon/src/tts.mjs`, `daemon/scripts/edge_stream.py` |
| HTTP API + SSE, `/claim`, `?claim=1` | `daemon/src/http.mjs`, `plugin/src/index.ts` |
| Config defaults, tokens, Parakeet model resolution | `daemon/src/config.mjs` |
| Deploy the plugin to the live OpenCode install | `sync.sh` |
| Landing page, partner banner, build/deploy | `web/app/page.tsx`, `web/components/`, `web/AGENTS.md`, `vercel.json` |
| Why a choice was made (latencies, alternatives) | `PLAN.md` |

## CODE MAP
| Symbol / unit | Type | Location | Role |
|---|---|---|---|
| `default { id, setup(ctx) }` | plugin object | `plugin/src/index.ts` | 8 server commands + 12 tools + 2 skills |
| `Voice` | class | `daemon/src/voice.mjs` | gateway, join, per-user PCM, VAD, playback |
| `Transcript` | class | `daemon/src/transcript.mjs` | live/wake/off, wake match, turn batching, notes |
| `setWakeName` / `isWake` | methods | `daemon/src/transcript.mjs` | agent-name wake word, variants, first-sound guard |
| `Asr` | class | `daemon/src/asr.mjs` | spawns/health-checks asr-server; no external fallback |
| `HttpApi` | class | `daemon/src/http.mjs` | localhost API, token auth, SSE `/events`, `/claim` |
| `recoverOwner` / `claim` | functions | `plugin/src/index.ts` | owner recovery + cross-instance arbitration |

## CONVENTIONS
- **Pure ESM**: root and plugin `"type": "module"`; daemon files are `.mjs`.
- **Node 24 at runtime** (`/opt/homebrew/opt/node@24/bin/node`); `engines` says >=22.12, default is v20.
- Tests use built-in `node:test` + `node:assert/strict`; **no test dependencies**.
- Config is out-of-repo: `~/.config/opencode/discord-voice.json`, only `config.example.json` is
  tracked. `saveConfig` writes `0600`.
- Secrets: Discord token from `DISCORD_BOT_TOKEN` or `~/.config/mcp/mcp_servers.json`
  (`discord-server-mcp`). Never in repo. Runtime: `~/.opencode/discord-voice/runtime.json` (0600).
- HTTP errors are `{"ok":false,"error":"..."}`; success `ok:true`. Logs go to stderr.
- `plugin/` is a **source tree**; `sync.sh install` rsyncs it to
  `~/.config/opencode/plugins-v2/discord-voice/plugin` and rewrites `opencode.json`.
- `voice_join` with no channel follows W into his current voice room in **any mutual guild**;
  explicit channels are searched across guilds. Missing View/Connect/Speak names the guilds checked.
- **Wake word = agent name.** `start()` sends `agent` to `/start` → `Transcript.setWakeName()`.
  `wakeVariants()` (≤300), `skeleton()` + `firstSoundOk()` + Levenshtein; short names exact only.
- **One turn, one injection.** `/claim` (bounded IDs) lets the first plugin instance inject;
  SSE clients use `?claim=1`; with none, the daemon sends turns to the newest client only.
- The plugin registers `discord-voice-session` via `ctx.skill.transform`; `sync.sh` copies it.

## ANTI-PATTERNS (THIS PROJECT)
- **No second TTS path.** Never parse assistant text or auto-speak replies. `voice_speak` is
  the only speech path.
- **Never segment on Discord `speaking stop`** — it is unreliable under DAVE. Energy VAD
  hangover (`silenceMs`, 1200 ms default) only.
- **Partials never wake the agent.** Only a finished `turn` becomes a prompt.
- **Never commit the Discord token** or the real config/runtime JSON.
- **Never load Qwen3-ASR alongside Parakeet** — one model per ASR process.
- **No auto-join at OpenCode startup** (`autoJoin: false`); `/voice-start` is explicit.
- **Never hardcode a single guild for owner lookup.** W may be in any guild the bot shares with
  him; scan `client.guilds.cache` and check View/Connect/Speak before joining.
- **Never inject background chatter.** Only the wake-addressed turn reaches the agent; the rest
  is context for the next wake.
- **Never inject a turn with `wake: false`.** The daemon already gates on wake; the plugin's
  `seen` set is per instance and cannot dedupe across instances.
- **Never let every plugin instance inject.** Claim the turn in the daemon (`/claim`) before
  `injectTurn`; the SSE broadcast reaches every instance.
- **Never loosen the wake skeleton for short words.** `quel` (kl) is two edits from `klfl`;
  `firstSoundOk` and `minLength = wakeSkeleton.length - 1` are load-bearing.

## COMMANDS
```bash
/opt/homebrew/opt/node@24/bin/node --version   # runtime pin (default node is v20)
npm install
npm run build:asr        # cargo release build -> asr-server/target/release/asr-server
npm run daemon           # run daemon standalone
npm test                 # node --test test/*.test.mjs (21 tests)
./sync.sh install        # copy plugin + register in opencode.json
./sync.sh check          # verify installed copy, repo.json, config entry
./sync.sh restart-daemon # stop daemon so next voice command starts fresh
./scripts/restart-voice.sh                  # clean restart: kill every daemon+ASR, one daemon, wait ready
./scripts/restart-voice.sh --agent elia --join   # restart, apply agent identity, rejoin W's channel
./scripts/voice-status.mjs                  # readable wake/mode/voice/asr/team report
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
`next/font/google`. Root `vercel.json` sets `installCommand: cd web && npm install`,
`buildCommand: cd web && npm run build`, `outputDirectory: web/out`; the Vercel project is
`discord-opencode-plugin`. `.vercelignore` must be tracked for git-based deploys. Landing-page
details: `web/AGENTS.md`. The page carries a sponsored `elia.run` banner.

## NOTES
- `asr-server/target/`, `node_modules/`, `plugin/node_modules/` are generated — ignore them.
- The ASR binary is **not** shipped by `sync.sh`; build it in-repo on each machine.
- Daemon and ASR server bind localhost only; ASR `127.0.0.1` is hardcoded.
- Git history is a single commit; expect a large uncommitted working tree during development.
- Live voice playback is verified (streaming TTS produced audible MP3; W confirmed). Barge-in
  defaults to `true` (`daemon/src/config.mjs:62`); the live machine config sets `false` because
  it was killing TTS. Re-enable only with an echo guard.
- `npm test` covers transcript, VAD, channel resolution and the team-mode config/route
  (21 tests at last run).
- AGENTS.md hierarchy: root, `daemon/`, `plugin/`, `asr-server/`, `web/`; no CI (all manual).
