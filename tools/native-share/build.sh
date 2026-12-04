#!/usr/bin/env bash
set -euo pipefail
IFS=$'\n\t'

DIR="$(cd "$(dirname "$0")" && pwd)"
swiftc -O "$DIR/native-share.swift" -o "$DIR/native-share"
echo "built $DIR/native-share" >&2
