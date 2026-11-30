# PLAN — Discord voice bridge for OpenCode V2

A private OpenCode plugin that keeps Elia's bot in a Discord voice channel, transcribes
every human locally on the Mac's GPU, and only wakes the agent when someone says
**"Elia"** — with the last minutes of conversation as context.

## Status of this plan

- Target runtime verified on this machine: OpenCode **v2.0.32** (`opencode --version`).
- Plugin API read from the V2 docs (`/v2/docs/build/plugins` and `/v2/docs/build/plugins/server`).
- ASR verified: Handy's **Parakeet Ultra** GGUF runs on **Metal / Apple M5**, French
  transcription exact. Measured on the persistent server: 0.6-1.0 s for a 6.2 s clip,
  1.9-3.4 s for 26.4 s, i.e. roughly 8-14x real time depending on GPU load. The earlier
  "101 ms / 68x" figure came from a different measurement and is no longer used.
- Model already in cache:
  `~/.cache/huggingface/hub/models--handy-computer--parakeet-ultra-gguf/snapshots/.../parakeet-ultra-Q8_0.gguf`

## Product decisions

- The bot stays connected to the voice channel until `/voice-stop`. Two listening modes:
  **live** (`/voice-start`, alias `/start`) forwards every completed human turn, and **wake**
  (`/voice-wake`) only forwards once someone says "Elia".
- Everything said is transcribed **locally only** into a rolling buffer. In wake mode nothing
  is sent to the agent while people talk to each other.
- Saying **"Elia"** flushes the rolling context (default: last 3 minutes) into the active
  OpenCode session, then opens an engagement window (default: 120 s, extended by speech).
  During that window, each new utterance is forwarded live with the speaker's name.
- In live mode, turns are aggregated by a 400 ms speech gap (so a quick exchange becomes one
  message) and every turn is queued to the agent. While a person is still speaking, a tail
  window is decoded every 800 ms and published as `partial` events; those never wake the
  agent, only the finished utterance does.
- Wake detection is text-based on the French transcript, because we already transcribe
  everything for the buffer. It costs nothing extra and is more reliable than a French
  acoustic wake-word model.
- Language is selectable from the `/` menu (`/voice-language`), applied to both ASR and TTS,
  and persisted.
- TTS is exposed as a tool (`voice_speak`); the agent decides when to speak. **No assistant
  text is parsed or auto-spoken** — speech only happens through the tool. Auto-speaking is a
  later option, not v1.
- Barge-in: as soon as a human starts speaking, current playback stops.
- We do not auto-join voice at OpenCode startup. `/voice-start` (or `/start`) is an explicit
  action; the daemon starts with the plugin but stays idle until then.

## Why two processes (and not a single Bun plugin)

OpenCode V2 plugins run inside the OpenCode server under Bun. Discord voice needs
`@discordjs/voice` 0.19.2 + `@snazzah/davey` (DAVE/E2EE) + an Opus decoder, which are native
Node addons proven under **Node 24** in the existing `discord-voice-say` skill. Loading them
inside Bun is unnecessary risk. So:

- `plugin/` — OpenCode V2 server plugin (Bun): tools, commands, session injection, daemon lifecycle.
- `daemon/` — Node 24 process: Discord gateway, voice receive, VAD/chunking, wake logic, TTS,
  local HTTP + SSE.
- `asr-server/` — Rust process: `transcribe-cpp` 0.5.2 with the `metal` feature, loads the
  Parakeet Ultra Q8_0 GGUF once, serves 16 kHz mono PCM chunks over localhost.

```
Discord voice ──opus──> daemon (Node 24)
                          ├─ opus decode + ffmpeg 48k stereo -> 16k mono
                          ├─ energy VAD + 400 ms silence hangover
                          ├─ partial tail decode every 800 ms -> SSE `partial`
                          ├─ final full decode ──> asr-server (Rust, Metal)
                          ├─ rolling transcript buffer (3 min, in RAM) + speaker identity
                          ├─ wake word "Elia" -> engaged window
                          └─ SSE /events (turn, partial, mode) ──> plugin (OpenCode V2)
                                                ├─ ctx.session.prompt(...)
                                                └─ tools: voice_speak, voice_status, ...
```

## ASR engine

- Primary: `asr-server` (Rust) using `transcribe-cpp = "0.5.2"`, feature `metal`.
  Model loaded once; target < 1.2 s per utterance on a 10 s clip, and < 1 s for the 2.5 s
  partial windows on M5.
- Qwen3-ASR 1.7B Q8_0 was tested through the same server and the same French benchmark:
  same words, but 8.3 s for 26.4 s against Parakeet's 1-3 s. It is kept on disk as an
  offline/high-accuracy option, not as the realtime default.
- Fallback: `/Applications/Handy.app/Contents/MacOS/handy --transcribe-file ... --json`
  (works, but reloads the model on every call, roughly 0.6 s of load plus the decode). Used
  only if the Rust server is not built or has died.
- Input contract: raw `s16le` PCM, mono, 16 kHz, `X-Sample-Rate: 16000`.
- Language hint from config (`fr` by default); Parakeet Ultra supports 25 European languages.
- No audio ever leaves the machine.

## Wake word and context

- Normalize text (lowercase, strip accents) and match `elia`, `elya`, `ellia`, `ilia`.
  List is configurable.
- On wake:
  1. Finalize the wake utterance.
  2. Build context from the rolling buffer (default 180 s).
  3. Emit a `turn` event with `wake: true` containing the formatted transcript.
  4. Plugin injects one message into the bound session:
     `[Vocal Discord — tu es appelée] ...` + instruction to answer via `voice_speak`.
  5. Open engagement window (default 120 s). Every new utterance extends the window.
- In **live** mode (`/voice-start`), every turn is forwarded (no wake word needed), with an
  instruction to stay silent when nobody is addressing the assistant.
- Turns are aggregated by a 400 ms gap so a fast exchange becomes one prompt instead of
  three. Stop phrases (`stop elia`, `merci elia`, `c'est bon elia`) close the window.
- The bot's own audio is never subscribed to, so no self-transcription loop.

## Reuse from VoiceBro (inspiration only)

`https://github.com/OldSlash/voicebro-discord` was cloned to the temp workspace for study.
It is a Windows Rust app, so its code is not imported directly. The useful findings are:

- End-of-utterance after ~700 ms of silence, 28 s max, minimum ~240 ms of voiced audio,
  and 1 s minimum clip for Whisper. We use an energy VAD with a 400 ms hangover, 28 s max,
  400 ms minimum. Discord's own `speaking stop` event is not trusted for segmentation: it
  never fired reliably under DAVE and left utterances open forever.
- Their OpenCode engine uses one session per guild, `delivery: "queue"` for a fresh question
  and `"steer"` for input added while a turn runs. We use `queue` for every voice turn so a
  turn is never dropped when the session is idle.
- They keep a consent gate and an offline wake word. We keep the wake word text-based on the
  transcript (we already have it) and make joining an explicit `/voice-start`.
- They never parse assistant text to drive TTS: speech is a separate path. We do the same,
  but cleaner: the only speech path is the `voice_speak` tool.

## OpenCode V2 integration (verified API)

- Local plugin entry: a directory in `plugins` containing `index.js` with a plain default
  object `{ id, setup(ctx) }`. This is how the existing `langfuse-env` and `proxy-local-v2`
  plugins load; the V2 `@opencode/plugin` package is not needed at runtime.
- Tools: `ctx.tool.transform(editor => editor.add({ name, description, input, execute }))`.
- Commands: `ctx.command.transform(editor => editor.add({ name, description, execute }))`.
  `ctx.command.list()` returns `{ data: [...] }` (not a bare array).
- Session injection: `ctx.session.prompt({ sessionID, text, delivery: "queue" })`.
- Active session tracking: `ctx.session.hook("prompt", e => lastSession = e.sessionID)` plus
  command execution and tool context. `/voice-start` pins the session that ran it.

## Commands in the `/` menu

- `/voice-start` (alias `/start`) — join voice, live conversation mode, pin this session.
- `/voice-stop` (alias `/stop`) — leave voice and stop listening.
- `/voice-wake` — join but only react to the wake word.
- `/voice-status` — connection, channel, mode, language, buffer size.
- `/voice-language` — set ASR + TTS language. Argument is an ISO code (`fr`, `en`, `es`,
  `de`, `it`, `pt`, `nl`, `pl`, `cs`, `sk`, `hu`, `ro`, `bg`, `hr`, `sl`, `sv`, `da`, `nb`,
  `fi`, `et`, `lv`, `lt`, `el`, `tr`, `uk`, `ru`). No argument shows the current one.

These are plugin-registered commands, not markdown files: they ship with the plugin and call
the daemon directly. Daemon routes remain available for tools and tests.

## Daemon HTTP API (localhost only, token required)

- `GET /health` — daemon + ASR mode, public, used for singleton detection.
- `GET /status` — voice + transcript + language + ASR state.
- `POST /start` — `{ channel?, mode?: "live"|"wake" }`; join and start listening.
- `POST /stop` — leave and stop listening.
- `POST /mode` — `{ mode }` without leaving.
- `POST /listen` — `{ enabled }`.
- `POST /language` — `{ language, voice? }` (persists to config).
- `POST /speak` — `{ text, tone?, voice?, language? }`; synthesizes and plays, returns
  `{ ok, outcome, duration, voice }`.
- `GET /transcript` — recent rolling buffer + context + last partial.
- `GET /events` — SSE stream of `turn`, `partial` and `mode` events.
- Runtime discovery: `~/.opencode/discord-voice/runtime.json` (mode 0600) with port +
  daemon token + ASR token.
- Token protects TTS and joins: no other local process can make the bot speak or join.

## Config

`~/.config/opencode/discord-voice.json` (generated from `config.example.json`):

- `guildId` — your Discord server id
- `channel` — name or id; empty = follow `ownerId`, else first occupied channel
- `autoJoin` — false (never join at OpenCode startup)
- `language` — `fr`
- `wakeWords` — `["elia", "elya", "ellia", "ilia"]`
- `contextSeconds` — 180
- `engagedSeconds` — 120
- `turnGapMs` — 400
- `minUtteranceMs` — 400
- `silenceMs` — 400
- `maxUtteranceSeconds` — 28
- `partialEveryMs` — 800
- `partialWindowMs` — 2500
- `partialMinAudioMs` — 1200
- `asr` — `{ url, model, handyModel, fallbackHandy }`
- `tts` — `{ voice, tone }`
- `allowUsers` — optional user-id allowlist

Token source for Discord stays the existing `~/.config/mcp/mcp_servers.json`
(`discord-server-mcp.env.DISCORD_BOT_TOKEN`), never copied into this repo.

## Repo layout

```
asr-server/        Rust Metal ASR server (Cargo)
daemon/            Node 24 voice daemon
  src/index.mjs    entrypoint / lifecycle / runtime token
  src/voice.mjs    gateway, voice join, receive, segmentation, playback
  src/transcript.mjs rolling buffer + wake + turn aggregation
  src/asr.mjs      asr-server client / Handy fallback
  src/tts.mjs      edge-tts synthesis (file + streaming modes)
  scripts/edge_stream.py  edge-tts -> MP3 chunks on stdout for live playback
  src/http.mjs     API + SSE
  src/config.mjs   config, token, model resolution
plugin/            OpenCode V2 plugin
  index.js         local entry re-export
  src/index.ts     tools, commands, daemon lifecycle, SSE -> session.prompt
config.example.json
PLAN.md
README.md
```

## Milestones (each with a proof)

1. **Proven** — `asr-server` builds with Metal, `/health` reports `MTL0` / Apple M5, and the
   French benchmark transcribes exactly. Measured on the persistent server: 0.6-1.0 s for
   6.2 s, 1.9-3.4 s for 26.4 s.
2. **Proven** — daemon boots, HTTP API answers, auth rejects missing tokens, ASR server is
   spawned and reports ready; plugin loads and registers 7 commands and 7 tools.
3. **Proven** — energy VAD segmentation, partial decode and turn aggregation are covered by
   `test/vad.test.mjs`: one synthetic utterance produces at least one partial and exactly one
   final turn, with speaker identity and channel.
4. **Proven** — transcript unit tests cover live/wake/off, stop phrases, speaker objects and
   partial events (7 passing).
5. **Proven** — plugin builds with Bun; earlier real server proof returned 24 commands,
   including `voice-start`, `voice-wake`, `start` and `stop`.
6. **Partial** — edge-tts streaming measured locally: first MP3 byte after 1.6-2.0 s, total
   1.9-2.8 s for one sentence. Playback in the Discord channel still needs the live test.
7. **Not yet proven** — live end-to-end turn (speech -> final -> injected turn -> voice_speak)
   and multi-speaker live attribution on a real channel.

## Realtime transcription, speaker attribution and TTS latency

Decision: keep **Parakeet Ultra** as the realtime engine, decode a rolling tail while the
person is still speaking, attribute every stream to its Discord member, and stream TTS audio
into the player. Qwen3-ASR was downloaded and benchmarked; it is not the realtime default.

### Measured on this Mac (M5, Metal, persistent server)

- Parakeet Ultra Q8_0, 26.4 s French clip: 1.9-3.4 s, about 8-14x real time.
- Parakeet Ultra, 6.2 s clip: 0.6-1.0 s. A 2-3 s tail window: 0.3-1.0 s. A 1 s window: 0.1-0.2 s.
- Qwen3-ASR 1.7B Q8_0 (`handy-computer` GGUF, same `transcribe-cpp` server): 26.4 s clip in
  8.3 s, 6.2 s clip in 0.7 s warm, 2.0 GB of weights. Same French words on the clean and noisy
  benchmark, slightly different punctuation.
- Verdict: Parakeet is 2-8x faster at equal word accuracy. Qwen stays on disk as an
  offline/high-accuracy option, not as the live engine.
- edge-tts full-file synthesis for one short sentence: 1.5-2.5 s. Streamed first MP3 byte:
  1.6-2.0 s, total 1.9-2.8 s. Streaming avoids the temp file and starts slightly earlier; the
  edge-tts service synthesis is the real floor.

### Partial decoding while the person speaks

- Energy VAD: adaptive noise floor, 60 ms onset, 200 ms pre-roll, 400 ms silence hangover,
  28 s cap. Discord's `speaking stop` event is not used for segmentation.
- Every 800 ms, while voiced audio is active and at least 1.2 s exists, the daemon decodes
  only the last 2.5 s and emits an SSE `partial` event with speaker and channel.
- Partials never become agent prompts. They prove transcription is running during speech and
  feed a future live caption UI. The final full-utterance decode still produces the single
  `turn` that wakes the agent, so the agent never answers a hypothesis that rewrites itself.
- A partial occupies the single ASR session mutex, so a final can wait up to one partial
  (~1 s worst case). Partials are skipped as soon as silence is detected.

### Speaker attribution without diarization

- Discord delivers one independent Opus/PCM stream per user, so the speaker is known at the
  transport layer. No acoustic diarization model is needed.
- `voice.mjs` resolves the stream's userId to `displayName`, `username` and `globalName` from
  the guild member cache; missing members are fetched once.
- Every `partial` and `turn` carries a `speaker` object and the voice channel name.
- The plugin labels speakers as `Tester (@test_user)`, adds `Salon vocal : general`,
  and keeps each transcript line prefixed with the display name.
- Two people talking at once produce two streams, two speaker objects and two lines.

### Faster path to the agent and to Discord audio

- End of speech: 400 ms VAD hangover (was 500 ms) and 400 ms turn aggregation (was 900 ms).
- Final ASR on a normal 6 s utterance: 0.6-1.0 s. Expected speech-end to agent injection:
  about 1.4-1.8 s, plus the agent model's own time.
- TTS uses `daemon/scripts/edge_stream.py`: edge-tts streams MP3 chunks to ffmpeg, which
  feeds the Opus player immediately. No temp file, playback starts on the first chunk.
- Remaining TTS latency is the edge-tts service (~1.5-2 s for a short sentence), not the
  Discord path. A local macOS `say` engine would remove it but changes the voice; it stays an
  explicit option, never silently enabled.
- Barge-in unchanged: human speech stops playback and kills both TTS and ffmpeg.

### Knobs and acceptance

- `partialEveryMs` 800, `partialWindowMs` 2500, `partialMinAudioMs` 1200.
- `silenceMs` 400, `turnGapMs` 400.
- Acceptance: a `partial` SSE within 2 s of speech onset; a final `turn` within 1.8 s after
  speech end for utterances <= 10 s; every turn names its speakers and channel; first TTS
  audio <= 2.5 s after `voice_speak`.

### Still candidates for true token streaming later

- `multitalker-parakeet-streaming-0.6b-v1` (same transcribe.cpp family, `streaming` capability).
- NVIDIA Nemotron 3.5 ASR Streaming 0.6B.
- `mlx-audio` streaming STT on Apple GPU.
- Qwen-Audio realtime frontend, heavier stack with its own protocol and server.

They are not needed for the current latency target: rolling decode already produces text
during speech, and the final turn stays well under two seconds.

## Risks and mitigations

- **Bun + native voice modules** — avoided by the sidecar daemon.
- **DAVE protocol** — `@discordjs/voice` 0.19.2 + `@snazzah/davey` already proven; Node 24.
- **Opus decoder availability** — install `@discordjs/opus` (prebuilt) with `opusscript` fallback.
- **Model load cost** — persistent Rust server loads once; Handy fallback only for recovery.
- **Partial/final contention** — one ASR session behind a mutex; partials are capped to a
  2.5 s tail and skipped during silence, so a final waits at most about one second.
- **GPU memory** — Parakeet and the tested Qwen3-ASR each fit on the 12 GB unified GPU, but
  only one model is loaded by the daemon. Qwen is never loaded alongside it.
- **edge-tts network dependency** — TTS synthesis needs the Edge service. Streaming errors
  are surfaced as a failed `voice_speak`; the file-based synth remains available as fallback.
- **VAD cutting a natural pause** — 400 ms hangover plus 200 ms of kept tail; configurable if
  French pauses need more room. Partials are not affected.
- **Display name changes** — member identities are refreshed on voice-state updates and
  fetched once if missing; `username` remains the stable fallback.
- **Wake false positives on "elle a"** — variants are explicit; no fuzzy "elle a" match.
- **Echo** — bot audio never subscribed; barge-in stops playback.
- **Multiple OpenCode windows** — sessions are bound explicitly; only the bound/last-active
  session receives voice messages; `/voice bind` makes it deterministic.
- **Secrets** — Discord token read from existing MCP config; repo contains no token.

## Out of scope for v1

- Auto-speaking every assistant reply (tool-driven TTS only).
- Acoustic wake-word model (text wake on French transcript is enough).
- Acoustic speaker diarization — Discord's per-user PCM streams already identify the speaker.
- Cloud ASR/TTS.
