import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Voice } from '../daemon/src/voice.mjs';

// Voice needs a live gateway to connect, but the presence bookkeeping is pure:
// build an object that inherits the methods and stub only the channel cache.
function fakeVoice(members) {
  const voice = Object.create(Voice.prototype);
  voice.channel = {
    name: 'General',
    members: new Map(
      members.map((entry) => [
        entry.id,
        {
          id: entry.id,
          displayName: entry.displayName,
          user: { bot: Boolean(entry.bot), username: entry.username || entry.id, globalName: null },
        },
      ]),
    ),
  };
  voice.names = new Map();
  voice.people = new Map();
  voice.onPresence = null;
  voice.pendingPresence = null;
  return voice;
}

function takePending(voice) {
  assert.ok(voice.pendingPresence, 'expected a pending presence batch');
  clearTimeout(voice.pendingPresence.timer);
  return voice.pendingPresence;
}

test('members() lists humans only', () => {
  const voice = fakeVoice([
    { id: '1', displayName: 'Wael', username: 'wael' },
    { id: '2', displayName: 'MusicBot', bot: true },
    { id: '3', displayName: 'Anna', username: 'anna' },
  ]);
  const members = voice.members();
  assert.deepEqual(
    members.map((member) => member.id),
    ['1', '3'],
  );
  assert.equal(members[0].displayName, 'Wael');
  assert.equal(members[0].username, 'wael');
});

test('members() is empty without a channel', () => {
  const voice = fakeVoice([]);
  voice.channel = null;
  assert.deepEqual(voice.members(), []);
});

test('a join emits one presence event with the new roster', () => {
  const voice = fakeVoice([{ id: '1', displayName: 'Wael', username: 'wael' }]);
  const events = [];
  voice.onPresence = (event) => events.push(event);

  voice.queuePresence(voice.members()[0], 'join');
  takePending(voice);
  voice.flushPresence();

  assert.equal(events.length, 1);
  assert.equal(events[0].changes.length, 1);
  assert.equal(events[0].changes[0].action, 'join');
  assert.equal(events[0].changes[0].user.id, '1');
  assert.equal(events[0].channel, 'General');
  assert.equal(events[0].members.length, 1);
  assert.ok(events[0].id);
});

test('a leave that the roster confirms is reported as a leave', () => {
  const voice = fakeVoice([{ id: '1', displayName: 'Wael', username: 'wael' }]);
  const events = [];
  voice.onPresence = (event) => events.push(event);
  const wael = voice.people.get('1') || {
    id: '1',
    displayName: 'Wael',
    username: 'wael',
    globalName: null,
  };

  voice.channel.members.delete('1');
  voice.queuePresence(wael, 'leave');
  takePending(voice);
  voice.flushPresence();

  assert.equal(events.length, 1);
  assert.equal(events[0].changes[0].action, 'leave');
  assert.equal(events[0].members.length, 0);
});

test('a leave then join in the same window collapses to one join', () => {
  const voice = fakeVoice([{ id: '1', displayName: 'Wael', username: 'wael' }]);
  const events = [];
  voice.onPresence = (event) => events.push(event);
  const wael = { id: '1', displayName: 'Wael', username: 'wael', globalName: null };

  voice.queuePresence(wael, 'leave');
  voice.queuePresence(wael, 'join');
  takePending(voice);
  voice.flushPresence();

  assert.equal(events.length, 1);
  assert.equal(events[0].changes.length, 1);
  assert.equal(events[0].changes[0].action, 'join');
});

test('a join that did not stick is dropped', () => {
  const voice = fakeVoice([{ id: '1', displayName: 'Wael', username: 'wael' }]);
  const events = [];
  voice.onPresence = (event) => events.push(event);
  const ghost = { id: '9', displayName: 'Ghost', username: 'ghost', globalName: null };

  voice.queuePresence(ghost, 'join');
  takePending(voice);
  voice.flushPresence();

  assert.equal(events.length, 0);
});

test('flush without a listener is a no-op', () => {
  const voice = fakeVoice([{ id: '1', displayName: 'Wael', username: 'wael' }]);
  voice.queuePresence(voice.members()[0], 'join');
  takePending(voice);
  assert.doesNotThrow(() => voice.flushPresence());
});
