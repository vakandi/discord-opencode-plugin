#!/usr/bin/env python3
"""Stream edge-tts MP3 chunks to stdout as they arrive.

Used by the daemon so playback can start on the first chunk instead of waiting
for the whole file. Text is read from stdin (no argv length/quoting issues).
"""
import argparse
import asyncio
import sys

import edge_tts


async def run() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--voice", required=True)
    parser.add_argument("--rate", default="+0%")
    parser.add_argument("--pitch", default="+0Hz")
    args = parser.parse_args()

    text = sys.stdin.read()
    if not text.strip():
        return

    communicate = edge_tts.Communicate(text, args.voice, rate=args.rate, pitch=args.pitch)
    async for chunk in communicate.stream():
        if chunk.get("type") == "audio" and chunk.get("data"):
            sys.stdout.buffer.write(chunk["data"])
            sys.stdout.buffer.flush()


if __name__ == "__main__":
    asyncio.run(run())
