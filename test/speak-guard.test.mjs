import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const HTTP_URL = new URL('../daemon/src/http.mjs', import.meta.url).href;

// Proves the turn-taking wait on POST /speak:
//   - a human speaking for >= 2 s makes the route wait for a gap (waitForGap)
//     instead of failing at once; when no gap comes before maxMs, it returns
//     200 { ok:false, blocked:'human-speaking' } with their name, waitedMs and
//     the wait message, and voice.speak is never called
//   - once they stop, the same route speaks normally
test('/speak waits for a gap and returns the block only when the wait expires', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'discord-voice-speaking-'));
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
let speaking = { userId: 'u1', name: 'Wael', durationMs: 3200 };
const spoken = [];
const waits = [];
const voice = {
  status: () => ({ connected: true, humanSpeaking: speaking }),
  start: async () => ({ connected: true }),
  setListen: () => true,
  applyIdentity: async () => ({ ok: true }),
  humanSpeaking: () => speaking,
  waitForGap: async ({ maxMs, gapMs }) => {
    waits.push({ maxMs, gapMs });
    return { cleared: false, waitedMs: maxMs, speaker: speaking };
  },
  speak: async (text) => {
    spoken.push(text);
    return { ok: true, outcome: 'idle', duration: 1, voice: 'fr-FR-HenriNeural' };
  },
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
  show: null,
});
await api.start();
const base = 'http://127.0.0.1:' + api.server.address().port;
const request = async (route, init = {}) => {
  const res = await fetch(base + route, {
    ...init,
    headers: { 'x-token': 'test-token', 'content-type': 'application/json', ...(init.headers || {}) },
  });
  return { status: res.status, body: await res.json() };
};
const statusWhile = await request('/status');
const blocked = await request('/speak', { method: 'POST', body: JSON.stringify({ text: 'Bonjour' }) });
const afterBlocked = spoken.length;
speaking = null;
const normal = await request('/speak', { method: 'POST', body: JSON.stringify({ text: 'Salut' }) });
const afterNormal = spoken.length;
await api.close();
console.log(JSON.stringify({ statusWhile, blocked, afterBlocked, normal, afterNormal, spoken, waits }));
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

    assert.equal(out.statusWhile.status, 200);
    assert.deepEqual(out.statusWhile.body.voice.humanSpeaking, {
      userId: 'u1',
      name: 'Wael',
      durationMs: 3200,
    });

    assert.equal(out.blocked.status, 200);
    assert.equal(out.blocked.body.ok, false);
    assert.equal(out.blocked.body.blocked, 'human-speaking');
    assert.deepEqual(out.blocked.body.speaker, { id: 'u1', name: 'Wael' });
    assert.equal(out.blocked.body.durationMs, 3200);
    assert.equal(out.blocked.body.heardMs, 0);
    assert.deepEqual(out.waits, [{ maxMs: 15000, gapMs: 300 }]);
    assert.equal(out.blocked.body.waitedMs, 15000);
    assert.equal(out.blocked.body.speakWaitMs, 15000);
    assert.match(out.blocked.body.message, /Wael parle depuis 3 s/);
    assert.match(out.blocked.body.message, /j’ai attendu 15 s sans trouver de trou de silence/);
    assert.equal(out.afterBlocked, 0, 'voice.speak must not be called while no gap was found');

    assert.equal(out.normal.status, 200);
    assert.equal(out.normal.body.ok, true);
    assert.equal(out.afterNormal, 1);
    assert.deepEqual(out.spoken, ['Salut']);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
