import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { Client, Events, GatewayIntentBits, PermissionFlagsBits } from 'discord.js';
import {
  AudioPlayerStatus,
  EndBehaviorType,
  StreamType,
  VoiceConnectionStatus,
  createAudioPlayer,
  createAudioResource,
  entersState,
  joinVoiceChannel,
} from '@discordjs/voice';
import prism from 'prism-media';
import { log, error } from './log.mjs';
import { OWNER_ID } from './config.mjs';
import { applyIdentityToGuild } from './identity.mjs';

const MIN_BYTES_PER_MS = 32; // 16 kHz mono s16le = 32 bytes per ms
const FRAME_BYTES = 640; // 20 ms at 16 kHz mono s16le
const FRAME_MS = 20;
const PREROLL_FRAMES = 10; // keep 200 ms before onset so the first syllable is not clipped
const ONSET_FRAMES = 3; // 60 ms of voiced audio opens an utterance
const TAIL_FRAMES = 10; // keep 200 ms of trailing silence for the ASR
const MIN_RMS = 180; // absolute gate on s16le amplitude
const NOISE_FLOOR_MIN = 60;
const NOISE_FLOOR_MAX = 2500;
const PARTIAL_EVERY_MS = 800; // cadence of in-speech partial decodes
const PARTIAL_WINDOW_MS = 2500; // only decode the tail, not the whole utterance
const PARTIAL_MIN_AUDIO_MS = 1200; // do not decode before we have a usable window

function frameRms(frame) {
  let sum = 0;
  const samples = frame.length / 2;
  for (let i = 0; i < frame.length; i += 2) {
    const sample = frame.readInt16LE(i);
    sum += sample * sample;
  }
  return Math.sqrt(sum / samples);
}

function waitForIdle(player, timeoutMs) {
  return new Promise((resolve) => {
    let timer;
    const done = (status) => {
      clearTimeout(timer);
      player.off(AudioPlayerStatus.Idle, done);
      player.off('error', done);
      resolve(status);
    };
    timer = setTimeout(() => done('timeout'), timeoutMs);
    player.once(AudioPlayerStatus.Idle, () => done('idle'));
    player.once('error', (err) => {
      error(`audio player error: ${err.message}`);
      done('error');
    });
  });
}

export class Voice {
  constructor(cfg, { token, asr, tts, transcript }) {
    this.cfg = cfg;
    this.token = token;
    this.asr = asr;
    this.tts = tts;
    this.transcript = transcript;
    this.client = null;
    this.guild = null;
    this.loggingIn = null;
    this.channel = null;
    this.connection = null;
    this.player = null;
    this.pipelines = new Map();
    this.names = new Map();
    this.people = new Map();
    this.fetching = new Set();
    this.playback = null;
    this.startedAt = null;
    this.listenEnabled = true;
  }

  async resolveChannel(spec) {
    if (!this.guild) throw new Error('guild not loaded');
    if (spec) return this.resolveChannelSpec(spec);
    // Default: the owner's current voice channel. This is what makes
    // voice_join() with no channel follow W into whatever room he is in.
    const ownerId = this.cfg.ownerId || OWNER_ID;
    const ownerState = ownerId ? this.guild.voiceStates.cache.get(ownerId) : null;
    if (ownerState?.channelId) {
      const channel = this.guild.channels.cache.get(ownerState.channelId);
      if (channel?.isVoiceBased()) return channel;
    }
    // Then the configured channel, then any occupied channel.
    if (this.cfg.channel) {
      try {
        return await this.resolveChannelSpec(this.cfg.channel);
      } catch {
        // configured channel disappeared; fall through
      }
    }
    const occupied = this.guild.voiceStates.cache.find(
      (state) => state.channelId && state.member && !state.member.user.bot,
    );
    if (occupied) {
      const channel = this.guild.channels.cache.get(occupied.channelId);
      if (channel?.isVoiceBased()) return channel;
    }
    throw new Error('no voice channel to join (join one, or set channel in config)');
  }

  async findChannelInGuild(guild, spec) {
    const wanted = String(spec).trim();
    if (!wanted) return null;
    // The guild cache can be empty for a beat right after login, and a
    // REST guild fetch does not include channels. Resolve explicitly so the
    // very first /voice-start after daemon boot does not fail.
    let byId = guild.channels.cache.get(wanted);
    if (!byId) byId = await guild.channels.fetch(wanted).catch(() => null);
    if (byId?.isVoiceBased()) return byId;
    const byName = () =>
      guild.channels.cache.find(
        (channel) => channel.isVoiceBased() && channel.name.toLowerCase() === wanted.toLowerCase(),
      );
    let found = byName();
    if (!found) {
      await guild.channels.fetch().catch(() => null);
      found = byName();
    }
    return found || null;
  }

  async resolveChannelSpec(spec) {
    const channel = await this.findChannelInGuild(this.guild, spec);
    if (!channel) throw new Error(`voice channel not found: ${spec}`);
    return channel;
  }

  // The bot can be in several mutual guilds with W. Prefer the configured
  // guild, then the rest, so an explicit channel name resolves predictably.
  orderedGuilds() {
    const guilds = [...(this.client?.guilds?.cache?.values?.() || [])];
    const configured = this.cfg.guildId ? this.client?.guilds?.cache?.get(this.cfg.guildId) : null;
    if (!configured) return guilds;
    return [configured, ...guilds.filter((guild) => guild.id !== configured.id)];
  }

  async findOwnerVoice(ownerId, guilds) {
    for (const guild of guilds) {
      const state = guild.voiceStates?.cache?.get(ownerId);
      if (!state?.channelId) continue;
      const channel =
        guild.channels.cache.get(state.channelId) ||
        (await guild.channels.fetch(state.channelId).catch(() => null));
      if (channel?.isVoiceBased()) return { guild, channel };
    }
    return null;
  }

  // Resolve where to connect. `spec` (explicit channel id/name) wins, then W's
  // current voice room in ANY guild the bot shares with him, then the old
  // configured-channel / occupied-channel fallbacks.
  async resolveTarget(spec) {
    if (!this.client?.guilds?.cache?.size) {
      const channel = await this.resolveChannel(spec);
      return { guild: this.guild, channel };
    }
    if (!this.client.isReady?.()) await this.login();
    const guilds = this.orderedGuilds();
    if (spec) {
      for (const guild of guilds) {
        const channel = await this.findChannelInGuild(guild, spec);
        if (channel) return { guild, channel };
      }
      const channel = await this.resolveChannelSpec(spec);
      return { guild: this.guild, channel };
    }
    const ownerId = this.cfg.ownerId || OWNER_ID;
    if (ownerId) {
      const found = await this.findOwnerVoice(ownerId, guilds);
      if (found) return found;
    }
    try {
      const channel = await this.resolveChannel();
      return { guild: this.guild, channel };
    } catch (cause) {
      const names = guilds.map((guild) => guild.name).join(', ');
      throw new Error(
        `could not find W in any mutual voice channel (${guilds.length} guild${
          guilds.length === 1 ? '' : 's'
        }: ${names || 'none'}); ${cause.message}`,
      );
    }
  }

  async assertCanJoin(guild, channel) {
    if (!this.client?.user) throw new Error('bot is not logged in');
    let me = guild.members?.me || null;
    if (!me && guild.members?.fetch) {
      me = await guild.members.fetch(this.client.user.id).catch(() => null);
    }
    if (!me) throw new Error(`bot is not a member of ${guild.name} (${guild.id})`);
    const permissions = channel.permissionsFor?.(me);
    if (!permissions) throw new Error(`cannot read permissions for ${guild.name} / ${channel.name}`);
    const missing = [];
    if (!permissions.has(PermissionFlagsBits.ViewChannel)) missing.push('View Channel');
    if (!permissions.has(PermissionFlagsBits.Connect)) missing.push('Connect');
    if (!permissions.has(PermissionFlagsBits.Speak)) missing.push('Speak');
    if (missing.length) {
      throw new Error(`missing permission(s) in ${guild.name} / ${channel.name}: ${missing.join(', ')}`);
    }
    if (channel.userLimit > 0 && channel.members.size >= channel.userLimit) {
      throw new Error(
        `voice channel is full: ${guild.name} / ${channel.name} (${channel.members.size}/${channel.userLimit})`,
      );
    }
  }

  async login() {
    if (this.client?.isReady()) return this.client;
    // Concurrent callers (a voice join and a /show on a cold daemon) must share
    // one gateway connection; two logins used to race and one caller could read
    // an empty guild cache while the other client was still connecting.
    if (this.loggingIn) return this.loggingIn;
    this.loggingIn = this.doLogin().finally(() => {
      this.loggingIn = null;
    });
    return this.loggingIn;
  }

  async doLogin() {
    this.client = new Client({
      intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates],
    });
    this.client.on('error', (err) => error(`discord client: ${err.message}`));
    this.client.on('warn', (msg) => log(`discord warn: ${msg}`));
    this.client.on('voiceStateUpdate', (oldState, newState) => this.onVoiceState(oldState, newState));
    await this.client.login(this.token);
    // client.login() can resolve before READY: guilds and their channel caches
    // are only populated by the GUILD_CREATE burst. Waiting for READY is what
    // makes a /show issued on a cold daemon see the channels.
    if (!this.client.isReady()) {
      await new Promise((resolve) => this.client.once(Events.ClientReady, resolve));
    }
    const configured = this.cfg.guildId ? this.client.guilds.cache.get(this.cfg.guildId) : null;
    this.guild = configured || this.client.guilds.cache.first() || null;
    if (!this.guild) throw new Error('bot is not a member of any guild');
    if (this.cfg.guildId && !configured) {
      log(`configured guild ${this.cfg.guildId} not found; using ${this.guild.name}`);
    }
    log(`discord logged in as ${this.client.user.tag} (${this.client.guilds.cache.size} guilds)`);
    return this.client;
  }

  // Apply the selected agent's per-guild nickname and avatar. This is a
  // best-effort cosmetic step: a missing permission or a Discord rate limit
  // must never prevent voice from working.
  async applyIdentity(agent) {
    const name = String(agent || '').trim();
    if (!name) return { ok: true, skipped: 'no-agent' };
    try {
      if (!this.client?.isReady?.()) await this.login();
      const guild = this.guild || this.client?.guilds?.cache?.first?.() || null;
      if (!guild) return { ok: false, error: 'no guild' };
      return await applyIdentityToGuild(guild, this.cfg, name);
    } catch (err) {
      error(`identity ${name}: ${err.message}`);
      return { ok: false, error: err.message };
    }
  }

  async start(channelSpec) {
    await this.login();
    const { guild, channel } = await this.resolveTarget(channelSpec);
    await this.assertCanJoin(guild, channel);
    if (this.connection) {
      if (this.guild?.id === guild.id && this.channel?.id === channel.id) return this.status();
      // The bot is connected elsewhere (possibly another guild). Resolve the
      // target first, then move, so a failed resolution never drops the
      // current session.
      await this.leave();
    }
    this.guild = guild;
    log(`joining ${guild.name} / ${channel.name} (${channel.id})`);
    try {
      this.connection = joinVoiceChannel({
        channelId: channel.id,
        guildId: guild.id,
        adapterCreator: guild.voiceAdapterCreator,
        selfDeaf: false,
        selfMute: false,
      });
      this.channel = channel;
      await entersState(this.connection, VoiceConnectionStatus.Ready, 25_000);
    } catch (err) {
      try {
        this.connection?.destroy();
      } catch {
        // gone
      }
      this.connection = null;
      this.channel = null;
      throw err;
    }

    this.player = createAudioPlayer();
    this.player.on('error', (err) => error(`audio player: ${err.message}`));
    this.connection.subscribe(this.player);
    this.connection.on('error', (err) => error(`voice connection: ${err.message}`));
    this.connection.on(VoiceConnectionStatus.Disconnected, async () => {
      try {
        await Promise.race([
          entersState(this.connection, VoiceConnectionStatus.Signalling, 5_000),
          entersState(this.connection, VoiceConnectionStatus.Connecting, 5_000),
        ]);
      } catch {
        error('voice connection lost');
        this.connection = null;
      }
    });

    this.wireReceiver();
    this.subscribeMembers();
    this.startedAt = Date.now();
    log('voice connection ready');
    return this.status();
  }

  wireReceiver() {
    const receiver = this.connection.receiver;
    receiver.speaking.on('start', (userId) => this.onSpeakStart(userId));
    receiver.speaking.on('stop', (userId) => this.onSpeakStop(userId));
  }

  subscribeMembers() {
    if (!this.channel) return;
    for (const member of this.channel.members.values()) {
      if (member.user.bot) continue;
      this.rememberMember(member);
      this.subscribe(member.id);
    }
  }

  rememberMember(member) {
    if (!member?.user) return;
    const displayName = member.displayName || member.user.globalName || member.user.username;
    this.names.set(member.id, displayName);
    this.people.set(member.id, {
      id: member.id,
      displayName,
      username: member.user.username || null,
      globalName: member.user.globalName || null,
    });
  }

  nameOf(userId) {
    return (
      this.people.get(userId)?.displayName ||
      this.names.get(userId) ||
      this.guild?.voiceStates.cache.get(userId)?.member?.displayName ||
      this.guild?.members.cache.get(userId)?.displayName ||
      `user-${userId.slice(-4)}`
    );
  }

  // Discord already gives us one PCM stream per user, so speaker attribution is
  // deterministic: no diarization model, just the gateway identity of the stream.
  speakerOf(userId) {
    const known = this.people.get(userId);
    if (known) return known;
    const member =
      this.channel?.members.get(userId) ||
      this.guild?.members.cache.get(userId) ||
      this.guild?.voiceStates.cache.get(userId)?.member;
    if (member) {
      this.rememberMember(member);
      return this.people.get(userId);
    }
    if (this.guild && !this.fetching.has(userId)) {
      this.fetching.add(userId);
      this.guild.members
        .fetch(userId)
        .then((fetched) => this.rememberMember(fetched))
        .catch(() => {})
        .finally(() => this.fetching.delete(userId));
    }
    return {
      id: userId,
      displayName: this.nameOf(userId),
      username: null,
      globalName: null,
    };
  }

  subscribe(userId) {
    if (this.pipelines.has(userId)) return this.pipelines.get(userId);
    if (!this.connection || userId === this.client?.user?.id) return null;
    let stream;
    try {
      stream = this.connection.receiver.subscribe(userId, {
        end: { behavior: EndBehaviorType.Manual },
      });
    } catch (err) {
      error(`subscribe ${userId}: ${err.message}`);
      return null;
    }
    const decoder = new prism.opus.Decoder({ rate: 48000, channels: 2, frameSize: 960 });
    const ffmpeg = spawn('ffmpeg', [
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      's16le',
      '-ar',
      '48000',
      '-ac',
      '2',
      '-i',
      'pipe:0',
      '-f',
      's16le',
      '-ar',
      '16000',
      '-ac',
      '1',
      'pipe:1',
    ]);
    ffmpeg.stdin.on('error', () => {});
    ffmpeg.on('error', (err) => error(`ffmpeg ${userId}: ${err.message}`));
    stream.on('error', (err) => error(`opus stream ${userId}: ${err.message}`));
    decoder.on('error', (err) => error(`opus decoder ${userId}: ${err.message}`));
    stream.pipe(decoder).pipe(ffmpeg.stdin);
    ffmpeg.stdout.on('data', (chunk) => this.onPcm(userId, chunk));

    const pipeline = {
      userId,
      stream,
      decoder,
      ffmpeg,
      active: false,
      frames: [],
      preroll: [],
      carry: Buffer.alloc(0),
      bytes: 0,
      speechRun: 0,
      silenceRun: 0,
      noiseFloor: 120,
      startedAt: 0,
      generation: 0,
      lastPartialAt: 0,
      partialBusy: false,
      partialText: '',
      channel: this.channel?.name || null,
      chain: Promise.resolve(),
    };
    this.pipelines.set(userId, pipeline);
    log(`subscribed ${this.nameOf(userId)}`);
    return pipeline;
  }

  onSpeakStart(userId) {
    if (userId === this.client?.user?.id) return;
    if (!this.pipelines.has(userId)) this.subscribe(userId);
    if (this.cfg.bargeIn === false) return;
    if (this.playback && this.player?.state.status === AudioPlayerStatus.Playing) {
      log(`barge-in by ${this.nameOf(userId)}`);
      this.stopPlayback();
    }
  }

  onPcm(userId, chunk) {
    const pipeline = this.pipelines.get(userId);
    if (!pipeline) return;
    pipeline.carry = pipeline.carry.length ? Buffer.concat([pipeline.carry, chunk]) : chunk;
    while (pipeline.carry.length >= FRAME_BYTES) {
      const frame = pipeline.carry.subarray(0, FRAME_BYTES);
      pipeline.carry = pipeline.carry.subarray(FRAME_BYTES);
      this.onFrame(pipeline, frame);
    }
  }

  // Energy VAD: adaptive noise floor + onset run + silence hangover.
  // This is the classic WebRTC-VAD family of algorithm, without a native dependency.
  onFrame(pipeline, frame) {
    const rms = frameRms(frame);
    const threshold = Math.max(MIN_RMS, pipeline.noiseFloor * 2.5);
    const voiced = rms > threshold;

    if (pipeline.active) {
      pipeline.frames.push(frame);
      pipeline.bytes += frame.length;
      pipeline.silenceRun = voiced ? 0 : pipeline.silenceRun + 1;
      if (voiced) pipeline.speechRun += 1;
      this.maybePartial(pipeline);
      if (pipeline.silenceRun >= Math.max(3, Math.round(this.cfg.silenceMs / FRAME_MS))) {
        this.finalize(pipeline.userId, 'vad-silence');
        return;
      }
      if (pipeline.bytes >= this.cfg.maxUtteranceSeconds * 1000 * MIN_BYTES_PER_MS) {
        this.finalize(pipeline.userId, 'max-length');
      }
      return;
    }

    pipeline.preroll.push(frame);
    if (pipeline.preroll.length > PREROLL_FRAMES) pipeline.preroll.shift();
    if (!voiced) {
      pipeline.speechRun = 0;
      pipeline.noiseFloor = Math.min(
        NOISE_FLOOR_MAX,
        Math.max(NOISE_FLOOR_MIN, pipeline.noiseFloor * 0.98 + rms * 0.02),
      );
      return;
    }
    pipeline.speechRun += 1;
    if (pipeline.speechRun < ONSET_FRAMES) return;

    pipeline.active = true;
    pipeline.generation += 1;
    pipeline.frames = [...pipeline.preroll];
    pipeline.bytes = pipeline.frames.reduce((total, item) => total + item.length, 0);
    pipeline.preroll = [];
    pipeline.silenceRun = 0;
    pipeline.lastPartialAt = Date.now();
    pipeline.partialBusy = false;
    pipeline.partialText = '';
    pipeline.startedAt = Date.now();
    log(`vad speech ${this.nameOf(pipeline.userId)}`);
  }

  // Quasi-realtime: decode only the tail window while the person is still
  // talking, and publish it as an SSE `partial` event. It is deliberately not
  // injected into the agent turn: the agent answers a finished utterance, not
  // a hypothesis that changes every 800 ms.
  maybePartial(pipeline) {
    if (!pipeline.active || pipeline.silenceRun > 0 || pipeline.partialBusy) return;
    if (this.transcript.mode === 'off' || !this.listenEnabled) return;
    const every = this.cfg.partialEveryMs || PARTIAL_EVERY_MS;
    const windowMs = this.cfg.partialWindowMs || PARTIAL_WINDOW_MS;
    const minMs = this.cfg.partialMinAudioMs || PARTIAL_MIN_AUDIO_MS;
    const now = Date.now();
    if (pipeline.bytes < minMs * MIN_BYTES_PER_MS) return;
    if (now - pipeline.lastPartialAt < every) return;

    const windowBytes = Math.min(pipeline.bytes, windowMs * MIN_BYTES_PER_MS);
    const audio = Buffer.concat(pipeline.frames).subarray(-windowBytes);
    const generation = pipeline.generation;
    const name = this.nameOf(pipeline.userId);
    const speaker = this.speakerOf(pipeline.userId);
    pipeline.lastPartialAt = now;
    pipeline.partialBusy = true;

    this.asr
      .transcribe(audio, this.cfg.language, { timeoutMs: 6000 })
      .then((result) => {
        if (pipeline.generation !== generation || !pipeline.active) return;
        const text = (result.text || '').trim();
        if (!text || text === pipeline.partialText) return;
        pipeline.partialText = text;
        this.transcript.partial({
          userId: pipeline.userId,
          name,
          speaker,
          channel: pipeline.channel,
          text,
          audioMs: Math.round(audio.length / MIN_BYTES_PER_MS),
        });
      })
      .catch(() => {})
      .finally(() => {
        if (pipeline.generation === generation) pipeline.partialBusy = false;
      });
  }

  onSpeakStop() {
    // Utterance end is driven by the energy VAD, not by Discord's speaking flags.
  }

  finalize(userId, reason) {
    const pipeline = this.pipelines.get(userId);
    if (!pipeline || !pipeline.active) return;
    pipeline.active = false;
    pipeline.generation += 1;
    pipeline.speechRun = 0;
    pipeline.silenceRun = 0;
    pipeline.startedAt = 0;

    if (pipeline.silenceRun > TAIL_FRAMES) {
      pipeline.frames = pipeline.frames.slice(0, pipeline.frames.length - (pipeline.silenceRun - TAIL_FRAMES));
    }
    const audio = Buffer.concat(pipeline.frames);
    const ms = audio.length / MIN_BYTES_PER_MS;
    pipeline.frames = [];
    pipeline.bytes = 0;
    if (ms < this.cfg.minUtteranceMs) {
      log(`drop short utterance ${this.nameOf(userId)} ${Math.round(ms)}ms`);
      return;
    }
    const name = this.nameOf(userId);
    log(`utterance ${name} ${Math.round(ms)}ms reason=${reason}`);
    pipeline.chain = pipeline.chain
      .then(async () => {
        if (this.transcript.mode === 'off' || !this.listenEnabled) return;
        const result = await this.asr.transcribe(audio, this.cfg.language);
        const text = (result.text || '').trim();
        if (!text || /^[\s.,!?…-]+$/.test(text)) return;
        if (/^\[[^\]]*\]$/.test(text)) return;
        log(`asr ${Math.round(result.ms)}ms ${result.engine}: ${text}`);
        this.transcript.push({
          userId,
          name,
          speaker: this.speakerOf(userId),
          channel: pipeline.channel,
          text,
        });
      })
      .catch((err) => error(`transcribe ${name}: ${err.message}`));
  }

  async speak(text, opts = {}) {
    if (!this.connection) throw new Error('not connected to voice');
    const clean = String(text || '').trim();
    if (!clean) throw new Error('empty text');
    // A per-call voice wins; otherwise use the voice chosen for this session
    // with voice_set_voice; otherwise Tts falls back to the language default.
    const resolved = {
      ...opts,
      voice: opts.voice || this.transcript.voice?.id,
      language: opts.language || this.cfg.language,
    };
    if (!this.tts.streamAvailable?.()) return this.speakFile(clean, resolved);

    const synth = this.tts.stream(clean, resolved);
    const ttsProc = synth.proc;
    let stderr = '';
    ttsProc.stderr.on('data', (chunk) => {
      stderr = `${stderr}${chunk.toString()}`.slice(-2000);
    });
    ttsProc.on('exit', (code) => {
      if (code !== 0) error(`tts stream exited ${code}: ${stderr.trim()}`);
    });

    const ffmpeg = spawn('ffmpeg', [
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      'mp3',
      '-i',
      'pipe:0',
      '-f',
      's16le',
      '-ar',
      '48000',
      '-ac',
      '2',
      'pipe:1',
    ]);
    ffmpeg.on('error', (err) => error(`tts ffmpeg: ${err.message}`));
    ffmpeg.stdin.on('error', () => {});
    ttsProc.stdout.on('error', () => {});
    ttsProc.stdout.pipe(ffmpeg.stdin);

    const resource = createAudioResource(ffmpeg.stdout, { inputType: StreamType.Raw });
    let gotAudio = false;
    let audioBytes = 0;
    ffmpeg.stdout.on('data', (chunk) => {
      gotAudio = true;
      audioBytes += chunk.length;
    });
    this.stopPlayback();
    this.playback = { ffmpeg, ttsProc, dir: null };
    this.player.play(resource);
    log(`playback start chars=${clean.length} voice=${synth.voice}`);
    // Generous cap: ~120 ms of speech per character plus startup margin.
    const timeout = Math.max(8000, Math.min(180_000, clean.length * 120 + 8000));
    const outcome = await waitForIdle(this.player, timeout);
    log(`playback ${outcome} audio=${audioBytes}B chars=${clean.length}`);
    this.stopPlayback();
    if (!gotAudio) {
      throw new Error(`tts produced no audio (${stderr.trim() || 'edge-tts failed'})`);
    }
    return {
      ok: outcome !== 'error',
      outcome,
      bytes: 0,
      duration: null,
      voice: synth.voice,
      streamed: true,
    };
  }

  async speakFile(clean, opts = {}) {
    const synth = await this.tts.synth(clean, { ...opts, language: opts.language || this.cfg.language });
    if (!this.connection) {
      fs.rmSync(synth.dir, { recursive: true, force: true });
      throw new Error('voice connection closed');
    }
    this.stopPlayback();
    const ffmpeg = spawn('ffmpeg', [
      '-hide_banner',
      '-loglevel',
      'error',
      '-i',
      synth.file,
      '-f',
      's16le',
      '-ar',
      '48000',
      '-ac',
      '2',
      'pipe:1',
    ]);
    ffmpeg.on('error', (err) => error(`tts ffmpeg: ${err.message}`));
    const resource = createAudioResource(ffmpeg.stdout, { inputType: StreamType.Raw });
    this.playback = { ffmpeg, ttsProc: null, dir: synth.dir };
    this.player.play(resource);
    const outcome = await waitForIdle(this.player, (synth.duration || 30) * 1000 + 5000);
    this.stopPlayback();
    return {
      ok: true,
      outcome,
      bytes: synth.size,
      duration: synth.duration,
      voice: synth.voice,
    };
  }

  stopPlayback() {
    if (!this.playback) return;
    if (this.playback.ttsProc) {
      try {
        this.playback.ttsProc.kill('SIGKILL');
      } catch {
        // gone
      }
    }
    try {
      this.playback.ffmpeg.kill('SIGKILL');
    } catch {
      // gone
    }
    if (this.playback.dir) {
      try {
        fs.rmSync(this.playback.dir, { recursive: true, force: true });
      } catch {
        // gone
      }
    }
    this.playback = null;
    if (this.player && this.player.state.status !== AudioPlayerStatus.Idle) {
      this.player.stop(true);
    }
  }

  onVoiceState(oldState, newState) {
    if (!this.channel || newState.guild.id !== this.guild?.id) return;
    const userId = newState.id;
    if (newState.channelId === this.channel.id) {
      if (newState.member) this.rememberMember(newState.member);
      if (!newState.member?.user.bot) this.subscribe(userId);
    } else if (oldState.channelId === this.channel.id) {
      this.dropPipeline(userId);
    }
  }

  dropPipeline(userId) {
    const pipeline = this.pipelines.get(userId);
    if (!pipeline) return;
    try {
      pipeline.stream.destroy();
    } catch {
      // gone
    }
    try {
      pipeline.decoder.destroy();
    } catch {
      // gone
    }
    try {
      pipeline.ffmpeg.kill('SIGKILL');
    } catch {
      // gone
    }
    this.pipelines.delete(userId);
    log(`unsubscribed ${userId}`);
  }

  async leave() {
    this.transcript.setMode('off');
    this.stopPlayback();
    for (const userId of [...this.pipelines.keys()]) this.dropPipeline(userId);
    if (this.connection) {
      try {
        this.connection.destroy();
      } catch {
        // gone
      }
    }
    this.connection = null;
    this.channel = null;
    this.player = null;
    this.startedAt = null;
    log('left voice');
    return this.status();
  }

  setListen(enabled) {
    this.listenEnabled = Boolean(enabled);
    log(`listen=${this.listenEnabled}`);
    return this.status();
  }

  // --- soundboard ---------------------------------------------------------

  soundboardSound(sounds, wanted) {
    const list = [...sounds.values()];
    const lower = wanted.toLowerCase();
    return (
      sounds.get(wanted) ||
      list.find((s) => String(s.name || '').toLowerCase() === lower) ||
      list.find((s) => String(s.name || '').toLowerCase().includes(lower)) ||
      null
    );
  }

  async soundboardList() {
    if (!this.guild) throw new Error('guild not loaded');
    const sounds = await this.guild.soundboardSounds.fetch();
    const premiumTier = this.guild.premiumTier ?? 0;
    return {
      premiumTier,
      maxSounds: [8, 24, 36, 48][premiumTier] ?? 48,
      sounds: [...sounds.values()]
        .map((sound) => ({
          soundId: sound.soundId,
          name: sound.name,
          available: sound.available,
          emoji: sound.emoji?.name ?? null,
          guildId: sound.guildId ?? null,
        }))
        .sort((a, b) => String(a.name).localeCompare(String(b.name))),
    };
  }

  async soundboardPlay({ sound } = {}) {
    if (!this.connection || !this.channel) {
      throw new Error('not connected to a voice channel (voice_join first)');
    }
    const wanted = String(sound || '').trim();
    if (!wanted) throw new Error('sound required (name or id)');
    if (!this.guild) throw new Error('guild not loaded');

    const sounds = await this.guild.soundboardSounds.fetch();
    const target = this.soundboardSound(sounds, wanted);
    if (!target) {
      const names = [...sounds.values()].map((s) => s.name).join(', ') || 'none';
      throw new Error(`soundboard sound not found: ${wanted} (available: ${names})`);
    }
    if (target.available === false) {
      throw new Error(`soundboard sound unavailable: ${target.name}`);
    }

    await this.channel.sendSoundboardSound({
      soundId: target.soundId,
      guildId: target.guildId ?? undefined,
    });
    return {
      ok: true,
      channel: this.channel.name,
      channelId: this.channel.id,
      sound: {
        soundId: target.soundId,
        name: target.name,
        guildId: target.guildId ?? null,
      },
    };
  }

  status() {
    return {
      connected: Boolean(this.connection),
      channelId: this.channel?.id || null,
      channelName: this.channel?.name || null,
      guildId: this.guild?.id || null,
      guildName: this.guild?.name || null,
      speaking: this.player?.state.status === AudioPlayerStatus.Playing,
      listen: this.listenEnabled,
      pipelines: this.pipelines.size,
      startedAt: this.startedAt,
    };
  }

  async shutdown() {
    await this.leave();
    if (this.client) {
      try {
        this.client.destroy();
      } catch {
        // gone
      }
      this.client = null;
    }
  }
}
