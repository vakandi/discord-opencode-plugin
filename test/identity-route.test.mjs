import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const HTTP_URL = new URL('../daemon/src/http.mjs', import.meta.url).href;

// Proves the two agent-selection entry points call the identity hook:
//   POST /agent  -> TUI /voice-reset-agent and voice_set_agent
//   POST /start  -> /voice-start, /voice-team-start and voice_join
test('/agent and /start both apply the selected agent identity', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'discord-voice-identity-'));
  const scriptPath = path.join(home, 'probe.mjs');
  const script = `
import { HttpApi } from ${JSON.stringify(HTTP_URL)};

const applied = [];
const cfg = {
  teamMode: true,
  teamSize: 2,
  language: 'en',
  wakeAliases: [],
  identities: {},
  guildId: '',
  channel: '',
};
const voice = {
  status: () => ({ connected: true }),
  start: async () => ({ connected: true }),
  setListen: () => true,
  applyIdentity: async (agent) => {
    applied.push(agent);
    return { ok: true, agent };
  },
};
const transcript = {
  wakeNames: ['elia'],
  wakeName: 'elia',
  owner: null,
  mode: 'off',
  voice: null,
  status() { return { mode: this.mode, owner: this.owner, voice: this.voice, wakeNames: this.wakeNames }; },
  recent: () => [],
  setWakeNames(names) { this.wakeNames = names; this.wakeName = names[0]; },
  setOwner(owner) { this.owner = owner; },
  setVoice(voice) { this.voice = voice; },
  setMode(mode) { this.mode = mode; },
  on() {},
  off() {},
};
const api = new HttpApi({
  cfg,
  runtime: { port: 0, token: 'test-token' },
  asr: { mode: 'test', lastError: null },
  voice,
  transcript,
});
await api.start();
const base = \`http://127.0.0.1:\${api.server.address().port}\`;
const post = async (route, body) => {
  const res = await fetch(base + route, {
    method: 'POST',
    headers: { 'x-token': 'test-token', 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
};
const agent = await post('/agent', { agent: 'refund-ops' });
const start = await post('/start', { agent: 'gilfoyle', sessionID: 'ses_test', mode: 'live' });
await api.close();
console.log(JSON.stringify({ applied, agent, start }));
`;

  fs.writeFileSync(scriptPath, script);
  try {
    const raw = execFileSync(process.execPath, [scriptPath], {
      env: { ...process.env, HOME: home },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 20_000,
    });
    const out = JSON.parse(raw.trim());
    assert.deepEqual(out.applied, ['refund-ops', 'gilfoyle']);
    assert.equal(out.agent.status, 200);
    assert.equal(out.agent.body.identity.agent, 'refund-ops');
    assert.equal(out.start.status, 200);
    assert.equal(out.start.body.identity.agent, 'gilfoyle');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
