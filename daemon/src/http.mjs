import http from 'node:http';
import crypto from 'node:crypto';
import { log, error } from './log.mjs';
import { VOICE_CATALOG, findVoice, loadConfig, saveConfig } from './config.mjs';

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
  constructor({ cfg, runtime, asr, voice, transcript, show }) {
    this.cfg = cfg;
    this.runtime = runtime;
    this.asr = asr;
    this.voice = voice;
    this.transcript = transcript;
    this.show = show;
    this.server = null;
    this.clients = new Set();
    this.claimClients = new Set();
    this.claimed = new Set();
    // Owner of the live session, qualified by the plugin instance that ran
    // /voice-start. Turns are routed ONLY to that instance; null = legacy
    // (fall back to today's broadcast-to-claimers).
    this.ownerPid = null;
    this.ownerInstance = null;
    this.heartbeat = null;
    this.startedAt = Date.now();
    this.onTurn = (turn) => this.broadcast({ type: 'turn', turn });
    this.onPartial = (partial) => this.broadcast({ type: 'partial', partial });
    this.onMode = (mode) => this.broadcast({ type: 'mode', mode });
  }

  broadcast(event) {
    const frame = `data: ${JSON.stringify(event)}\n\n`;
    let clients = this.clients;
    if (event.type === 'turn') {
      if (this.claimClients.size) {
        // Route the turn to the ONE plugin instance that ran /voice-start.
        // Superseded setup() instances in the same process keep their SSE
        // sockets, but they must never see (or claim) a turn again.
        const all = [...this.claimClients];
        let picked = this.ownerInstance
          ? all.filter((c) => c.__ownerInstance === this.ownerInstance)
          : [];
        // Hot reload: the owner instance is gone but the same process is still
        // the session host — fall back to same PID, then to the newest.
        if (!picked.length && this.ownerPid) {
          // Owner instance was disposed by a hot reload, but the same process
          // still hosts the session: deliver to its NEWEST connection only.
          const same = all.filter((c) => c.__ownerPid === this.ownerPid);
          picked = same.length ? [same[same.length - 1]] : [];
        }
        if (!picked.length && !this.ownerInstance && !this.ownerPid) {
          picked = all; // legacy: no registration info, keep old behaviour
        }
        if (!picked.length) picked = all.length ? [all[all.length - 1]] : [];
        clients = new Set(picked);
      } else {
        // Transitional: an older plugin instance is still connected without
        // ?claim=1. Send the turn to the newest client only, so N stale
        // instances cannot each inject the same turn.
        const newest = [...this.clients].pop();
        clients = newest ? new Set([newest]) : new Set();
      }
    }
    for (const client of clients) {
      try {
        client.write(frame);
      } catch {
        clients.delete(client);
        this.clients.delete(client);
        this.claimClients.delete(client);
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
      if (url.searchParams.get('claim') === '1') {
        // Tag the subscriber with the process/instance that opened it, so
        // broadcast() can target only the owner instance.
        res.__ownerPid = Number(url.searchParams.get('pid')) || null;
        res.__ownerInstance = url.searchParams.get('instance') || null;
        this.claimClients.add(res);
        log(`events open pid=${res.__ownerPid || 'none'} instance=${res.__ownerInstance || 'none'}`);
      }
      req.on('close', () => {
        this.clients.delete(res);
        this.claimClients.delete(res);
      });
      return;
    }

    if (url.pathname === '/status' && method === 'GET') {
      return send(res, 200, {
        ok: true,
        voice: this.voice.status(),
        transcript: this.transcript.status(),
        language: this.cfg.language,
        team: { enabled: this.cfg.teamMode, size: this.cfg.teamSize },
        asr: { mode: this.asr.mode, lastError: this.asr.lastError },
        show: this.show?.status?.() || null,
        recent: this.transcript.recent(20),
      });
    }

    // The voice catalog is static and safe to read without an active session:
    // the agent needs it before it can choose. `current` is the session voice
    // selected through POST /voice (null when the agent still uses the default).
    if (url.pathname === '/voices' && method === 'GET') {
      return send(res, 200, {
        ok: true,
        voices: VOICE_CATALOG,
        current: this.transcript.voice,
      });
    }

    // Pin the TTS voice for the live session. The id is canonicalized through
    // the catalog, so "Henri" and "fr-FR-HenriNeural" select the same tested
    // voice. The selection lives in Transcript and is cleared by /start and
    // /stop; it is never written to the global config.
    if (url.pathname === '/voice' && method === 'POST') {
      const body = await readBody(req);
      const requested = body.voice ?? body.id ?? body.name;
      if (!requested) return send(res, 400, { ok: false, error: 'voice required' });
      const found = findVoice(requested);
      if (!found) {
        return send(res, 400, {
          ok: false,
          error: `unknown voice: ${String(requested)}`,
          voices: VOICE_CATALOG.map((voice) => voice.id),
        });
      }
      this.transcript.setVoice(found);
      log(`voice selected ${found.id}`);
      // A clone voice costs a model load on its first sentence: warm it now,
      // in the background, so the first thing the agent says is not delayed.
      let warming = false;
      if (found.engine === 'chatterbox' && this.voice?.tts?.warmClone) {
        warming = true;
        this.voice.tts
          .warmClone(found)
          .catch((err) => error(`clone warm ${found.id}: ${err.message}`));
      }
      return send(res, 200, { ok: true, voice: found, current: found, warming });
    }

    // Team mode is persisted in the same config as the language: the plugin
    // and the daemon must agree after a restart, so /team writes the file and
    // updates the live cfg. Size is floored at 2 (the minimum viable team)
    // and capped at 12 to keep a voice session from spawning an army.
    if (url.pathname === '/team' && method === 'POST') {
      const body = await readBody(req);
      const patch = {};
      if (typeof body.enabled === 'boolean') patch.teamMode = body.enabled;
      if (body.size !== undefined) {
        const size = Number(body.size);
        if (!Number.isFinite(size)) {
          return send(res, 400, { ok: false, error: 'size must be a number' });
        }
        // 2 is the minimum viable team; 12 is a sanity cap for a voice run.
        patch.teamSize = Math.min(12, Math.max(2, Math.floor(size)));
      }
      if (!Object.keys(patch).length) {
        return send(res, 400, { ok: false, error: 'enabled or size required' });
      }
      const next = saveConfig(patch);
      this.cfg.teamMode = next.teamMode;
      this.cfg.teamSize = next.teamSize;
      log(`team mode=${next.teamMode} size=${next.teamSize}`);
      return send(res, 200, {
        ok: true,
        team: { enabled: next.teamMode, size: next.teamSize },
      });
    }

    // Switch the wake name of the live session without leaving or joining
    // voice. /voice-reset-agent uses this when W changes the OpenCode agent
    // mid-conversation, so the next wake word is the newly selected agent.
    if (url.pathname === '/agent' && method === 'POST') {
      const body = await readBody(req);
      const agent = String(body.agent || '').trim();
      if (!agent) return send(res, 400, { ok: false, error: 'agent required' });
      const live = loadConfig();
      if (Array.isArray(live.wakeAliases)) this.cfg.wakeAliases = live.wakeAliases;
      this.transcript.setWakeNames([agent, ...(this.cfg.wakeAliases || [])]);
      log(`wake agent=${agent} names=${this.transcript.wakeNames.join(',')}`);
      const identity = await this.voice.applyIdentity(agent);
      return send(res, 200, {
        ok: true,
        wakeName: this.transcript.wakeName,
        wakeNames: this.transcript.wakeNames,
        owner: this.transcript.owner,
        wakeName: this.transcript.wakeName,
        wakeNames: this.transcript.wakeNames,
        team: { enabled: this.cfg.teamMode, size: this.cfg.teamSize },
        identity,
      });
    }

    if (url.pathname === '/start' && method === 'POST') {
      const body = await readBody(req);
      // Pick up a channel saved after the daemon started, so editing
      // discord-voice.json does not require a daemon restart. An omitted
      // body.channel stays undefined on purpose: voice.start() then follows W
      // across every mutual guild before falling back to this configured one.
      const live = loadConfig();
      if (live.channel) this.cfg.channel = live.channel;
      // Pick up /voice-team changes without a daemon restart.
      this.cfg.teamMode = live.teamMode;
      this.cfg.teamSize = live.teamSize;
      if (Array.isArray(live.wakeAliases)) this.cfg.wakeAliases = live.wakeAliases;
      const channel = body.channel || undefined;
      const mode = body.mode === 'wake' ? 'wake' : 'live';
      const sessionID = body.sessionID ? String(body.sessionID) : null;
      // The wake word is the agent's name (gilfoyle, elia, setbon...), sent by
      // the plugin from the OpenCode session, plus aliases from the config.
      // No agent → keep the last one.
      if (body.agent) {
        this.transcript.setWakeNames([String(body.agent), ...(this.cfg.wakeAliases || [])]);
      }
      await this.voice.start(channel);
      this.voice.setListen(true);
      this.transcript.setOwner(sessionID);
      // Record which plugin instance owns this session so turns go to it alone.
      this.ownerPid = body.pid ? Number(body.pid) : null;
      this.ownerInstance = body.instance ? String(body.instance) : null;
      // A new session must choose its voice again; the previous session's
      // selection must not leak into it.
      this.transcript.setVoice(null);
      this.transcript.setMode(mode);
      // Apply the per-agent guild avatar + nickname once the target guild is
      // resolved by voice.start(). Cosmetic only: never blocks the join.
      const agentName = body.agent ? String(body.agent) : this.transcript.wakeNames?.[0] || this.transcript.wakeName;
      const identity = await this.voice.applyIdentity(agentName);
      log(`start owner=${sessionID || 'none'} mode=${mode} wake=${this.transcript.wakeName || 'none'}`);
      return send(res, 200, {
        ok: true,
        mode,
        owner: this.transcript.owner,
        transcript: this.transcript.status(),
        voice: this.voice.status(),
        team: { enabled: this.cfg.teamMode, size: this.cfg.teamSize },
        identity,
      });
    }

    // Ownership follows the session that is actually being used. Every plugin
    // instance calls this when it handles a voice tool/command with a known
    // session id. It only claims when the current owner's plugin instance is no
    // longer connected (session closed / switched away), so a live owner is
    // never stolen from, but a dead owner releases the voice to the next
    // session that speaks (2026-12-10).
    if (url.pathname === '/active' && method === 'POST') {
      const body = await readBody(req);
      const sessionID = body.sessionID ? String(body.sessionID) : null;
      if (!sessionID) return send(res, 200, { ok: true, owner: this.transcript.owner, claimed: false });
      const ownerLive = this.ownerInstance
        ? [...this.claimClients].some((c) => c.__ownerInstance === this.ownerInstance)
        : false;
      if (!this.ownerInstance || !ownerLive || this.transcript.owner === sessionID) {
        this.transcript.setOwner(sessionID);
        this.ownerPid = body.pid ? Number(body.pid) : null;
        this.ownerInstance = body.instance ? String(body.instance) : null;
        return send(res, 200, { ok: true, owner: this.transcript.owner, claimed: true });
      }
      return send(res, 200, { ok: true, owner: this.transcript.owner, claimed: false });
    }

    // One turn must be injected once, even though OpenCode keeps several
    // plugin instances alive and each one consumes the same SSE broadcast.
    // The daemon is the single arbiter: the first claim wins.
    if (url.pathname === '/claim' && method === 'POST') {
      const body = await readBody(req);
      const id = body.id ? String(body.id) : '';
      if (!id) return send(res, 400, { ok: false, error: 'id required' });
      if (this.claimed.has(id)) return send(res, 200, { ok: true, claimed: false });
      this.claimed.add(id);
      if (this.claimed.size > 1000) {
        const oldest = this.claimed.values().next().value;
        this.claimed.delete(oldest);
      }
      return send(res, 200, { ok: true, claimed: true });
    }

    if (url.pathname === '/stop' && method === 'POST') {
      const body = await readBody(req);
      const wantsMedia = body.media === true;
      const wantsTts = body.tts === true;
      // Backwards compatible full stop: an empty body (voice_leave) or an
      // explicit {all:true} leaves the channel exactly as before.
      const wantsAll = body.all === true || (!wantsMedia && !wantsTts);
      if (wantsAll) {
        // Full reset. Clearing only the transcript owner left ownerPid /
        // ownerInstance pointing at the previous plugin instance, so the next
        // session's turns kept routing there ("works but no wake" after a
        // stop/start in a fresh session). Null all three so the following
        // /start binds cleanly to whatever session claims it (2026-12-10).
        this.transcript.setOwner(null);
        this.ownerPid = null;
        this.ownerInstance = null;
        this.transcript.setMode('off');
        await this.voice.leave();
        return send(res, 200, { ok: true, stopped: 'all', voice: this.voice.status() });
      }
      const result = { ok: true, stopped: 'partial' };
      if (wantsMedia) result.media = this.voice.stopMedia('stop-request');
      if (wantsTts) {
        result.tts = this.voice.stopTts
          ? this.voice.stopTts('stop-request')
          : { ok: true, stopped: false };
      }
      result.voice = this.voice.status();
      return send(res, 200, result);
    }

    // Play music / arbitrary audio in the channel the bot is already in.
    // Exactly one of query, url or file is required. Resolution through
    // yt-dlp can take 10-20 s; the daemon answers once the track is playing
    // and its metadata is known, not when it ends.
    if (url.pathname === '/play' && method === 'POST') {
      const body = await readBody(req);
      try {
        const result = await this.voice.playMedia(body);
        return send(res, 200, result);
      } catch (err) {
        return send(res, 400, { ok: false, error: err.message });
      }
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
        // Same full clean as /stop: leaving the ownerPid / ownerInstance
        // behind is what routed the next session's turns to a dead plugin
        // instance after a stop/start (2026-12-10).
        this.ownerPid = null;
        this.ownerInstance = null;
        await this.voice.leave();
      } else if (!this.voice.status().connected) {
        await this.voice.start(body.channel || undefined);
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

    // Post a photo/video in a text channel and delete it after N seconds.
    // The bot cannot start a real Discord screen share (Go Live is client
    // only, @discordjs/voice has no send-video API), so "showing" means a
    // message that stays for the requested duration, then disappears.
    if (url.pathname === '/show' && method === 'POST') {
      const body = await readBody(req);
      try {
        const result = await this.show.run(body);
        return send(res, 200, result);
      } catch (err) {
        return send(res, 400, { ok: false, error: err.message });
      }
    }

    // Soundboard: list the guild sounds, then trigger one in the connected
    // voice channel. Discord requires the bot to be in that channel.
    if (url.pathname === '/soundboard' && method === 'GET') {
      try {
        const result = await this.voice.soundboardList();
        return send(res, 200, { ok: true, ...result });
      } catch (err) {
        return send(res, 400, { ok: false, error: err.message });
      }
    }

    if (url.pathname === '/soundboard' && method === 'POST') {
      const body = await readBody(req);
      try {
        const result = await this.voice.soundboardPlay(body);
        return send(res, 200, result);
      } catch (err) {
        return send(res, 400, { ok: false, error: err.message });
      }
    }


    if (url.pathname === '/speak' && method === 'POST') {
      const body = await readBody(req);
      if (!body.text) return send(res, 400, { ok: false, error: 'text required' });
      // Turn-taking: when a human is in the VAD tracker (even under the
      // humanSpeakingMs threshold, in the hangover of an utterance), do not
      // fail the call. Wait (up to cfg.speakWaitMs, per-call override
      // body.waitMs) for a hole where nobody is in the tracker for
      // cfg.speakGapMs, then speak in that hole. Only the deadline returns
      // blocked:"human-speaking"; an aborted HTTP client stops the wait
      // through the AbortController.
      let waitedMs = 0;
      // Wait on ANY tracker entry, not only one past humanSpeakingMs: an
      // entry still in its silence hangover means an utterance is open, and
      // speaking now would start the bot inside the human's sentence.
      const speaker = this.voice.humanSpeaking?.() || this.voice.currentSpeaker?.() || null;
      if (speaker) {
        const configured = Number(this.cfg.speakWaitMs ?? 15000);
        const requested = body.waitMs === undefined ? configured : Number(body.waitMs);
        const waitMs = Number.isFinite(requested)
          ? Math.min(60_000, Math.max(0, requested))
          : Math.max(0, Number.isFinite(configured) ? configured : 15000);
        const configuredGap = Number(this.cfg.speakGapMs ?? 300);
        const gapMs = Math.min(10_000, Math.max(0, Number.isFinite(configuredGap) ? configuredGap : 300));
        const controller = new AbortController();
        const onClose = () => controller.abort();
        res.once('close', onClose);
        let wait = { cleared: false, waitedMs: 0, speaker };
        if (typeof this.voice.waitForGap === 'function') {
          wait = await this.voice.waitForGap({ maxMs: waitMs, gapMs, signal: controller.signal });
        }
        res.off('close', onClose);
        waitedMs = Math.round(wait.waitedMs || 0);
        // The plugin went away (timeout, reload): nobody is listening for this
        // response, and speaking now would play audio with no tool call alive.
        if (controller.signal.aborted) return;
        if (!wait.cleared) {
          const still = this.voice.humanSpeaking?.() || wait.speaker || speaker;
          const name = still?.name || 'Quelqu’un';
          const seconds = Math.round((still?.durationMs || 0) / 1000);
          const waitedLabel = waitedMs >= 1000 ? `${Math.round(waitedMs / 1000)} s` : `${waitedMs} ms`;
          return send(res, 200, {
            ok: false,
            blocked: 'human-speaking',
            speaker: still ? { id: still.userId ?? still.id ?? null, name } : null,
            durationMs: still?.durationMs ?? 0,
            waitedMs,
            speakWaitMs: waitMs,
            // Nothing was played: the guard runs before the first TTS chunk.
            heardMs: 0,
            humanSpokeMs: still?.durationMs ?? 0,
            message:
              waitMs > 0
                ? `${name} parle depuis ${seconds} s — j’ai attendu ${waitedLabel} sans trouver de trou de silence. Rappelle voice_speak quand le silence revient.`
                : `${name} parle depuis ${seconds} s — attends la fin puis rappelle voice_speak.`,
          });
        }
      }
      // voice.speak() resolves only when the audio reached Idle OR a human
      // interrupted it. Waiting here is what lets the response carry heardMs
      // instead of a premature "ok". The TTS idle wait has its own timeout.
      const result = await this.voice.speak(body.text, {
        tone: body.tone,
        voice: body.voice,
        language: body.language,
      });
      if (waitedMs) result.waitedMs = waitedMs;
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
    this.voice.onPresence = (presence) => this.broadcast({ type: 'presence', presence });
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
    this.voice.onPresence = null;
    if (!this.server) return;
    await new Promise((resolve) => this.server.close(resolve));
  }
}
