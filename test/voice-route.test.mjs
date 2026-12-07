import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const HTTP_URL = new URL('../daemon/src/http.mjs', import.meta.url).href;

// Proves the session voice routes:
//   GET  /voices -> catalog with gender and the current selection
//   POST /voice  -> canonical id or name, stored in Transcript
//   POST /start  -> clears the previous session's voice so each session picks
test('/voices and /voice expose and pin the session voice', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'discord-voice-catalog-'));
  const scriptPath = path.join(home, 'probe.mjs');
  const script = `
import { HttpApi } from ${JSON.stringify(HTTP_URL)};

const cfg = {
  teamMode: true,
  teamSize: 2,
  language: 'fr',
  wakeAliases: [],
  identities: {},
  guildId: '',
  channel: '',
};
const voice = {
  status: () => ({ connected: false }),
  start: async () => ({ connected: true }),
  setListen: () => true,
  applyIdentity: async (agent) => ({ ok: true, agent }),
};
const transcript = {
  mode: 'off',
  owner: null,
  voice: null,
  wakeNames: ['elia'],
  wakeName: 'elia',
  status() {
    return { mode: this.mode, owner: this.owner, voice: this.voice, wakeNames: this.wakeNames };
  },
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
const request = async (route, init = {}) => {
  const res = await fetch(base + route, {
    ...init,
    headers: { 'x-token': 'test-token', 'content-type': 'application/json', ...(init.headers || {}) },
  });
  return { status: res.status, body: await res.json() };
};
const voices = await request('/voices');
const set = await request('/voice', { method: 'POST', body: JSON.stringify({ voice: 'Henri' }) });
const selectedAfterSet = transcript.voice?.id;
const bad = await request('/voice', { method: 'POST', body: JSON.stringify({ voice: 'nope' }) });
const start = await request('/start', {
  method: 'POST',
  body: JSON.stringify({ agent: 'gilfoyle', sessionID: 'ses_test', mode: 'live' }),
});
const selectedAfterStart = transcript.voice;
await api.close();
console.log(JSON.stringify({ voices, set, selectedAfterSet, bad, start, selectedAfterStart }));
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
    assert.equal(out.voices.status, 200);
    assert.equal(out.voices.body.ok, true);
    assert.ok(out.voices.body.voices.length >= 30);
    const henri = out.voices.body.voices.find((voice) => voice.id === 'fr-FR-HenriNeural');
    assert.equal(henri.gender, 'male');
    assert.equal(henri.language, 'fr-FR');

    assert.equal(out.set.status, 200);
    assert.equal(out.set.body.voice.id, 'fr-FR-HenriNeural');
    assert.equal(out.set.body.voice.name, 'Henri');
    assert.equal(out.selectedAfterSet, 'fr-FR-HenriNeural');

    assert.equal(out.bad.status, 400);
    assert.equal(out.bad.body.ok, false);

    assert.equal(out.start.status, 200);
    assert.equal(out.selectedAfterStart, null);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
