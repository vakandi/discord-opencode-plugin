# DAEMON — Node 24 voice sidecar

**Purpose:** detached Node 24 process owning the Discord gateway, voice receive, local VAD,
wake/turn logic, TTS playback, and a localhost HTTP+SSE API for the plugin. One class per file,
pure ESM (`.mjs`), no TypeScript.

## MODULES
| File | Unit | Role |
|---|---|---|
| `src/index.mjs` | `main()` | entrypoint, singleton guard, runtime token, signal handling |
| `src/voice.mjs` | `Voice` | join, multi-guild target resolution, permissions, receive, VAD, playback |
| `src/identity.mjs` | — | per-guild bot nickname/avatar by agent, generated initials PNG fallback |
| `src/transcript.mjs` | `Transcript extends EventEmitter` | live/wake/off, wake match, turn batching, bounded buffer + notes |
| `src/asr.mjs` | `Asr` | spawn/health-check asr-server, `/transcribe` (no external fallback) |
| `src/show.mjs` | `Show` | post a photo/video in a text channel, delete it after N seconds |
| `src/tts.mjs` | `Tts` | edge-tts streaming + file synth, clone voices, voice/tone resolution |
| `src/http.mjs` | `HttpApi` | routes, token auth, SSE `/events` |
| `src/config.mjs` | — | defaults, deep-merge, tokens, runtime.json, Parakeet model lookup |
| `scripts/edge_stream.py` | — | edge-tts MP3 chunks on stdout (text via stdin) |
| `scripts/clone_server.py` | — | Chatterbox zero-shot clone server (warm model, WAV out) |
| `scripts/setup-clones.sh` | — | creates the `~/.opencode/chatterbox` venv + token, idempotent |

## HTTP API (`127.0.0.1` only)
- Public: `GET /health` (pid/uptime/asr state — singleton probe).
- Token-gated (`x-token` or `Authorization: Bearer`, timing-safe): `GET /status`,
  `GET /transcript`, `GET /voices`, `GET /events` (SSE; `?claim=1` marks a claim-capable subscriber),
  `POST /start`, `/voice`, `/claim`, `/stop`, `/listen`, `/mode`, `/language`, `/team`, `/agent`, `/speak`, `/show`,
  `GET /soundboard`, `POST /soundboard`. 1 MB body cap. Errors `{"ok":false,"error"}`.
- `GET /voices` returns the curated catalog (`id`, `name`, `gender`, `language`) and the current
  session voice; `POST /voice {voice}` canonicalizes an id or name and pins it to
  `transcript.voice`. `/start` and `/stop` clear it, so every session chooses again.
- Soundboard: `GET /soundboard` returns `{sounds,premiumTier,maxSounds}`; `POST /soundboard
  {sound}` plays in the connected channel. Slots are 8/24/36/48 by boost tier. There is no
  create/delete/clear route: sounds are managed by a human-run script, never by the agent.
- `/start` sets `owner = sessionID`, mode `live|wake`, and (if `agent` is present)
  `transcript.setWakeNames([agent, ...cfg.wakeAliases])`; `/mode off` leaves voice. It reloads
  `teamMode`/`teamSize`/`wakeAliases` from the config and returns `team: {enabled,size}`.
- `/status` returns the same `team` object. `/team` accepts `{enabled?: boolean, size?: number}`,
  floors `size` at 2, caps it at 12, persists via `saveConfig`, and updates the live cfg.
- `/agent` accepts `{agent}` and rewrites the live wake names to `[agent, ...wakeAliases]`
  without leaving or joining voice. It reloads `wakeAliases` from the config first. Used by
  `/voice-reset-agent` when W switches OpenCode agents mid-session.
- `/start` and `/agent` also call `voice.applyIdentity(agent)`: Discord "Modify Current Member"
  (`guild.members.editMe`) sets the bot's **per-guild** nickname and avatar. Photos come from
  `data/avatars/<agent>.{png,jpg,jpeg,gif}`; without one, `identity.mjs` renders a colored
  128×128 initials PNG (`gilfoyle` → GIL, `refund-ops` → RO, `job-hunter-ch-lu` → JHC). The
  response carries `identity`; permission/rate-limit failures are reported, never fatal.
  Avatar state is persisted per guild in `~/.opencode/discord-voice/identity-cache.json`
  (`avatars[agent] = apiHash`), so a restart or a switch back to an agent whose avatar is
  already live uploads nothing. An `AVATAR_RATE_LIMIT` answer parks the guild in
  `cooldownUntil` (Discord `retry_after`, else 10 min, always clamped to 15 min — an
  absolute epoch value once parked a guild until 2083) and later calls return
  `identity.avatarDeferred.retryAfterMs` instead of re-hitting the limit. A deferred avatar
  schedules one retry timer per guild for the end of the cooldown, skipped if the selected
  agent changed in the meantime, so the photo lands without another `/start`.
- `/language` persists to the user config via `saveConfig`.
- `/speak` turn-taking: when any speaker is in the VAD tracker (`voice.humanSpeaking()` or,
  below its threshold, `voice.currentSpeaker()`), the route does not fail — `voice.waitForGap()`
  holds the call until **nobody** is in the tracker for `speakGapMs`, then speaks in that gap
  (`ok:true`, `waitedMs`). Waiting on any entry, not only one past `humanSpeakingMs`, prevents
  the bot from starting inside the silence hangover of a real utterance. The wait is bounded by
  `speakWaitMs` (15 s default, per-call `body.waitMs`, 0 = immediate block, cap 60 s) and aborted
  with the HTTP client (`res close` → AbortController). Only the deadline returns HTTP 200
  `{ok:false, blocked:"human-speaking", speaker, durationMs, waitedMs, heardMs:0}`.
- `/start` with no `channel` passes `undefined` on purpose: `Voice.resolveTarget` follows W into
  his current voice room in any mutual guild, then falls back to the configured/occupied channel.
  An explicit channel is searched across all mutual guilds (configured guild first).

## WAKE WORD
- `/start` passes `body.agent` to `Transcript.setWakeName()`; the wake word is the agent's
  name (`gilfoyle`, `elia`, `setbon`...), not a fixed "Elia".
- `wakeVariants(name)` builds the ASR spellings (cap 300; early break at 240);
  `setWakeName` builds the exact regex. `skeleton()` reduces words to consonants
  (`gilfoyle` → `klfl`).
- `isWake` first tries the exact regex. **Short names** (skeleton <3, e.g. `elia`, `setbon`)
  then take a near-exact word match — same first sound (`FIRST_SOUND` maps `e`→`eh`, so
  "Hélia" passes), length ±1, one Levenshtein edit, and the same final letter (keeps "Elie"
  out). This is the only path for names too thin for the skeleton. For skeletons ≥3 chars
  `isWake` slides 1–3-word windows:
  `firstSoundOk(window[0], wakeFirstLetter)` rejects the wrong initial sound, `minLength =
  wakeSkeleton.length - 1` rejects short words, and Levenshtein ≤ 1 (≤ 2 for skeletons ≥8)
  catches the rest. Short names (skeleton <3) use exact variants only.
- A wake in a partial opens a 5 s window; a final inside it is a wake turn. `engaged` closes
  after the wake turn flushes.

## TARGET RESOLUTION
- `Voice.resolveTarget(spec)`: explicit id/name across mutual guilds → W's voice state in any
  mutual guild → configured channel → any occupied channel. Errors name the guilds checked.
- `Voice.assertCanJoin(guild, channel)`: View Channel + Connect + Speak, plus `userLimit`.
- `Voice.start()` resolves and checks permissions **before** leaving an existing connection, then
  joins the target guild and destroys the connection on failure. `login()` falls back to the
  first guild when the configured `guildId` is no longer available.

## VOICE PIPELINE
- One independent stream per Discord user (no diarization): `subscribe(userId, {end: Manual})`
  → `prism.opus.Decoder(48k stereo)` → **one ffmpeg per user** → 16k mono s16le, re-framed to
  `FRAME_BYTES=640` (20 ms); `MIN_BYTES_PER_MS=32`.
- Energy VAD: `max(180, noiseFloor*2.5)`, adaptive floor EMA, 60 ms onset, 200 ms preroll,
  `silenceMs` hangover (1200 ms default — a natural mid-sentence pause does not finalize the
  utterance), `maxUtteranceSeconds` cap. **Discord `speaking stop` is a no-op**
  (onSpeakStart, voice.mjs) — never re-introduce it as a segmenter.
- Partials: every `partialEveryMs`, decode only the last `partialWindowMs` tail; skipped during
  silence and while `partialBusy`. Stale results dropped via `generation`.
- Finals: whole utterance → `asr.transcribe` → `transcript.push`; serialized by `pipeline.chain`.
- Barge-in: a human takes the floor only after `bargeInMs` (1000 ms) of **actually voiced**
  speech since the playback started (`maybeInterrupt`), counted on VAD-voiced frames and reset
  at every playback start — never wall-clock time since utterance onset. A cough, a laugh or a
  200 ms "yep" never cuts; an old tracker entry (pauses + `silenceMs` hangover) cannot fake the
  duration. The bot's TTS+ffmpeg is killed and the player stopped on the crossing. Discord's
  `speaking start` alone does not cut. `voice_speak` called while any human is in the tracker
  waits for a `speakGapMs` hole instead of failing at once.

## ASR CLIENT
- Synchronous `POST {asr.url}/transcribe?language=` with raw s16le 16 kHz, `X-Token`.
- `ensure()` spawns `asr-server/target/release/asr-server` and polls health 45 s. There is **no
  external ASR fallback**: if the binary or model is missing, `Asr.mode` is `none`, transcription
  returns empty text, and the error names the fix (`npm run build:asr`). Never launch the Handy
  GUI app as a transcribe backend — doing so opened the app on every utterance.

## TTS
- Streaming path: `python3 daemon/scripts/edge_stream.py` (text via **stdin**) → mp3 on stdout
  → `ffmpeg -f mp3 -i pipe:0 -f s16le -ar 48000 -ac 2 pipe:1` → raw Opus player.
- File fallback: `python3 -m edge_tts --write-media`, ffprobe duration, then play.
- Clone voices: a `VOICE_CATALOG` entry with `engine: 'chatterbox'` is routed to
  `daemon/scripts/clone_server.py` (127.0.0.1:8791, `X-Token` from
  `~/.opencode/chatterbox/token`, shared 0600 file). The server is spawned once on first use
  and keeps the Chatterbox model warm; `POST /voice` on a clone entry fires a background
  `warmClone()` so the first sentence does not pay the model load. Clones are **not
  streamable** — `Voice.speak` sends them to `speakFile()`. Reference wavs live in
  `data/voices/`; the venv comes from `daemon/scripts/setup-clones.sh`. English uses
  `ChatterboxTTS`, any non-English session language uses `ChatterboxMultilingualTTS`
  (separate download on first use). Overrides live in the `ttsClone` config block.
  The venv must keep `setuptools<81`: `perth` (Chatterbox's watermarker) imports
  `pkg_resources`, and `ChatterboxTTS.__init__` dies with
  `TypeError: 'NoneType' object is not callable` when it is absent.
- `resolveVoice`: full name containing `-` passes through; language code → `LANGUAGE_VOICES`;
  `elia`/unknown → current language. Tones map to rate/pitch (`TONES`) and do not apply to
  clones.

## CONFIG
- Real config: `~/.config/opencode/discord-voice.json` (deep-merged over `DEFAULTS`;
  **arrays replaced, not merged**). `saveConfig` writes the full merged object mode `0600`.
  `teamMode` defaults to `true`, `teamSize` to `2` (minimum 2, cap 12). Turn-taking:
  `bargeInMs` 1000 (voiced speech since playback start that cuts the bot), `humanSpeakingMs`
  2000 (status floor; the wait triggers on any tracker entry), `speakWaitMs` 15000
  (voice_speak holds the call this long for a gap), `speakGapMs` 500 (tracker-empty time
  required before speaking). Segmentation: `silenceMs` 1200 (end-of-utterance VAD hangover)
  and `turnGapMs` 400 (turn aggregation).
- Runtime: `~/.opencode/discord-voice/runtime.json` (dir 0700, file 0600) with
  `{pid, port, token, asrToken, modelPath, startedAt, version}`; deleted on shutdown.
  Ports: `DISCORD_VOICE_PORT` 8789, `DISCORD_VOICE_ASR_PORT` 8790.
- Discord token: `DISCORD_BOT_TOKEN` → `~/.config/mcp/mcp_servers.json`
  (`mcpServers|servers['discord-server-mcp'].env`); throws if missing.
- Model: explicit `asr.model`, else newest GGUF in the Handy HF cache, Q8_0 first.
- Owner lookup: `ownerId` in the config or `DISCORD_VOICE_OWNER_ID` (the plugin always passes W's
  ID). Long-session caps: `contextMaxChars` (8000), `bufferMaxEntries` (600),
  `bufferMaxChars` (60000), `notesMaxEntries` (20).

## CONVENTIONS
- Errors are logged and swallowed (`catch {} // gone`); the daemon must not crash on a
  transient failure. Logs to **stderr** (`log.mjs`), optionally appended to `DISCORD_VOICE_LOG`.
  The plugin trims the stderr-backed `daemon.log`; the daemon itself does not own log rotation.
- Localhost-only bind + timing-safe token compare + 0600 runtime are load-bearing.
- The transcript is **wake-gated**: background speech is buffered, never injected. `trim()` caps
  by time, entries and characters; important evicted lines move to `notes`, and `context()` keeps
  those notes while trimming the recent tail.
- **One turn, one injection.** `/claim` keeps a bounded (1000) set of turn IDs; the first
  plugin instance to claim a `turn.id` injects it. `broadcast` sends `turn` events to
  `claimClients` (SSE `?claim=1`); with no claim-capable client it sends to the newest client
  only, so stale plugin instances cannot each inject the same turn.

## KNOWN DEFECTS / TRAPS
- `finalize` zeroes `silenceRun` before the tail-trim check → tail-trim is dead code.
- On connection loss `pipelines` is not drained: ffmpeg/streams leak.
- `allowUsers` exists in config and is **never enforced**.
- `@snazzah/davey` is declared ^0.2.0 while `@discordjs/voice` nests 0.1.12.
- Old plugin instances connected without `?claim=1` receive turns only when no claim-capable
  client is connected (newest only). Restart OpenCode to load the claim path.
- Streaming `speak()` returns `{bytes:0, duration:null}`; don't trust those fields.
- `streamAvailable()` only checks the script file, not `edge_tts` importability.

## RUN
```bash
/opt/homebrew/opt/node@24/bin/node daemon/src/index.mjs          # foreground
/opt/homebrew/opt/node@24/bin/node daemon/src/index.mjs --no-join # no autoJoin
```
