import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  MediaError,
  assertSafeQuery,
  assertSafeUrl,
  awaitMediaStart,
  ffmpegArgs,
  ffprobeArgs,
  mediaConfig,
  normalizeMediaRequest,
  parseMediaMeta,
  probeDuration,
  startMediaStream,
  stopMediaStream,
  ytdlpArgs,
} from '../daemon/src/media.mjs';

function fakeProcess() {
  const proc = new EventEmitter();
  proc.stdout = new EventEmitter();
  proc.stdout.pipe = (dest) => {
    proc.pipedTo = dest;
    return dest;
  };
  proc.stderr = new EventEmitter();
  proc.stdin = new EventEmitter();
  proc.kills = [];
  proc.kill = (signal) => {
    proc.kills.push(signal);
    return true;
  };
  return proc;
}

function fakeSpawn() {
  const procs = [];
  const spawnImpl = (command, args, options) => {
    const proc = fakeProcess();
    proc.command = command;
    proc.args = args;
    proc.options = options;
    procs.push(proc);
    return proc;
  };
  return { spawnImpl, procs };
}

test('normalizeMediaRequest requires exactly one of query, url or file', () => {
  assert.throws(() => normalizeMediaRequest({}), MediaError);
  assert.throws(() => normalizeMediaRequest({ query: '   ' }), /source required/);
  assert.throws(() => normalizeMediaRequest({ query: 'a', url: 'https://x.test' }), /only one/);
  assert.throws(() => normalizeMediaRequest({ query: 'a', file: '/tmp/x.mp3' }), /only one/);
});

test('normalizeMediaRequest refuses yt-dlp option injection and bad URLs', () => {
  assert.throws(() => normalizeMediaRequest({ query: '--exec=rm -rf /' }), /must not start with "-"/);
  assert.throws(() => normalizeMediaRequest({ query: '-o/tmp/pwned' }), /must not start with "-"/);
  assert.throws(() => normalizeMediaRequest({ query: 'GTA\n--exec=x' }), /control characters/);
  assert.throws(() => normalizeMediaRequest({ query: 'x'.repeat(301) }), /too long/);
  assert.throws(() => normalizeMediaRequest({ url: 'file:///etc/passwd' }), /unsupported url protocol/);
  assert.throws(() => normalizeMediaRequest({ url: 'javascript:alert(1)' }), /unsupported url protocol/);
  assert.throws(() => normalizeMediaRequest({ url: 'not a url' }), /invalid url/);
  assert.throws(() => normalizeMediaRequest({ url: '-https://x.test' }), /must not start with "-"/);
  assert.throws(() => normalizeMediaRequest({ file: '/nope/absent.mp3' }), /file not found/);
  assert.equal(assertSafeQuery('  GTA San Andreas  '), 'GTA San Andreas');
  assert.equal(assertSafeUrl('https://www.youtube.com/watch?v=6VewzN781wQ'), 'https://www.youtube.com/watch?v=6VewzN781wQ');
});

test('normalizeMediaRequest resolves a search, a URL and a local file with clamped volume', () => {
  const search = normalizeMediaRequest({ query: 'GTA San Andreas theme' }, { volume: 0.5, maxVolume: 2 });
  assert.equal(search.kind, 'search');
  assert.equal(search.streamed, true);
  assert.equal(search.target, 'ytsearch1:GTA San Andreas theme');
  assert.equal(search.volume, 0.5);

  const url = normalizeMediaRequest({ url: 'https://youtu.be/6VewzN781wQ' }, { volume: 0.5 });
  assert.equal(url.kind, 'url');
  assert.equal(url.target, 'https://youtu.be/6VewzN781wQ');

  // A query that is itself an http(s) URL is treated as a URL, not searched.
  const asUrl = normalizeMediaRequest({ query: 'https://youtu.be/6VewzN781wQ' });
  assert.equal(asUrl.kind, 'url');

  const loud = normalizeMediaRequest({ query: 'x', volume: 99 }, { volume: 0.6, maxVolume: 1.5 });
  assert.equal(loud.volume, 1.5);
  const muted = normalizeMediaRequest({ query: 'x', volume: -3 }, { volume: 0.6 });
  assert.equal(muted.volume, 0);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'media-file-'));
  const file = path.join(dir, 'clip.mp3');
  fs.writeFileSync(file, 'not really audio');
  const local = normalizeMediaRequest({ file }, {});
  assert.equal(local.kind, 'file');
  assert.equal(local.streamed, false);
  assert.equal(local.file, file);
  assert.throws(() => normalizeMediaRequest({ file: dir }), /not a regular file/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('ytdlpArgs is an argv array with a -- terminator and streaming output', () => {
  const request = normalizeMediaRequest({ query: 'GTA; rm -rf /' });
  const args = ytdlpArgs(request, { metaFile: '/tmp/meta.txt' });
  assert.ok(args.includes('--no-playlist'));
  assert.ok(args.includes('--print-to-file'));
  assert.ok(args.includes('youtube:player_client=android'));
  assert.deepEqual(args.slice(-2), ['--', 'ytsearch1:GTA; rm -rf /']);
  // The query stays one argv slot: no shell metacharacter can be executed.
  assert.equal(args.filter((arg) => arg === 'ytsearch1:GTA; rm -rf /').length, 1);
  assert.ok(!args.some((arg) => arg === '-c' || arg === '-o' && false));
  assert.equal(args[args.indexOf('-o') + 1], '-');
});

test('ffmpegArgs produces raw s16le 48k stereo and applies volume as a filter', () => {
  const streamRequest = normalizeMediaRequest({ query: 'x' }, { volume: 0.6 });
  const args = ffmpegArgs(streamRequest, { volume: 0.6 });
  assert.deepEqual(args.slice(0, 4), ['-hide_banner', '-loglevel', 'error', '-probesize']);
  assert.ok(args.includes('pipe:0'));
  assert.ok(args.includes('pipe:1'));
  assert.deepEqual(args.slice(-6), ['-f', 's16le', '-ar', '48000', '-ac', '2', 'pipe:1']);
  assert.ok(args.includes('volume=0.6'));
  assert.ok(args.includes('-vn'));

  const unit = ffmpegArgs(streamRequest, { volume: 1 });
  assert.ok(!unit.some((arg) => String(arg).startsWith('volume=')));

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'media-file-args-'));
  const file = path.join(dir, 'clip.mp3');
  fs.writeFileSync(file, 'x');
  const local = ffmpegArgs(normalizeMediaRequest({ file }), { volume: 1 });
  assert.equal(local[local.indexOf('-i') + 1], file);
  assert.ok(!local.includes('pipe:0'));
  fs.rmSync(dir, { recursive: true, force: true });

  assert.deepEqual(ffprobeArgs('/tmp/a.mp3'), [
    '-v',
    'error',
    '-show_entries',
    'format=duration',
    '-of',
    'default=nw=1:nk=1',
    '/tmp/a.mp3',
  ]);
});

test('parseMediaMeta reads title and duration, tolerates NA and empty files', () => {
  assert.deepEqual(parseMediaMeta('GTA San Andreas Theme\t97\thttps://youtu.be/x'), {
    title: 'GTA San Andreas Theme',
    durationSeconds: 97,
  });
  assert.deepEqual(parseMediaMeta('\nTitle\tNA\thttps://x\n'), { title: 'Title', durationSeconds: null });
  assert.equal(parseMediaMeta(''), null);
  assert.equal(parseMediaMeta('   '), null);
});

test('mediaConfig clamps values and ships a 15 minute cap by default', () => {
  const defaults = mediaConfig();
  assert.equal(defaults.volume, 0.6);
  assert.equal(defaults.maxDurationSeconds, 900);
  assert.equal(defaults.ytdlp, 'yt-dlp');
  const custom = mediaConfig({ volume: 3, maxVolume: 1, maxDurationSeconds: -5 });
  assert.equal(custom.volume, 1);
  assert.equal(custom.maxDurationSeconds, 0);
});

test('startMediaStream pipes yt-dlp into ffmpeg and stopMediaStream kills both once', () => {
  const request = normalizeMediaRequest({ query: 'GTA San Andreas theme' }, { volume: 0.4 });
  const { spawnImpl, procs } = fakeSpawn();
  const session = startMediaStream({ request, config: { ytdlp: 'yt-dlp', ffmpeg: 'ffmpeg' }, spawnImpl });

  assert.equal(procs.length, 2);
  assert.equal(procs[0].command, 'yt-dlp');
  assert.equal(procs[1].command, 'ffmpeg');
  assert.deepEqual(procs[0].options.stdio, ['ignore', 'pipe', 'pipe']);
  assert.deepEqual(procs[1].options.stdio, ['pipe', 'pipe', 'pipe']);
  assert.equal(procs[0].pipedTo, procs[1].stdin);
  assert.equal(session.ytdlp, procs[0]);
  assert.equal(session.ffmpeg, procs[1]);
  assert.ok(fs.existsSync(session.tmpDir));

  // A failing yt-dlp is recorded, never thrown into the daemon loop.
  procs[0].stderr.emit('data', Buffer.from('ERROR: Video unavailable\n'));
  procs[0].emit('exit', 1, null);
  assert.equal(session.ytdlpExit.code, 1);
  assert.match(session.stderr, /Video unavailable/);

  stopMediaStream(session);
  assert.deepEqual(procs[0].kills, ['SIGKILL']);
  assert.deepEqual(procs[1].kills, ['SIGKILL']);
  assert.equal(fs.existsSync(session.tmpDir), false);
  assert.doesNotThrow(() => stopMediaStream(session));
  assert.deepEqual(procs[0].kills, ['SIGKILL']);
});

test('startMediaStream only runs ffmpeg for a local file', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'media-local-'));
  const file = path.join(dir, 'clip.mp3');
  fs.writeFileSync(file, 'x');
  const request = normalizeMediaRequest({ file });
  const { spawnImpl, procs } = fakeSpawn();
  const session = startMediaStream({ request, spawnImpl });
  assert.equal(procs.length, 1);
  assert.equal(procs[0].command, 'ffmpeg');
  assert.deepEqual(procs[0].options.stdio, ['ignore', 'pipe', 'pipe']);
  assert.equal(session.ytdlp, null);
  stopMediaStream(session);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('awaitMediaStart returns the yt-dlp title and duration once the meta file exists', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'media-meta-'));
  const metaFile = path.join(dir, 'meta.txt');
  fs.writeFileSync(metaFile, 'GTA San Andreas Theme\t97\thttps://youtu.be/x\n');
  const request = normalizeMediaRequest({ query: 'GTA San Andreas theme' });
  const meta = await awaitMediaStart({
    session: { metaFile, stderr: '', ytdlpExit: null, ytdlpError: null },
    request,
    config: { resolveTimeoutMs: 1000 },
  });
  assert.equal(meta.title, 'GTA San Andreas Theme');
  assert.equal(meta.durationSeconds, 97);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('awaitMediaStart throws the yt-dlp error line when resolution fails', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'media-meta-fail-'));
  const request = normalizeMediaRequest({ query: 'nope' });
  await assert.rejects(
    awaitMediaStart({
      session: {
        metaFile: path.join(dir, 'missing.txt'),
        stderr: '[youtube] nope: Video unavailable\n',
        ytdlpExit: { code: 1 },
        ytdlpError: null,
      },
      request,
      config: { resolveTimeoutMs: 1000 },
    }),
    /yt-dlp failed: \[youtube\] nope: Video unavailable/,
  );
  fs.rmSync(dir, { recursive: true, force: true });
});

test('probeDuration reads ffprobe output and never rejects on a broken probe', async () => {
  const ok = await probeDuration('/tmp/x.mp3', {
    spawnImpl: () => {
      const proc = fakeProcess();
      queueMicrotask(() => {
        proc.stdout.emit('data', Buffer.from('97.5\n'));
        proc.emit('close', 0);
      });
      return proc;
    },
  });
  assert.equal(ok, 97.5);

  const bad = await probeDuration('/tmp/x.mp3', {
    spawnImpl: () => {
      const proc = fakeProcess();
      queueMicrotask(() => proc.emit('error', new Error('ffprobe missing')));
      return proc;
    },
  });
  assert.equal(bad, null);
});
