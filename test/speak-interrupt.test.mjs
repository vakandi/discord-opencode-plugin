import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createAudioPlayer } from '@discordjs/voice';
import { Voice } from '../daemon/src/voice.mjs';
import { Transcript } from '../daemon/src/transcript.mjs';
import { DEFAULTS } from '../daemon/src/config.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const HAS_FFMPEG = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0;
const HTTP_URL = new URL('../daemon/src/http.mjs', import.meta.url).href;

// Proves the mid-playback interruption rule:
//   - a human producing >= bargeInMs of REAL voiced speech since the playback
//     started cuts the audio and is reported with heardMs + humanSpokeMs
//   - a micro-sound (cough, "yep") and an old tracker entry never cut
//   - a bot (including this bot) never interrupts itself
//   - bargeIn:false disables the cut
//   - speak() returns the interruption payload instead of a success
//   - POST /speak carries that payload to the plugin as HTTP 200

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
    humanSpeakingMs: 40,
    bargeInMs: 300,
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
  return voice;
}

function voicedFrame(index) {
  const frame = Buffer.alloc(640);
  for (let sample = 0; sample < 320; sample += 1) {
    const value = Math.round(2500 * Math.sin(((index * 320 + sample) / 16000) * 2 * Math.PI * 440));
    frame.writeInt16LE(value, sample * 2);
  }
  return frame;
}

function makePipeline(userId) {
  return {
    userId,
    stream: null,
    decoder: null,
    ffmpeg: null,
    active: false,
    frames: [],
    preroll: [],
    carry: Buffer.alloc(0),
    bytes: 0,
    speechRun: 0,
    silenceRun: 0,
    voicedFrames: 0,
    noiseFloor: 120,
    startedAt: 0,
    lastFrameAt: 0,
    generation: 0,
    lastPartialAt: 0,
    partialBusy: false,
    partialText: '',
    channel: 'general',
    chain: Promise.resolve(),
  };
}

function stubPlayback(voice, { playbackDuration = 1200, startedAgo = 1200 } = {}) {
  const player = {
    stopped: [],
    state: { status: 'playing', playbackDuration },
    stop(force) {
      this.stopped.push(force);
      this.state = { status: 'idle' };
    },
  };
  voice.player = player;
  const playback = {
    ffmpeg: { kill() {} },
    ttsProc: null,
    dir: null,
    startedAt: Date.now() - startedAgo,
    interrupted: null,
  };
  voice.playback = playback;
  return { player, playback };
}

test('the shipped barge-in default stays between 0.5 s and 1.5 s', () => {
  const example = JSON.parse(
    fs.readFileSync(new URL('../config.example.json', import.meta.url), 'utf8'),
  );
  assert.ok(
    DEFAULTS.bargeInMs >= 500 && DEFAULTS.bargeInMs <= 1500,
    `DEFAULTS.bargeInMs ${DEFAULTS.bargeInMs} must ignore micro-sounds without ignoring real speech`,
  );
  assert.equal(example.bargeInMs, DEFAULTS.bargeInMs, 'the example config mirrors the shipped default');
});

test('interrupt cuts the current playback and reports heardMs and humanSpokeMs', () => {
  const voice = makeVoice();
  const { player, playback } = stubPlayback(voice, { playbackDuration: 1200 });

  const info = voice.interrupt('human-speaking', { userId: 'u1', name: 'Wael', durationMs: 2140 });

  assert.equal(info.heardMs, 1200, 'heardMs comes from the player playbackDuration');
  assert.equal(info.humanSpokeMs, 2140);
  assert.deepEqual(info.speaker, { id: 'u1', name: 'Wael' });
  assert.equal(voice.playback, null, 'the playback is stopped, TTS is flushed');
  assert.deepEqual(player.stopped, [true], 'player.stop(true) flushes the queue');
  assert.equal(playback.interrupted, info);
  assert.equal(voice.interrupt('human-speaking', { userId: 'u1', name: 'Wael', durationMs: 2200 }), null);
  assert.equal(voice.stopCurrent(), null, 'stopCurrent is idempotent too');
});

test('interrupt falls back to wall clock while the player is still buffering', () => {
  const voice = makeVoice();
  stubPlayback(voice, { playbackDuration: 0, startedAgo: 900 });

  const info = voice.interrupt('human-speaking', { userId: 'u1', name: 'Wael', durationMs: 2000 });

  assert.ok(info.heardMs >= 800 && info.heardMs <= 1200, `heardMs ${info.heardMs} from wall clock`);
});

// Wael's live bug: a tiny "yep" (or a cough) cut the bot instantly because the
// cut duration was wall clock since utterance onset — a tracker entry opened
// during a pause already looked 3 s old. The rule now counts REAL voiced
// frames since the playback started, so a micro-sound can never reach the
// barge threshold, no matter how old the tracker entry is.
test('a 300 ms voiced sound never cuts the bot; 1.2 s of voiced speech does', () => {
  const voice = makeVoice({ bargeInMs: 1000 });
  voice.pipelines.set('u1', makePipeline('u1'));
  const { playback } = stubPlayback(voice, { playbackDuration: 3300 });

  // 15 voiced frames = 300 ms: a micro-sound, not a human taking the floor.
  for (let index = 0; index < 15; index += 1) voice.onPcm('u1', voicedFrame(index));
  assert.ok(voice.playback, 'a 300 ms "yep" must not cut the bot');

  // Keep talking: the cut lands on the 1000 ms of voiced speech crossing.
  for (let index = 15; index < 63; index += 1) voice.onPcm('u1', voicedFrame(index));
  assert.equal(voice.playback, null, 'real voiced speech reaches bargeInMs and cuts');
  assert.equal(playback.interrupted.heardMs, 3300);
  assert.equal(playback.interrupted.humanSpokeMs, 1000, 'humanSpokeMs is voiced time, not wall clock');
});

test('an old tracker entry cannot fake the voiced barge duration', () => {
  const voice = makeVoice({ humanSpeakingMs: 1000, bargeInMs: 1000 });
  const pipeline = makePipeline('u1');
  pipeline.active = true;
  pipeline.startedAt = Date.now() - 10_000;
  pipeline.lastFrameAt = Date.now();
  voice.pipelines.set('u1', pipeline);
  // The tracker entry is 10 s old (pauses + hangover): wall clock would cut.
  voice.speaking.start('u1', 'Wael', Date.now() - 10_000);
  const { playback } = stubPlayback(voice, { playbackDuration: 1200 });

  // 200 ms of real voiced speech since the playback started: no cut.
  for (let index = 0; index < 10; index += 1) voice.onPcm('u1', voicedFrame(index));
  assert.ok(voice.playback, 'the age of the tracker entry must not trigger the cut');
  assert.ok(voice.currentSpeaker().durationMs >= 10_000, 'the tracker still reports wall clock');

  // 1 s of voiced speech during the playback does take the floor.
  for (let index = 10; index < 53; index += 1) voice.onPcm('u1', voicedFrame(index));
  assert.equal(voice.playback, null);
  assert.equal(playback.interrupted.humanSpokeMs, 1000, 'the cut reports voiced time only');
});

test('maybeInterrupt records the voiced human duration and the played audio', () => {
  const voice = makeVoice({ bargeInMs: 300 });
  voice.pipelines.set('u1', makePipeline('u1'));
  const { playback } = stubPlayback(voice, { playbackDuration: 875 });

  // 18 voiced frames: 3 open the utterance, the 15 active ones cross 300 ms.
  for (let index = 0; index < 18; index += 1) voice.onPcm('u1', voicedFrame(index));

  assert.ok(playback.interrupted, 'the playback carries the interruption metric');
  assert.equal(playback.interrupted.heardMs, 875);
  assert.equal(playback.interrupted.humanSpokeMs, 300, 'voiced speech, not time since onset');
  assert.deepEqual(playback.interrupted.speaker, { id: 'u1', name: 'Wael' });
});

test('the bot and other bots never interrupt their own playback', () => {
  const voice = makeVoice({ bargeInMs: 40 });
  voice.guild = {
    members: { cache: new Map([['music', { user: { bot: true } }]]) },
    voiceStates: { cache: new Map() },
  };
  voice.pipelines.set('music', makePipeline('music'));
  stubPlayback(voice, { playbackDuration: 800 });

  // Enough voiced frames to cross bargeInMs: only the bot exclusion saves it.
  for (let index = 0; index < 11; index += 1) voice.onPcm('music', voicedFrame(index));

  assert.ok(voice.playback, 'a bot voice is not a human taking the floor');
});

test('bargeIn:false disables the mid-playback cut', () => {
  const voice = makeVoice({ bargeInMs: 40, bargeIn: false });
  voice.pipelines.set('u1', makePipeline('u1'));
  stubPlayback(voice, { playbackDuration: 800 });

  for (let index = 0; index < 11; index += 1) voice.onPcm('u1', voicedFrame(index));

  assert.ok(voice.playback, 'the cut is opt-out through bargeIn');
});

test('interruptedResult is the exact payload voice_speak reads', () => {
  const voice = makeVoice();
  const payload = voice.interruptedResult(
    {
      reason: 'human-speaking',
      heardMs: 1200,
      humanSpokeMs: 2140,
      speaker: { id: 'u1', name: 'Wael' },
    },
    { voice: 'fr-FR-HenriNeural', streamed: true },
  );

  assert.equal(payload.ok, false);
  assert.equal(payload.blocked, 'human-interrupted');
  assert.equal(payload.outcome, 'interrupted');
  assert.equal(payload.heardMs, 1200);
  assert.equal(payload.humanSpokeMs, 2140);
  assert.equal(payload.duration, 1.2);
  assert.equal(payload.voice, 'fr-FR-HenriNeural');
  assert.deepEqual(payload.speaker, { id: 'u1', name: 'Wael' });
  assert.equal(
    payload.message,
    'Wael parle depuis 2,1 s — ton audio a été coupé après 1,2 s. Attends la fin puis réessaie.',
  );
});

test('Voice.speak returns the interruption payload after a real cut', { skip: !HAS_FFMPEG }, async () => {
  const voice = makeVoice();
  voice.connection = {};
  voice.player = createAudioPlayer();
  const proc = new EventEmitter();
  proc.stdout = new PassThrough();
  proc.stderr = new PassThrough();
  proc.kill = () => {};
  voice.tts = {
    streamAvailable: () => true,
    stream: () => ({ proc, voice: 'fr-FR-HenriNeural' }),
  };

  const pending = voice.speak('Bonjour, ceci est un test.');
  await sleep(150);
  const info = voice.interrupt('human-speaking', { userId: 'u1', name: 'Wael', durationMs: 2100 });
  assert.ok(info, 'the playback must be live when the human takes the floor');

  const result = await pending;
  assert.equal(result.ok, false);
  assert.equal(result.blocked, 'human-interrupted');
  assert.equal(result.humanSpokeMs, 2100);
  assert.ok(result.heardMs >= 50, `heardMs ${result.heardMs} must reflect playback before the cut`);
  assert.equal(result.voice, 'fr-FR-HenriNeural');
  assert.match(result.message, /Wael parle depuis 2,1 s — ton audio a été coupé après .* s\./);
  assert.equal(voice.playback, null);
});

test('POST /speak carries the interruption payload as HTTP 200', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'discord-voice-interrupt-'));
  const scriptPath = path.join(home, 'probe.mjs');
  const script = `
import { HttpApi } from ${JSON.stringify(HTTP_URL)};

const cfg = { teamMode: true, teamSize: 2, language: 'fr', wakeAliases: [], identities: {}, guildId: '', channel: '' };
let calls = 0;
const interrupted = {
  ok: false,
  blocked: 'human-interrupted',
  outcome: 'interrupted',
  reason: 'human-speaking',
  speaker: { id: 'u1', name: 'Wael' },
  heardMs: 1200,
  humanSpokeMs: 2140,
  duration: 1.2,
  message: 'Wael parle depuis 2,1 s — ton audio a été coupé après 1,2 s. Attends la fin puis réessaie.',
};
const voice = {
  status: () => ({ connected: true, humanSpeaking: null }),
  start: async () => ({ connected: true }),
  setListen: () => true,
  applyIdentity: async () => ({ ok: true }),
  humanSpeaking: () => null,
  speak: async () => {
    calls += 1;
    return calls === 1 ? interrupted : { ok: true, outcome: 'idle', duration: null, voice: 'fr-FR-HenriNeural', streamed: true };
  },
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
const api = new HttpApi({ cfg, runtime: { port: 0, token: 'test-token' }, asr: { mode: 'test', lastError: null }, voice, transcript, show: null });
await api.start();
const base = 'http://127.0.0.1:' + api.server.address().port;
const request = async (route, init = {}) => {
  const res = await fetch(base + route, { ...init, headers: { 'x-token': 'test-token', 'content-type': 'application/json', ...(init.headers || {}) } });
  return { status: res.status, body: await res.json() };
};
const cut = await request('/speak', { method: 'POST', body: JSON.stringify({ text: 'Une phrase longue' }) });
const retry = await request('/speak', { method: 'POST', body: JSON.stringify({ text: 'Court' }) });
await api.close();
console.log(JSON.stringify({ cut, retry, calls }));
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

    assert.equal(out.cut.status, 200);
    assert.equal(out.cut.body.ok, false);
    assert.equal(out.cut.body.blocked, 'human-interrupted');
    assert.equal(out.cut.body.heardMs, 1200);
    assert.equal(out.cut.body.humanSpokeMs, 2140);
    assert.match(out.cut.body.message, /coupé après 1,2 s/);

    assert.equal(out.retry.status, 200);
    assert.equal(out.retry.body.ok, true);
    assert.equal(out.calls, 2);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
