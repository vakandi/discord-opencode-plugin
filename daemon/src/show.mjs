import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { log, error } from './log.mjs';

const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.avif', '.bmp']);
const VIDEO_EXT = new Set(['.mp4', '.mov', '.m4v', '.webm', '.mkv']);
const IMAGE_MIME = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif']);

export function clampDuration(value, def = 20, max = 600) {
  const n = Number(value);
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(5, Math.round(n)));
}

export function mediaKind(name) {
  const ext = path.extname(String(name || '')).toLowerCase();
  if (IMAGE_EXT.has(ext)) return 'image';
  if (VIDEO_EXT.has(ext)) return 'video';
  return null;
}

function roots() {
  return [os.homedir(), os.tmpdir(), '/private/var/folders', '/tmp', '/private/tmp'];
}

// A show target must be a real file under the home directory or a temp dir.
// Realpath is checked too, so a symlink planted in the workspace cannot read
// /etc, a keychain or another user's home.
export function assertSafePath(filePath, { home = os.homedir(), tmp = os.tmpdir() } = {}) {
  if (!filePath || typeof filePath !== 'string') throw new Error('path required');
  if (filePath.includes('\0')) throw new Error('invalid path');
  const allowed = [home, tmp, ...roots()].map((root) => {
    try {
      return fs.realpathSync(root);
    } catch {
      return root;
    }
  });
  const real = fs.realpathSync(path.resolve(filePath));
  const inside = allowed.some((root) => real === root || real.startsWith(root + path.sep));
  if (!inside) throw new Error(`path outside allowed roots (home, tmp): ${real}`);
  const stat = fs.statSync(real);
  if (!stat.isFile()) throw new Error(`not a file: ${real}`);
  return { path: real, size: stat.size };
}

export class Show {
  constructor(cfg, voice) {
    this.cfg = cfg;
    this.voice = voice;
    this.timers = new Map();
  }

  status() {
    return { pending: this.timers.size };
  }

  async client() {
    if (!this.voice.client?.isReady?.()) await this.voice.login();
    const client = this.voice.client;
    // Belt and braces: on a cold start some guilds can still be filling their
    // channel cache right after READY.
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const guilds = this.voice.orderedGuilds();
      if (guilds.length && guilds.every((guild) => guild.channels?.cache?.size)) return client;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    return client;
  }

  async findTextChannel(spec) {
    const client = await this.client();
    const guilds = this.voice.orderedGuilds();
    const wanted = String(spec || this.cfg.show?.channel || '').trim();
    const usable = (channel) => Boolean(channel) && channel.isTextBased?.() && channel.isSendable?.();

    if (wanted) {
      for (const guild of guilds) {
        const byId = guild.channels.cache.get(wanted);
        if (usable(byId)) return byId;
        const byName = guild.channels.cache.find(
          (channel) => usable(channel) && channel.name?.toLowerCase() === wanted.toLowerCase(),
        );
        if (byName) return byName;
      }
      throw new Error(`text channel not found or not writable: ${wanted}`);
    }

    // No configured channel: post in the voice channel's own text chat — the
    // chat where Elia is — then a sibling text channel, then the system one.
    const voiceChannel = this.voice.channel;
    if (usable(voiceChannel)) return voiceChannel;
    if (voiceChannel?.parent) {
      const sibling = guilds
        .flatMap((guild) => [...guild.channels.cache.values()])
        .filter((channel) => usable(channel) && channel.parentId === voiceChannel.parentId)
        .sort((a, b) => (a.rawPosition || 0) - (b.rawPosition || 0))[0];
      if (sibling) return sibling;
    }
    for (const guild of guilds) {
      // A predictable default: the guild's system channel (usually #general)
      // beats "whichever writable channel sorts first".
      if (usable(guild.systemChannel)) return guild.systemChannel;
      const any = [...guild.channels.cache.values()]
        .filter(usable)
        .sort((a, b) => (a.rawPosition || 0) - (b.rawPosition || 0))[0];
      if (any) return any;
    }
    throw new Error('no writable text channel found; set show.channel in the config');
  }

  async acquire({ path: filePath, url } = {}) {
    const maxBytes = this.cfg.show?.maxBytes || 8_000_000;
    if (filePath) {
      const safe = assertSafePath(filePath);
      const kind = mediaKind(safe.path);
      if (!kind) throw new Error(`unsupported media type: ${path.extname(safe.path) || 'no extension'}`);
      if (safe.size > maxBytes) {
        throw new Error(`file too large: ${safe.size} bytes (limit ${maxBytes}); compress it first`);
      }
      return { buffer: fs.readFileSync(safe.path), name: path.basename(safe.path), kind, size: safe.size };
    }
    if (url) {
      let parsed;
      try {
        parsed = new URL(url);
      } catch {
        throw new Error(`invalid url: ${url}`);
      }
      if (parsed.protocol !== 'https:') throw new Error('url must be https');
      const res = await fetch(parsed, { redirect: 'follow', signal: AbortSignal.timeout(30_000) });
      if (!res.ok) throw new Error(`download failed: HTTP ${res.status}`);
      const declared = Number(res.headers.get('content-length') || 0);
      if (declared > maxBytes) throw new Error(`file too large: ${declared} bytes (limit ${maxBytes})`);
      const buffer = Buffer.from(await res.arrayBuffer());
      if (buffer.length > maxBytes) throw new Error(`file too large: ${buffer.length} bytes (limit ${maxBytes})`);
      const name = decodeURIComponent(parsed.pathname.split('/').pop() || 'media');
      const type = (res.headers.get('content-type') || '').split(';')[0];
      const kind = mediaKind(name) || (type.startsWith('image/') && IMAGE_MIME.has(type) ? 'image' : null);
      if (!kind) throw new Error(`unsupported media type: ${name || type || 'unknown'}`);
      return { buffer, name, kind, size: buffer.length };
    }
    throw new Error('path or url required');
  }

  async run({ path: filePath, url, caption = '', durationSeconds, channel, dryRun = false } = {}) {
    const voice = this.voice.status();
    if (this.cfg.show?.requireVoice !== false && !voice.connected) {
      throw new Error('not in a voice channel: run /voice-start or voice_join first');
    }

    const target = await this.findTextChannel(channel);
    const client = await this.client();
    const permissions = target.permissionsFor?.(client.user);
    if (permissions) {
      const missing = [];
      if (!permissions.has('ViewChannel')) missing.push('View Channel');
      if (!permissions.has('SendMessages')) missing.push('Send Messages');
      if (!permissions.has('AttachFiles')) missing.push('Attach Files');
      if (missing.length) throw new Error(`missing permission(s) in #${target.name}: ${missing.join(', ')}`);
    }

    const media = await this.acquire({ path: filePath, url });
    const seconds = clampDuration(durationSeconds, this.cfg.show?.defaultSeconds || 20, this.cfg.show?.maxSeconds || 600);

    if (dryRun) {
      return {
        ok: true,
        dryRun: true,
        kind: media.kind,
        size: media.size,
        channelId: target.id,
        channelName: target.name,
        guildName: target.guild?.name || null,
        durationSeconds: seconds,
        voice: voice.connected,
      };
    }

    const message = await target.send({
      content: String(caption || '').slice(0, 1800) || undefined,
      files: [{ attachment: media.buffer, name: media.name }],
    });

    const expiresAt = new Date(Date.now() + seconds * 1000).toISOString();
    const timer = setTimeout(() => {
      this.timers.delete(message.id);
      target.messages
        .delete(message.id)
        .then(() => log(`show: deleted ${message.id} in #${target.name} after ${seconds}s`))
        .catch((err) => error(`show: delete failed for ${message.id}: ${err.message}`));
    }, seconds * 1000);
    this.timers.set(message.id, timer);

    log(`show: ${media.kind} ${media.name} (${media.size} bytes) -> #${target.name} for ${seconds}s`);
    return {
      ok: true,
      dryRun: false,
      kind: media.kind,
      size: media.size,
      channelId: target.id,
      channelName: target.name,
      guildName: target.guild?.name || null,
      messageId: message.id,
      durationSeconds: seconds,
      expiresAt,
      voice: voice.connected,
    };
  }
}
