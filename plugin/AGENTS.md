# PLUGIN — OpenCode V2 bridge

**Purpose:** OpenCode V2 server plugin (runs in Bun). Registers 8 slash commands + 9 agent tools,
spawns/health-checks the daemon, consumes its SSE stream, injects turns into **one pinned session**.
All logic lives in `src/index.ts`; `index.js` is a one-line re-export.

## REGISTRATION (verified API shape)
- Single export: `export default { id: 'discord-voice', async setup(ctx) {...} }` (index.ts:253).
- Commands: `ctx.command.transform(editor => editor.add({ name, description, execute }))`
  (index.ts:503). The plugin **always** registers; `add()` catches and logs per-command errors
  instead of skipping a name that a stale transform still lists.
- Tools: `ctx.tool.transform(editor => editor.add({ name, description, input, execute }))`
  (index.ts:680). `input` is a JSON Schema with `additionalProperties: false`.
- Skills: `ctx.skill.transform(editor => editor.add({ id, name, description, autoinvoke, path,
  content }))` (index.ts:633). The plugin reads `skills/discord-voice-session/SKILL.md`, strips
  frontmatter and registers it on every setup. It then reads
  `skills/team-mode/SKILL.md` and registers it **only if** the host does not already list a
  skill with `id` or `name` `team-mode` (index.ts:646–672). Guarded because older hosts may not
  expose `ctx.skill`.
- Session injection: `ctx.session.prompt({ sessionID, text, delivery })` — `steer` is used
  for the start/wake system prompt (fires at idle); injected turns and presence use `queue`
  (index.ts:601, index.ts:675) so a second wake word spoken while a reply is running becomes
  its own turn instead of interrupting/cutting the previous reply.
- 8 server commands: `voice-start`, `voice-stop`, `voice-status`, `voice-language`, `voice-team-start`,
  `voice-wake`, and the aliases `start`/`stop` (index.ts:515–622). `tui.tsx` adds the
  `/voice-reset-agent` TUI command. 14 tools: `voice_speak`, `voice_list`, `voice_set_voice`,
  `discord_show`, `voice_status`, `voice_join`, `voice_leave`, `voice_listen`, `voice_language`,
  `voice_team`, `voice_set_agent`, `voice_context`, `discord_golive`, `discord_soundboard`
  (index.ts).
- Team mode is a daemon-owned setting (`teamMode`, `teamSize`) returned as `team` by `/start`
  and `/status`; `/voice-team-start [size|off]` and `voice_team` write it through `POST /team`,
  then the command joins voice exactly like `/voice-start`.
  The start/wake prompts and `voice_join` result carry `teamProtocol()` (index.ts:27–42), which
  forces the OpenCode mapping: `subagent`, not Devin's `run_subagent`.

## SESSION ISOLATION (deliberate)
- `pinnedSession` is bound only by `/voice-start`/`/voice-wake`/`voice_join` via `bind()`
  (index.ts:267–272); there is **no last-active-session fallback**.
- `recoverOwner()` (index.ts:286) reads the daemon `/status` owner after a plugin reload and
  mirrors it into `pinnedSession`; it never binds a new session. `voice_speak` uses it so a
  reloaded plugin still knows who owns the voice session.
- Incoming turns are dropped unless `turn.owner === pinnedSession` (index.ts:431) and deduped
  by `turn.id` in a bounded `seen` set (index.ts:260).
- Before `injectTurn`, `onTurn` calls `POST /claim` (index.ts:439). If `claimed` is false,
  another plugin instance won the turn and this one drops it. The daemon's claim set is the
  cross-instance guard; `seen` only dedupes within one instance.
- `voice_speak` refuses when `context.sessionID !== pinnedSession` (index.ts:705).
- `voice_join` does not bind itself; `start()` binds and rolls back on failure (index.ts:303–331).
- `voice_join` with no channel passes `undefined` to `/start`, which lets the daemon resolve W
  across every mutual guild. An explicit channel is searched across all guilds; the daemon
  returns a clear error if W is absent or View/Connect/Speak is missing.

## TEAM MODE (voice)
- Daemon config owns `teamMode` (default `true`) and `teamSize` (default `2`, minimum `2`,
  cap `12`). `/start` reloads both from the config file and returns `team: {enabled,size}`;
  `/status` returns the same; `POST /team` validates, persists and updates the live cfg.
- `/voice-team-start [size|off]` writes through `/team`, then joins voice exactly like
  `/voice-start` (optional channel name if the argument is not a size). The `voice_team` tool
  reads or writes the setting without joining.
- `/voice-reset-agent` is a **TUI** command in `tui.tsx` (registered in `cli.json`), not the
  server plugin. It opens `DialogSelect` with every host agent and writes the choice through
  `POST /agent`; the server-side `voice_set_agent` tool applies it too, without rejoining voice.
  Both `/start` and `/agent` now also apply the agent's **per-guild** nickname and avatar
  (`guild.members.editMe`): a photo from `data/avatars/<agent>.png` or a generated colored
  initials avatar. Cosmetic and non-blocking; a 403 on Change Nickname does not stop the join.
- `teamProtocol()` (index.ts:27–42) is appended to every start/wake system prompt and to the
  `voice_join` result `hint`. It forces the OpenCode mapping (`subagent` with `background:true`;
  resume with `sessionID`) because the global `team-mode` skill is written for Devin.
- `teamFromConfig()` (index.ts:47) fills `team` when an older daemon's `/status` lacks it, so
  the plugin reports ON/2 instead of OFF before the daemon is restarted.
- The plugin ships `skills/team-mode/SKILL.md` and registers it only if no skill with id/name
  `team-mode` exists. On Wael's machine the global Devin skill wins the name match; the
  voice-session skill and the injected protocol carry the OpenCode adapter.
- Default team is 2 (doer + reviewer); the user may ask for 4 or 6. Members document
  `status/<name>.md` + `inbox/lead.md` and run the standby shell loop
  (`sleep 20; tail...`) so idle checks stay cheap.

## DAEMON LIFECYCLE
- `ensureDaemon()` (index.ts:197): read `~/.opencode/discord-voice/runtime.json` → probe
  `/health` → else spawn `node daemon/src/index.mjs --no-join`, detached, log to `daemon.log`,
  poll runtime+health every 400 ms up to 35 s, else throw. The spawn env carries
  `DISCORD_VOICE_OWNER_ID` so the daemon can follow W even when the config has no `ownerId`.
- `trimLog()` (index.ts:158) keeps `daemon.log` under `DISCORD_VOICE_LOG_MAX_BYTES` (5 MB) by
  retaining the last 4000 lines; it runs at setup, before each spawn, and every 5 minutes. The
  daemon's stderr fd is O_APPEND, so truncating/rewriting is safe.
- `NODE_CANDIDATES` = `DISCORD_VOICE_NODE`, `/opt/homebrew/opt/node@24/bin/node`, then
  `/usr/local/bin/node`, then bare `node` (index.ts:119). Node 24 is the supported runtime.
- Repo root resolution: `DISCORD_VOICE_REPO` env → `repo.json {repoRoot}` (written by
  `sync.sh install`) → `../..`; validated by `daemon/src/index.mjs` existence (index.ts:94–117).
- HTTP auth: `x-token: runtime.token` on every call and on SSE; `/health` is public.
- SSE: manual `\n\n` frame parser, reconnect backoff 1 s → 15 s cap, connects with
  `/events?claim=1` (index.ts:448); `partial` events are logged only, never injected.

## NATIVE GO LIVE (`discord_golive`)
- Independent of the voice daemon: it drives the Discord **client** through the
  Accessibility API, so it needs no token, no gateway and no voice session. Do not gate it on
  `pinnedSession`.
- Helper: `<repoRoot>/tools/native-share/share-vlc.sh` (`native-share.swift`, built by
  `build.sh`). `REPO_ROOT` comes from `repo.json`, so the installed plugin always calls the
  repo copy — never duplicate the Swift source under `plugin/`.
- Contract: helper prints one JSON report on stdout (`ok`, per-step objects, `timings`,
  `summary`), exit 0 only when the requested action was verified. `runCommand` captures
  stdout/stderr with a timeout; `goliveSummary` turns the JSON into the plain-text checklist
  the agent must see. Never replace it with "done".
- macOS only. Requires Accessibility permission for the host process, VLC, and a running
  Discord client sitting on a voice channel. `share` activates Discord briefly only when the
  target point is occluded, then restores the previous frontmost app.
- VLC fast path: if VLC already plays the requested file, it is reused (no relaunch);
  `timings.vlcMs` shows it. Full cold start is dominated by VLC launch, not by the clicks.

## SOUNDBOARD (`discord_soundboard`)
- Daemon owns it: `GET /soundboard` lists the connected guild's sounds
  (`guild.soundboardSounds.fetch()`) plus `premiumTier`/`maxSounds`, `POST /soundboard {sound}`
  resolves a name or id and calls `voiceChannel.sendSoundboardSound({soundId, guildId})`.
- No create/delete/clear route. The agent can list and play only; changing the sounds is a
  human-run Discord.js script (the 2026-12-03 mix was uploaded that way). This keeps the agent
  from wiping the guild's board while a voice session is live.
- Discord slots: 8 base, +16 per boost tier (24/36/48), surfaced as `maxSounds`.
- Requires the bot connected to voice (`voice_join`/`/voice-start`) for list/play and the pinned
  voice session owner for every action.
- Route errors come back as the daemon `error` string (403 permission, not connected, sound not
  found with the available names, slot limit reached). Do not retry-loop a 403: the bot lacks
  the permission in that guild.

## CONVENTIONS
- TS is executed from source by Bun; **no build step, no tsconfig, no typecheck**.
- **Wake word = agent name.** `start()` sends `agent` to `/start`; commands pass `input.agent`,
  `voice_join` passes `context.agent`. The daemon's `Transcript.setWakeName()` builds the
  variants. Do not hardcode "Elia" in prompts; use `result.transcript.wakeName` or the agent.
- `ctx: any` and `input: any` are the current style; the installed `@opencode/plugin` types
  are not used.
- Tool/command failures are returned as `textResult()` text, **never thrown**.
- English descriptions, French prompt payloads (`[Vocal Discord …]`).
- `setup` returns a cleanup that aborts SSE and clears the log-trim interval but **does not stop
  the daemon** (index.ts:888).

## ANTI-PATTERNS / GOTCHAS
- Do not add npm deps here: `plugin/package.json` has no dependencies by design. Native voice
  modules belong to the daemon. `plugin/package-lock.json` is stale — ignore it.
- `index.js` imports `./src/index.ts`; this only works under Bun (or Node TS-stripping), never
  assume plain Node can load it.
- `add()` catches per-command registration errors and logs them (index.ts:507–511); setup does
  not abort. A stale command handler can still survive a hot reload, so restart OpenCode when
  a command's behavior changes.
- `ensureDaemon()` can race across concurrent callers; only the daemon's own `/health`
  singleton guard prevents duplicates.
- `spawn` has no `error` listener (index.ts:213) — an ENOENT becomes an unhandled host error.
- `seen` is per plugin instance. It cannot dedupe across instances; `/claim` is the only
  cross-instance guard. Do not inject before checking `claimed`.
- Both voice modes are wake-gated in the daemon: every turn is buffered as context, only a
  wake-addressed turn is injected. `mode` is only a label in the status/system prompt;
  `voice_join`'s description says so (index.ts:748).
- Do not assume `ctx.skill` exists. Registration is wrapped in a capability check so an older
  host still loads commands/tools instead of failing setup.
- The skill file must ship inside `plugin/skills/`; `sync.sh` rsyncs it. If it is missing,
  registration logs a warning and the voice session still works without the protocol.

## DEPLOY
```bash
./sync.sh install   # rsync plugin/ -> ~/.config/opencode/plugins-v2/discord-voice/plugin
./sync.sh check     # files + repo.json + opencode.json entry + bun transpile
```
