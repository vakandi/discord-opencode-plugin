import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { log, error } from './log.mjs';

const execFileAsync = promisify(execFile);
const HANDY_BIN = '/Applications/Handy.app/Contents/MacOS/handy';
const ASR_BIN = fileURLToPath(new URL('../../asr-server/target/release/asr-server', import.meta.url));

function wavHeader(dataBytes, sampleRate = 16000, channels = 1, bits = 16) {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + dataBytes, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE((sampleRate * channels * bits) / 8, 28);
  header.writeUInt16LE((channels * bits) / 8, 32);
  header.writeUInt16LE(bits, 34);
  header.write('data', 36);
  header.writeUInt32LE(dataBytes, 40);
  return header;
}

export class Asr {
  constructor(cfg, runtime) {
    this.cfg = cfg;
    this.url = cfg.asr.url;
    this.token = runtime.asrToken;
    this.modelPath = runtime.modelPath;
    this.mode = runtime.modelPath ? 'server' : 'handy';
    this.child = null;
    this.lastError = null;
    this.warnedLanguage = false;
  }

  async health() {
    try {
      const res = await fetch(`${this.url}/health`, {
        headers: { 'X-Token': this.token },
        signal: AbortSignal.timeout(1500),
      });
      if (!res.ok) return null;
      return await res.json();
    } catch {
      return null;
    }
  }

  async ensure() {
    const existing = await this.health();
    if (existing?.ok) {
      this.mode = 'server';
      log(`asr already up: backend=${existing.backend} device=${existing.device}`);
      return existing;
    }
    if (!this.modelPath || !fs.existsSync(this.modelPath)) {
      log('asr model not found, falling back to Handy headless');
      this.mode = 'handy';
      return null;
    }
    if (!fs.existsSync(ASR_BIN)) {
      log(`asr-server binary missing at ${ASR_BIN}, falling back to Handy headless`);
      this.mode = 'handy';
      return null;
    }

    const logPath = path.join(os.tmpdir(), 'discord-voice-asr.log');
    const fd = fs.openSync(logPath, 'a');
    this.child = spawn(
      ASR_BIN,
      ['--model', this.modelPath, '--port', String(new URL(this.url).port || 8790), '--language', this.cfg.language, '--token', this.token],
      { stdio: ['ignore', fd, fd] },
    );
    this.child.on('exit', (code) => {
      if (code !== 0 && code !== null) error(`asr-server exited with ${code}`);
      this.child = null;
    });

    const deadline = Date.now() + 45_000;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 500));
      const health = await this.health();
      if (health?.ok) {
        this.mode = 'server';
        log(`asr-server ready: backend=${health.backend} device=${JSON.parse(JSON.stringify(health.device))?.description || ''}`);
        return health;
      }
      if (!this.child) break;
    }

    this.mode = 'handy';
    error('asr-server did not become ready; using Handy headless fallback');
    return null;
  }

  async transcribe(pcm, language, { timeoutMs = 15_000 } = {}) {
    if (this.mode === 'server') {
      try {
        const res = await fetch(`${this.url}/transcribe?language=${encodeURIComponent(language)}`, {
          method: 'POST',
          headers: {
            'X-Token': this.token,
            'Content-Type': 'application/octet-stream',
          },
          body: pcm,
          signal: AbortSignal.timeout(timeoutMs),
        });
        const body = await res.json();
        if (body.ok) return { text: body.text, ms: body.ms, engine: 'transcribe-cpp' };
        this.lastError = body.error;
        error(`asr-server error: ${body.error}`);
      } catch (err) {
        this.lastError = err.message;
        error(`asr-server request failed: ${err.message}`);
      }
    }

    if (!this.cfg.asr.fallbackHandy) return { text: '', ms: 0, engine: 'none' };
    return this.transcribeHandy(pcm, language);
  }

  async transcribeHandy(pcm, language) {
    if (language !== 'fr' && !this.warnedLanguage) {
      this.warnedLanguage = true;
      log('Handy fallback uses its persisted language (fr); non-fr hints are ignored');
    }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'discord-voice-'));
    const wav = path.join(dir, 'chunk.wav');
    fs.writeFileSync(wav, Buffer.concat([wavHeader(pcm.length), pcm]));
    const started = Date.now();
    try {
      const { stdout } = await execFileAsync(
        HANDY_BIN,
        ['--transcribe-file', wav, '--json', '--model', this.cfg.asr.handyModel],
        { timeout: 20_000, maxBuffer: 8 * 1024 * 1024 },
      );
      const line = stdout.trim().split('\n').filter(Boolean).pop();
      const parsed = JSON.parse(line);
      return { text: parsed.text || '', ms: Date.now() - started, engine: 'handy' };
    } catch (err) {
      this.lastError = err.message;
      error(`Handy fallback failed: ${err.message}`);
      return { text: '', ms: Date.now() - started, engine: 'handy' };
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
}
