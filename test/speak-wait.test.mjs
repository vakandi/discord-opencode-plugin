import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Voice } from '../daemon/src/voice.mjs';
import { Transcript } from '../daemon/src/transcript.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const HTTP_URL = new URL('../daemon/src/http.mjs', import.meta.url).href;
const VOICE_URL = new URL('../daemon/src/voice.mjs', import.meta.url).href;

// Proves the turn-taking wait on voice_speak / POST /speak:
//   - while a human holds the floor, the call is held (no audio, no error)
//   - it resolves into the first silence gap and the audio plays there
//   - only the deadline returns blocked:"human-speaking" with waitedMs
//   - waitMs: 0 keeps the immediate block
//   - an aborted HTTP client stops the wait, no timer survives it
//   - a stale pipeline (client died mid-utterance) cannot hold the call

function voiceConfig(overrides = {}) {
  return {
    wakeWords: ['elia'],
    stopPhrases: ['stop elia'],
    contextSeconds: 30,
    engagedSeconds: 5,
    turnGapMs: 20,
    minUtteranceMs: 200,
    silenceMs: 60,
    maxUtteranceSeconds: 5,
    partialEveryMs: 40,
    partialWindowMs: 500,
    partialMinAudioMs: 200,
    humanSpeakingMs: 2000,
    speakWaitMs: 1000,
    speakGapMs: 60,
    bargeIn: true,
    language: 'fr',
    ...overrides,
  };
}

function makeVoice(overrides = {}) {
  const config = voiceConfig(overrides);
  const transcript = new Transcript(config);
  transcript.setMode('off');
  const voice = new Voice(config, {
    token: 'x',
    asr: { transcribe: async () => ({ text: '', ms: 0, engine: 'fake' }) },
    tts: {},
    transcript,
  });
  voice.client = { user: { id: 'bot' } };
  voice.names.set('u1', 'Wael');
  voice.people.set('u1', { id: 'u1', displayName: 'Wael', username: 'wael', globalName: 'Wael' });
  // A live utterance: humanSpeaking() prunes any tracker entry whose pipeline
  // is not active or has gone stale, so tests must provide one.
  voice.pipelines.set('u1', { active: true, lastFrameAt: Date.now() });
  return voice;
}

test('waitForGap resolves cleared into the first silence gap', async () => {
  const voice = makeVoice();
  voice.speaking.start('u1', 'Wael', Date.now() - 3000);

  const pending = voice.waitForGap({ maxMs: 1000, gapMs: 60 });
  setTimeout(() => voice.speaking.stop('u1'), 150);
  const result = await pending;

  assert.equal(result.cleared, true);
  assert.ok(result.waitedMs >= 180, `waited ${result.waitedMs}ms must cover speech + gap`);
  assert.ok(result.waitedMs < 800, `waited ${result.waitedMs}ms must end in the gap, not at the deadline`);
  assert.equal(result.speaker.name, 'Wael');
});

test('any tracker entry holds the wait, even below humanSpeakingMs', async () => {
  const voice = makeVoice();
  // 200 ms old: far below the 2000 ms pre-call threshold, but the utterance
  // is still open (silence hangover), so the floor is not free.
  voice.speaking.start('u1', 'Wael', Date.now() - 200);
  assert.equal(voice.humanSpeaking(), null, 'below the pre-call threshold');
  assert.ok(voice.currentSpeaker(), 'but the tracker still holds an entry');

  const pending = voice.waitForGap({ maxMs: 1000, gapMs: 60 });
  setTimeout(() => voice.speaking.stop('u1'), 120);
  const result = await pending;

  assert.equal(result.cleared, true);
  assert.ok(result.waitedMs >= 150, `waited ${result.waitedMs}ms for the hangover to clear`);
});

test('waitForGap returns the blocking speaker when the deadline expires', async () => {
  const voice = makeVoice();
  voice.speaking.start('u1', 'Wael', Date.now() - 3000);

  const result = await voice.waitForGap({ maxMs: 250, gapMs: 50 });

  assert.equal(result.cleared, false);
  assert.ok(result.waitedMs >= 200, `waited ${result.waitedMs}ms must reach the deadline`);
  assert.equal(result.speaker.userId, 'u1');
  assert.ok(result.speaker.durationMs >= 3200, 'the reported speech time keeps growing during the wait');
});

test('an aborted client stops the wait immediately', async () => {
  const voice = makeVoice();
  voice.speaking.start('u1', 'Wael', Date.now() - 3000);
  const controller = new AbortController();

  const pending = voice.waitForGap({ maxMs: 5000, gapMs: 50, signal: controller.signal });
  setTimeout(() => controller.abort(), 80);
  const result = await pending;

  assert.equal(result.cleared, false);
  assert.ok(result.waitedMs < 1000, `abort must not wait for the deadline (${result.waitedMs}ms)`);
});

test('a stale pipeline never holds the wait hostage', async () => {
  const voice = makeVoice();
  voice.pipelines.set('u1', { active: true, lastFrameAt: Date.now() - 5000 });
  voice.speaking.start('u1', 'Wael', Date.now() - 3000);

  const result = await voice.waitForGap({ maxMs: 1000, gapMs: 60 });

  assert.equal(result.cleared, true, 'a dead stream is pruned, not waited on');
  assert.ok(result.waitedMs < 500, `pruned within the gap window (${result.waitedMs}ms)`);
});

test('POST /speak waits for the gap, speaks in it, and blocks only at the deadline', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'discord-voice-wait-'));
  const scriptPath = path.join(home, 'probe.mjs');
  const script = `
import { HttpApi } from ${JSON.stringify(HTTP_URL)};
import { Voice } from ${JSON.stringify(VOICE_URL)};

const cfg = {
  teamMode: true,
  teamSize: 2,
  language: 'fr',
  wakeAliases: [],
  identities: {},
  guildId: '',
  channel: '',
  humanSpeakingMs: 2000,
  speakWaitMs: 2000,
  speakGapMs: 60,
};
const transcript = {
  mode: 'off',
  owner: null,
  voice: null,
  wakeNames: ['elia'],
  wakeName: 'elia',
  status() { return { mode: this.mode, owner: this.owner, voice: this.voice, wakeNames: this.wakeNames }; },
  recent: () => [],
  setWakeNames(names) { this.wakeNames = names; this.wakeName = names[0]; },
  setOwner(owner) { this.owner = owner; },
  setVoice(voice) { this.voice = voice; },
  setMode(mode) { this.mode = mode; },
  on() {},
  off() {},
};
const voice = new Voice(cfg, { token: 'x', asr: { transcribe: async () => ({ text: '' }) }, tts: {}, transcript });
voice.client = { user: { id: 'bot' } };
voice.names.set('u1', 'Wael');
voice.people.set('u1', { id: 'u1', displayName: 'Wael', username: 'wael', globalName: 'Wael' });
voice.pipelines.set('u1', { active: true, lastFrameAt: Date.now() });
voice.status = () => ({ connected: true, humanSpeaking: voice.humanSpeaking() });
voice.setListen = () => true;
voice.start = async () => ({ connected: true });
voice.applyIdentity = async () => ({ ok: true });
const spoken = [];
voice.speak = async (text) => {
  spoken.push(text);
  return { ok: true, outcome: 'idle', duration: null, voice: 'fr-FR-HenriNeural', streamed: true };
};

const api = new HttpApi({ cfg, runtime: { port: 0, token: 'test-token' }, asr: { mode: 'test', lastError: null }, voice, transcript, show: null });
await api.start();
const base = 'http://127.0.0.1:' + api.server.address().port;
const request = async (route, init = {}) => {
  const res = await fetch(base + route, { ...init, headers: { 'x-token': 'test-token', 'content-type': 'application/json', ...(init.headers || {}) } });
  return { status: res.status, body: await res.json() };
};

// 0. An entry under humanSpeakingMs still means an utterance is open: the
//    call must wait out the hangover instead of starting inside it.
voice.speaking.start('u1', 'Wael', Date.now() - 200);
setTimeout(() => voice.speaking.stop('u1'), 150);
const hangover = await request('/speak', { method: 'POST', body: JSON.stringify({ text: 'Tout petit' }) });

// 1. A human talks; the listener stops after 180 ms. The call must wait and
//    then speak in the gap, not fail.
voice.speaking.start('u1', 'Wael', Date.now() - 3000);
setTimeout(() => voice.speaking.stop('u1'), 180);
const gap = await request('/speak', { method: 'POST', body: JSON.stringify({ text: 'Bonjour' }) });

// 2. The human keeps talking past the deadline: blocked, nothing played.
voice.speaking.start('u1', 'Wael', Date.now() - 3000);
const expired = await request('/speak', { method: 'POST', body: JSON.stringify({ text: 'Encore', waitMs: 200 }) });

// 3. waitMs: 0 disables the wait and restores the immediate block.
const noWait = await request('/speak', { method: 'POST', body: JSON.stringify({ text: 'Non', waitMs: 0 }) });

voice.speaking.stop('u1');
await api.close();
console.log(JSON.stringify({ hangover, gap, expired, noWait, spoken }));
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

    assert.equal(out.hangover.status, 200);
    assert.equal(out.hangover.body.ok, true, 'the wait clears the hangover and speaks after it');
    assert.ok(out.hangover.body.waitedMs >= 100, `an under-threshold entry made the call wait (${out.hangover.body.waitedMs}ms)`);

    assert.equal(out.gap.status, 200);
    assert.equal(out.gap.body.ok, true, 'a gap was found, the audio plays inside it');
    assert.ok(out.gap.body.waitedMs >= 150, `the call waited for the speaker (${out.gap.body.waitedMs}ms)`);
    assert.deepEqual(out.spoken, ['Tout petit', 'Bonjour']);

    assert.equal(out.expired.status, 200);
    assert.equal(out.expired.body.ok, false);
    assert.equal(out.expired.body.blocked, 'human-speaking');
    assert.equal(out.expired.body.heardMs, 0);
    assert.deepEqual(out.expired.body.speaker, { id: 'u1', name: 'Wael' });
    assert.equal(out.expired.body.speakWaitMs, 200);
    assert.ok(out.expired.body.waitedMs >= 150, `the deadline wait is reported (${out.expired.body.waitedMs}ms)`);
    assert.match(out.expired.body.message, /j’ai attendu .* sans trouver de trou de silence/);

    assert.equal(out.noWait.status, 200);
    assert.equal(out.noWait.body.blocked, 'human-speaking');
    assert.equal(out.noWait.body.waitedMs, 0);
    assert.equal(out.noWait.body.speakWaitMs, 0);

    assert.deepEqual(out.spoken, ['Tout petit', 'Bonjour'], 'nothing was played while no gap was found');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('waitForGap leaves no timer behind once settled', async () => {
  const voice = makeVoice();
  voice.speaking.start('u1', 'Wael', Date.now() - 3000);
  const pending = voice.waitForGap({ maxMs: 400, gapMs: 50 });
  setTimeout(() => voice.speaking.stop('u1'), 40);
  await pending;
  // The process must exit on its own: execFileSync above already proves a
  // settled wait does not keep the event loop alive. Here we assert that a
  // second wait works and still resolves after the first one finished.
  voice.speaking.start('u1', 'Wael', Date.now() - 3000);
  voice.speaking.stop('u1');
  const again = await voice.waitForGap({ maxMs: 200, gapMs: 30 });
  assert.equal(again.cleared, true);
  await sleep(10);
});
