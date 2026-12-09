# discord-opencode-plugin

<p align="center">
  <img src="https://raw.githubusercontent.com/vakandi/discord-opencode-plugin/main/web/public/og.png" alt="OpenCode, in the voice channel — every speaker transcribed locally on the Mac GPU, answered through one tool." width="100%">
</p>

<p align="center">
  <a href="https://discord-opencode-plugin.vercel.app"><img src="https://img.shields.io/badge/live%20site-discord--opencode--plugin.vercel.app-57e0a0?style=flat-square&labelColor=08090a" alt="Live site"></a>
  <a href="https://www.npmjs.com/package/discord-opencode-live"><img src="https://img.shields.io/badge/npm-discord--opencode--live-57e0a0?style=flat-square&labelColor=08090a" alt="npm package"></a>
  <a href="https://elia.run/"><img src="https://img.shields.io/badge/sponsor-elia.run%20%C2%B7%20unlimited%20tokens-57e0a0?style=flat-square&labelColor=08090a" alt="Sponsored by Elia — unlimited tokens for OpenCode"></a>
</p>

Discord voice bridge for **OpenCode V2**. The bot joins a voice channel, transcribes each
speaker locally on the Mac GPU with **Parakeet Ultra** (GGUF, Metal), and forwards the
conversation to a real OpenCode session. The agent decides what to say and speaks through
the `voice_speak` tool. Nothing parses the assistant's text messages: there is no second
TTS path.

Two listening modes:

- **live** (`/voice-start`, alias `/start`) — an utterance is considered finished only after
  `silenceMs` (1200 ms by default) of VAD silence, so a natural pause inside a sentence (a
  breath, an "euh", thinking) does not split or cut the turn. Completed turns are then
  aggregated and sent after a `turnGapMs` 400 ms gap. While someone is still speaking, a tail
  window is transcribed every 800 ms as a `partial` event; partials never wake the agent.
- **wake** (`/voice-wake`) — chatter stays in a local RAM buffer; saying the wake word flushes
  the last 3 minutes as context and opens a 120 s engagement window. The wake word is the
  agent's name from the session that started voice, plus every alias in `wakeAliases`.

Speakers are not guessed: Discord gives one PCM stream per user, so every transcript line and
every injected turn carries the member's display name, `@username` and the voice channel.

Full design and trade-offs: [PLAN.md](PLAN.md).

## Commands

- `/voice-start` or `/start` — join the channel and start live conversation.
- `/voice-stop` or `/stop` — leave the channel and stop listening.
- `/voice-wake` — join but only react to "Elia".
- `/voice-status` — connection, mode, language, buffer.
- `/voice-language fr|en|...` — set ASR + TTS language.
- `/voice-team-start [size|off]` — join and start the live conversation with team mode; size
  defaults to 2 (minimum 2), `off` starts without a team.
- `/voice-reset-agent` — TUI picker: lists every OpenCode agent and sets the voice wake name.
  Selecting an agent also applies its **per-server** bot nickname and avatar: a photo from
  `data/avatars/<agent>.png` if present, otherwise a generated colored initials avatar
  (`refund-ops` → `RO`, `gilfoyle` → `GIL`). The change is scoped to the guild, not the bot's
  global application icon; details in [`data/avatars/README.md`](data/avatars/README.md).

Agent tools: `voice_speak`, `voice_list`, `voice_set_voice`, `discord_show`, `voice_status`,
`voice_join`, `voice_leave`, `voice_listen`, `voice_language`, `voice_team`, `voice_context`,
`discord_golive`, `discord_soundboard`.

At voice start, the first system prompt tells the agent to call `voice_list` (voices with id,
name, gender and language), then `voice_set_voice` to keep one for the session. `voice_speak`
uses that session voice by default; an explicit `voice` argument overrides it for one sentence.

Two engines back that catalog: **edge-tts** (streaming, every language) and **Chatterbox
zero-shot clones** (`engine: 'chatterbox'`, a wav reference in `data/voices/`).

### Cloned voices — repo feature, not plugin code

The clone engine is deliberately **not** shipped inside `plugin/`. The plugin stays a thin
bridge: it only calls `GET /voices` and `POST /voice` on the daemon. Everything that makes a
clone work lives in the repo, next to the daemon it belongs to:

- `daemon/scripts/clone_server.py` — long-lived localhost server (127.0.0.1:8791, `X-Token`
  from `~/.opencode/chatterbox/token`, mode 0600). Loads the Chatterbox model once on MPS and
  keeps it warm; `POST /synthesize` returns a 24 kHz WAV, `POST /warm` pre-loads the model.
- `daemon/scripts/setup-clones.sh` — idempotent installer: creates
  `~/.opencode/chatterbox/venv` with Python 3.11, installs `chatterbox-tts`, writes the shared
  token. Run it once per machine.
- `data/voices/` — the reference clips and their own README
  ([`data/voices/README.md`](data/voices/README.md)): 10–20 s, one speaker, no music, no
  cross-talk, WAV mono 24 kHz.
- `daemon/src/config.mjs` — the `VOICE_CATALOG` entry that declares a clone (`engine`,
  `reference`, `exaggeration`, `cfgWeight`, `temperature`) and the `ttsClone` config block.
- `daemon/src/tts.mjs` — `Tts.isCloneVoice()` / `synthClone()`; the daemon spawns the server on
  first use and reuses it across sessions.

How it behaves once a clone is selected with `voice_set_voice`:

- `POST /voice` fires a background `warmClone()`, so the model load happens while the
  conversation continues instead of on the first sentence (`warming: true` in the response).
  `/warm` also runs one throwaway sentence: the first MPS generate otherwise pays ~20 s of
  cold-start kernels, which would land on the first spoken line.
- Measured on this M5 (MPS, chatterbox-tts 0.1.7, model warm): 1.3 s of audio in 5.7 s,
  2.6 s in 7.8 s, i.e. ~3–4× realtime. CPU is 2× slower (8.3 s / 15.3 s). Latency grows with
  the sentence, so keep spoken clone lines short; edge-tts stays the low-latency default.
- Clone voices are **not streamable** — Chatterbox returns the whole waveform — so
  `Voice.speak()` routes them to the file playback path. edge-tts keeps the streaming path.
- The session language wins: English uses `ChatterboxTTS`, anything else loads
  `ChatterboxMultilingualTTS` on first use (separate download).
- The first run downloads the weights from Hugging Face (a few GB, cached afterwards); tones
  (`voice_speak` `tone`) do not apply to clones.

Add a voice without touching the plugin: drop the wav in `data/voices/`, add one
`VOICE_CATALOG` entry, restart the daemon. The two shipped clones are `clone-paul-bettany`
(`Bettany`) and `clone-benedict-cumberbatch` (`Sherlock EN`, English only — the multilingual
engine keeps an English accent on French text, so French stays on the base edge-tts voices).

`voice_speak` enforces turn-taking with the VAD tracker and a waiting window. If anyone is
still in the tracker — an utterance is open, including its silence hangover — the tool does
**not** fail at once: the daemon holds the call up to `speakWaitMs` (15000 ms by default) and
waits for a hole where nobody is in the tracker for `speakGapMs` (300 ms, so the bot does not
start between two words) — then plays the audio inside that hole and returns `ok:true` with
`waitedMs`. Waiting on any tracked speaker, not only one past `humanSpeakingMs`, matters: the
hangover entry is exactly where a bot used to start talking inside a human's sentence. Only if
the deadline expires while a human still holds the floor does it return `ok:false`,
`blocked:"human-speaking"`, `speaker`, `durationMs`, `waitedMs`, `heardMs:0` and a message
naming the speaker. `waitMs` on the tool call overrides the maximum for that call; `0`
disables the wait and restores the immediate block. If a human produces `bargeInMs` (1000 ms
by default) of **actually voiced** speech while the bot is talking — counted on VAD-voiced
frames since the playback started, so a cough or a 200 ms "yep" never reaches it — the daemon
cuts the bot's audio and returns `ok:false` with `blocked:"human-interrupted"`, `heardMs`
(audio actually played before the cut) and `humanSpokeMs` (their voiced speaking time). The
agent waits for silence, then calls it again; it must not spam `voice_speak` on a block.

Turn-taking settings live in `~/.config/opencode/discord-voice.json` and are listed with their
defaults in `config.example.json`:

- `bargeInMs` (1000) — how much actually voiced speech (VAD frames since the playback
  started) a human must produce to cut the bot. A cough, a laugh or a short "yep" never cuts.
- `humanSpeakingMs` (2000) — continuous tracker duration reported as an active floor in the
  status; the `voice_speak` wait itself triggers on any tracker entry, hangover included.
- `speakWaitMs` (15000) — how long `voice_speak` holds the call waiting for a silence gap;
  `0` returns the block immediately.
- `speakGapMs` (300) — tracker-empty time required before the bot starts, so it does not
  resume between two words. With the 1200 ms `silenceMs` hangover this makes the bot start
  ~1500 ms after the last word.

`discord_show` posts a photo or video in the session's text channel and deletes it after the
requested delay (5–600 s). It requires an active voice connection; it is how the bot shows
media, since Discord screen share is client-only and unavailable to bots.

`discord_golive` starts, stops or inspects a **native** Discord Go Live of a VLC window on
this Mac, using Wael's own Discord client: no bot, no logout, no selfbot. It drives the real
share button and picker through the Accessibility API, then verifies the stream. The result
is a step-by-step report — VLC ready or launched, share button found/clicked, picker opened,
source tile found/clicked, stream verified, timings, focus restoration — so the agent knows
exactly which step worked. macOS only, requires Accessibility permission and VLC. Source and
mechanics: [`tools/native-share/`](tools/native-share/).

`discord_soundboard` lists the guild's soundboard sounds and triggers one in the voice channel
the bot is connected to. `action: "list"` returns names and ids; `action: "play"` accepts a
name or id and sends it through Discord's soundboard endpoint. It needs an active voice
connection, so join first with `voice_join` or `/voice-start`.

## Requirements

- macOS on Apple Silicon (Metal)
- Node 24 (`/opt/homebrew/opt/node@24/bin/node`)
- Rust toolchain (`cargo`)
- `ffmpeg`, `ffprobe`, `python3 -m edge_tts`
- `@discordjs/voice` 0.19.2+ and `@snazzah/davey` (DAVE/E2EE)
- Parakeet Ultra GGUF already downloaded by Handy:
  `~/.cache/huggingface/hub/models--handy-computer--parakeet-ultra-gguf/`

## Install

### From npm (recommended)

```bash
npx discord-opencode-live
```

The installer installs the package globally, registers the plugin in
`~/.config/opencode/opencode.json` (backing that file up first), seeds
`~/.config/opencode/discord-voice.json`, and builds the Rust ASR server when `cargo`
is available. It never joins a voice channel on its own.

```bash
npx discord-opencode-live status      # version, registration, config, ASR, daemon
npx discord-opencode-live upgrade     # fetch the latest npm release and re-register it
npx discord-opencode-live doctor      # ffmpeg, cargo, cmake, python3, edge-tts
npx discord-opencode-live uninstall   # remove the plugin entry, keep the config
```

Set `guildId` in the seeded config before the first `/voice-start`.

`wakeAliases` (array of names) lets one voice session answer to more than its agent name.
The session that runs `/voice-start` contributes its agent name; aliases are added on top.
For example `"wakeAliases": ["Elia"]` keeps "Elia" working even when the voice session was
started from the Gilfoyle agent.

### From a checkout

```bash
npm install
npm run build:asr
cp config.example.json ~/.config/opencode/discord-voice.json
```

Register the local plugin in `~/.config/opencode/opencode.json` under `plugins`:

```json
{
  "plugins": [
    "file:///absolute/path/to/discord-opencode-plugin/plugin"
  ]
}
```

Restart OpenCode. The plugin starts the daemon when first used; it does **not** join voice
by itself.

## Use

1. Join a voice channel in Discord.
2. In OpenCode, run `/voice-start` (or `/start`).
3. Talk. Every completed turn is sent to the pinned session; the agent answers with
   `voice_speak` when it decides to.
4. Run `/voice-stop` (or `/stop`) to leave.

Run `/voice-wake` instead if you only want the assistant to react when someone says "Elia".

## Run the daemon manually

```bash
/opt/homebrew/opt/node@24/bin/node daemon/src/index.mjs
```

Runtime discovery file: `~/.opencode/discord-voice/runtime.json` (port + tokens, mode 0600).
Daemon logs: `~/.opencode/discord-voice/daemon.log`.

## Tests and proofs

- ASR server: `/health` reports Metal `MTL0` on Apple M5. On the persistent server a 6.2 s
  French clip takes 0.6-1.0 s and a 26.4 s clip 1.9-3.4 s. Qwen3-ASR 1.7B was benchmarked on
  the same clips: same words, but 8.3 s for 26.4 s, so Parakeet stays the live engine.
- Segmentation: `test/vad.test.mjs` feeds a synthetic utterance through the energy VAD and
  asserts at least one partial, exactly one final turn, speaker identity and channel.
- Transcript: live/wake/off, stop phrases, speaker objects and partial events are unit-tested
  (37 tests, including team-mode, generated-avatar and identity-route tests).
- TTS: edge-tts streaming produces the first MP3 byte after 1.6-2.0 s for a short sentence,
  total 1.9-2.8 s. `voice_speak` starts playback on the first chunk.
- Daemon HTTP: `/health`, token auth, `/status`, plugin autostart verified.
- Plugin registration: 8 server commands + 1 TUI command and 12 tools; the server commands live
  in `plugin/src/index.ts` and the TUI command in `tui.tsx`, including `/voice-team-start`,
  `/voice-reset-agent`, `voice_team`, `discord_golive` and
  `discord_soundboard`; the
  installed copy transpiles with Bun and the live session exposes the new tools.

Still requires a live channel test: voice join, receive, real transcript injection,
`voice_speak` playback, barge-in and multi-speaker attribution.

## Privacy

Audio never leaves the machine. Opus is decoded and resampled locally, Parakeet runs on the
Metal GPU, and the rolling transcript lives in RAM only. TTS audio is streamed from edge-tts
to the player without writing a file; the file-based fallback deletes its temp directory
after playback. The Discord token is read from the existing
`~/.config/mcp/mcp_servers.json`, never copied into this repo.

---

## Sponsor

<a href="https://elia.run/">Elia</a> is a hosted service built on OpenCode: same sessions,
same tools, same voice path, with unlimited tokens, cloud or fully local. It is the setup
this bridge is developed against.

Live site: <https://discord-opencode-plugin.vercel.app> · npm:
<https://www.npmjs.com/package/discord-opencode-live> · token pool:
<https://token.openbox.cl/> (unlimited tokens on any provider).
