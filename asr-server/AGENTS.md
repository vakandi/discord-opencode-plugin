# ASR SERVER

**Purpose:** localhost Rust ASR server. Loads one Parakeet Ultra GGUF once and serves raw PCM
transcription over HTTP. Launched and supervised by `daemon/src/asr.mjs`; never called directly
by the plugin.

## STACK
- `transcribe-cpp = "0.5.2"`, `default-features = false, features = ["metal"]` (Cargo.toml)
- `tiny_http`, `serde_json`; release profile `opt-level = 3`
- Binary: `asr-server/target/release/asr-server` (9.7 MB, not committed — `.gitignore`)

## API (main.rs)
- `GET /health` → `{ok,model,backend,device,language,uptime_ms}` (main.rs:181)
- `POST /transcribe?language=fr` body = raw `s16le` mono **16 kHz** → `{ok,text,language,ms,audio_ms}` (main.rs:200)
- `POST /shutdown` → token-gated, replies then exits (main.rs:257)
- Auth header `X-Token`; 401 JSON on mismatch (main.rs:175)
- Errors always `{"ok":false,"error":"..."}`; success always `ok:true`

## CLI
```
asr-server --model <path.gguf> [--port 8790] [--language fr] [--token ... | ASR_TOKEN]
```
- `--model` is **mandatory** — no default path in Rust. The daemon resolves the GGUF under
  `~/.cache/huggingface/hub/models--handy-computer--parakeet-ultra-gguf/`.
- Bind is hardcoded `127.0.0.1` (main.rs:165).

## CONVENTIONS
- One `Mutex<Session>`: requests are serialized, no concurrency (main.rs:65, 227).
  Concurrent callers queue — this is why partials can delay a final.
- No streaming endpoint; one shot per request. `TimestampKind::None`, no word timings.
- Logs to **stderr only**, prefix `[asr]`. Body cap 32 MiB.
- PCM→f32 by `/ 32768.0`; `audio_ms` assumes 16 kHz.

## GOTCHAS
- PLAN.md claims an `X-Sample-Rate: 16000` input contract — **the code never reads that header**.
  Rate is assumed 16 kHz. Trust the code.
- `sync.sh` ships the plugin only; it does **not** build or copy the ASR binary. Run
  `npm run build:asr` in this repo on every machine.
- No daemon-side fallback: if the binary or model is missing, transcription is off (`mode=none`)
  and the daemon log names the fix (`npm run build:asr`).
- Query parser is hand-rolled `urldecode` (main.rs:92); non-ASCII values break.

## BUILD
```bash
npm run build:asr    # cargo build --release --manifest-path asr-server/Cargo.toml
cargo run --release --example stream_probe -- <model.gguf> <audio.raw> [chunk_ms]
```
