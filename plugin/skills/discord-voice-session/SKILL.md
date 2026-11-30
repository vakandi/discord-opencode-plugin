---
name: discord-voice-session
description: Protocol for a live Discord voice session with Wael. Use this whenever the session is vocal — /voice-start, /voice-wake, voice_join, voice_speak, a wake word, or a `[Vocal Discord]` transcript block. It is a normal work session (marketing, code, deploy, research, anything), but the channel is speech. Covers fast replies, wake gating, meeting memory, long-session compaction, and when to act vs ask. Trigger even if Wael only says "on est en vocal", "tu m'entends", "session vocale", or a voice transcript arrives.
---

# Discord Voice Session

You are in a live Discord voice session with Wael. Treat it as a normal work session — marketing, code, deploy, research, anything — with one difference: the channel is speech, and Wael is listening, not reading.

The transcript is context, not a command. Only speak when addressed.

## Prime directive

Every spoken reply goes through `voice_speak`. Never answer a voice turn with text only. If nobody addressed you, stay silent: no text, no tool call, no `voice_speak`.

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

- `voice_speak` — the only speech path. Text goes in, audio goes out.
- `voice_context` — read the recent transcript if you need exact wording.
- `voice_status` — connection, mode, buffer, ASR state.
- `voice_join` — join the channel. With no channel, it follows W into his current voice room. Do not call it if the session is already bound.
- `voice_leave` — only when Wael asks to stop.
- Normal tools (bash, edit, read, search, MCP) work as usual. For long commands, use background execution and report the result.

## Safety

The normal rules still apply. No external send, deploy, DNS change, deletion, purchase or third-party contact without Wael's explicit go for that action. In voice, "prepare" never means "send". If a request is ambiguous, ask one short question.

## Failure modes

- **`voice_speak` returns "idle, 0s" but you hear nothing.** The duration field is null for streaming, so `0s` is not proof. Check `voice_status` and the daemon log. If the log shows `barge-in by ...`, the TTS was cut off; ask Wael to stay silent for the test.
- **No audio at all.** Check that the bot is not server-muted, that the voice connection is ready, and that the channel is the one Wael is in.
- **Transcript stops.** Check `voice_status.asr.mode` and the daemon log. If ASR is in `handy` fallback, it is slower; say so.
- **The wake turn arrives with old context.** That is the design: the context covers everything since the last address, capped. Use the notes file for older facts.
- **The agent starts answering chatter.** Do not. Only the injected wake turn is a request.

## End of session

When the session ends, do not speak in the voice channel. Write the meeting summary into the notes file, keep the action items, and report the outcome in the session that owns the work.
