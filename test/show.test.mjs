import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Show, assertSafePath, clampDuration, mediaKind } from '../daemon/src/show.mjs';

const cfg = {
  show: { requireVoice: true, channel: '', defaultSeconds: 20, maxSeconds: 600, maxBytes: 1024 },
};
const offlineVoice = { status: () => ({ connected: false }), client: null };

test('clampDuration keeps the requested value inside 5..max', () => {
  assert.equal(clampDuration(30), 30);
  assert.equal(clampDuration(1), 5);
  assert.equal(clampDuration(9999), 600);
  assert.equal(clampDuration(9999, 20, 120), 120);
  assert.equal(clampDuration('45'), 45);
  assert.equal(clampDuration(undefined), 20);
  assert.equal(clampDuration('nope'), 20);
});

test('mediaKind recognizes the formats Discord previews', () => {
  assert.equal(mediaKind('shot.PNG'), 'image');
  assert.equal(mediaKind('clip.mp4'), 'video');
  assert.equal(mediaKind('demo.webm'), 'video');
  assert.equal(mediaKind('notes.pdf'), null);
  assert.equal(mediaKind(''), null);
});

test('assertSafePath accepts a temp file and rejects the rest of the disk', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'show-test-'));
  const file = path.join(dir, 'ok.png');
  fs.writeFileSync(file, 'x');
  assert.equal(assertSafePath(file).size, 1);
  assert.throws(() => assertSafePath('/etc/passwd'), /outside allowed roots/);
  assert.throws(() => assertSafePath(path.join(dir, 'missing.png')), /ENOENT/);
});

test('assertSafePath refuses a symlink that escapes to a system file', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'show-test-'));
  const link = path.join(dir, 'trap.png');
  fs.symlinkSync('/etc/passwd', link);
  assert.throws(() => assertSafePath(link), /outside allowed roots/);
});

test('Show refuses to post when the voice connection is down', async () => {
  const show = new Show(cfg, offlineVoice);
  await assert.rejects(() => show.run({ path: '/tmp/x.png' }), /not in a voice channel/);
  assert.equal(show.status().pending, 0);
});

test('acquire enforces the size cap and the media type', async () => {
  const show = new Show(cfg, offlineVoice);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'show-test-'));
  const big = path.join(dir, 'big.png');
  fs.writeFileSync(big, Buffer.alloc(2048));
  const doc = path.join(dir, 'doc.pdf');
  fs.writeFileSync(doc, 'x');
  await assert.rejects(() => show.acquire({ path: big }), /file too large/);
  await assert.rejects(() => show.acquire({ path: doc }), /unsupported media type/);
});

test('Show posts the file, schedules the delete and reports the expiry', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'show-test-'));
  const file = path.join(dir, 'shot.png');
  fs.writeFileSync(file, Buffer.from('fake-png'));
  const sent = [];
  const deleted = [];
  const channel = {
    id: '999',
    name: 'test-chat',
    parentId: null,
    guild: { name: 'Test Guild' },
    isTextBased: () => true,
    isVoiceBased: () => false,
    isSendable: () => true,
    rawPosition: 1,
    permissionsFor: () => ({ has: () => true }),
    send: async (payload) => {
      sent.push(payload);
      return { id: 'msg-1' };
    },
    messages: { delete: async (id) => deleted.push(id) },
  };
  const voiceChat = {
    id: 'vc-1',
    name: 'TopRefunder',
    parentId: null,
    guild: { name: 'Test Guild' },
    isTextBased: () => true,
    isVoiceBased: () => true,
    isSendable: () => true,
    rawPosition: 0,
    permissionsFor: () => ({ has: () => true }),
    send: async (payload) => {
      sent.push(payload);
      return { id: 'msg-1' };
    },
    messages: { delete: async (id) => deleted.push(id) },
  };
  const cache = new Map([[channel.id, channel]]);
  cache.find = (fn) => [...cache.values()].find(fn);
  const guild = { name: 'Test Guild', channels: { cache } };
  const voice = {
    status: () => ({ connected: true }),
    client: { isReady: () => true, user: { id: 'bot' } },
    orderedGuilds: () => [guild],
    channel: voiceChat,
  };

  const show = new Show(cfg, voice);
  const result = await show.run({ path: file, caption: 'hello', durationSeconds: 5 });

  assert.equal(result.ok, true);
  assert.equal(result.kind, 'image');
  assert.equal(result.channelId, 'vc-1');
  assert.equal(result.durationSeconds, 5);
  assert.equal(result.messageId, 'msg-1');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].content, 'hello');
  assert.equal(sent[0].files[0].name, 'shot.png');
  assert.equal(show.status().pending, 1);

  clearTimeout(show.timers.get('msg-1'));
  show.timers.delete('msg-1');
  assert.deepEqual(deleted, []);
});

