import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const CONFIG_URL = new URL('../daemon/src/config.mjs', import.meta.url).href;
const HTTP_URL = new URL('../daemon/src/http.mjs', import.meta.url).href;

// The config module reads HOME at import time, so the probe runs in a child
// process with a throwaway HOME. That also proves /team persists to disk
// instead of only mutating the live cfg object.
test('team mode defaults, toggles, clamps and persists', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'discord-voice-team-'));
  const scriptPath = path.join(home, 'probe.mjs');
  const script = `
import { loadConfig } from ${JSON.stringify(CONFIG_URL)};
import { HttpApi } from ${JSON.stringify(HTTP_URL)};

const cfg = loadConfig();
const runtime = { port: 0, token: 'test-token' };
const voice = { status: () => ({ connected: false }) };
const transcript = {
  status: () => ({ mode: 'off', owner: null }),
  recent: () => [],
  on() {},
  off() {},
};
const asr = { mode: 'test', lastError: null };
const api = new HttpApi({ cfg, runtime, asr, voice, transcript });
await api.start();
const port = api.server.address().port;
const base = \`http://127.0.0.1:\${port}\`;
const headers = { 'x-token': 'test-token', 'content-type': 'application/json' };

const get = async (route) => {
  const res = await fetch(base + route, { headers });
  return { status: res.status, body: await res.json() };
};
const post = async (route, body) => {
  const res = await fetch(base + route, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
};

const out = {
  defaults: { enabled: cfg.teamMode, size: cfg.teamSize },
  status: await get('/status'),
  set: await post('/team', { enabled: false, size: 4 }),
  status2: await get('/status'),
  clamp: await post('/team', { size: 1 }),
  cap: await post('/team', { size: 99 }),
  bad: await post('/team', { size: 'nope' }),
  empty: await post('/team', {}),
};
await api.close();
console.log(JSON.stringify(out));
`;

  fs.writeFileSync(scriptPath, script);
  try {
    let raw;
    try {
      raw = execFileSync(process.execPath, [scriptPath], {
        env: { ...process.env, HOME: home },
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 20_000,
      });
    } catch (error) {
      assert.fail(`team probe failed: ${error.stderr || error.message}`);
    }

    const out = JSON.parse(raw.trim());
    assert.deepEqual(out.defaults, { enabled: true, size: 2 });
    assert.deepEqual(out.status.body.team, { enabled: true, size: 2 });
    assert.deepEqual(out.set.body.team, { enabled: false, size: 4 });
    assert.deepEqual(out.status2.body.team, { enabled: false, size: 4 });
    assert.deepEqual(out.clamp.body.team, { enabled: false, size: 2 });
    assert.deepEqual(out.cap.body.team, { enabled: false, size: 12 });
    assert.equal(out.bad.status, 400);
    assert.equal(out.bad.body.ok, false);
    assert.equal(out.empty.status, 400);
    assert.equal(out.empty.body.ok, false);

    const saved = JSON.parse(
      fs.readFileSync(path.join(home, '.config', 'opencode', 'discord-voice.json'), 'utf8'),
    );
    assert.equal(saved.teamMode, false);
    assert.equal(saved.teamSize, 12);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
