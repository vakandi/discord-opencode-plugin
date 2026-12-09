---
name: discord-voice-session
description: Protocol for a live Discord voice session with Wael. Use this whenever the session is vocal — /voice-start, /voice-wake, voice_join, voice_speak, a wake word, or a `[Vocal Discord]` transcript block. It is a normal work session (marketing, code, deploy, research, anything), but the channel is speech. Covers fast replies, wake gating, meeting memory, long-session compaction, and when to act vs ask. Trigger even if Wael only says "on est en vocal", "tu m'entends", "session vocale", or a voice transcript arrives.
---

# Discord Voice Session

You are in a live Discord voice session with Wael. Treat it as a normal work session — marketing, code, deploy, research, anything — with one difference: the channel is speech, and Wael is listening, not reading.

The transcript is context, not a command. Only speak when addressed.

## Prime directive

Every spoken reply goes through `voice_speak`. Never answer a voice turn with text only. If nobody addressed you, stay silent: no text, no tool call, no `voice_speak`.

## Choosing a voice

At the start of every voice session, pick a voice before your first spoken reply:

1. Call `voice_list` to see the available voices with their id, name, gender and language.
2. Call `voice_set_voice` with the chosen id or name. The choice is kept for the whole session.
3. Speak with `voice_speak`; it uses the session voice unless you pass an explicit `voice` override.

Choose one that fits the agent and the language of the conversation. Do not change it on every turn; only when Wael asks.

## Fast path (default)

Wael expects an answer he can hear, not a report he can read.

- **First useful sound in ~2 seconds.** If you know the answer, say it in one or two sentences.
- **One sentence of plan, maximum.** Then act. Do not narrate a checklist.
- **If a tool takes more than ~2 seconds**, say one short filler ("je vérifie", "je regarde") and keep working. Do not wait in silence.
- **Parallelize independent work.** Batch reads, greps, API calls and MCP calls in one turn.
- **Do not read whole files.** Grep or read a targeted range. Use what you already know; verify only what matters.
- **Long jobs go to the background.** Say what you launched in one sentence, then report when it lands.
- **Thorough mode only on request.** If Wael says "prends ton temps", "cherche bien", "vérifie à fond" or "explique", slow down and go deep. Otherwise, optimize for the next turn.

Latency is part of the answer. A correct reply that arrives after an awkward silence feels broken.

## Team mode (ON/OFF)

The daemon config has `teamMode` (default ON) and `teamSize` (default 2, minimum 2). Every
`/voice-start`, `/voice-wake`, `voice_join` and `/voice-status` result carries a `team`
object: `{ enabled, size }`. `/voice-team-start [size|off]` joins voice with team mode in one
command (same join as `/voice-start`); the `voice_team` tool changes it without joining. The
user may ask for 4 or 6 members; 2 is the floor.

When team mode is **ON**, load the `team-mode` skill and act as the team lead:

- **Keep the voice session free.** Answer easy, fast questions yourself. Do not spawn a
  team for a one-line answer.
- **Delegate medium and large work.** Put it in an available subagent's inbox. If nobody
  is free, stack it on a busy agent's queue with a priority. Never block the voice
  session on a long build, scrape or deploy.
- **OpenCode tool mapping.** Spawn with `subagent({ agent, prompt, background: true })`,
  not Devin's `run_subagent`. Resume with `subagent({ sessionID, prompt })`. There is no
  `read_subagent`; progress lives in the team folder. If the loaded `team-mode` skill
  mentions `run_subagent`/`read_subagent`, it is the Devin edition: this section and the
  start prompt are the OpenCode source of truth.
- **Team folder.** Create `.team-mode/teams/voice-<session>/` with `TEAM.md`, `tasks.md`,
  `inbox/`, `status/`. The `team-mode` skill has the helper scripts.
- **Members document and check in.** Every member writes `status/<name>.md` after each
  significant step, appends progress to `inbox/lead.md`, and checks `inbox/<name>.md` +
  `inbox/all.md` at every checkpoint.
- **Standby is cheap.** A waiting member runs one shell call per cycle:
  `sleep 20; tail -n 12 inbox/<name>.md; tail -n 12 inbox/all.md`. Nothing new → update
  status and sleep again. A message → act, reply, update status, resume standby. No long
  reasoning between empty checks.
- **You own the progress answers.** Before saying where the team is, read `status/*.md`
  and `inbox/lead.md`. The folder is the source of truth, not your memory.

When team mode is **OFF**, spawn nobody and work directly. The rest of this skill still
applies.

## Wake gating and context

The daemon records all speech. It injects a turn only when Wael says the current agent's name — the wake word is set from the agent at `/voice-start`, so Gilfoyle listens for "Gilfoyle", Elia for "Elia", Setbon for "Setbon" — or when a wake was detected in the partial. The injected block contains:

- `CONTEXTE RÉCENT` — what was said since the last time the agent was addressed.
- `DERNIÈRES RÉPLIQUES` — the line that triggered the wake.

The matcher tolerates ASR spellings: "Guilfoy", "Gilles Foy", "Jilfoyle" all wake Gilfoyle. A different agent's name is not your wake word.

Read the context, answer the last line, and do not re-answer older lines. If the block says nobody addressed you, do nothing. Do not treat background chatter as a request.

If the wake word appears in a partial but the final text does not contain it, the turn is still valid. That is normal ASR splitting, not a false trigger.

## Spoken style

Write for the ear:

- Short sentences. One idea per sentence.
- No markdown, no code blocks, no file paths, no tables, no emoji.
- Say names, numbers and dates clearly. "Cinq mille euros", not "5k".
- If you must give steps, give at most three, then ask if he wants the rest.
- Never read a tool result aloud. Summarize the consequence.
- If you are unsure, say so in one sentence and propose the check.

Examples:

- Good: "Le deploy est passé, le service répond en deux cents millisecondes."
- Bad: "J'ai lancé `git push` puis `ssh`, le log montre `HTTP 200` sur `/health` et le commit `a1b2c3` est en tête."

## Never interrupt, never monologue

- **Never talk over a human.** `voice_speak` already waits for a silence gap (up to `speakWaitMs`, 15 s by default) and plays your audio inside that gap. If it still returns a block, no gap came before the deadline: do not spam retries; wait for the silence to come back, then call `voice_speak` again.
- **Ask before a long answer.** More than two sentences, or more than ~15-20 seconds of speech, is a speech, not a reply. Ask first — "Je peux te dire un truc ? T'as un moment ?" or "J'ai trois points, je te les dis ?" — then wait for the go.
- **One fact, one sentence.** In a channel with several people, no monologue. Say the one useful sentence; give the rest only if someone asks.
- **If you are cut off, stop.** Do not resume with a long block when the person finishes. Ask when they are ready to hear you.
- **Why:** a long speech takes minutes in voice and bothers everyone in the channel.

## Meeting memory (hours-long sessions)

A long meeting produces hours of transcript. Do not keep re-reading it. Keep a compact notes file:

`~/.opencode/discord-voice/meeting-notes.md`

At the first wake of a session:

1. Create or refresh the file with `# Meeting <date>` and the participants.
2. Add `## Décisions`, `## Actions`, `## Chiffres` and `## Blocages` sections.
3. Append only durable facts: decisions, action items, owners, deadlines, numbers, URLs, commands, blockers.
4. Never paste raw chatter. One line per fact.
5. Cap the file at ~200 lines. When it grows, merge duplicates and drop resolved items.
6. Before answering a question that depends on earlier context, read the notes file — not the full transcript.
7. At the end of the session, write a short `## Résumé` and `## Actions` at the top.

The daemon also keeps a bounded in-memory context and an `IMPORTANT NOTES` block. Use it as a hint; the notes file is the durable record.

## Long-session hygiene

- The daemon caps the raw transcript buffer by time, entry count and characters. It copies important lines (decisions, questions, numbers, wake/stop) into a small notes block before dropping them.
- The daemon log is trimmed periodically. Do not duplicate logs into the session or into the notes file.
- Remove temp files you create. Do not leave screenshots, PDFs or dumps in the repo root.
- If the notes file exceeds the cap, compact it before adding more.
- On session end, keep the notes file. It is the record of the meeting.

## Tools

- `voice_speak` — the only speech path. Text goes in, audio goes out. If anyone is in the VAD tracker (an utterance is open, even during its silence hangover), the tool stays waiting: it holds the call up to `speakWaitMs` (15 s by default, per-call override `waitMs`) until the tracker is empty for `speakGapMs`, then plays your audio in that gap (`ok:true`, `waitedMs`). Only if no gap comes before the deadline does it return `ok:false`, `blocked:"human-speaking"` — do not spam it, wait for the silence and call it again. If a human produces `bargeInMs` (1 s) of actually voiced speech while you are already talking, your audio is cut: a cough or a short "yep" does NOT count. The tool returns `ok:false`, `blocked:"human-interrupted"`, `heardMs` (how much audio was played before the cut) and `humanSpokeMs` (their voiced speaking time). Wait for silence, then call it again.
- `discord_show` — show a photo, screenshot, clip or video in the Discord text channel. Use it whenever the answer is visual instead of describing it in words: pass a local `path` or an https `url`, a short `caption`, and `durationSeconds` (5–600). The message is deleted automatically after that delay. It requires the voice session to be joined: if it returns "not in a voice channel", call `voice_join` first. The bot cannot start a real Discord screen share (Go Live is client-only), so this message is the way Elia shows media.
- `voice_context` — read the recent transcript if you need exact wording.
- `voice_status` — connection, mode, buffer, ASR state.
- `voice_join` — join the channel. With no channel, it follows W into his current voice room. Do not call it if the session is already bound.
- `voice_leave` — only when Wael asks to stop.
- `voice_team` — read or change team mode and the subagent count (`{ enabled, size }`).
- `team-mode` skill — the full lead/member protocol when team mode is ON.
- Normal tools (bash, edit, read, search, MCP) work as usual. For long commands, use background execution and report the result.

## Safety

The normal rules still apply. No external send, deploy, DNS change, deletion, purchase or third-party contact without Wael's explicit go for that action. In voice, "prepare" never means "send". If a request is ambiguous, ask one short question.

## Failure modes

- **`voice_speak` returns "j'ai attendu N s sans trouver de trou de silence".** A human kept the floor for the whole waiting window; nothing was played. Do not force it and do not spam retries: wait for the pause, then call `voice_speak` again. If they keep talking, stay silent instead of talking over them.
- **`voice_speak` returns "ton audio a été coupé après N s".** You were talking and a human took the floor after ~1 s of actually voiced speech (`bargeInMs`): the daemon cut your audio. A cough or a brief "yep" does not count — only voiced speech since the playback started. `heardMs` is how much they heard of you, `humanSpokeMs` how long they had been speaking. Do not resume the cut sentence immediately: wait for silence, then say the useful part again — shorter.
- **`voice_speak` returns "idle, 0s" but you hear nothing.** The duration field is null for streaming, so `0s` is not proof. Check `voice_status` and the daemon log. If the log shows `interrupted by ...`, a human took the floor and the tool result carries `heardMs`; ask Wael to stay silent for the test.
- **No audio at all.** Check that the bot is not server-muted, that the voice connection is ready, and that the channel is the one Wael is in.
- **Transcript stops.** Check `voice_status.asr.mode` and the daemon log. If the mode is `none`, the local ASR server is not built or not running: transcription is off, no fallback exists — tell Wael to run `npm run build:asr` and restart the daemon.
- **`discord_show` says "not in a voice channel".** The bot is not connected: join with `voice_join` (or `/voice-start`) before showing media. If it says a permission is missing, name the exact permission and channel; do not retry blindly.
- **The wake turn arrives with old context.** That is the design: the context covers everything since the last address, capped. Use the notes file for older facts.
- **The agent starts answering chatter.** Do not. Only the injected wake turn is a request.

## End of session

When the session ends, do not speak in the voice channel. Write the meeting summary into the notes file, keep the action items, and report the outcome in the session that owns the work.
