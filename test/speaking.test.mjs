import test from 'node:test';
import assert from 'node:assert/strict';
import { SpeakingTracker } from '../daemon/src/speaking.mjs';
import { Voice } from '../daemon/src/voice.mjs';
import { Transcript } from '../daemon/src/transcript.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function fakeClock(start = 1_000) {
  let now = start;
  return {
    now: () => now,
    advance(ms) {
      now += ms;
    },
  };
}

test('SpeakingTracker keeps a speaker inactive under two seconds', () => {
  const clock = fakeClock();
  const tracker = new SpeakingTracker({ now: clock.now });
  assert.equal(tracker.start('u1', 'Wael'), true);
  clock.advance(1999);
  assert.equal(tracker.active(), null);
  assert.deepEqual(tracker.current(), [{ userId: 'u1', name: 'Wael', durationMs: 1999 }]);
});

test('SpeakingTracker activates a speaker at two seconds with their name', () => {
  const clock = fakeClock();
  const tracker = new SpeakingTracker({ now: clock.now });
  tracker.start('u1', 'Wael');
  clock.advance(2000);
  assert.deepEqual(tracker.active(), { userId: 'u1', name: 'Wael', durationMs: 2000 });
});

test('SpeakingTracker clears a speaker when the silence finalizes', () => {
  const clock = fakeClock();
  const tracker = new SpeakingTracker({ now: clock.now });
  tracker.start('u1', 'Wael');
  clock.advance(3000);
  assert.ok(tracker.active());
  tracker.stop('u1');
  assert.equal(tracker.active(), null);
  assert.deepEqual(tracker.current(), []);
});

test('SpeakingTracker ignores the bot, other bots and empty ids', () => {
  const clock = fakeClock();
  const tracker = new SpeakingTracker({
    now: clock.now,
    ignore: (userId) => userId === 'bot' || userId === 'music',
  });
  assert.equal(tracker.start('bot', 'Elia'), false);
  assert.equal(tracker.start('music', 'MusicBot'), false);
  assert.equal(tracker.start('', 'nobody'), false);
  clock.advance(5000);
  assert.equal(tracker.active(), null);
  assert.deepEqual(tracker.current(), []);
});

test('SpeakingTracker reports the longest active speaker', () => {
  const clock = fakeClock();
  const tracker = new SpeakingTracker({ now: clock.now });
  tracker.start('u1', 'Wael');
  clock.advance(3000);
  tracker.start('u2', 'Alexis');
  clock.advance(2100);
  assert.equal(tracker.active().userId, 'u1');
  assert.equal(tracker.active().durationMs, 5100);
});

test('SpeakingTracker keeps the original start time on a duplicate start', () => {
  const clock = fakeClock();
  const tracker = new SpeakingTracker({ now: clock.now });
  tracker.start('u1', 'Wael');
  clock.advance(1500);
  assert.equal(tracker.start('u1', 'Wael Bousfira'), false);
  clock.advance(500);
  assert.deepEqual(tracker.active(), { userId: 'u1', name: 'Wael Bousfira', durationMs: 2000 });
});

test('SpeakingTracker clear drops every speaker and threshold is configurable', () => {
  const clock = fakeClock();
  const tracker = new SpeakingTracker({ now: clock.now, thresholdMs: 500 });
  tracker.start('u1', 'Wael');
  tracker.start('u2', 'Alexis');
  clock.advance(500);
  assert.equal(tracker.status().active.userId, 'u1');
  assert.equal(tracker.status().thresholdMs, 500);
  tracker.clear();
  assert.deepEqual(tracker.current(), []);
  assert.equal(tracker.active(), null);
});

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
    bargeIn: false,
    language: 'fr',
    ...overrides,
  };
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

test('Voice starts and stops humanSpeaking from the VAD onset and silence', async () => {
  const config = voiceConfig();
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
  voice.pipelines.set('u1', makePipeline('u1'));

  assert.equal(voice.isBotUser('bot'), true);
  assert.equal(voice.isBotUser('u1'), false);

  for (let index = 0; index < 4; index += 1) voice.onPcm('u1', voicedFrame(index));
  await sleep(60);
  const active = voice.humanSpeaking();
  assert.ok(active, 'VAD onset must mark the speaker active after the threshold');
  assert.equal(active.userId, 'u1');
  assert.equal(active.name, 'Wael');
  assert.ok(active.durationMs >= 40);

  for (let index = 0; index < 4; index += 1) voice.onPcm('u1', Buffer.alloc(640));
  await sleep(10);
  assert.equal(voice.humanSpeaking(), null, 'silence finalizes and clears the speaker');
});

test('Voice drops a speaking entry when the stream stops delivering frames', async () => {
  const config = voiceConfig();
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
  const pipeline = makePipeline('u1');
  voice.pipelines.set('u1', pipeline);

  for (let index = 0; index < 4; index += 1) voice.onPcm('u1', voicedFrame(index));
  await sleep(60);
  assert.ok(voice.humanSpeaking());

  pipeline.lastFrameAt = Date.now() - 3000;
  assert.equal(voice.humanSpeaking(), null);
  assert.deepEqual(voice.speaking.current(), []);
});

test('Voice never counts a bot member as a human speaker', async () => {
  const config = voiceConfig();
  const transcript = new Transcript(config);
  transcript.setMode('off');
  const voice = new Voice(config, {
    token: 'x',
    asr: { transcribe: async () => ({ text: '', ms: 0, engine: 'fake' }) },
    tts: {},
    transcript,
  });
  voice.client = { user: { id: 'bot' } };
  voice.guild = {
    members: { cache: new Map([['music', { user: { bot: true } }]]) },
    voiceStates: { cache: new Map() },
  };
  voice.pipelines.set('music', makePipeline('music'));

  for (let index = 0; index < 4; index += 1) voice.onPcm('music', voicedFrame(index));
  await sleep(60);
  assert.equal(voice.isBotUser('music'), true);
  assert.equal(voice.humanSpeaking(), null);
});
