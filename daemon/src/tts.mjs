import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HOME, LANGUAGE_VOICES, TONES, findVoice } from './config.mjs';
import { log } from './log.mjs';

const execFileAsync = promisify(execFile);
const STREAM_SCRIPT = fileURLToPath(new URL('../scripts/edge_stream.py', import.meta.url));
// Chatterbox clone engine: a long-lived localhost server keeps the model warm,
// so a clone voice costs one model load per daemon lifetime, not per sentence.
const CLONE_SCRIPT = fileURLToPath(new URL('../scripts/clone_server.py', import.meta.url));
const CLONE_VOICES_DIR = fileURLToPath(new URL('../../data/voices/', import.meta.url));
const CLONE_TOKEN_PATH = path.join(HOME, '.opencode', 'chatterbox', 'token');
const CLONE_PORT = 8791;

async function fetchJson(url, init = {}, timeoutMs = 5000) {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
  return body;
}


export class Tts {
  constructor(cfg) {
    this.cfg = cfg;
  }

  resolveVoice(opts) {
    if (opts.voice) {
      const catalog = findVoice(opts.voice);
      if (catalog) return catalog.id;
      if (opts.voice.includes('-')) return opts.voice;
      if (opts.voice !== 'elia' && LANGUAGE_VOICES[opts.voice]) return LANGUAGE_VOICES[opts.voice];
    }
    const language = opts.language || this.cfg.language || 'fr';
    return LANGUAGE_VOICES[language] || LANGUAGE_VOICES.fr;
  }

  cloneSettings() {
    return this.cfg.ttsClone || {};
  }

  // A catalog entry with engine 'chatterbox' is a zero-shot clone: its audio
  // comes from clone_server.py, not edge-tts.
  cloneEntry(voice) {
    const entry = findVoice(voice);
    return entry && entry.engine === 'chatterbox' ? entry : null;
  }

  isCloneVoice(voice) {
    return Boolean(this.cloneEntry(voice));
  }

  cloneReferencePath(entry) {
    const dir = this.cloneSettings().voicesDir || CLONE_VOICES_DIR;
    return path.join(dir, entry.reference || `${entry.id}.wav`);
  }

  // Shared 0600 token so a server spawned by an earlier daemon is still
  // trusted; created by whichever side runs first.
  cloneToken() {
    if (this.cloneTokenValue) return this.cloneTokenValue;
    try {
      const token = fs.readFileSync(CLONE_TOKEN_PATH, 'utf8').trim();
      if (token) {
        this.cloneTokenValue = token;
        return token;
      }
    } catch {
      // create it below
    }
    fs.mkdirSync(path.dirname(CLONE_TOKEN_PATH), { recursive: true, mode: 0o700 });
    const token = crypto.randomBytes(24).toString('hex');
    fs.writeFileSync(CLONE_TOKEN_PATH, token, { mode: 0o600 });
    this.cloneTokenValue = token;
    return token;
  }

  async cloneHealth() {
    const url = this.cloneSettings().url || `http://127.0.0.1:${CLONE_PORT}`;
    try {
      const res = await fetch(`${url}/health`, { signal: AbortSignal.timeout(1200) });
      if (!res.ok) return null;
      return await res.json();
    } catch {
      return null;
    }
  }

  // Spawn the clone server once and return its base url. Health is unauthenticated
  // by design so an already-warm server is reused instead of duplicated.
  async ensureCloneServer() {
    if (this.cloneReady) return this.cloneReady;
    if (!this.cloneStarting) {
      this.cloneStarting = (async () => {
        const settings = this.cloneSettings();
        const url = settings.url || `http://127.0.0.1:${CLONE_PORT}`;
        const health = await this.cloneHealth();
        if (health?.ok) return url;
        const python = fs.existsSync(settings.python) ? settings.python : 'python3';
        const script = settings.script || CLONE_SCRIPT;
        if (!fs.existsSync(script)) throw new Error(`clone server missing: ${script}`);
        const port = String(new URL(url).port || CLONE_PORT);
        const child = spawn(python, [script, '--port', port], {
          detached: true,
          stdio: 'ignore',
          env: {
            ...process.env,
            CLONE_TOKEN: this.cloneToken(),
            PYTORCH_ENABLE_MPS_FALLBACK: '1',
            // Plain HTTP download instead of the xet chunk backend: xet needs
            // room for chunks plus the reassembled file, which fails on a tight
            // disk even when the final model would fit.
            HF_HUB_DISABLE_XET: '1',
          },
        });
        child.on('error', () => {});
        child.unref();
        const deadline = Date.now() + 45_000;
        while (Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 500));
          if ((await this.cloneHealth())?.ok) {
            log(`clone server up on ${url} (pid ${child.pid})`);
            return url;
          }
        }
        throw new Error(`clone server did not start on ${url} in 45 s`);
      })().finally(() => {
        this.cloneStarting = null;
      });
    }
    this.cloneReady = await this.cloneStarting;
    return this.cloneReady;
  }

  // Load the model ahead of the first sentence when a clone voice is chosen.
  async warmClone(voice) {
    const entry = this.cloneEntry(voice);
    if (!entry) return null;
    const url = await this.ensureCloneServer();
    const started = Date.now();
    const result = await fetchJson(
      `${url}/warm`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Token': this.cloneToken() },
        body: JSON.stringify({ reference: this.cloneReferencePath(entry), language: entry.language }),
      },
      this.cloneSettings().timeoutMs || 240_000,
    );
    log(`clone warm ${entry.id} ${Date.now() - started}ms model=${result.model}`);
    return result;
  }


  streamAvailable() {
    return fs.existsSync(STREAM_SCRIPT);
  }

  // Start speaking on the first MP3 chunk instead of waiting for edge-tts to
  // finish the whole file. Measured full-file synth: 1.5-2.5 s.
  stream(text, opts = {}) {
    const tone = TONES[opts.tone || this.cfg.tts.tone] || TONES.neutral;
    const voice = this.resolveVoice(opts);
    if (this.isCloneVoice(voice)) {
      // Chatterbox returns a finished waveform: there is nothing to stream.
      // Voice.speak routes clone voices to speakFile() on purpose.
      throw new Error(`clone voice is not streamable: ${voice}`);
    }
    const proc = spawn(
      'python3',
      [
        STREAM_SCRIPT,
        '--voice', voice,
        '--rate', opts.rate || tone.rate,
        '--pitch', opts.pitch || tone.pitch,
      ],
      { stdio: ['pipe', 'pipe', 'pipe'] },
    );
    let stderr = '';
    proc.stderr.on('data', (chunk) => {
      stderr = `${stderr}${chunk.toString()}`.slice(-2000);
    });
    proc.stdin.on('error', () => {});
    proc.stdin.end(text);
    log(`tts stream voice=${voice}`);
    return { proc, voice, stderr: () => stderr };
  }

  async synth(text, opts = {}) {
    const tone = TONES[opts.tone || this.cfg.tts.tone] || TONES.neutral;
    const voice = this.resolveVoice(opts);
    if (this.isCloneVoice(voice)) return this.synthClone(text, opts);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'discord-voice-tts-'));
    const media = path.join(dir, 'speech.mp3');
    const textFile = path.join(dir, 'text.txt');
    fs.writeFileSync(textFile, text);

    try {
      await execFileAsync(
        'python3',
        [
          '-m', 'edge_tts',
          '--file', textFile,
          '--voice', voice,
          '--rate', opts.rate || tone.rate,
          '--pitch', opts.pitch || tone.pitch,
          '--write-media', media,
          '--no-progress',
        ],
        { timeout: 60_000, maxBuffer: 4 * 1024 * 1024 },
      );
      const size = fs.statSync(media).size;
      if (size < 1000) throw new Error('TTS produced an empty file');
      let duration = null;
      try {
        const { stdout } = await execFileAsync(
          'ffprobe',
          ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', media],
          { timeout: 10_000 },
        );
        duration = Number(stdout.trim()) || null;
      } catch {
        // duration only used for the timeout
      }
      log(`tts voice=${voice} bytes=${size} duration=${duration}`);
      return { file: media, dir, size, duration, voice };
    } catch (err) {
      fs.rmSync(dir, { recursive: true, force: true });
      throw err;
    }
  }

  // Zero-shot clone synthesis through the warm Chatterbox server. The whole
  // waveform is returned at once, so callers use the file playback path.
  async synthClone(text, opts = {}) {
    const voice = this.resolveVoice(opts);
    const entry = this.cloneEntry(voice);
    if (!entry) throw new Error(`clone voice unknown: ${voice}`);
    const settings = this.cloneSettings();
    const reference = this.cloneReferencePath(entry);
    if (!fs.existsSync(reference)) {
      throw new Error(`clone reference missing: ${reference}`);
    }
    const url = await this.ensureCloneServer();
    const started = Date.now();
    const res = await fetch(`${url}/synthesize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Token': this.cloneToken() },
      body: JSON.stringify({
        text,
        reference,
        // The session language is what the text is written in; the entry
        // language is only the fallback when no session language is known.
        language: opts.language || entry.language,
        exaggeration: opts.exaggeration ?? entry.exaggeration ?? 0.5,
        cfg_weight: opts.cfgWeight ?? entry.cfgWeight ?? 0.5,
        temperature: opts.temperature ?? entry.temperature ?? 0.8,
        maxChars: settings.maxChars || 240,
      }),
      signal: AbortSignal.timeout(settings.timeoutMs || 240_000),
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(`clone synth failed: ${body.error || `HTTP ${res.status}`}`);
    }
    const audio = Buffer.from(await res.arrayBuffer());
    if (audio.length < 2000) throw new Error('clone synth produced an empty wav');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'discord-voice-clone-'));
    const media = path.join(dir, 'speech.wav');
    fs.writeFileSync(media, audio);
    let duration = null;
    try {
      const { stdout } = await execFileAsync(
        'ffprobe',
        ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', media],
        { timeout: 10_000 },
      );
      duration = Number(stdout.trim()) || null;
    } catch {
      // duration only feeds the playback timeout
    }
    log(`tts clone=${entry.id} bytes=${audio.length} duration=${duration} ms=${Date.now() - started}`);
    return { file: media, dir, size: audio.length, duration, voice: entry.id };
  }
}
