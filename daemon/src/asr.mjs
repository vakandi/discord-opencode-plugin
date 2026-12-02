import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { log, error } from './log.mjs';

const ASR_BIN = fileURLToPath(new URL('../../asr-server/target/release/asr-server', import.meta.url));

export class Asr {
  constructor(cfg, runtime) {
    this.cfg = cfg;
    this.url = cfg.asr.url;
    this.token = runtime.asrToken;
    this.modelPath = runtime.modelPath;
    this.mode = runtime.modelPath ? 'server' : 'none';
    this.child = null;
    this.starting = null;
    this.retryAt = 0;
    this.lastError = null;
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
    if (this.starting) return this.starting;
    if (Date.now() < this.retryAt) {
      this.mode = 'none';
      return null;
    }
    if (!this.modelPath || !fs.existsSync(this.modelPath)) {
      error(`asr model not found at ${this.modelPath}; build/download it, there is no external fallback`);
      this.mode = 'none';
      this.retryAt = Date.now() + 60_000;
      return null;
    }
    if (!fs.existsSync(ASR_BIN)) {
      error(`asr-server binary missing at ${ASR_BIN}; run npm run build:asr`);
      this.mode = 'none';
      this.retryAt = Date.now() + 60_000;
      return null;
    }

    this.starting = this.start().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  async start() {
    const logPath = path.join(os.tmpdir(), 'discord-voice-asr.log');
    const fd = fs.openSync(logPath, 'a');
    const child = spawn(
      ASR_BIN,
      ['--model', this.modelPath, '--port', String(new URL(this.url).port || 8790), '--language', this.cfg.language, '--token', this.token],
      { stdio: ['ignore', fd, fd] },
    );
    fs.closeSync(fd);
    this.child = child;
    child.on('exit', (code) => {
      if (code !== 0 && code !== null) error(`asr-server exited with ${code}`);
      if (this.child === child) this.child = null;
    });

    const deadline = Date.now() + 45_000;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 500));
      const health = await this.health();
      if (health?.ok) {
        this.mode = 'server';
        this.retryAt = 0;
        log(`asr-server ready: backend=${health.backend} device=${health.device || ''}`);
        return health;
      }
      if (this.child !== child) break;
    }

    this.mode = 'none';
    this.retryAt = Date.now() + 60_000;
    error('asr-server did not become ready; transcription disabled until it responds');
    return null;
  }

  async transcribe(pcm, language, { timeoutMs = 15_000 } = {}) {
    if (this.mode !== 'server') {
      // Never block an utterance on a 45 s startup poll: kick a start, drop this chunk.
      if (!this.starting && Date.now() >= this.retryAt) this.ensure().catch(() => {});
      return { text: '', ms: 0, engine: 'none' };
    }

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
      if (err.name !== 'TimeoutError' && err.name !== 'AbortError') {
        this.mode = 'none';
        this.retryAt = Date.now() + 5_000;
      }
      error(`asr-server request failed: ${err.message}`);
    }

    return { text: '', ms: 0, engine: 'none' };
  }
}
