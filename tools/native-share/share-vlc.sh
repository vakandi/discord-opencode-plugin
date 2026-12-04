#!/usr/bin/env bash
set -euo pipefail
IFS=$'\n\t'

DIR="$(cd "$(dirname "$0")" && pwd)"
BIN="$DIR/native-share"
SRC="$DIR/native-share.swift"

if [[ ! -x "$BIN" || "$SRC" -nt "$BIN" ]]; then
  echo "compiling native-share…" >&2
  swiftc -O "$SRC" -o "$BIN"
fi

exec "$BIN" "$@"
