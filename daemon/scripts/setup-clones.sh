#!/usr/bin/env bash
# Install the Chatterbox clone engine used by clone voices (catalog entries with
# engine: 'chatterbox'). Idempotent: re-running upgrades nothing, it only fills
# what is missing. The reference wavs themselves live in data/voices/.
set -euo pipefail
IFS=$'\n\t'

ROOT="${HOME}/.opencode/chatterbox"
PYTHON_BIN="${CLONE_PYTHON:-python3.11}"
VENV="${ROOT}/venv"

log() { echo "[clones] $*" >&2; }
die() { echo "[clones] ERROR $*" >&2; exit 1; }

command -v uv >/dev/null 2>&1 || die "uv is required (brew install uv)"
command -v ffmpeg >/dev/null 2>&1 || die "ffmpeg is required (brew install ffmpeg)"
[[ -d "${VENV}" ]] || {
  log "creating venv with ${PYTHON_BIN}"
  uv venv --python "${PYTHON_BIN}" "${VENV}"
}
if ! "${VENV}/bin/python" -c "import chatterbox" >/dev/null 2>&1; then
  log "installing chatterbox-tts (pulls torch)"
  uv pip install --python "${VENV}/bin/python" chatterbox-tts
fi

# perth (Chatterbox's watermarker) imports pkg_resources, which setuptools >= 81
# removed. Without it ChatterboxTTS.__init__ dies on PerthImplicitWatermarker=None.
if ! "${VENV}/bin/python" -c "import perth, pkg_resources" >/dev/null 2>&1; then
  log "pinning setuptools<81 so perth can import pkg_resources"
  uv pip install --python "${VENV}/bin/python" "setuptools<81"
fi
mkdir -p "${ROOT}"
chmod 700 "${ROOT}" || true
[[ -f "${ROOT}/token" ]] || {
  "${VENV}/bin/python" - <<'PY'
import os, pathlib
root = pathlib.Path(os.path.expanduser("~/.opencode/chatterbox"))
root.mkdir(parents=True, exist_ok=True)
token = root / "token"
if not token.exists():
    token.write_text(os.urandom(24).hex())
    os.chmod(token, 0o600)
PY
}
"${VENV}/bin/python" -c "import torch, chatterbox; print('[clones] torch', torch.__version__, 'mps', torch.backends.mps.is_available())"
log "ready: ${VENV}/bin/python"
