# Cloned voices (Chatterbox)

This folder holds the **reference clips** for zero-shot voices. It is repo data, not plugin
code: the clone engine lives in `daemon/scripts/clone_server.py` and the voices are declared
in `VOICE_CATALOG` inside `daemon/src/config.mjs`. The plugin only calls `voice_list` /
`voice_set_voice` against the daemon, so adding a voice here needs **no plugin change**.

```
data/voices/paul-bettany.wav
data/voices/benedict-cumberbatch.wav
```

Both clips are 16 s, 24 kHz mono, peak −2 dBFS, and are **tracked in git** (`.gitignore`
excludes `*.wav` globally and re-includes `data/voices/*.wav`, because these are source data,
not generated audio). Provenance: Paul Bettany from a *Happy Sad Confused* interview,
Benedict Cumberbatch from NPR *Bullseye* — both are single-speaker answer passages, checked
by ASR and median F0 (Bettany ≈ 145 Hz, Cumberbatch ≈ 77 Hz).

## What a reference must be

- One speaker only. No interviewer, no laughter, no music, no applause, no ad read.
- 10–20 seconds of continuous speech. Longer does not help; cross-talk hurts more than
  length helps.
- WAV, mono, 24 kHz, 16-bit. `ffmpeg -i in.mp3 -ar 24000 -ac 1 out.wav`.
- Peak around −2 dBFS, no clipping, no aggressive denoise (it eats the timbre).
- A natural mid-register passage: not shouting, not whispering, not singing.

## Add a voice

1. Drop the clip in this folder.
2. Add one entry to `VOICE_CATALOG` in `daemon/src/config.mjs`:

```js
{
  id: 'clone-jane-doe',
  name: 'Jane',            // short name, accepted by voice_set_voice
  gender: 'female',
  language: 'en-GB',       // fallback language; the session language wins
  engine: 'chatterbox',
  reference: 'jane-doe.wav',
  exaggeration: 0.5,       // emotion intensity
  cfgWeight: 0.5,          // lower = slower, more deliberate
  temperature: 0.75,       // sample variance
}
```

3. Install the engine once (creates `~/.opencode/chatterbox/venv` and its 0600 token):

```bash
bash daemon/scripts/setup-clones.sh
```

The daemon spawns the clone server on first use, keeps the model warm for the session, and
pre-warms it when `voice_set_voice` selects a clone. The first run downloads the weights from
Hugging Face (a few GB); later runs load them from the local cache.

## Runtime wiring

- `Tts.isCloneVoice()` recognises `engine: 'chatterbox'` in the catalog.
- `POST /voice` with a clone id triggers `Tts.warmClone()` in the background (`warming: true`
  in the response).
- `Voice.speak()` sends clone voices to `speakFile()` because Chatterbox returns the whole
  waveform at once; edge-tts keeps the streaming path.
- English uses `ChatterboxTTS`; any other session language loads
  `ChatterboxMultilingualTTS` on first use (separate download).
- Config overrides live in the `ttsClone` block of `~/.config/opencode/discord-voice.json`
  (`url`, `python`, `script`, `voicesDir`, `timeoutMs`, `maxChars`).
