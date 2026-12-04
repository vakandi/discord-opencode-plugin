# native-share — Discord Go Live without a bot

Native screen share for Discord on macOS, driven through the Accessibility API.
No selfbot, no gateway hack, no logout: it clicks the real client, the way a
human would, and it tells you exactly what happened at every step.

```bash
./share-vlc.sh share /tmp/golive-live.mp4   # start Go Live on a VLC window
./share-vlc.sh status                        # state of the dock + VLC
./share-vlc.sh stop                          # stop the running share
```

Output is one JSON object on stdout. Human progress goes to stderr. Exit code
`0` means the requested action was verified, `4` means it was not.

## Requirements

- macOS, Discord desktop app in French (`Partage ton écran` / `Arrêter de streamer`).
- VLC installed (`/Applications/VLC.app`).
- Accessibility permission for the process that launches the helper (Terminal,
  OpenCode, or the agent host). Without it every AX call returns nothing.
- The Discord client must already be running and connected to the voice channel
  whose share button is visible. The helper does not join a voice channel.

## What the report contains

```json
{
  "ok": true,
  "action": "share",
  "vlc": { "ok": true, "action": "already-playing", "pid": 47983, "title": "golive-live.mp4", "elapsedMs": 48 },
  "discord": { "pid": 16047 },
  "streamingBefore": false,
  "shareButton": { "found": true, "x": 757, "y": 884, "via": "hit-test", "occludedBy": "Spotify", "clicked": true },
  "picker": { "opened": true },
  "tile": { "found": true, "title": "golive-live.mp4", "x": 413, "y": 346, "clicked": true },
  "verify": { "streaming": true, "attempts": 5, "stopButton": true },
  "focus": { "changed": true, "restoredTo": "Muxy" },
  "timings": { "vlcMs": 48, "stateMs": 1, "shareClickMs": 170, "tileMs": 620, "verifyMs": 470, "totalMs": 1340 },
  "summary": ["Discord Go Live — OK (1340 ms)", "..."]
}
```

`summary` is the same information as plain text lines, so an agent can relay it
without parsing the JSON.

## How it works (proven on 2026-12-03)

1. **VLC window.** The picker excludes minimized windows, so VLC is un-minimized
   and placed at `(560,480)` `480x300`. If VLC already plays the file, no
   relaunch happens: the fast path only reads the window title and re-places it.
2. **Share button.** The dock button is an `AXButton` whose description is
   `Partage ton écran`. A fast hit-test at the known dock slots finds it in
   ~1 ms; a full tree walk is only the fallback.
3. **Picker tile.** The tile label is the window title, i.e. the video filename.
   The two visible tile slots are hit-tested first, then an early-exit AX walk.
4. **Clicks.** `AXPress` does **not** trigger Discord buttons (returns `success`
   but nothing happens). The helper posts a real `CGEvent` click, with
   `.maskCommand` because Cmd-click reaches the inactive Discord window without
   activating it.
5. **Occlusion guard.** If another app's layer-0 window covers the target point,
   the click would land in that app. `CGWindowListCopyWindowInfo` detects it, the
   helper activates Discord with `osascript` (Swift `NSRunningApplication.activate`
   is a no-op on macOS 14+), clicks, then restores the previous frontmost app.
6. **Verification.** Streaming is confirmed by the presence of the
   `Arrêter de streamer` button, not by an HTTP 200 and not by a screenshot.

## Files

- `native-share.swift` — the whole tool.
- `build.sh` — `swiftc -O` build.
- `share-vlc.sh` — rebuilds when the source is newer, then execs the binary.

## Caveats

- A minimized VLC window never appears in the picker.
- Discord must stay on the voice-channel screen: the share button only exists
  while the call controls are visible. If it is missing, the helper reports
  `share-button-not-found` instead of guessing.
- The picker order follows window recency, so the tile position is not stable;
  the AX walk is what makes the tool reliable across layouts.
- Only one active share per client. Calling `share` while already streaming
  returns `note: already-streaming` with `ok: true`.
