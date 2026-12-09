import test from 'node:test';
import assert from 'node:assert/strict';
import { VOICE_CATALOG, findVoice } from '../daemon/src/config.mjs';
import { Tts } from '../daemon/src/tts.mjs';
import { Transcript } from '../daemon/src/transcript.mjs';

function makeTranscript(overrides = {}) {
  return new Transcript({
    wakeWords: ['elia'],
    stopPhrases: ['stop elia'],
    contextSeconds: 30,
    engagedSeconds: 2,
    turnGapMs: 30,
    ...overrides,
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('voice catalog has unique ids, valid genders and both French genders', () => {
  assert.ok(VOICE_CATALOG.length >= 30);
  const ids = new Set();
  const names = new Set();
  for (const voice of VOICE_CATALOG) {
    // Two engines share this catalog: edge-tts neural ids and Chatterbox
    // zero-shot clones (`engine: 'chatterbox'`, a wav reference + knobs).
    if (voice.engine === 'chatterbox') {
      assert.match(voice.id, /^clone-[a-z0-9-]+$/);
      assert.match(voice.reference, /\.wav$/);
      assert.equal(typeof voice.exaggeration, 'number');
      assert.equal(typeof voice.cfgWeight, 'number');
    } else {
      assert.match(voice.id, /^[a-z]{2}-[A-Z]{2}-[A-Za-z0-9]+Neural$/);
    }
    assert.match(voice.language, /^[a-z]{2}-[A-Z]{2}$/);
    assert.ok(['female', 'male'].includes(voice.gender), `${voice.id} gender`);
    assert.ok(voice.name.length >= 2, `${voice.id} name`);
    assert.ok(!ids.has(voice.id), `duplicate id ${voice.id}`);
    assert.ok(!names.has(voice.name), `duplicate name ${voice.name}`);
    ids.add(voice.id);
    names.add(voice.name);
  }
  const french = VOICE_CATALOG.filter((voice) => voice.language.startsWith('fr-'));
  assert.ok(french.some((voice) => voice.gender === 'female'));
  assert.ok(french.some((voice) => voice.gender === 'male'));
});

test('Tts routes clone catalog entries away from edge-tts', () => {
  const tts = new Tts({ language: 'fr', tts: { tone: 'friendly' }, ttsClone: {} });
  assert.equal(tts.isCloneVoice('clone-paul-bettany'), true);
  assert.equal(tts.isCloneVoice('Bettany'), true);
  assert.equal(tts.isCloneVoice('clone-benedict-cumberbatch'), true);
  assert.equal(tts.isCloneVoice('fr-FR-HenriNeural'), false);
  assert.equal(tts.isCloneVoice('Henri'), false);
  assert.throws(() => tts.stream('bonjour', { voice: 'Bettany' }), /not streamable/);
});

test('findVoice accepts an exact id, a short name and rejects unknown input', () => {
  assert.equal(findVoice('fr-FR-HenriNeural')?.id, 'fr-FR-HenriNeural');
  assert.equal(findVoice('Henri')?.id, 'fr-FR-HenriNeural');
  assert.equal(findVoice('  henri  ')?.id, 'fr-FR-HenriNeural');
  assert.equal(findVoice('nope'), null);
  assert.equal(findVoice(''), null);
  assert.equal(findVoice(null), null);
});

test('Tts.resolveVoice resolves catalog names, ids and language fallbacks', () => {
  const tts = new Tts({ language: 'fr', tts: { tone: 'friendly' } });
  assert.equal(tts.resolveVoice({ voice: 'Henri' }), 'fr-FR-HenriNeural');
  assert.equal(tts.resolveVoice({ voice: 'fr-FR-HenriNeural' }), 'fr-FR-HenriNeural');
  assert.equal(tts.resolveVoice({ voice: 'fr' }), 'fr-FR-DeniseNeural');
  assert.equal(tts.resolveVoice({ language: 'en' }), 'en-US-AriaNeural');
  assert.equal(tts.resolveVoice({ voice: 'elia', language: 'fr' }), 'fr-FR-DeniseNeural');
  assert.equal(tts.resolveVoice({ voice: 'xx-XX-CustomNeural' }), 'xx-XX-CustomNeural');
});

test('Transcript keeps the selected session voice and clears it on stop', () => {
  const transcript = makeTranscript();
  const henri = findVoice('Henri');
  assert.ok(henri);
  transcript.setVoice(henri);
  assert.deepEqual(transcript.status().voice, henri);

  transcript.setMode('live');
  assert.equal(transcript.status().voice?.id, 'fr-FR-HenriNeural');

  transcript.setVoice(null);
  assert.equal(transcript.status().voice, null);

  transcript.setVoice(henri);
  transcript.setMode('off');
  assert.equal(transcript.status().voice, null);
});

test('a selected TTS voice does not alter wake-word detection', async () => {
  const transcript = makeTranscript();
  const henri = findVoice('Henri');
  assert.ok(henri);
  transcript.setWakeNames(['gilfoyle', 'Elia']);
  transcript.setVoice(henri);
  transcript.setMode('live');

  const turns = [];
  transcript.on('turn', (turn) => turns.push(turn));
  transcript.push({ userId: '1', name: 'Wael', text: "Elia, tu m'entends ?" });
  await sleep(120);

  assert.equal(turns.length, 1);
  assert.equal(turns[0].wake, true);
  assert.equal(transcript.status().voice?.id, 'fr-FR-HenriNeural');
  assert.deepEqual(transcript.status().wakeNames, ['gilfoyle', 'Elia']);
});
