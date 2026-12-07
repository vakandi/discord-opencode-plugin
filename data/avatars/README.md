# Agent avatars

Drop one photo per OpenCode agent in this folder, named exactly like the agent:

```
data/avatars/gilfoyle.png
data/avatars/refund-ops.png
data/avatars/elia.png
```

Accepted extensions: `.png`, `.jpg`, `.jpeg`, `.gif`. Discord requires at least
128×128; anything near a square works best (it is cropped to a circle).

When an agent is selected (`/voice-start`, `/voice-team-start`, `/voice-reset-agent`,
`voice_set_agent`), the daemon sets the bot's **per-guild** nickname and avatar through
Discord's "Modify Current Member" endpoint. The change is scoped to that server, not the
bot's global application icon.

If no photo exists for the agent, the daemon generates one in memory:

- `gilfoyle` → `GIL`
- `refund-ops` → `RO`
- `job-hunter-ch-lu` → `JHC`

The default nickname is derived from the slug (`refund-ops` → `Refund Ops`,
`gilfoyle` → `Gilfoyle`). The background color is deterministic per agent name. No file is
written for generated avatars: as soon as a real photo is added here, the next selection
uses it.

Optional nickname override in `~/.config/opencode/discord-voice.json`:

```json
"identities": {
  "gilfoyle": { "nick": "Gilfoyle" },
  "refund-ops": { "nick": "Refund Ops" },
  "elia": { "nick": "Elia", "avatar": "/absolute/path/to/elia.png" }
}
```

The bot needs the **Change Nickname** permission for the nickname; the per-guild avatar
does not depend on it, so a missing permission still lets the photo change.
