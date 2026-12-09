import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TTS_URL = new URL('../daemon/src/tts.mjs', import.meta.url).href;

// Proves the clone path end to end without loading a model:
//   - Tts.isCloneVoice() recognises the catalog entry
//   - ensureCloneServer() reuses a healthy server instead of spawning python
//   - synthClone() sends the shared token, the reference path and the session
//     language, then writes the returned wav into a temp dir
test('a clone voice synthesizes through the local clone server', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'discord-voice-clone-'));
  const voicesDir = path.join(home, 'voices');
  fs.mkdirSync(voicesDir, { recursive: true });
  fs.writeFileSync(path.join(voicesDir, 'paul-bettany.wav'), 'ref');

  const scriptPath = path.join(home, 'probe.mjs');
  const script = `
import http from 'node:http';
import fs from 'node:fs';
import { Tts } from ${JSON.stringify(TTS_URL)};

const seen = [];
const wav = (() => {
  const samples = 24000;
  const buf = Buffer.alloc(44 + samples * 2);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + samples * 2, 4); buf.write('WAVE', 8);
  buf.write('fmt ', 12); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22); buf.writeUInt32LE(24000, 24); buf.writeUInt32LE(48000, 28);
  buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34); buf.write('data', 36);
  buf.writeUInt32LE(samples * 2, 40);
  return buf;
})();

const server = http.createServer((req, res) => {
  if (req.url === '/health') {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ ok: true, device: 'test', loaded: [] }));
  }
  if (req.url === '/synthesize') {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      seen.push({ token: req.headers['x-token'], payload: JSON.parse(body) });
      res.writeHead(200, { 'content-type': 'audio/wav' });
      res.end(wav);
    });
    return;
  }
  res.writeHead(404).end();
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;

const tts = new Tts({
  language: 'en',
  tts: { tone: 'friendly' },
  ttsClone: {
    url: 'http://127.0.0.1:' + port,
    voicesDir: ${JSON.stringify(voicesDir)},
    timeoutMs: 5000,
  },
});
const tokenFile = ${JSON.stringify(path.join(home, '.opencode', 'chatterbox', 'token'))};
fs.mkdirSync(${JSON.stringify(path.join(home, '.opencode', 'chatterbox'))}, { recursive: true });
fs.writeFileSync(tokenFile, 'shared-token', { mode: 0o600 });

const out = await tts.synth('Hello from the clone.', { voice: 'Bettany', language: 'en' });
const exists = fs.existsSync(out.file);
fs.rmSync(out.dir, { recursive: true, force: true });
server.close();
console.log(JSON.stringify({
  isClone: tts.isCloneVoice('Bettany'),
  notClone: tts.isCloneVoice('Henri'),
  voice: out.voice,
  size: out.size,
  exists,
  seen,
}));
`;

  fs.writeFileSync(scriptPath, script);
  try {
    const raw = execFileSync(process.execPath, [scriptPath], {
      env: { ...process.env, HOME: home },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 30_000,
    });
    const out = JSON.parse(raw.trim());
    assert.equal(out.isClone, true);
    assert.equal(out.notClone, false);
    assert.equal(out.voice, 'clone-paul-bettany');
    assert.ok(out.size > 2000);
    assert.equal(out.exists, true);
    assert.equal(out.seen.length, 1);
    assert.equal(out.seen[0].token, 'shared-token');
    assert.equal(out.seen[0].payload.reference.endsWith('paul-bettany.wav'), true);
    assert.equal(out.seen[0].payload.language, 'en');
    assert.equal(out.seen[0].payload.text, 'Hello from the clone.');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
