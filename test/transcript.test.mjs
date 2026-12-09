import test from 'node:test';
import assert from 'node:assert/strict';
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

function collect(transcript) {
  const turns = [];
  transcript.on('turn', (turn) => turns.push(turn));
  return turns;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('live mode records chatter but only emits when addressed', async () => {
  const transcript = makeTranscript();
  const turns = collect(transcript);
  transcript.setMode('live');
  transcript.push({ userId: '1', name: 'Tester', text: 'On parle de la réunion.' });
  transcript.push({ userId: '2', name: 'Julien', text: 'Demain à dix heures.' });
  await sleep(80);
  assert.equal(turns.length, 0);
  assert.equal(transcript.status().buffered, 2);
  transcript.push({ userId: '1', name: 'Tester', text: 'Elia, tu as suivi ?' });
  assert.equal(turns.length, 1);
  assert.equal(turns[0].wake, true);
  assert.match(turns[0].context, /réunion/);
  assert.match(turns[0].context, /Demain à dix heures/);
});

test('wake mode ignores chatter and emits a wake turn with context', async () => {
  const transcript = makeTranscript();
  const turns = collect(transcript);
  transcript.setMode('wake');
  transcript.push({ userId: '1', name: 'Tester', text: 'Tu as vu le match ?' });
  await sleep(60);
  assert.equal(turns.length, 0);
  transcript.push({ userId: '1', name: 'Tester', text: 'Elia, tu m’entends ?' });
  await sleep(10);
  assert.equal(turns.length, 1);
  assert.equal(turns[0].wake, true);
  assert.match(turns[0].context, /match/);
});

test('off mode drops everything', async () => {
  const transcript = makeTranscript();
  const turns = collect(transcript);
  transcript.setMode('off');
  transcript.push({ userId: '1', name: 'Tester', text: 'Elia ?' });
  await sleep(40);
  assert.equal(turns.length, 0);
});

test('stop phrase closes the engagement window', async () => {
  const transcript = makeTranscript();
  const turns = collect(transcript);
  transcript.setMode('wake');
  transcript.push({ userId: '1', name: 'Tester', text: 'Elia, tu m’entends ?' });
  assert.equal(turns.length, 1);
  transcript.push({ userId: '1', name: 'Tester', text: 'Stop Elia, merci.' });
  await sleep(10);
  assert.equal(turns.length, 2);
  assert.equal(transcript.status().engaged, false);
});

test('partial carries Discord identity without entering the final buffer', () => {
  const transcript = makeTranscript();
  const partials = [];
  transcript.on('partial', (event) => partials.push(event));
  transcript.setMode('live');
  const speaker = {
    id: '1',
    displayName: 'Tester',
    username: 'test_user',
    globalName: 'Test User',
  };
  transcript.partial({
    userId: '1',
    name: 'Tester',
    speaker,
    channel: 'general',
    text: 'Elia je',
    audioMs: 1200,
  });
  assert.equal(partials.length, 1);
  assert.equal(partials[0].speaker.username, 'test_user');
  assert.equal(partials[0].channel, 'general');
  assert.equal(transcript.status().partial.text, 'Elia je');
  assert.equal(transcript.status().buffered, 0);
});

test('engagement resets after the wake turn', async () => {
  const transcript = makeTranscript();
  const turns = collect(transcript);
  transcript.setMode('live');
  transcript.push({ userId: '1', name: 'Tester', text: 'Elia, tu m’entends ?' });
  assert.equal(turns.length, 1);
  transcript.push({ userId: '1', name: 'Tester', text: 'Je continue à parler sans elle.' });
  await sleep(80);
  assert.equal(turns.length, 1);
  transcript.push({ userId: '1', name: 'Tester', text: 'Elia, tu as suivi ?' });
  assert.equal(turns.length, 2);
  assert.match(turns[1].context, /sans elle/);
});

test('long sessions compact the buffer and keep important notes', async () => {
  const transcript = makeTranscript({
    bufferMaxEntries: 4,
    bufferMaxChars: 1000,
    contextMaxChars: 260,
    notesMaxEntries: 10,
  });
  const turns = collect(transcript);
  transcript.setMode('live');
  transcript.push({ userId: '1', name: 'W', text: 'Le budget est de 5000 euros.' });
  transcript.push({ userId: '1', name: 'W', text: 'On déploie demain à neuf heures.' });
  transcript.push({ userId: '1', name: 'W', text: 'bla bla un' });
  transcript.push({ userId: '1', name: 'W', text: 'bla bla deux' });
  transcript.push({ userId: '1', name: 'W', text: 'bla bla trois' });
  transcript.push({ userId: '1', name: 'W', text: 'Elia, tu as suivi ?' });
  assert.equal(turns.length, 1);
  assert.match(turns[0].context, /budget/i);
  assert.match(turns[0].context, /déploie demain/i);
  assert.ok(turns[0].context.length <= 280, `context too long: ${turns[0].context.length}`);
});

test('final turn keeps full speaker objects and the voice channel', async () => {
  const transcript = makeTranscript();
  const turns = collect(transcript);
  transcript.setMode('live');
  // A partial wake word opens the engagement window; the two finals that
  // follow then aggregate into one turn with both speakers.
  transcript.partial({ userId: '1', name: 'Tester', channel: 'general', text: 'Elia' });
  transcript.push({
    userId: '1',
    name: 'Tester',
    speaker: { id: '1', displayName: 'Tester', username: 'test_user', globalName: 'Test User' },
    channel: 'general',
    text: 'On parle du trailer.',
  });
  transcript.push({
    userId: '2',
    name: 'Julien',
    speaker: { id: '2', displayName: 'Julien', username: 'julien.dev', globalName: null },
    channel: 'general',
    text: 'Demain matin.',
  });
  await sleep(80);
  assert.equal(turns.length, 1);
  assert.equal(turns[0].channel, 'general');
  assert.equal(turns[0].speakers.length, 2);
  assert.equal(turns[0].speakers[0].username, 'test_user');
  assert.equal(turns[0].speakers[1].displayName, 'Julien');
});

test('the wake word is the agent name, with phonetic variants', () => {
  const transcript = makeTranscript();
  transcript.setWakeName('gilfoyle');
  assert.equal(transcript.status().wakeName, 'gilfoyle');
  for (const phrase of ['Gilfoyle', 'Guilfoy', 'Gilles Foy', 'Gill Foyle', 'Jilfoyle', 'Gilfoyl', 'Kilfoyle']) {
    assert.equal(transcript.isWake(phrase), true, phrase);
  }
  for (const phrase of [
    'Elia',
    'A she did',
    'C’est bon',
    'On parle de la réunion',
    // Live regression: "quel"/"quelle"/"école" all reduce to the consonant
    // skeleton "kl", which used to sit two edits from "Gilfoyle" (klfl) and
    // opened the wake gate on ordinary meeting speech.
    'Quel est le programme',
    'Quelles caractéristiques',
    'L’école',
    'Calme toi',
    'Plus de sport, c’est-à-dire dans quelles caractéristiques, dans quel paramètre',
    'Si c’est avoir plus de judo à l’école, non, ça ne va pas être ça',
    'Merci. Trop sédentaire et ça c’est quelque chose que je',
  ]) {
    assert.equal(transcript.isWake(phrase), false, phrase);
  }
});

test('a truncated name mid-sentence still wakes the agent', () => {
  const transcript = makeTranscript();
  transcript.setWakeName('gilfoyle');
  // Live 2026-12-09: the ASR returned "Guilfoy" (final "le" dropped) in the
  // middle of a long utterance. The skeleton fallback only inspects the first
  // two words, so the regex is the only path — it has to carry the truncated
  // spellings.
  for (const phrase of [
    'Juste une question, Guilfoy, il nous écoute.',
    'Guilfoy, il nous écoute là.',
    'il y a Guilfo qui va fixer mon truc',
    'Gilfoy c’est bon',
    'et là Guilfoil il répond',
  ]) {
    assert.equal(transcript.isWake(phrase), true, phrase);
  }
  // Truncation must not turn ordinary French into a wake word.
  for (const phrase of [
    'il y a un fil qui va fixer mon truc',
    'le style est bon',
    'c’est une fille qui parle',
  ]) {
    assert.equal(transcript.isWake(phrase), false, phrase);
  }
});

test('a short agent name matches the ways the ASR writes it', () => {
  const transcript = makeTranscript();
  transcript.setWakeName('elia');
  // Live 2026-12-09: "Elia" only matched four exact spellings, so "Hélia" and
  // "Elya" never woke the agent. Short names now take a near-exact word match.
  for (const phrase of ['Elia test', 'Hélia test', 'Elya tu m’entends', 'Elia donne la tech crypto']) {
    assert.equal(transcript.isWake(phrase), true, phrase);
  }
  // The same tolerance must not open on ordinary French.
  for (const phrase of [
    'elle est bonne',
    'elle a dit oui',
    'j’ai vu Elie',
    'il y a un élan',
    'je ne sais pas',
  ]) {
    assert.equal(transcript.isWake(phrase), false, phrase);
  }
});

test('a short agent name does not match a common phrase by sound', () => {
  const transcript = makeTranscript();
  transcript.setWakeName('setbon');
  assert.equal(transcript.isWake('Setbon'), true);
  assert.equal(transcript.isWake('Set bon'), true);
  assert.equal(transcript.isWake('C’est bon'), false);
});

test('switching agent changes the wake word at runtime', () => {
  const transcript = makeTranscript();
  transcript.setWakeName('gilfoyle');
  assert.equal(transcript.isWake('Gilfoyle'), true);
  transcript.setWakeName('elia');
  assert.equal(transcript.isWake('Elia'), true);
  assert.equal(transcript.isWake('Gilfoyle'), false);
  assert.equal(transcript.status().wakeName, 'elia');
});

test('wake answers the agent name and its configured aliases', () => {
  const transcript = makeTranscript({ wakeName: 'Gilfoyle', wakeAliases: ['Elia'] });
  assert.equal(transcript.isWake('Gilfoyle, tu m’entends ?'), true);
  assert.equal(transcript.isWake('Wesh Elia, je te parle.'), true);
  assert.equal(transcript.isWake('Du polonais, pas de deploymate.'), false);
});

test('wake ignores ordinary speech that shares Gilfoyle’s short skeleton', () => {
  const transcript = makeTranscript({ wakeName: 'Gilfoyle' });
  // Live regression 2026-12-03 15:04: this sentence woke the bot and it then
  // answered a private conversation out loud. It contains no wake word.
  assert.equal(
    transcript.isWake(
      'sur mon compte Zen et pas sur mon compte Revolute parce que Revolute ils ont changé maintenant ils pourront voir que j’envoie l’argent au Maroc',
    ),
    false,
  );
  // The exact window that matched: "j envoie l" (knfl) at the end of the
  // sentence. At the start it must still not pass the real-word guard.
  assert.equal(transcript.isWake('J’envoie l’argent au Maroc'), false);
});

test('wake accepts a phonetic spelling near the start of the utterance', () => {
  const transcript = makeTranscript({ wakeName: 'Gilfoyle' });
  assert.equal(transcript.isWake('Wesh Guilfoy, tu m’entends ?'), true);
});

test('wake ignores ASR hallucinations on noise', () => {
  const transcript = makeTranscript({ wakeName: 'Gilfoyle', wakeAliases: ['Elia'] });
  for (const phrase of ['The', 'Where?', 'Очень поскольку.', 'Vas-y, je vais mettre...', 'Well']) {
    assert.equal(transcript.isWake(phrase), false, phrase);
  }
});

test('back-to-back wake words each produce their own turn', async () => {
  const transcript = makeTranscript({ wakeName: 'Gilfoyle' });
  const turns = collect(transcript);
  transcript.setMode('wake');
  // Two different speakers say the wake word in quick succession.
  transcript.push({ userId: '1', name: 'A', text: 'Gilfoyle' });
  transcript.push({ userId: '2', name: 'B', text: 'Gilfoyle, tu m’entends ?' });
  assert.equal(turns.length, 2, 'each wake utterance is its own turn');
  assert.match(turns[0].text, /A: Gilfoyle/);
  assert.match(turns[1].text, /B: Gilfoyle/);

  // The realistic ASR case: the first wake word is seen only in its partial,
  // so its final waits on the gap timer. The second wake must not swallow it.
  transcript.partial({ userId: '1', name: 'A', text: 'Gilfoyle' });
  transcript.push({ userId: '1', name: 'A', text: 'tu m’aides' });
  transcript.push({ userId: '2', name: 'B', text: 'Gilfoyle' });
  await sleep(60);
  assert.equal(turns.length, 4, 'a pending partial wake is not merged into the next wake');
  assert.match(turns[2].text, /A: tu m’aides/);
  assert.match(turns[3].text, /B: Gilfoyle/);
});
