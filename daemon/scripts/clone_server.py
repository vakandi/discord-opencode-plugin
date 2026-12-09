#!/usr/bin/env python3
"""Chatterbox zero-shot TTS server for cloned voices.

Long-lived localhost process owned by the daemon: the model is loaded once and
kept warm, then every request synthesizes a WAV from a short reference clip.
Spawning a fresh python per sentence would pay the 5-15 s model load every time,
which is why this is a server and not a one-shot script.

Protocol (JSON, localhost only):
  GET  /health                    -> {ok, device, loaded, models}
  POST /warm     {reference, language}
  POST /synthesize {text, reference, language, exaggeration, cfg_weight,
                    temperature, maxChars} -> audio/wav

Auth: `X-Token` must match the token file shared with the daemon
(~/.opencode/chatterbox/token, mode 0600, created by either side).
"""
import argparse
import json
import os
import sys
import threading
import time
import traceback
import wave

import numpy as np

STATE_DIR = os.path.expanduser("~/.opencode/chatterbox")
TOKEN_PATH = os.path.join(STATE_DIR, "token")
SAMPLE_RATE = 24000

_lock = threading.Lock()
_models: dict[str, object] = {}
_device = "cpu"


def log(message: str) -> None:
    sys.stderr.write(f"[clone] {message}\n")
    sys.stderr.flush()


def read_token() -> str:
    try:
        with open(TOKEN_PATH, "r", encoding="utf-8") as handle:
            token = handle.read().strip()
            if token:
                return token
    except FileNotFoundError:
        pass
    os.makedirs(STATE_DIR, mode=0o700, exist_ok=True)
    token = os.urandom(24).hex()
    with open(TOKEN_PATH, "w", encoding="utf-8") as handle:
        handle.write(token)
    os.chmod(TOKEN_PATH, 0o600)
    return token


def pick_device(requested: str) -> str:
    import torch

    if requested and requested != "auto":
        return requested
    if torch.backends.mps.is_available():
        return "mps"
    if torch.cuda.is_available():
        return "cuda"
    return "cpu"


def get_model(kind: str):
    """kind is 'en' (ChatterboxTTS) or 'multi' (ChatterboxMultilingualTTS)."""
    global _device
    model = _models.get(kind)
    if model is not None:
        return model
    started = time.time()
    if kind == "multi":
        from chatterbox.mtl_tts import ChatterboxMultilingualTTS

        model = ChatterboxMultilingualTTS.from_pretrained(device=_device)
    else:
        from chatterbox.tts import ChatterboxTTS

        model = ChatterboxTTS.from_pretrained(device=_device)
    _models[kind] = model
    log(f"model {kind} loaded on {_device} in {time.time() - started:.1f}s")
    return model


def need_multilingual(language: str) -> bool:
    return bool(language) and not language.lower().startswith("en")


def chunk_text(text: str, max_chars: int) -> list[str]:
    """Split on sentence boundaries; never cut a sentence that already fits."""
    text = " ".join(text.split())
    if not text:
        return []
    if len(text) <= max_chars:
        return [text]
    chunks: list[str] = []
    current = ""
    for piece in text.replace("!", ".").replace("?", ".").split("."):
        piece = piece.strip()
        if not piece:
            continue
        candidate = f"{current}. {piece}" if current else piece
        if len(candidate) > max_chars and current:
            chunks.append(f"{current}.")
            current = piece
        else:
            current = candidate
        while len(current) > max_chars:
            cut = current.rfind(" ", 0, max_chars)
            cut = cut if cut > 0 else max_chars
            chunks.append(current[:cut].strip())
            current = current[cut:].strip()
    if current:
        chunks.append(current)
    return chunks


def synthesize(payload: dict) -> tuple[bytes, float]:
    text = str(payload.get("text") or "").strip()
    reference = str(payload.get("reference") or "").strip()
    if not text:
        raise ValueError("text required")
    if not reference or not os.path.isfile(reference):
        raise ValueError(f"reference not found: {reference}")
    language = str(payload.get("language") or "en")
    kwargs = {
        "exaggeration": float(payload.get("exaggeration", 0.5)),
        "cfg_weight": float(payload.get("cfg_weight", 0.5)),
        "temperature": float(payload.get("temperature", 0.8)),
    }
    chunks = chunk_text(text, int(payload.get("maxChars") or 240))
    started = time.time()
    with _lock:
        model = get_model("multi" if need_multilingual(language) else "en")
        pieces = []
        for index, chunk in enumerate(chunks):
            extra = {"language_id": language} if need_multilingual(language) else {}
            audio = model.generate(chunk, audio_prompt_path=reference, **extra, **kwargs)
            if index:
                pieces.append(np.zeros(int(SAMPLE_RATE * 0.12), dtype=np.float32))
            pieces.append(audio.detach().cpu().numpy().reshape(-1))
    wav = np.concatenate(pieces)
    # Chatterbox sometimes peaks at 0 dBFS; scale that case down instead of
    # clipping, and leave already-quiet references untouched.
    peak = float(np.abs(wav).max()) if wav.size else 0.0
    if peak > 0.98:
        wav = wav * (0.89 / peak)
    wav = np.clip(wav, -1.0, 1.0)
    pcm = (wav * 32767.0).astype("<i2")
    import io

    buffer = io.BytesIO()
    with wave.open(buffer, "wb") as handle:
        handle.setnchannels(1)
        handle.setsampwidth(2)
        handle.setframerate(SAMPLE_RATE)
        handle.writeframes(pcm.tobytes())
    log(f"synth {len(text)} chars -> {len(pcm) / SAMPLE_RATE:.1f}s audio in {time.time() - started:.1f}s")
    return buffer.getvalue(), time.time() - started


class Handler:
    pass


def make_handler(token: str):
    from http.server import BaseHTTPRequestHandler

    class Handler(BaseHTTPRequestHandler):
        server_version = "clone-tts/1"

        def log_message(self, *_args):  # keep stdout clean
            pass

        def _auth(self) -> bool:
            if self.headers.get("X-Token", "") == token:
                return True
            self.send_response(401)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return False

        def _json(self, status: int, body: dict) -> None:
            data = json.dumps(body).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def do_GET(self):
            if self.path != "/health":
                self._json(404, {"ok": False, "error": "not found"})
                return
            # Health stays unauthenticated: the daemon probes it before it has a
            # token, and it leaks nothing beyond liveness.
            self._json(200, {"ok": True, "device": _device, "loaded": sorted(_models)})

        def do_POST(self):
            if not self._auth():
                return
            length = int(self.headers.get("Content-Length") or 0)
            if length > 2_000_000:
                self._json(413, {"ok": False, "error": "body too large"})
                return
            try:
                payload = json.loads(self.rfile.read(length) or b"{}")
            except Exception as error:  # noqa: BLE001
                self._json(400, {"ok": False, "error": f"invalid JSON: {error}"})
                return
            if self.path == "/warm":
                try:
                    with _lock:
                        reference = str(payload.get("reference") or "")
                        if reference and not os.path.isfile(reference):
                            raise ValueError(f"reference not found: {reference}")
                        kind = "multi" if need_multilingual(payload.get("language")) else "en"
                        started = time.time()
                        model = get_model(kind)
                        if reference:
                            # One throwaway sentence: the first generate pays
                            # the MPS cold-start kernels (~20 s) and that cost
                            # must not land on the first spoken line.
                            extra = {"language_id": payload.get("language")} if kind == "multi" else {}
                            model.generate("Hello.", audio_prompt_path=reference, **extra)
                    self._json(200, {"ok": True, "model": kind, "ms": int((time.time() - started) * 1000)})
                except Exception as error:  # noqa: BLE001
                    log(traceback.format_exc())
                    self._json(500, {"ok": False, "error": str(error)})
                return
            if self.path != "/synthesize":
                self._json(404, {"ok": False, "error": "not found"})
                return
            try:
                audio, seconds = synthesize(payload)
            except Exception as error:  # noqa: BLE001
                log(traceback.format_exc())
                self._json(500, {"ok": False, "error": str(error)})
                return
            self.send_response(200)
            self.send_header("Content-Type", "audio/wav")
            self.send_header("Content-Length", str(len(audio)))
            self.send_header("X-Synth-Seconds", f"{seconds:.2f}")
            self.end_headers()
            self.wfile.write(audio)

    return Handler


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=8791)
    parser.add_argument("--device", default="auto")
    parser.add_argument("--preload", default="", help="'en', 'multi' or empty")
    args = parser.parse_args()

    global _device
    _device = pick_device(args.device)
    token = read_token()
    if args.preload:
        get_model(args.preload)

    from http.server import ThreadingHTTPServer

    server = ThreadingHTTPServer(("127.0.0.1", args.port), make_handler(token))
    server.daemon_threads = True
    log(f"listening on 127.0.0.1:{args.port} device={_device}")
    server.serve_forever()


if __name__ == "__main__":
    main()
