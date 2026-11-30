# PLUGIN — OpenCode V2 bridge

**Purpose:** OpenCode V2 server plugin (runs in Bun). Registers 7 slash commands + 7 agent tools,
spawns/health-checks the daemon, consumes its SSE stream, injects turns into **one pinned session**.
All logic lives in `src/index.ts`; `index.js` is a one-line re-export.

## REGISTRATION (verified API shape)
- Single export: `export default { id: 'discord-voice', async setup(ctx) {...} }` (index.ts:143).
- Commands: `ctx.command.transform(editor => editor.add({ name, description, execute }))`
  (index.ts:317). `ctx.command.list()` returns `{ data: [...] }`, not an array (309).
- Tools: `ctx.tool.transform(editor => editor.add({ name, description, input, execute }))`
  (index.ts:402). `input` is a JSON Schema with `additionalProperties: false`.
- Session injection: `ctx.session.prompt({ sessionID, text, delivery: 'queue' })` — `queue`
  everywhere, never `steer`.
- 7 commands: `voice-start`/`start`, `voice-stop`/`stop`, `voice-wake`, `voice-status`,
  `voice-language`. 7 tools: `voice_speak`, `voice_status`, `voice_join`, `voice_leave`,
  `voice_listen`, `voice_language`, `voice_context`.

## SESSION ISOLATION (deliberate)
- `pinnedSession` is set only by `/voice-start` (`bind()` index.ts:155); there is **no
  last-active-session fallback**.
- Incoming turns are dropped unless `turn.owner === pinnedSession` (255) and deduped by
  `turn.id` in a bounded `seen` set (242).
- `voice_speak` refuses when `context.sessionID !== pinnedSession` (422).
- `voice_join` does not bind itself; `start()` binds and rolls back on failure (167–181).

## DAEMON LIFECYCLE
- `ensureDaemon()` (99): read `~/.opencode/discord-voice/runtime.json` → probe `/health` →
  else spawn `node daemon/src/index.mjs --no-join`, detached, log to `daemon.log`, poll
  runtime+health every 400 ms up to 35 s, else throw.
- `NODE_CANDIDATES` = `DISCORD_VOICE_NODE`, `/opt/homebrew/opt/node@24/bin/node`, then
  `/usr/local/bin/node`, then bare `node` (41). Node 24 is the supported runtime.
- Repo root resolution: `DISCORD_VOICE_REPO` env → `repo.json {repoRoot}` (written by
  `sync.sh install`) → `../..`; validated by `daemon/src/index.mjs` existence (16–37).
- HTTP auth: `x-token: runtime.token` on every call and on SSE; `/health` is public.
- SSE: manual `\n\n` frame parser, reconnect backoff 1 s → 15 s cap, `partial` events are
  logged only, never injected (262–306).

## CONVENTIONS
- TS is executed from source by Bun; **no build step, no tsconfig, no typecheck**.
- `ctx: any` and `input: any` are the current style; the installed `@opencode/plugin` types
  are not used.
- Tool/command failures are returned as `textResult()` text, **never thrown**.
- English descriptions, French prompt payloads (`[Vocal Discord …]`).
- `setup` returns a cleanup that aborts SSE but **does not stop the daemon** (562).

## ANTI-PATTERNS / GOTCHAS
- Do not add npm deps here: `plugin/package.json` has no dependencies by design. Native voice
  modules belong to the daemon. `plugin/package-lock.json` is stale — ignore it.
- `index.js` imports `./src/index.ts`; this only works under Bun (or Node TS-stripping), never
  assume plain Node can load it.
- Commands are skipped if the name already exists (319): after a hot reload, the old handler
  can survive. Restart OpenCode when a command's behavior changes.
- `ensureDaemon()` can race across concurrent callers; only the daemon's own `/health`
  singleton guard prevents duplicates.
- `spawn` has no `error` listener (105) — an ENOENT becomes an unhandled host error.

## DEPLOY
```bash
./sync.sh install   # rsync plugin/ -> ~/.config/opencode/plugins-v2/discord-voice/plugin
./sync.sh check     # files + repo.json + opencode.json entry + bun transpile
```
