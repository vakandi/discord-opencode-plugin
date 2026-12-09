import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Arbitrary audio in the voice channel: a YouTube search or URL resolved by
// yt-dlp and streamed to stdout, or a local file. Everything here is pure or
// dependency-injected so the tests never touch the network or spawn a real
// process.

export const MEDIA_DEFAULTS = {
  volume: 0.6,
  maxVolume: 2,
  // Cap one track so a 4-hour mix cannot hold the voice player forever.
  // 0 disables the cap.
  maxDurationSeconds: 900,
  ytdlp: 'yt-dlp',
  ffmpeg: 'ffmpeg',
  ffprobe: 'ffprobe',
  // yt-dlp may spend 10-20 s resolving a search before the first byte.
  resolveTimeoutMs: 20000,
};

export class MediaError extends Error {
  constructor(message, code = 'media-error') {
    super(message);
    this.name = 'MediaError';
    this.code = code;
  }
}

function clampNumber(value, fallback, min, max) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, number));
}

// Normalize the `media` block of the daemon config. Unknown values fall back
// to the shipped defaults instead of disabling playback by accident.
export function mediaConfig(media = {}) {
  const source = media && typeof media === 'object' && !Array.isArray(media) ? media : {};
  const maxVolume = clampNumber(source.maxVolume, MEDIA_DEFAULTS.maxVolume, 0.01, 5);
  return {
    volume: clampNumber(source.volume, MEDIA_DEFAULTS.volume, 0, maxVolume),
    maxVolume,
    maxDurationSeconds: Math.max(0, Math.round(clampNumber(source.maxDurationSeconds, MEDIA_DEFAULTS.maxDurationSeconds, 0, 86400))),
    ytdlp: String(source.ytdlp || MEDIA_DEFAULTS.ytdlp),
    ffmpeg: String(source.ffmpeg || MEDIA_DEFAULTS.ffmpeg),
    ffprobe: String(source.ffprobe || MEDIA_DEFAULTS.ffprobe),
    resolveTimeoutMs: Math.max(1000, Math.round(clampNumber(source.resolveTimeoutMs, MEDIA_DEFAULTS.resolveTimeoutMs, 1000, 120000))),
  };
}

// A yt-dlp query is one argv slot, never a shell string. It must not look like
// an option: `--exec`, `-o`, `--config-location` would otherwise be interpreted
// by yt-dlp itself, which is command execution with extra steps.
export function assertSafeQuery(value) {
  const text = String(value ?? '').trim();
  if (!text) throw new MediaError('query is empty', 'invalid-query');
  if (text.length > 300) throw new MediaError('query is too long (max 300 characters)', 'invalid-query');
  if (text.startsWith('-')) {
    throw new MediaError('query must not start with "-" (yt-dlp option injection is refused)', 'invalid-query');
  }
  if (/[\u0000-\u001f\u007f]/.test(text)) {
    throw new MediaError('query contains control characters', 'invalid-query');
  }
  if (text.includes('\n') || text.includes('\r')) {
    throw new MediaError('query must be a single line', 'invalid-query');
  }
  return text;
}

// Only http(s) URLs reach yt-dlp: file:, data:, javascript: and shell-ish
// strings are refused before any process is spawned.
export function assertSafeUrl(value) {
  const text = String(value ?? '').trim();
  if (!text) throw new MediaError('url is empty', 'invalid-url');
  if (text.startsWith('-')) throw new MediaError('url must not start with "-"', 'invalid-url');
  let parsed;
  try {
    parsed = new URL(text);
  } catch {
    throw new MediaError(`invalid url: ${text}`, 'invalid-url');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new MediaError(`unsupported url protocol: ${parsed.protocol}`, 'invalid-url');
  }
  return parsed.toString();
}

export function assertSafeFile(value) {
  const raw = String(value ?? '').trim();
  if (!raw) throw new MediaError('file path is empty', 'invalid-file');
  if (raw.includes('\u0000')) throw new MediaError('file path contains a NUL byte', 'invalid-file');
  const expanded = raw === '~' || raw.startsWith('~/') ? path.join(os.homedir(), raw.slice(1)) : raw;
  const absolute = path.resolve(expanded);
  let stat;
  try {
    stat = fs.statSync(absolute);
  } catch {
    throw new MediaError(`file not found: ${absolute}`, 'file-not-found');
  }
  if (!stat.isFile()) throw new MediaError(`not a regular file: ${absolute}`, 'not-a-file');
  return absolute;
}

// Resolve the API input to one explicit source. Exactly one of query, url or
// file is allowed; a query that is itself an http(s) URL is treated as a URL.
export function normalizeMediaRequest(input = {}, media = {}) {
  const config = mediaConfig(media);
  const source = input && typeof input === 'object' ? input : {};
  const given = ['query', 'url', 'file'].filter(
    (key) => typeof source[key] === 'string' && source[key].trim() !== '',
  );
  if (given.length === 0) {
    throw new MediaError('media source required: pass query, url or file', 'source-required');
  }
  if (given.length > 1) {
    throw new MediaError('pass only one of query, url or file', 'source-ambiguous');
  }
  const volume = clampNumber(source.volume, config.volume, 0, config.maxVolume);
  if (given[0] === 'file') {
    const file = assertSafeFile(source.file);
    return {
      kind: 'file',
      streamed: false,
      file,
      target: file,
      display: file,
      volume,
    };
  }
  if (given[0] === 'url') {
    const url = assertSafeUrl(source.url);
    return { kind: 'url', streamed: true, target: url, display: url, volume };
  }
  const raw = assertSafeQuery(source.query);
  if (/^https?:\/\//i.test(raw)) {
    const url = assertSafeUrl(raw);
    return { kind: 'url', streamed: true, target: url, display: url, volume };
  }
  const query = assertSafeQuery(raw);
  return {
    kind: 'search',
    streamed: true,
    query,
    target: `ytsearch1:${query}`,
    display: query,
    volume,
  };
}

// YouTube's default clients currently answer HTTP 403 on the media URL from
// this machine; the android client streams fine (verified 2026-12-08). The
// extractor arg is namespaced to youtube and ignored by other extractors.
export const YOUTUBE_CLIENT_ARGS = ['--extractor-args', 'youtube:player_client=android'];

export function ytdlpArgs(request, { metaFile = null } = {}) {
  const args = [
    '--no-playlist',
    '--no-warnings',
    '--no-progress',
    '--no-cache-dir',
    '--socket-timeout',
    '10',
    ...YOUTUBE_CLIENT_ARGS,
    '-f',
    'bestaudio/best',
  ];
  if (metaFile) {
    // Written once metadata is extracted, before the download: the daemon can
    // show a real title without waiting for the whole track.
    args.push('--print-to-file', '%(title)s\t%(duration)s\t%(webpage_url)s', metaFile);
  }
  args.push('-o', '-', '--', request.target);
  return args;
}

export function ffmpegArgs(request, { volume = 1 } = {}) {
  const args = ['-hide_banner', '-loglevel', 'error'];
  if (request.streamed) {
    // yt-dlp can emit webm or m4a: let ffmpeg probe the pipe instead of
    // assuming a container.
    args.push('-probesize', '5M', '-analyzeduration', '5M', '-i', 'pipe:0');
  } else {
    args.push('-i', request.file);
  }
  args.push('-vn');
  const normalized = Number(volume);
  if (Number.isFinite(normalized) && Math.abs(normalized - 1) > 0.001) {
    args.push('-filter:a', `volume=${normalized}`);
  }
  args.push('-f', 's16le', '-ar', '48000', '-ac', '2', 'pipe:1');
  return args;
}

export function ffprobeArgs(file) {
  return ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', file];
}

// yt-dlp prints "title\tduration\twebpage_url" ("NA" when a field is missing).
export function parseMediaMeta(raw) {
  const line = String(raw ?? '')
    .split(/\r?\n/)
    .map((item) => item.trim())
    .find(Boolean);
  if (!line) return null;
  const [title, duration] = line.split('\t');
  const seconds = Number(duration);
  return {
    title: title && title !== 'NA' ? title : null,
    durationSeconds: Number.isFinite(seconds) && seconds > 0 ? seconds : null,
  };
}

export function readMediaMeta(metaFile) {
  try {
    return parseMediaMeta(fs.readFileSync(metaFile, 'utf8'));
  } catch {
    return null;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Wait until yt-dlp has extracted metadata (fast, before the download), or
// until it fails. Audio is already streaming while this runs; callers should
// not treat a metadata timeout as a playback failure.
export async function awaitMediaStart({ session, request, config = {}, spawnImpl = spawn }) {
  if (!request.streamed) {
    const durationSeconds = await probeDuration(request.file, { config, spawnImpl });
    return { title: path.basename(request.file), durationSeconds };
  }
  const timeoutMs = Math.max(1000, Number(config.resolveTimeoutMs) || MEDIA_DEFAULTS.resolveTimeoutMs);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const meta = readMediaMeta(session.metaFile);
    if (meta?.title) return meta;
    if (session.ytdlpError) {
      throw new MediaError(`yt-dlp failed: ${session.ytdlpError}`, 'resolve-failed');
    }
    if (session.ytdlpExit && session.ytdlpExit.code !== 0) {
      // yt-dlp can exit just after writing its metadata line.
      const late = readMediaMeta(session.metaFile);
      if (late?.title) return late;
      const detail = lastErrorLine(session.stderr) || `exit ${session.ytdlpExit.code}`;
      throw new MediaError(`yt-dlp failed: ${detail}`, 'resolve-failed');
    }
    await sleep(100);
  }
  // The stream may still be fine (slow resolver): report no metadata.
  return { title: null, durationSeconds: null };
}

export function lastErrorLine(stderr) {
  const lines = String(stderr || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('[download]'));
  return lines.length ? lines[lines.length - 1] : '';
}

// Probe a local file duration with ffprobe. Missing ffprobe or an unreadable
// file only costs the duration label, never playback.
export function probeDuration(file, { config = {}, spawnImpl = spawn, timeoutMs = 4000 } = {}) {
  return new Promise((resolve) => {
    let output = '';
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    let child;
    try {
      child = spawnImpl(config.ffprobe || MEDIA_DEFAULTS.ffprobe, ffprobeArgs(file), {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch {
      return finish(null);
    }
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // gone
      }
      finish(null);
    }, timeoutMs);
    timer.unref?.();
    child.on('error', () => finish(null));
    child.stdout?.on('data', (chunk) => {
      output += String(chunk);
    });
    child.stderr?.on('data', () => {});
    child.on('close', () => {
      const seconds = Number(String(output).trim());
      finish(Number.isFinite(seconds) && seconds > 0 ? seconds : null);
    });
  });
}

// Spawn the pipeline. yt-dlp stdout is piped into ffmpeg stdin, ffmpeg emits
// raw s16le 48 kHz stereo which @discordjs/voice plays directly. Errors are
// captured on the returned session instead of crashing the daemon.
export function startMediaStream({ request, config = {}, spawnImpl = spawn }) {
  const settings = mediaConfig(config);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'discord-voice-media-'));
  const metaFile = path.join(tmpDir, 'meta.txt');
  const session = {
    tmpDir,
    metaFile,
    ytdlp: null,
    ffmpeg: null,
    stderr: '',
    ytdlpExit: null,
    ffmpegExit: null,
    ytdlpError: null,
    ffmpegError: null,
  };

  const capture = (tag, proc) => {
    proc?.stderr?.on('data', (chunk) => {
      session.stderr = `${session.stderr}${String(chunk)}`.slice(-4000);
    });
    proc?.on('error', (err) => {
      session.stderr = `${session.stderr}\n${tag}: ${err.message}`.slice(-4000);
      if (tag === 'yt-dlp') session.ytdlpError = err.message;
      else session.ffmpegError = err.message;
    });
  };
  const track = (tag, proc) => {
    proc.on('exit', (code, signal) => {
      session[`${tag}Exit`] = { code, signal, at: Date.now() };
    });
  };

  if (request.streamed) {
    session.ytdlp = spawnImpl(settings.ytdlp, ytdlpArgs(request, { metaFile }), {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    capture('yt-dlp', session.ytdlp);
    track('ytdlp', session.ytdlp);
    session.ytdlp.stdout?.on('error', () => {});
  }

  session.ffmpeg = spawnImpl(settings.ffmpeg, ffmpegArgs(request, { volume: request.volume }), {
    stdio: [request.streamed ? 'pipe' : 'ignore', 'pipe', 'pipe'],
  });
  capture('ffmpeg', session.ffmpeg);
  track('ffmpeg', session.ffmpeg);

  if (request.streamed) {
    session.ffmpeg.stdin?.on('error', () => {});
    session.ytdlp.stdout?.pipe(session.ffmpeg.stdin);
  }
  return session;
}

// Kill both processes and remove the metadata directory. Safe to call twice:
// a natural end, a barge-in and /stop can all race here.
export function stopMediaStream(session) {
  if (!session) return;
  for (const proc of [session.ytdlp, session.ffmpeg]) {
    try {
      proc?.kill('SIGKILL');
    } catch {
      // already gone
    }
  }
  try {
    fs.rmSync(session.tmpDir, { recursive: true, force: true });
  } catch {
    // already gone
  }
}
