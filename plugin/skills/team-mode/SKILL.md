---
name: team-mode
description: >-
  Mandatory team orchestration for an OpenCode voice session. Spawn parallel specialist
  subagents with the `subagent` tool, coordinate through a shared filesystem mailbox
  (inbox/status/tasks files), keep the main voice session free and responsive, and make
  every member document its work and check its inbox very regularly. Use whenever team mode
  is ON for a voice session, the user says "team-mode", "team mode", "assemble a team",
  "bring in @X and @Y", "multi-agent", "parallel specialists", or asks for extra workers.
  Default team size is 2 (doer + reviewer); minimum 2. The user may ask for 4 or 6.
argument-hint: "<task to accomplish as a team>"
triggers:
  - user
  - model
---

# Team Mode — OpenCode Voice Edition

> **MANDATORY WHEN ON** — If the daemon reports `team.enabled: true`, team mode is ON for
> this voice session. There is no "too small" exemption: the minimum viable team is
> **2 members** (one doer + one reviewer). Scale the specialist count to the work, never
> the process to zero. If the user turns team mode OFF, work directly and spawn nobody.

> **You are the TEAM MANAGER (lead).** You orchestrate. You do not do all the work
> yourself. Your job: form the team, keep the mailbox moving, integrate their output,
> verify on disk, and stay available for the voice conversation.

This is the OpenCode port of the `team-mode` skill. The global copy is written for Devin
and uses `run_subagent` / `read_subagent`. In OpenCode the spawn tool is `subagent`, and
the mailbox is still a filesystem. Never call a Devin tool that does not exist here.

---

## 1. OpenCode facts (do not assume otherwise)

- **Spawn:** `subagent({ agent, description, prompt, background: true })`.
  `background: true` returns immediately and lets several members work in parallel.
  The result contains a `sessionID`; record it in `TEAM.md` or `tasks.md`.
- **Resume:** `subagent({ sessionID: "<ses...>", prompt: "<new instruction>", background: false })`.
  This continues the same member conversation. It blocks the lead, so batch resumes.
- **Read output:** a background member notifies the parent when it finishes. There is no
  `read_subagent`; the final response and the sessionID are the handle. For progress,
  read the member's `status/<name>.md` and `inbox/lead.md` — not its transcript.
- **Agent-to-agent messaging:** no native channel. The shared filesystem mailbox is the
  only reliable channel. `subagent` resume is a push, but it is blocking; use it for
  corrections and review rounds, not casual chat.
- **Nesting:** do not rely on a member spawning its own subagents. Treat members as leaf
  workers. If a member needs a specialist, it asks the lead through the mailbox.
- **Skills in members:** uncertain. Never depend on a member invoking a skill. Embed the
  full member protocol inline in every member prompt (template in §4).
- **Voice priority:** the main session is the voice session. It must answer easy things
  fast and never block on a long job. Delegation is what keeps it available.

**Mailbox root:** `${TEAM_MODE_DIR:-$PWD/.team-mode}/teams/<slug>/`.
If the cwd is not a project (for example the home directory), use
`~/.opencode/team-runs/<slug>/` and tell the user where the run lives.

```
<teamdir>/
  TEAM.md            # mission, roster, sessionIDs, ground rules — lead writes once
  tasks.md           # task board — ONLY the lead edits
  inbox/<name>.md    # append-only messages addressed TO <name> (peers + lead append)
  inbox/all.md       # broadcast — every member reads it
  inbox/lead.md      # messages TO the lead
  status/<name>.md   # each member rewrites ONLY its own file: STATE + task + last update
  check-inbox.sh     # member standby helper (lead creates once)
  poll-team.sh       # lead poll helper (lead creates once)
```

Message format (append one block per message):

```markdown
### <ISO-time> FROM: <member> TO: <member|all|lead> RE: task-<n>
<body, under 2 KB: findings, file paths, questions, blockers, evidence>
```

---

## 2. The 7 stages (mandatory order)

### Stage A — Discovery (lead, before spawning)

1. Restate the real problem in one paragraph. List hidden requirements, constraints and
   edge cases.
2. Inspect the actual environment: `ls`, read key files, `git status`, existing
   conventions. Use `read`, `grep` and `shell`. For broad research, spawn an `explore`
   member only after you understand enough to aim it.
3. Decide acceptance criteria: how will you prove the task is done? Tests pass, file
   exists, endpoint returns X, screenshot shows Y, command output matches Z.

### Stage B — Team formation

1. Pick the smallest effective team. Default is **2** (doer + reviewer). The user may ask
   for 4 or 6; honor that count. Never go below 2 when team mode is ON. Cap at 12.
2. Create the team dir, `TEAM.md`, `tasks.md`, empty inbox/status files, and the two
   helper scripts from §5.
3. Spawn all members with `subagent({ background: true })` in one parallel batch. Each
   `prompt` MUST contain the full member protocol from §4 — members cannot ask you
   questions mid-flight except through the mailbox.
4. Record every returned `sessionID` in `TEAM.md` under the member's name. You need it
   for resume and review.

### Stage C — Collaborative planning

- Give every member its task AND enough shared context: file paths, conventions,
  acceptance criteria, teamdir path, exclusive file ownership.
- Require each member to post a short **plan + risks** to `inbox/lead.md` within its first
  steps, and to read `inbox/all.md`.
- Poll the team folder with `poll-team.sh` and resolve cross-member dependencies **before**
  implementation collides. If two members need each other's output, sequence the tasks
  (`blockedBy` in `tasks.md`) or have them agree an interface through the mailbox first.
- Challenge shallow plans: append a message to the member's inbox and resume it with a
  correction if it is already parked.

### Stage D — Parallel execution

- Members work concurrently in the background. You keep working too: integration prep,
  your own share, the verification harness, docs. Do not idle-poll.
- **Communication cadence:** members check `inbox/<self>.md` + `inbox/all.md` at every
  natural checkpoint (before starting, after each significant step, before declaring
  done). They also check while on standby, every 20–30 seconds, with the helper script.
- You poll every ~20–60 seconds during active phases with `poll-team.sh`. Read
  `status/*.md` and `inbox/lead.md`; do not read every member transcript.
- Members message peers directly by appending to `inbox/<peer>.md`. **You are not a
  message router.** Step in only for conflicts, dependencies, or blocked members.
- If a member finishes and you need more from it, resume it with its `sessionID`. Batch
  resumes deliberately; each one blocks the lead.

### Stage E — Continuous review

- When a member reports done (`STATE: done` + inbox message), **verify on disk yourself**.
  Never trust the claim alone: run the command, read the file, check the diff.
- Assign cross-review: member A's output is reviewed by member B (or a dedicated
  reviewer). Reviewers post concrete findings (`file:line`, severity) to the author's
  inbox and to `inbox/lead.md`.
- Send corrections to the responsible member's inbox while it still runs, or resume it
  after completion. Require re-verification, not promises.

### Stage F — Integration

- You consolidate: resolve file conflicts, run the real verification commands (build,
  tests, lint, typecheck, whatever the project uses), run regression checks.
- If integration reveals failures, find the root cause, assign the fix to the right
  member through the mailbox or a resume, and re-verify. No superficial patches to make
  the board look green.

### Stage G — Final delivery

Report to the user, in voice if the session is vocal:
- What was completed, with evidence: test output, file paths, command results.
- Team roster: which agents ran, what each owned, which `sessionID`s.
- Key decisions and disagreements resolved, and how.
- Verification results.
- Honest limitations and anything unverified.

---

## 3. Team composition and sizing

Default: **2** members. The user can ask for 4 or 6; honor the requested number, floor 2,
cap 12. Pick the most specific available agent for the work.

- `explore` — read-only research, cheap. Never assign it write tasks.
- `general` — write-capable generic worker. Good default doer.
- `gilfoyle` — backend/frontend code, FastAPI, React, shell, debugging.
- `picasso` — frontend UI, React, Tailwind, motion.
- `elia` — orchestrator/generalist for business and cross-tool work.
- `refund-ops`, `boxeur-expert`, `refund-hunter` — refund/RMA/boxing work.
- `googlebot`, `elia-saas-seo`, `vcam-seo` — SEO and crawling.
- `setbon` — marketing and conversion.
- `pentester`, `cve-hunter` — authorized security work only.
- `app-clone-factory`, `app-qa-store-gate` — app factory work.

Rules:
- Prefer a specialist over `general` when one matches. Personas carry real expertise.
- Give every writer **exclusive file/dir ownership**. Two members editing the same file is
  a collision. State ownership in `TEAM.md` and in each member's prompt.
- For a review-only member, assign `explore` or a specialist and tell it not to write
  outside its review notes.
- If no specialist fits, use `general` and put the domain context in the prompt.

---

## 4. Mandatory member prompt template

Every `subagent` prompt MUST embed this protocol. Fill `{...}`. A member that does not
know the mailbox protocol works in isolation and fails silently.

```text
You are "{name}", a MEMBER of the OpenCode team "{slug}". The team manager (lead) is the
parent agent that spawned you. Team dir: {teamdir}

TEAM PROTOCOL — mandatory, violations = your work is lost:
1. FIRST read {teamdir}/TEAM.md, {teamdir}/tasks.md, {teamdir}/inbox/all.md, and
   {teamdir}/inbox/{name}.md. Find your assignment and your exclusive file ownership.
2. Write your plan and risks to {teamdir}/inbox/lead.md using the message format:
   ### <ISO-time> FROM: {name} TO: lead RE: task-<n>
   <plan, risks, files you will touch>
3. Do ONLY your assigned task. Your exclusive files: {paths}. Do not touch files owned by
   others. If you need a file another member owns, ask through the mailbox.
4. CHECKPOINTS: before starting, after each significant step, and before declaring done,
   re-read {teamdir}/inbox/{name}.md and {teamdir}/inbox/all.md. Messages there are binding.
   After each significant step, update {teamdir}/status/{name}.md and append a one-line
   progress message to {teamdir}/inbox/lead.md.
5. TO MESSAGE someone: append a block to {teamdir}/inbox/{target}.md where target is a
   member name, "all", or "lead". NEVER just write text in your reply — the team cannot
   see it. Format:
   ### <ISO-time> FROM: {name} TO: <target> RE: task-<n>
   <body>
   To reach multiple people, append the same block to each inbox file, or use
   TO: all → append to inbox/all.md.
6. STATUS: keep {teamdir}/status/{name}.md updated (rewrite the whole file):
   STATE: planning|working|blocked|review|done|standby
   TASK: <task-id>
   UPDATE: <one line, ISO time>
   NOTE: <blocker/question if any>
7. WHEN DONE: verify your own work (run the real commands), set STATE: done in your status
   file, and append a completion message to inbox/lead.md with evidence (commands run,
   results, file paths). Then stop working; do not idle-loop forever.
8. If BLOCKED: set STATE: blocked, explain precisely what you need in inbox/lead.md, and
   message the peer who can help directly if you know who.
9. Peer review: if asked to review another member's work, read their files, then append
   findings (file:line, severity) to THEIR inbox file and to inbox/lead.md.
10. STANDBY / WAITING FOR WORK: after your first task, or whenever you have no active
    assignment, do not sit idle and do not write long reasoning. Run ONE shell call:
      bash {teamdir}/check-inbox.sh {teamdir} {name} 20
    It sleeps 20 seconds, then prints the tail of your inbox and inbox/all.md.
    - No new message: rewrite status/{name}.md with STATE: standby + UPDATE time, then run
      the same command again with 30 seconds. Repeat.
    - New message: act on it, reply through the correct inbox, update status, then resume
      the standby command.
    If the helper script is missing, run the same sleep/tail commands inline.
    Never run an infinite `while true` loop in one shell call: you must return to the
    agent so you can act on the messages. One short cycle per tool call.
11. BROWSER: before your first browser call, load the `browser-choice` skill. If you
    browse, create your own session with a unique tab group `{name}` and never reuse
    another member's session or tab group.

Your task: {task description with acceptance criteria}
Shared context: {relevant paths, conventions, decisions already made}
```

---

## 5. Helper scripts (lead creates once in Stage B)

These two scripts are the "simple shell tool" that keeps standby cheap. They print only
what a member or the lead needs, so a 20-second check costs a handful of lines.

```bash
mkdir -p "$TEAMDIR/inbox" "$TEAMDIR/status"

cat > "$TEAMDIR/check-inbox.sh" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
TEAMDIR="${1:?teamdir}"
NAME="${2:?name}"
SLEEP="${3:-20}"
sleep "$SLEEP"
echo "== $NAME $(date -u +%FT%TZ) =="
echo "-- inbox/$NAME.md"
tail -n 12 "$TEAMDIR/inbox/$NAME.md" 2>/dev/null || true
echo "-- inbox/all.md"
tail -n 12 "$TEAMDIR/inbox/all.md" 2>/dev/null || true
EOF

cat > "$TEAMDIR/poll-team.sh" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
TEAMDIR="${1:?teamdir}"
SLEEP="${2:-20}"
sleep "$SLEEP"
echo "== TEAM $(date -u +%FT%TZ) =="
for f in "$TEAMDIR"/status/*.md; do
  [ -e "$f" ] || continue
  echo "--- $(basename "$f")"
  grep -E '^(STATE|TASK|UPDATE|NOTE):' "$f" || true
done
echo "== LEAD INBOX =="
tail -n 30 "$TEAMDIR/inbox/lead.md" 2>/dev/null || true
EOF

chmod +x "$TEAMDIR/check-inbox.sh" "$TEAMDIR/poll-team.sh"
```

The lead's polling command is:

```bash
bash "$TEAMDIR/poll-team.sh" "$TEAMDIR" 20
```

The member's standby command is:

```bash
bash "$TEAMDIR/check-inbox.sh" "$TEAMDIR" "<name>" 20
```

If a member's shell tool cannot run a script, it runs the same commands inline:

```bash
sleep 20
tail -n 12 "$TEAMDIR/inbox/<name>.md"
tail -n 12 "$TEAMDIR/inbox/all.md"
```

---

## 6. Lead operating loop (voice session)

```
STAGE B: mkdir -p teamdir/{inbox,status}; write TEAM.md, tasks.md, helper scripts
         spawn N × subagent(background=true) in ONE batch → collect sessionIDs
STAGE C: poll every ~20s with poll-team.sh; resolve dependencies; unblock members
STAGE D: keep polling; answer lead-bound questions; members message each other directly
         keep the voice session free: easy answers yourself, medium/large work delegated
STAGE E: on STATE: done → verify on disk → assign cross-review via inbox/resume
STAGE F: integrate, run the full verification suite yourself
STAGE G: report in voice (or text if the session is not vocal)
CLEANUP:  keep the team dir as the run record. Delete only if the user asks.
```

Voice-session rules for the lead:
- Answer easy/fast questions yourself, immediately. Do not spawn a team for "what time is
  it" or "say that again".
- As soon as a task is medium or large, delegate it to an available member's inbox. If no
  member is free, stack it on a busy member's queue with a clear priority and deadline.
- Never block the voice session on a long build, scrape or deploy. Launch it, say one
  sentence, and report when the team folder shows completion.
- Before answering "where are we?" or "what is X doing?", read `status/*.md` and
  `inbox/lead.md`. The team folder is the source of truth, not your memory.
- Keep the main session's context light: read the compact poll output, not every member
  transcript.

---

## 7. Honest limitations

- **The mailbox is pull-based.** A member sees messages only when it checkpoints. Instruct
  dense checkpointing; for an urgent correction of a running member, append to its inbox
  and wait for its next cycle, or resume it after it parks.
- **Background permissions:** unapproved tools may be denied to background members. If a
  member reports denials, resume it in the foreground to grant, or do that step yourself.
- **No shared context window:** members do not see your conversation or each other's
  transcripts — only files and their own prompt. Write complete context into `TEAM.md`,
  `tasks.md` and every member prompt.
- **Cost:** every member is a full agent session. Start with 2; expand to 4 or 6 only when
  the work is genuinely parallel. A bigger team is not a better team.
- **Append races:** two members appending to the same inbox file at the same instant can
  interleave rarely. Messages are small appends and atomic in practice; if corruption
  appears, rewrite the file cleanly and notify the members.
- **Resume is blocking.** Batch resumes and do them while the voice conversation is quiet.

---

## 8. Anti-patterns (never do these)

- Spawning agents with vague prompts like "help with the project". Every prompt needs
  task, ownership, protocol and acceptance criteria.
- Treating `subagent` as fire-and-forget delegation. Team mode is mailbox traffic +
  cross-review + lead integration.
- Letting two members own the same files.
- Declaring done because a member said done. Verify on disk yourself.
- Skipping Stage C planning because "the task is obvious". Obvious tasks hide the most
  assumptions.
- Idling while members work. You have your own share: integration prep, verification
  harness, docs.
- Making the voice user wait in silence while you poll. Say "je vérifie" and keep the
  conversation alive.
- Spawning more than the configured team size. Default 2, user may ask 4 or 6, minimum 2.
