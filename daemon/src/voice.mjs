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
import { SpeakingTracker } from './speaking.mjs';
import {
  awaitMediaStart,
  mediaConfig,
  normalizeMediaRequest,
  startMediaStream,
  stopMediaStream,
} from './media.mjs';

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
// A stream with no frame for this long is dead, not speaking. Raised to the
// configured silence hangover below: if RTP frames stop the moment a human
// stops talking, a 2 s base kept the tracker "occupied" for 2 s after the last
// word, and voice_speak then added speakGapMs on top (~2.5 s before it dared to
// speak). Matching the hangover makes the tracker clear on real silence.
const STALE_STREAM_MS = 1000; // floor; effective value is max(this, silenceMs)

function frameRms(frame) {
  let sum = 0;
  const samples = frame.length / 2;
  for (let i = 0; i < frame.length; i += 2) {
    const sample = frame.readInt16LE(i);
    sum += sample * sample;
  }
  return Math.sqrt(sum / samples);
}

// French duration label for the message voice_speak shows the agent:
// 3000 ms -> "3", 1200 ms -> "1,2". One decimal only when it adds information.
function secondsLabel(ms) {
  const value = Math.max(0, Number(ms) || 0) / 1000;
  const rounded = value >= 10 ? Math.round(value) : Math.round(value * 10) / 10;
  return String(rounded).replace('.', ',');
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
  constructor(cfg, { token, asr, tts, transcript }, deps = {}) {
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
    // Media playback (music / arbitrary audio) shares the single AudioPlayer
    // with TTS: only one of them plays at a time. `media` is the live track,
    // `mediaLast` the summary of the last one for status and tool results.
    this.media = null;
    this.mediaLast = null;
    this.mediaTimer = null;
    this.mediaIdle = null;
    // Channel presence: join/leave notifications, debounced so a channel move
    // does not produce a leave+join pair. Wired to the SSE broadcast by HttpApi.
    this.onPresence = null;
    this.pendingPresence = null;
    // Injected in tests so no real yt-dlp/ffmpeg process is ever spawned.
    this.mediaTools = {
      normalizeMediaRequest,
      startMediaStream,
      awaitMediaStart,
      stopMediaStream,
      mediaConfig,
      createResource: createAudioResource,
      ...(deps.media || {}),
    };
    // Who is talking right now. Fed by the energy VAD, not by Discord's
    // speaking stop flag (unreliable under DAVE). /speak reads it so the agent
    // never cuts a human off mid-sentence.
    this.speaking = new SpeakingTracker({
      thresholdMs: cfg.humanSpeakingMs ?? 2000,
      ignore: (userId) => this.isBotUser(userId),
    });
    // Barge-in threshold: a human must produce this much REAL voiced speech
    // while the bot is playing before the audio is cut. Wall-clock time since
    // the utterance started is wrong: a tracker entry opened during a pause or
    // the silence hangover made a single "yep" look like 3 s of speech.
    const configuredBargeIn = Number(cfg.bargeInMs ?? 1000);
    this.bargeInMs = Number.isFinite(configuredBargeIn) ? Math.max(0, configuredBargeIn) : 1000;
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

  // Humans currently in the bot's voice channel. Bots are excluded: a music
  // bot is not a participant the agent should reason about.
  members() {
    if (!this.channel) return [];
    const list = [];
    for (const member of this.channel.members.values()) {
      if (member.user.bot) continue;
      this.rememberMember(member);
      list.push(this.people.get(member.id));
    }
    return list;
  }

  // Coalesce presence churn: moving between channels fires leave then join on
  // two guilds' states, and Discord can emit several updates in a row.
  queuePresence(user, action) {
    if (!this.pendingPresence) {
      this.pendingPresence = { users: new Map(), timer: null };
      this.pendingPresence.timer = setTimeout(() => this.flushPresence(), 1200);
      this.pendingPresence.timer.unref?.();
    }
    this.pendingPresence.users.set(user.id, { action, user });
  }

  flushPresence() {
    const pending = this.pendingPresence;
    this.pendingPresence = null;
    if (!pending || typeof this.onPresence !== 'function') return;
    const members = this.members();
    const ids = new Set(members.map((member) => member.id));
    // A user who left and came back inside the debounce window is not news.
    const changes = [...pending.users.values()].filter((change) =>
      change.action === 'join' ? ids.has(change.user.id) : !ids.has(change.user.id),
    );
    if (!changes.length) return;
    this.onPresence({
      id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      channel: this.channel?.name || null,
      changes,
      members,
    });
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

  // The bot itself and every other bot are never "a human talking": a music
  // bot would otherwise block voice_speak for as long as it plays.
  isBotUser(userId) {
    if (!userId) return true;
    if (userId === this.client?.user?.id) return true;
    const member =
      this.channel?.members?.get(userId) ||
      this.guild?.members?.cache?.get(userId) ||
      this.guild?.voiceStates?.cache?.get(userId)?.member;
    return Boolean(member?.user?.bot);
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
    // DAVE diagnostics: prove whether encrypted opus packets actually arrive at
    // the receiver at all, and whether they decode. Zero "opus first" means the
    // audio never reaches us (DAVE handshake / gateway), not a VAD problem.
    let firstPacket = false;
    stream.on('data', () => {
      if (firstPacket) return;
      firstPacket = true;
      log(`opus first ${this.nameOf(userId)}`);
    });
    let firstDecoded = false;
    decoder.on('data', () => {
      if (firstDecoded) return;
      firstDecoded = true;
      log(`opus decoded first ${this.nameOf(userId)}`);
    });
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
      // Voiced frames of the current utterance, reset when a playback starts.
      // Barge-in is measured on this, never on wall-clock duration.
      voicedFrames: 0,
      noiseFloor: 120,
      startedAt: 0,
      lastFrameAt: 0,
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
    log(`speak start ${this.nameOf(userId)}`);
    if (!this.pipelines.has(userId)) this.subscribe(userId);
    // Deliberately no cut here. Discord's speaking flag fires on the first
    // packet and is unreliable under DAVE; the floor is handed over by the
    // VAD once a human has produced cfg.bargeInMs of voiced speech since the
    // playback started (see maybeInterrupt), so a cough or a one-word "oui"
    // does not kill the bot's audio mid-sentence.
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
    pipeline.lastFrameAt = Date.now();
    const rms = frameRms(frame);
    const threshold = Math.max(MIN_RMS, pipeline.noiseFloor * 2.5);
    const voiced = rms > threshold;

    if (pipeline.active) {
      pipeline.frames.push(frame);
      pipeline.bytes += frame.length;
      pipeline.silenceRun = voiced ? 0 : pipeline.silenceRun + 1;
      if (voiced) {
        pipeline.speechRun += 1;
        // Count only voiced frames inside an open utterance: isolated clicks
        // never open one, so they cannot accumulate into a barge-in.
        pipeline.voicedFrames = (pipeline.voicedFrames || 0) + 1;
        // Cutting is checked on voiced frames only; the decision itself uses
        // the voiced counter, not wall-clock time (see maybeInterrupt).
        this.maybeInterrupt(pipeline);
      }
      this.maybePartial(pipeline);
      if (pipeline.silenceRun >= Math.max(3, Math.round(this.hangoverMs() / FRAME_MS))) {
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
    const name = this.nameOf(pipeline.userId);
    this.speaking.start(pipeline.userId, name, pipeline.startedAt);
    log(`vad speech ${name}`);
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

  // End-of-utterance wait. The 1.2 s default protects a long sentence from
  // being cut on a natural pause, but it is dead time on a command: once the
  // wake word has been heard in this utterance the speaker is addressing us, so
  // 600 ms is enough — and it is paid on every single call.
  hangoverMs() {
    const base = Number(this.cfg.silenceMs) || 1200;
    const wake = Number(this.cfg.silenceMsWake) || 0;
    if (wake > 0 && this.transcript?.pendingWake) return Math.min(wake, base);
    return base;
  }

  finalize(userId, reason) {
    const pipeline = this.pipelines.get(userId);
    if (!pipeline || !pipeline.active) return;
    pipeline.active = false;
    pipeline.generation += 1;
    pipeline.speechRun = 0;
    // Read the trailing silence before zeroing it: this used to be dead code
    // (silenceRun was cleared first), so every clip carried the full hangover
    // of silence into the ASR for nothing.
    const trailingSilence = pipeline.silenceRun;
    pipeline.silenceRun = 0;
    pipeline.startedAt = 0;
    this.speaking.stop(userId);

    if (trailingSilence > TAIL_FRAMES) {
      pipeline.frames = pipeline.frames.slice(
        0,
        pipeline.frames.length - (trailingSilence - TAIL_FRAMES),
      );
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
    log(`utterance ${name} ${Math.round(ms)}ms reason=${reason} hangover=${this.hangoverMs()}ms`);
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
    if (!this.tts.streamAvailable?.() || this.tts.isCloneVoice?.(resolved.voice)) return this.speakFile(clean, resolved);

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
    // The playback object outlives stopPlayback() so speak() can read the
    // interruption metric after waitForIdle resolves on the forced stop.
    const playback = {
      ffmpeg,
      ttsProc,
      dir: null,
      startedAt: Date.now(),
      interrupted: null,
    };
    this.playback = playback;
    this.openBargeWindow();
    this.player.play(resource);
    log(`playback start chars=${clean.length} voice=${synth.voice}`);
    // Generous cap: ~120 ms of speech per character plus startup margin.
    const timeout = Math.max(8000, Math.min(180_000, clean.length * 120 + 8000));
    const outcome = await waitForIdle(this.player, timeout);
    const interrupted = playback.interrupted;
    this.stopPlayback();
    log(`playback ${interrupted ? 'interrupted' : outcome} audio=${audioBytes}B chars=${clean.length}`);
    if (interrupted) {
      return this.interruptedResult(interrupted, { bytes: 0, voice: synth.voice, streamed: true });
    }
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
    const playback = {
      ffmpeg,
      ttsProc: null,
      dir: synth.dir,
      startedAt: Date.now(),
      interrupted: null,
    };
    this.playback = playback;
    this.openBargeWindow();
    this.player.play(resource);
    const outcome = await waitForIdle(this.player, (synth.duration || 30) * 1000 + 5000);
    const interrupted = playback.interrupted;
    this.stopPlayback();
    if (interrupted) {
      return this.interruptedResult(interrupted, { bytes: synth.size, voice: synth.voice, streamed: false });
    }
    return {
      ok: true,
      outcome,
      bytes: synth.size,
      duration: synth.duration,
      voice: synth.voice,
    };
  }

  stopPlayback(reason = 'stop-playback') {
    const entry = this.playback;
    if (!entry) return;
    // Media has bookkeeping of its own (timer, Idle listener, status) that must
    // be released before the processes are killed. TTS entries have no `kind`.
    if (entry.kind === 'media') this.releaseMedia(entry, reason);
    if (entry.ttsProc) {
      try {
        entry.ttsProc.kill('SIGKILL');
      } catch {
        // gone
      }
    }
    try {
      entry.ffmpeg.kill('SIGKILL');
    } catch {
      // gone
    }
    if (entry.dir) {
      try {
        fs.rmSync(entry.dir, { recursive: true, force: true });
      } catch {
        // gone
      }
    }
    this.playback = null;
    if (this.player && this.player.state.status !== AudioPlayerStatus.Idle) {
      this.player.stop(true);
    }
  }

  // How much of the current playback actually reached the channel. The player
  // tracks playbackDuration once a resource is playing; wall clock covers the
  // buffering window where that field does not exist yet.
  playedMs() {
    const state = this.player?.state;
    const measured = Number(state?.playbackDuration);
    if (Number.isFinite(measured) && measured > 0) return measured;
    const startedAt = this.playback?.startedAt;
    return startedAt ? Math.max(0, Date.now() - startedAt) : 0;
  }

  // Hand the floor to a human: cut the audio of the turn in progress and
  // remember how much of it was heard. Idempotent — a playback is interrupted
  // once; a second call (or a late VAD frame) returns null.
  interrupt(reason = 'human-speaking', speaker = null, at = Date.now()) {
    if (!this.playback) return null;
    if (this.playback.interrupted) return this.playback.interrupted;
    const heardMs = Math.max(0, Math.round(this.playedMs()));
    const rawHuman = Number(speaker?.durationMs);
    const speakerId = speaker?.userId ?? speaker?.id ?? null;
    const info = {
      reason,
      at,
      heardMs,
      humanSpokeMs: Number.isFinite(rawHuman) ? Math.max(0, Math.round(rawHuman)) : null,
      speaker: speaker
        ? { id: speakerId, name: speaker.name || (speakerId ? this.nameOf(speakerId) : 'Quelqu’un') }
        : null,
    };
    this.playback.interrupted = info;
    this.stopPlayback(reason);
    return info;
  }

  // Public stop for callers that only want the audio gone (no metric).
  stopCurrent() {
    return this.interrupt('stop-request');
  }

  // --- media playback (music, arbitrary audio) ----------------------------

  mediaStatus() {
    if (!this.media) {
      return this.mediaLast ? { playing: false, last: this.mediaLast } : null;
    }
    return {
      playing: true,
      title: this.media.title,
      source: this.media.source,
      kind: this.media.kind,
      durationSeconds: this.media.durationSeconds,
      positionSeconds: Math.round(this.playedMs() / 100) / 10,
      volume: this.media.volume,
      startedAt: this.media.startedAt,
    };
  }

  // Play a YouTube search/URL through yt-dlp or a local file through ffmpeg in
  // the channel the bot is already connected to. The single AudioPlayer means
  // this cuts the TTS (or the previous track) first. Returns as soon as the
  // audio is playing and the metadata is resolved, never when the track ends.
  async playMedia(options = {}) {
    if (!this.connection || !this.player) {
      throw new Error('not connected to a voice channel (voice_join first)');
    }
    const tools = this.mediaTools;
    const request = tools.normalizeMediaRequest(options, this.cfg.media || {});
    // One AudioPlayer, one floor: stop the turn in progress before playing.
    this.stopCurrent();
    this.stopMedia('replaced');

    const session = tools.startMediaStream(request);
    const entry = {
      kind: 'media',
      ffmpeg: session.ffmpeg,
      ttsProc: session.ytdlp || null,
      dir: session.tmpDir,
      startedAt: Date.now(),
      interrupted: null,
      session,
    };
    this.playback = entry;
    this.media = {
      entry,
      title: request.kind === 'file' ? path.basename(request.file) : null,
      source: request.display,
      kind: request.kind,
      volume: request.volume,
      durationSeconds: null,
      startedAt: entry.startedAt,
    };
    this.mediaIdle = () => this.onMediaIdle(entry);
    this.player.on(AudioPlayerStatus.Idle, this.mediaIdle);
    const resource = tools.createResource(session.ffmpeg.stdout, { inputType: StreamType.Raw });
    this.openBargeWindow();
    this.player.play(resource);
    this.armMediaTimer();
    log(`media start kind=${request.kind} volume=${request.volume} source=${request.display}`);

    let meta = { title: this.media.title, durationSeconds: null };
    try {
      meta = await tools.awaitMediaStart({
        session,
        request,
        config: tools.mediaConfig(this.cfg.media || {}),
      });
    } catch (err) {
      // Resolution failed before any usable audio: clean up and surface it
      // instead of leaving a dead media entry and a half-open pipeline.
      this.stopMedia('resolve-failed');
      throw err;
    }
    if (this.media?.entry === entry) {
      if (meta?.title) this.media.title = meta.title;
      if (meta?.durationSeconds) this.media.durationSeconds = meta.durationSeconds;
    }
    return {
      ok: true,
      channel: this.channel?.name || null,
      channelId: this.channel?.id || null,
      ...this.mediaStatus(),
    };
  }

  // Natural end: the player reached Idle by itself. Kill the (already finished
  // or stalled) processes, remove the temp dir and keep the summary.
  onMediaIdle(entry) {
    if (!this.media || this.media.entry !== entry) return;
    const info = this.releaseMedia(entry, 'ended');
    if (this.playback === entry) this.playback = null;
    this.mediaTools.stopMediaStream(entry.session);
    log(`media ended source=${info?.source || '?'} heard=${info?.heardMs ?? 0}ms`);
  }

  // Drop the live-media bookkeeping. Idempotent: the barge-in path, /stop and
  // the Idle listener can all reach it for the same entry.
  releaseMedia(entry, reason = 'stopped', extra = {}) {
    if (!this.media || (entry && this.media.entry !== entry)) {
      this.clearMediaTimer();
      return null;
    }
    const info = {
      title: this.media.title,
      source: this.media.source,
      kind: this.media.kind,
      durationSeconds: this.media.durationSeconds,
      volume: this.media.volume,
      startedAt: this.media.startedAt,
      heardMs: Math.max(0, Math.round(this.playedMs())),
      reason,
      endedAt: Date.now(),
      ...extra,
    };
    this.mediaLast = info;
    this.media = null;
    this.clearMediaTimer();
    if (this.mediaIdle && this.player) {
      this.player.off(AudioPlayerStatus.Idle, this.mediaIdle);
    }
    this.mediaIdle = null;
    return info;
  }

  // Stop the music. Returns stopped:false the second time (idempotent) and
  // never touches the voice connection.
  stopMedia(reason = 'stop-request') {
    const entry = this.playback?.kind === 'media' ? this.playback : this.media?.entry || null;
    if (!entry) {
      this.clearMediaTimer();
      return { ok: true, stopped: false, media: this.mediaLast, reason };
    }
    const interrupted = this.interrupt(reason);
    const media = this.mediaLast;
    log(`media stop reason=${reason} heard=${interrupted?.heardMs ?? 0}ms`);
    return { ok: true, stopped: Boolean(interrupted), media, reason };
  }

  // Stop a TTS playback without touching media. Used by POST /stop {tts:true}
  // so the agent can cut its own sentence without killing the music.
  stopTts(reason = 'stop-request') {
    const entry = this.playback;
    if (!entry || entry.kind === 'media') return { ok: true, stopped: false, reason };
    const interrupted = this.interrupt(reason);
    return {
      ok: true,
      stopped: Boolean(interrupted),
      heardMs: interrupted?.heardMs ?? 0,
      reason,
    };
  }

  armMediaTimer() {
    this.clearMediaTimer();
    const { maxDurationSeconds } = this.mediaTools.mediaConfig(this.cfg.media || {});
    if (!maxDurationSeconds) return;
    this.mediaTimer = setTimeout(() => {
      const info = this.stopMedia('max-duration');
      if (info.stopped) log(`media stopped at the ${maxDurationSeconds}s cap`);
    }, maxDurationSeconds * 1000);
    this.mediaTimer.unref?.();
  }

  clearMediaTimer() {
    if (!this.mediaTimer) return;
    clearTimeout(this.mediaTimer);
    this.mediaTimer = null;
  }

  // Reset every pipeline's voiced-frame counter when a playback starts, so
  // barge-in only measures speech that actually arrives while the bot talks.
  // Without this, a tracker entry opened during a pause made one "yep" look
  // like seconds of speech (wall clock from utterance onset) and cut the bot.
  openBargeWindow() {
    for (const pipeline of this.pipelines.values()) pipeline.voicedFrames = 0;
  }

  // Barge-in rule: while the bot is playing, a human takes the floor only
  // after cfg.bargeInMs of REAL voiced speech since the playback started.
  // Called from onFrame on voiced frames inside an active utterance, so the
  // cut lands on the threshold crossing. A cough or a 200 ms "yep" never
  // reaches it, and an old tracker entry cannot fake the duration anymore.
  maybeInterrupt(pipeline, at = Date.now()) {
    if (!this.playback || this.playback.interrupted) return null;
    if (this.cfg.bargeIn === false) return null;
    if (!pipeline || this.isBotUser(pipeline.userId)) return null;
    const durationMs = Math.max(0, pipeline.voicedFrames || 0) * FRAME_MS;
    if (durationMs < this.bargeInMs) return null;
    const info = this.interrupt(
      'human-speaking',
      { userId: pipeline.userId, name: this.nameOf(pipeline.userId), durationMs },
      at,
    );
    if (info) {
      log(`interrupted by ${info.speaker?.name || pipeline.userId} after ${info.heardMs}ms (human voiced ${durationMs}ms)`);
    }
    return info;
  }

  // What voice_speak returns when its audio was cut by a human: ok:false so the
  // agent treats it as a recoverable failure, with both durations in the text.
  interruptedResult(interrupted, extra = {}) {
    const name = interrupted.speaker?.name || 'Quelqu’un';
    const heard = secondsLabel(interrupted.heardMs);
    const spoke = secondsLabel(interrupted.humanSpokeMs ?? 0);
    return {
      ...extra,
      ok: false,
      blocked: 'human-interrupted',
      outcome: 'interrupted',
      reason: interrupted.reason,
      speaker: interrupted.speaker,
      heardMs: interrupted.heardMs,
      humanSpokeMs: interrupted.humanSpokeMs,
      duration: Math.round(interrupted.heardMs) / 1000,
      message: `${name} parle depuis ${spoke} s — ton audio a été coupé après ${heard} s. Attends la fin puis réessaie.`,
    };
  }

  onVoiceState(oldState, newState) {
    if (!this.channel || newState.guild.id !== this.guild?.id) return;
    const userId = newState.id;
    const joined = newState.channelId === this.channel.id && oldState.channelId !== this.channel.id;
    const left = oldState.channelId === this.channel.id && newState.channelId !== this.channel.id;
    if (newState.channelId === this.channel.id) {
      if (newState.member) this.rememberMember(newState.member);
      if (!newState.member?.user.bot) this.subscribe(userId);
    } else if (oldState.channelId === this.channel.id) {
      this.dropPipeline(userId);
    }
    if (!joined && !left) return;
    const member = newState.member || oldState.member || this.channel.members.get(userId);
    if (!member?.user || member.user.bot) return;
    if (userId === this.client?.user?.id) return;
    this.rememberMember(member);
    this.queuePresence(this.people.get(userId) || { id: userId, displayName: this.nameOf(userId) }, joined ? 'join' : 'leave');
  }

  dropPipeline(userId) {
    this.speaking.stop(userId);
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
    this.stopPlayback('leave');
    this.clearMediaTimer();
    this.media = null;
    this.mediaLast = null;
    this.speaking.clear();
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

  // The human currently talking for >= cfg.humanSpeakingMs, or null. The name
  // is resolved again here because a guild member fetch can land after onset.
  // A stream that stopped delivering frames (user's client died mid-utterance)
  // never reaches finalize, so prune it instead of blocking voice_speak forever.
  humanSpeaking() {
    const now = Date.now();
    for (const speaker of this.speaking.current()) {
      const pipeline = this.pipelines.get(speaker.userId);
      const lastFrameAt = pipeline?.lastFrameAt || 0;
      if (!pipeline?.active || now - lastFrameAt > Math.max(STALE_STREAM_MS, this.hangoverMs())) {
        this.speaking.stop(speaker.userId);
      }
    }
    const active = this.speaking.active();
    if (!active) return null;
    return { ...active, name: this.nameOf(active.userId) };
  }

  // The longest tracked speaker right now, even below humanSpeakingMs. Any
  // entry in the tracker means the channel is not quiet yet: the utterance
  // is still open or in its silence hangover. /speak waits on this, so the
  // bot never starts inside the hangover of a real utterance — that hangover
  // is what let a tiny "yep" cut the bot instantly.
  currentSpeaker() {
    this.humanSpeaking(); // prune pipelines that died mid-utterance
    const current = this.speaking.current();
    if (!current.length) return null;
    const longest = current.slice().sort((a, b) => b.durationMs - a.durationMs)[0];
    return { ...longest, name: this.nameOf(longest.userId) };
  }

  // Turn-taking wait used by POST /speak when a human holds the floor. Holds
  // the call until nobody is in the VAD tracker for `gapMs` — a real hole
  // between utterances, not the short hangover inside one — then resolves
  // cleared so the caller speaks in that gap. At `maxMs` it resolves with the
  // speaker still in possession, and the route returns blocked:"human-speaking".
  // Polls instead of listening to finalize events so a stale stream (client
  // died mid-utterance) is pruned by humanSpeaking() on every tick. Nothing is
  // played and no playback is touched while waiting.
  waitForGap({ maxMs, gapMs, signal, pollMs = 100 } = {}) {
    const startedAt = Date.now();
    const waitMax = Math.max(0, Number(maxMs ?? this.cfg.speakWaitMs ?? 15000) || 0);
    const gapMin = Math.max(0, Number(gapMs ?? this.cfg.speakGapMs ?? 300) || 0);
    const longestCurrent = () =>
      this.speaking
        .current()
        .slice()
        .sort((a, b) => b.durationMs - a.durationMs)[0] || null;
    const snapshot = () => this.humanSpeaking() || longestCurrent() || null;
    if (!waitMax) {
      return Promise.resolve({ cleared: false, waitedMs: 0, speaker: snapshot() });
    }
    return new Promise((resolve) => {
      let timer = null;
      let quietSince = null;
      let speaker = snapshot();
      const finish = (cleared) => {
        if (timer) clearTimeout(timer);
        timer = null;
        signal?.removeEventListener?.('abort', onAbort);
        resolve({ cleared, waitedMs: Date.now() - startedAt, speaker });
      };
      const onAbort = () => finish(false);
      signal?.addEventListener?.('abort', onAbort, { once: true });
      const tick = () => {
        if (signal?.aborted) return onAbort();
        const now = Date.now();
        // Prune first: a pipeline with no frame for STALE_STREAM_MS is dead,
        // not speaking, and must not hold voice_speak hostage.
        const active = this.humanSpeaking();
        const current = this.speaking.current();
        if (active || current.length) {
          quietSince = null;
          speaker =
            active ||
            current.slice().sort((a, b) => b.durationMs - a.durationMs)[0] ||
            speaker;
        } else {
          if (quietSince === null) quietSince = now;
          if (now - quietSince >= gapMin) return finish(true);
        }
        if (now - startedAt >= waitMax) {
          // The deadline landed on silence: there is a hole now, speak.
          return finish(current.length === 0);
        }
        timer = setTimeout(tick, Math.min(pollMs, Math.max(10, waitMax - (now - startedAt))));
      };
      tick();
    });
  }

  status() {
    return {
      connected: Boolean(this.connection),
      channelId: this.channel?.id || null,
      channelName: this.channel?.name || null,
      guildId: this.guild?.id || null,
      guildName: this.guild?.name || null,
      speaking: this.player?.state.status === AudioPlayerStatus.Playing,
      humanSpeaking: this.humanSpeaking(),
      listen: this.listenEnabled,
      pipelines: this.pipelines.size,
      startedAt: this.startedAt,
      media: this.mediaStatus(),
      members: this.members(),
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
