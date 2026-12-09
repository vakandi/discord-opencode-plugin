#!/usr/bin/env node
// Readable status for the Discord voice daemon.
//
// Why a file instead of `node -e '...'` inside the restart script: those
// one-liners are long enough that a single missing brace turns the final
// report into a SyntaxError, and the restart looks failed when it is not.
//
// Usage:
//   ./scripts/voice-status.mjs                 # 5-line human report
//   ./scripts/voice-status.mjs --json          # raw /status JSON
//   ./scripts/voice-status.mjs --field wake    # wake names, comma separated
//   ./scripts/voice-status.mjs --field asr     # asr mode
//   ./scripts/voice-status.mjs --field ready   # "1" once /status answers
//   ./scripts/voice-status.mjs --field agent < reply.json   # from /agent
//   ./scripts/voice-status.mjs --field join  < reply.json   # from /start
//
// --field agent / --field join read the reply from stdin instead of the live
// daemon, so the restart script can log what the daemon answered.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const argv = process.argv.slice(2);
const field = argv.includes('--field') ? argv[argv.indexOf('--field') + 1] : null;
const raw = argv.includes('--json');
const fromStdin = field === 'agent' || field === 'join';

function fail(message) {
  process.stderr.write(`voice-status: ${message}\n`);
  process.exit(1);
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

function runtimeToken() {
  const dir = process.env.DISCORD_VOICE_STATE || join(homedir(), '.opencode', 'discord-voice');
  const file = join(dir, 'runtime.json');
  let data;
  try {
    data = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    fail(`cannot read ${file}`);
  }
  if (!data?.token) fail(`${file} has no token`);
  return data.token;
}

async function status() {
  const port = process.env.DISCORD_VOICE_PORT || '8789';
  const res = await fetch(`http://127.0.0.1:${port}/status`, {
    headers: { 'x-token': runtimeToken() },
    signal: AbortSignal.timeout(3000),
  });
  if (!res.ok) fail(`/status answered ${res.status}`);
  return res.json();
}

function describe(data) {
  const t = data.transcript || {};
  const voice = data.voice || {};
  const humans = (voice.members || []).filter((m) => !m.bot);
  return [
    `  wake    : ${(t.wakeNames || []).join(', ') || '?'}`,
    `  mode    : ${t.mode || '?'}`,
    `  voice   : ${voice.connected ? `${voice.channelName} (${humans.length} humans)` : 'not connected'}`,
    `  asr     : ${data.asr?.mode || 'none'}`,
    `  team    : ${data.team?.enabled ? `on/${data.team.size}` : 'off'}`,
  ].join('\n');
}

const data = fromStdin ? JSON.parse((await readStdin()) || '{}') : await status();

if (field === 'wake') {
  process.stdout.write((data.transcript?.wakeNames || []).join(', '));
} else if (field === 'asr') {
  process.stdout.write(String(data.asr?.mode || ''));
} else if (field === 'ready') {
  process.stdout.write('1');
} else if (field === 'agent') {
  const nick = data.identity?.nick || '?';
  const id = data.identity || {};
  const avatar = id.avatarError
    ? `error (${id.avatarError})`
    : id.avatarDeferred
      ? `deferred ${Math.ceil(id.avatarDeferred.retryAfterMs / 1000)}s`
      : id.avatarApplied
        ? `applied (${id.avatar})`
        : 'already live';
  process.stdout.write(`${data.wakeName || '?'} (${nick}, avatar ${avatar})`);
} else if (field === 'join') {
  const voice = data.voice || {};
  process.stdout.write(`${voice.guildName || '?'} / ${voice.channelName || '?'} wake=${data.transcript?.wakeName || '?'}`);
} else if (raw) {
  process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
} else {
  process.stdout.write(`voice daemon ready\n${describe(data)}\n`);
}
