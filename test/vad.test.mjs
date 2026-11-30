import test from 'node:test';
import assert from 'node:assert/strict';
import { Voice } from '../daemon/src/voice.mjs';
import { Transcript } from '../daemon/src/transcript.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function cfg(overrides = {}) {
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

test('energy VAD emits a partial and one final turn with Discord identity', async () => {
  const config = cfg();
  const transcript = new Transcript(config);
  const partials = [];
  const turns = [];
  transcript.on('partial', (event) => partials.push(event));
  transcript.on('turn', (turn) => turns.push(turn));
  transcript.setMode('live');

  const calls = [];
  const asr = {
    transcribe: async (pcm) => {
      calls.push(pcm.length);
      await sleep(2);
      return { text: 'Bonjour Elia', ms: 2, engine: 'fake' };
    },
  };
  const voice = new Voice(config, { token: 'x', asr, tts: {}, transcript });
  voice.names.set('u1', 'Tester');
  voice.people.set('u1', {
    id: 'u1',
    displayName: 'Tester',
    username: 'test_user',
    globalName: 'Test User',
  });
  voice.pipelines.set('u1', {
    userId: 'u1',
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
    generation: 0,
    lastPartialAt: 0,
    partialBusy: false,
    partialText: '',
    channel: 'general',
    chain: Promise.resolve(),
  });

  for (let index = 0; index < 70; index += 1) {
    voice.onPcm('u1', voicedFrame(index));
    await sleep(2);
  }
  for (let index = 0; index < 12; index += 1) {
    voice.onPcm('u1', Buffer.alloc(640));
    await sleep(2);
  }
  await sleep(40);

  assert.ok(calls.length >= 2, `expected partial + final ASR calls, got ${calls.length}`);
  assert.ok(partials.length >= 1, 'expected at least one partial event');
  assert.equal(partials[0].speaker.username, 'test_user');
  assert.equal(partials[0].channel, 'general');
  assert.equal(turns.length, 1, 'one finished utterance must become one turn');
  assert.match(turns[0].text, /^Tester: Bonjour Elia$/);
  assert.equal(turns[0].channel, 'general');
  assert.equal(turns[0].speakers[0].username, 'test_user');
  assert.ok(turns[0].text.length > 0);
});
