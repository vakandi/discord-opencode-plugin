import http from 'node:http';
import crypto from 'node:crypto';
import { log, error } from './log.mjs';
import { loadConfig, saveConfig } from './config.mjs';

function send(res, status, body, headers = {}) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(payload);
}

function readBody(req, limit = 1_000_000) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (err) {
        reject(new Error(`invalid JSON: ${err.message}`));
      }
    });
    req.on('error', reject);
  });
}

function sameToken(a, b) {
  const left = Buffer.from(String(a || ''));
  const right = Buffer.from(String(b || ''));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

export class HttpApi {
  constructor({ cfg, runtime, asr, voice, transcript }) {
    this.cfg = cfg;
    this.runtime = runtime;
    this.asr = asr;
    this.voice = voice;
    this.transcript = transcript;
    this.server = null;
    this.clients = new Set();
    this.heartbeat = null;
    this.startedAt = Date.now();
    this.onTurn = (turn) => this.broadcast({ type: 'turn', turn });
    this.onPartial = (partial) => this.broadcast({ type: 'partial', partial });
    this.onMode = (mode) => this.broadcast({ type: 'mode', mode });
  }

  broadcast(event) {
    const frame = `data: ${JSON.stringify(event)}\n\n`;
    for (const client of this.clients) {
      try {
        client.write(frame);
      } catch {
        this.clients.delete(client);
      }
    }
  }

  authorized(req) {
    const token = req.headers['x-token'] || (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    return sameToken(token, this.runtime.token);
  }

  async handle(req, res) {
    const url = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
    const method = req.method || 'GET';

    if (url.pathname === '/health') {
      return send(res, 200, {
        ok: true,
        pid: process.pid,
        uptime_ms: Date.now() - this.startedAt,
        connected: this.voice.status().connected,
        mode: this.transcript.mode,
        asr: { mode: this.asr.mode, lastError: this.asr.lastError },
      });
    }

    if (!this.authorized(req)) {
      return send(res, 401, { ok: false, error: 'unauthorized' });
    }

    if (url.pathname === '/events' && method === 'GET') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      res.write(': connected\n\n');
      this.clients.add(res);
      req.on('close', () => this.clients.delete(res));
      return;
    }

    if (url.pathname === '/status' && method === 'GET') {
      return send(res, 200, {
        ok: true,
        voice: this.voice.status(),
        transcript: this.transcript.status(),
        language: this.cfg.language,
        asr: { mode: this.asr.mode, lastError: this.asr.lastError },
        recent: this.transcript.recent(20),
      });
    }

    if (url.pathname === '/start' && method === 'POST') {
      const body = await readBody(req);
      // Pick up a channel saved after the daemon started, so editing
      // discord-voice.json does not require a daemon restart.
      const live = loadConfig();
      const channel = body.channel || live.channel || this.cfg.channel;
      if (channel) this.cfg.channel = channel;
      const mode = body.mode === 'wake' ? 'wake' : 'live';
      const sessionID = body.sessionID ? String(body.sessionID) : null;
      await this.voice.start(channel);
      this.voice.setListen(true);
      this.transcript.setOwner(sessionID);
      this.transcript.setMode(mode);
      log(`start owner=${sessionID || 'none'} mode=${mode}`);
      return send(res, 200, { ok: true, mode, owner: this.transcript.owner, voice: this.voice.status() });
    }

    if (url.pathname === '/stop' && method === 'POST') {
      this.transcript.setOwner(null);
      this.transcript.setMode('off');
      await this.voice.leave();
      return send(res, 200, { ok: true, voice: this.voice.status() });
    }

    if (url.pathname === '/listen' && method === 'POST') {
      const body = await readBody(req);
      return send(res, 200, { ok: true, voice: this.voice.setListen(body.enabled) });
    }

    if (url.pathname === '/mode' && method === 'POST') {
      const body = await readBody(req);
      const mode = ['off', 'wake', 'live'].includes(body.mode) ? body.mode : 'live';
      if (body.sessionID) this.transcript.setOwner(String(body.sessionID));
      if (mode === 'off') {
        await this.voice.leave();
      } else if (!this.voice.status().connected) {
        await this.voice.start(body.channel || this.cfg.channel);
      }
      this.transcript.setMode(mode);
      return send(res, 200, { ok: true, mode, owner: this.transcript.owner, voice: this.voice.status() });
    }

    if (url.pathname === '/language' && method === 'POST') {
      const body = await readBody(req);
      const language = String(body.language || '').trim().toLowerCase();
      if (!language) return send(res, 400, { ok: false, error: 'language required' });
      this.cfg.language = language;
      if (body.voice) this.cfg.tts.voice = body.voice;
      saveConfig({ language, tts: { voice: this.cfg.tts.voice } });
      const resolvedVoice = this.voice.tts.resolveVoice({ language });
      return send(res, 200, { ok: true, language, voice: resolvedVoice });
    }

    if (url.pathname === '/speak' && method === 'POST') {
      const body = await readBody(req);
      if (!body.text) return send(res, 400, { ok: false, error: 'text required' });
      const result = await this.voice.speak(body.text, {
        tone: body.tone,
        voice: body.voice,
        language: body.language,
      });
      return send(res, 200, result);
    }

    if (url.pathname === '/transcript' && method === 'GET') {
      return send(res, 200, {
        ok: true,
        transcript: this.transcript.status(),
        context: this.transcript.context(),
        recent: this.transcript.recent(50),
      });
    }

    return send(res, 404, { ok: false, error: `no route ${method} ${url.pathname}` });
  }

  start() {
    this.transcript.on('turn', this.onTurn);
    this.transcript.on('partial', this.onPartial);
    this.transcript.on('mode', this.onMode);
    this.server = http.createServer((req, res) => {
      this.handle(req, res).catch((err) => {
        error(`http ${req.method} ${req.url}: ${err.stack || err.message}`);
        if (!res.headersSent) send(res, 500, { ok: false, error: err.message });
        else res.end();
      });
    });
    this.heartbeat = setInterval(() => {
      for (const client of this.clients) {
        try {
          client.write(': ping\n\n');
        } catch {
          this.clients.delete(client);
        }
      }
    }, 15_000);
    return new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.runtime.port, '127.0.0.1', () => {
        this.server.off('error', reject);
        log(`http api on http://127.0.0.1:${this.runtime.port}`);
        resolve(this.runtime.port);
      });
    });
  }

  async close() {
    for (const client of this.clients) {
      try {
        client.end();
      } catch {
        // gone
      }
    }
    this.clients.clear();
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.transcript.off('turn', this.onTurn);
    this.transcript.off('partial', this.onPartial);
    this.transcript.off('mode', this.onMode);
    if (!this.server) return;
    await new Promise((resolve) => this.server.close(resolve));
  }
}
