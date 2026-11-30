# DAEMON — Node 24 voice sidecar

**Purpose:** detached Node 24 process owning the Discord gateway, voice receive, local VAD,
wake/turn logic, TTS playback, and a localhost HTTP+SSE API for the plugin. One class per file,
pure ESM (`.mjs`), no TypeScript.

## MODULES
| File | Unit | Role |
|---|---|---|
| `src/index.mjs` | `main()` | entrypoint, singleton guard, runtime token, signal handling |
| `src/voice.mjs` | `Voice` | join, per-user receive, VAD, partial/final, playback, barge-in |
| `src/transcript.mjs` | `Transcript extends EventEmitter` | live/wake/off, wake match, turn batching, buffer |
| `src/asr.mjs` | `Asr` | spawn/health-check asr-server, `/transcribe`, Handy fallback |
| `src/tts.mjs` | `Tts` | edge-tts streaming + file synth, voice/tone resolution |
| `src/http.mjs` | `HttpApi` | routes, token auth, SSE `/events` |
| `src/config.mjs` | — | defaults, deep-merge, tokens, runtime.json, Parakeet model lookup |
| `scripts/edge_stream.py` | — | edge-tts MP3 chunks on stdout (text via stdin) |

## HTTP API (`127.0.0.1` only)
- Public: `GET /health` (pid/uptime/asr state — singleton probe).
- Token-gated (`x-token` or `Authorization: Bearer`, timing-safe): `GET /status`,
  `GET /transcript`, `GET /events` (SSE), `POST /start`, `/stop`, `/listen`, `/mode`,
  `/language`, `/speak`. 1 MB body cap. Errors `{"ok":false,"error"}`.
- `/start` sets `owner = sessionID` and mode `live|wake`; `/mode off` leaves voice.
- `/language` persists to the user config via `saveConfig`.

## VOICE PIPELINE
- One independent stream per Discord user (no diarization): `subscribe(userId, {end: Manual})`
  → `prism.opus.Decoder(48k stereo)` → **one ffmpeg per user** → 16k mono s16le, re-framed to
  `FRAME_BYTES=640` (20 ms); `MIN_BYTES_PER_MS=32`.
- Energy VAD: `max(180, noiseFloor*2.5)`, adaptive floor EMA, 60 ms onset, 200 ms preroll,
  `silenceMs` hangover, `maxUtteranceSeconds` cap. **Discord `speaking stop` is a no-op**
  (voice.mjs:404) — never re-introduce it as a segmenter.
- Partials: every `partialEveryMs`, decode only the last `partialWindowMs` tail; skipped during
  silence and while `partialBusy`. Stale results dropped via `generation`.
- Finals: whole utterance → `asr.transcribe` → `transcript.push`; serialized by `pipeline.chain`.
- Barge-in: any human `speaking start` kills TTS+ffmpeg and stops the player.

## ASR CLIENT
- Synchronous `POST {asr.url}/transcribe?language=` with raw s16le 16 kHz, `X-Token`.
- `ensure()` spawns `asr-server/target/release/asr-server` and polls health 45 s; failure
  degrades to Handy CLI (`/Applications/Handy.app/...`, reloads model per call, ~0.6 s).
  `Asr.mode` is `server` or `handy`; Handy ignores non-`fr` language (warn once).

## TTS
- Streaming path: `python3 daemon/scripts/edge_stream.py` (text via **stdin**) → mp3 on stdout
  → `ffmpeg -f mp3 -i pipe:0 -f s16le -ar 48000 -ac 2 pipe:1` → raw Opus player.
- File fallback: `python3 -m edge_tts --write-media`, ffprobe duration, then play.
- `resolveVoice`: full name containing `-` passes through; language code → `LANGUAGE_VOICES`;
  `elia`/unknown → current language. Tones map to rate/pitch (`TONES`).

## CONFIG
- Real config: `~/.config/opencode/discord-voice.json` (deep-merged over `DEFAULTS`;
  **arrays replaced, not merged**). `saveConfig` writes the full merged object mode `0600`.
- Runtime: `~/.opencode/discord-voice/runtime.json` (dir 0700, file 0600) with
  `{pid, port, token, asrToken, modelPath, startedAt, version}`; deleted on shutdown.
  Ports: `DISCORD_VOICE_PORT` 8789, `DISCORD_VOICE_ASR_PORT` 8790.
- Discord token: `DISCORD_BOT_TOKEN` → `~/.config/mcp/mcp_servers.json`
  (`mcpServers|servers['discord-server-mcp'].env`); throws if missing.
- Model: explicit `asr.model`, else newest GGUF in the Handy HF cache, Q8_0 first.

## CONVENTIONS
- Errors are logged and swallowed (`catch {} // gone`); the daemon must not crash on a
  transient failure. Logs to **stderr** (`log.mjs`), optionally appended to `DISCORD_VOICE_LOG`.
- Localhost-only bind + timing-safe token compare + 0600 runtime are load-bearing.

## KNOWN DEFECTS / TRAPS
- `finalize` zeroes `silenceRun` before the tail-trim check → tail-trim is dead code (414 vs 417).
- On connection loss (voice.mjs:148) `pipelines` is not drained: ffmpeg/streams leak.
- `allowUsers` exists in config and is **never enforced**.
- `prism-media` is imported but undeclared (transitive dep); `@snazzah/davey` is declared
  ^0.2.0 while voice nests 0.1.12.
- Streaming `speak()` returns `{bytes:0, duration:null}`; don't trust those fields.
- `streamAvailable()` only checks the script file, not `edge_tts` importability.

## RUN
```bash
/opt/homebrew/opt/node@24/bin/node daemon/src/index.mjs          # foreground
/opt/homebrew/opt/node@24/bin/node daemon/src/index.mjs --no-join # no autoJoin
```
