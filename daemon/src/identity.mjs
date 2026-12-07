// Per-server bot identity (nickname + avatar) for the selected OpenCode agent.
//
// Discord exposes "Modify Current Member" (PATCH /guilds/{id}/members/@me)
// which lets an application set its own nickname, avatar, banner and bio in
// one guild. discord.js >= 14.28 wraps it as guild.members.editMe(). The
// avatar set there is scoped to that guild, so switching agents never changes
// the bot's global application icon.
//
// Agent photos live in <repo>/data/avatars/<agent>.{png,jpg,jpeg,gif}. When
// no photo exists, a deterministic initials avatar is generated in memory:
//   gilfoyle      -> GIL
//   refund-ops    -> RO
//   job-hunter-ch -> JHC

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { log, error } from './log.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const PACKAGE_ROOT = path.resolve(HERE, '..', '..');
export const AVATAR_DIR = path.join(PACKAGE_ROOT, 'data', 'avatars');

const IMAGE_EXTENSIONS = ['.png', '.jpg', '.jpeg', '.gif'];
const AVATAR_SIZE = 128;

// Generated avatars are cheap but not free; a voice session can switch agents
// a few times and every /start calls applyIdentity again.
const generatedCache = new Map(); // agent -> Buffer
// guildId -> { sourceHash, apiHash } for the avatar (nickname is checked live)
const appliedAvatars = new Map();

const FONT = {
  A: ['01110', '10001', '10001', '11111', '10001', '10001', '10001'],
  B: ['11110', '10001', '10001', '11110', '10001', '10001', '11110'],
  C: ['01110', '10001', '10000', '10000', '10000', '10001', '01110'],
  D: ['11110', '10001', '10001', '10001', '10001', '10001', '11110'],
  E: ['11111', '10000', '10000', '11110', '10000', '10000', '11111'],
  F: ['11111', '10000', '10000', '11110', '10000', '10000', '10000'],
  G: ['01110', '10001', '10000', '10111', '10001', '10001', '01111'],
  H: ['10001', '10001', '10001', '11111', '10001', '10001', '10001'],
  I: ['11111', '00100', '00100', '00100', '00100', '00100', '11111'],
  J: ['00111', '00010', '00010', '00010', '00010', '10010', '01100'],
  K: ['10001', '10010', '10100', '11000', '10100', '10010', '10001'],
  L: ['10000', '10000', '10000', '10000', '10000', '10000', '11111'],
  M: ['10001', '11011', '10101', '10101', '10001', '10001', '10001'],
  N: ['10001', '11001', '10101', '10011', '10001', '10001', '10001'],
  O: ['01110', '10001', '10001', '10001', '10001', '10001', '01110'],
  P: ['11110', '10001', '10001', '11110', '10000', '10000', '10000'],
  Q: ['01110', '10001', '10001', '10001', '10101', '10010', '01101'],
  R: ['11110', '10001', '10001', '11110', '10100', '10010', '10001'],
  S: ['01111', '10000', '10000', '01110', '00001', '00001', '11110'],
  T: ['11111', '00100', '00100', '00100', '00100', '00100', '00100'],
  U: ['10001', '10001', '10001', '10001', '10001', '10001', '01110'],
  V: ['10001', '10001', '10001', '10001', '10001', '01010', '00100'],
  W: ['10001', '10001', '10001', '10101', '10101', '11011', '10001'],
  X: ['10001', '10001', '01010', '00100', '01010', '10001', '10001'],
  Y: ['10001', '10001', '01010', '00100', '00100', '00100', '00100'],
  Z: ['11111', '00001', '00010', '00100', '01000', '10000', '11111'],
  0: ['01110', '10001', '10011', '10101', '11001', '10001', '01110'],
  1: ['00100', '01100', '00100', '00100', '00100', '00100', '01110'],
  2: ['01110', '10001', '00001', '00010', '00100', '01000', '11111'],
  3: ['11110', '00001', '00001', '01110', '00001', '00001', '11110'],
  4: ['00010', '00110', '01010', '10010', '11111', '00010', '00010'],
  5: ['11111', '10000', '11110', '00001', '00001', '10001', '01110'],
  6: ['00110', '01000', '10000', '11110', '10001', '10001', '01110'],
  7: ['11111', '00001', '00010', '00100', '01000', '01000', '01000'],
  8: ['01110', '10001', '10001', '01110', '10001', '10001', '01110'],
  9: ['01110', '10001', '10001', '01111', '00001', '00010', '01100'],
  '?': ['01110', '10001', '00001', '00010', '00100', '00000', '00100'],
};

export function initialsFor(agent) {
  const clean = String(agent || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase();
  const words = clean.split(/[^A-Z0-9]+/).filter(Boolean);
  if (!words.length) return '?';
  if (words.length > 1) return words.slice(0, 3).map((word) => word[0]).join('');
  return words[0].slice(0, 3);
}

// Default nickname: a readable form of the agent slug.
//   gilfoyle        -> Gilfoyle
//   refund-ops      -> Refund Ops
//   job-hunter-ch-lu -> Job Hunter Ch Lu
export function defaultNickFor(agent) {
  const words = String(agent || '').split(/[^A-Za-z0-9]+/).filter(Boolean);
  if (!words.length) return String(agent || '').slice(0, 32);
  if (words.length === 1) return words[0][0].toUpperCase() + words[0].slice(1);
  return words.map((word) => word[0].toUpperCase() + word.slice(1).toLowerCase()).join(' ');
}

export function colorFor(agent) {
  const hash = crypto.createHash('sha256').update(String(agent || '')).digest();
  const hue = hash.readUInt16BE(0) % 360;
  return hslToRgb(hue, 0.62, 0.46);
}

function hslToRgb(h, s, l) {
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = l - c / 2;
  let rgb;
  if (h < 60) rgb = [c, x, 0];
  else if (h < 120) rgb = [x, c, 0];
  else if (h < 180) rgb = [0, c, x];
  else if (h < 240) rgb = [0, x, c];
  else if (h < 300) rgb = [x, 0, c];
  else rgb = [c, 0, x];
  return rgb.map((value) => Math.round((value + m) * 255));
}

let crcTable = null;

function crc32(buf) {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n += 1) {
      let c = n;
      for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([length, typeBuf, data, crc]);
}

function encodePng(width, height, rgba) {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // truecolour with alpha
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * (stride + 1)] = 0; // filter: none
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

export function renderAvatarPng(agent, size = AVATAR_SIZE) {
  const cacheKey = `${agent}:${size}`;
  const cached = generatedCache.get(cacheKey);
  if (cached) return cached;

  const initials = initialsFor(agent);
  const [r, g, b] = colorFor(agent);
  const pixels = Buffer.alloc(size * size * 4);
  for (let i = 0; i < size * size; i += 1) {
    pixels[i * 4] = r;
    pixels[i * 4 + 1] = g;
    pixels[i * 4 + 2] = b;
    pixels[i * 4 + 3] = 255;
  }

  const glyphs = [...initials].map((letter) => FONT[letter] || FONT['?']);
  const unitWidth = glyphs.length * 5 + (glyphs.length - 1);
  const scale = Math.max(
    1,
    Math.min(Math.floor((size * 0.92) / unitWidth), Math.floor((size * 0.74) / 7)),
  );
  const textWidth = unitWidth * scale;
  const textHeight = 7 * scale;
  const originX = Math.floor((size - textWidth) / 2);
  const originY = Math.floor((size - textHeight) / 2);

  glyphs.forEach((glyph, glyphIndex) => {
    const glyphX = originX + glyphIndex * 6 * scale;
    glyph.forEach((row, rowIndex) => {
      for (let column = 0; column < 5; column += 1) {
        if (row[column] !== '1') continue;
        const startX = glyphX + column * scale;
        const startY = originY + rowIndex * scale;
        for (let py = 0; py < scale; py += 1) {
          const y = startY + py;
          if (y < 0 || y >= size) continue;
          for (let px = 0; px < scale; px += 1) {
            const x = startX + px;
            if (x < 0 || x >= size) continue;
            const offset = (y * size + x) * 4;
            pixels[offset] = 255;
            pixels[offset + 1] = 255;
            pixels[offset + 2] = 255;
            pixels[offset + 3] = 255;
          }
        }
      }
    });
  });

  const png = encodePng(size, size, pixels);
  generatedCache.set(cacheKey, png);
  return png;
}

export function avatarPathFor(cfg, agent) {
  const safe = path.basename(String(agent || ''));
  if (!safe) return null;
  const explicit = cfg?.identities?.[agent]?.avatar;
  if (explicit && fs.existsSync(explicit)) return explicit;
  const dir = cfg?.avatarDir ? String(cfg.avatarDir) : AVATAR_DIR;
  for (const extension of IMAGE_EXTENSIONS) {
    const candidate = path.join(dir, `${safe}${extension}`);
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function isImage(buffer) {
  if (!buffer || buffer.length < 12) return false;
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return true;
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return true;
  return buffer.subarray(0, 3).toString('ascii') === 'GIF';
}

export function identityFor(cfg, agent) {
  const name = String(agent || '').trim();
  if (!name) return null;
  const entry = cfg?.identities?.[name] || {};
  const nick = String(entry.nick ?? defaultNickFor(name))
    .replace(/[`@#:]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 32) || name.slice(0, 32);
  const avatarPath = avatarPathFor(cfg, name);
  let avatar = null;
  let avatarKind = 'generated';
  if (avatarPath) {
    try {
      const bytes = fs.readFileSync(avatarPath);
      if (isImage(bytes)) {
        avatar = bytes;
        avatarKind = 'photo';
      }
    } catch {
      // unreadable photo -> generated fallback below
    }
  }
  if (!avatar) avatar = renderAvatarPng(name);
  return {
    agent: name,
    nick,
    avatar,
    avatarKind,
    source: avatarKind === 'photo' ? avatarPath : 'generated',
    sourceHash: crypto.createHash('sha256').update(avatar).digest('hex'),
  };
}

export async function applyIdentityToGuild(guild, cfg, agent) {
  const identity = identityFor(cfg, agent);
  if (!identity) return { ok: true, skipped: 'no-agent' };
  if (!guild?.members) return { ok: false, error: 'guild has no member manager' };

  const result = {
    ok: true,
    agent: identity.agent,
    nick: identity.nick,
    avatar: identity.avatarKind,
  };

  let me = guild.members.me || null;
  if (!me && guild.members.fetchMe) me = await guild.members.fetchMe().catch(() => null);

  // The avatar is patched only when the source bytes changed or the live
  // guild avatar no longer matches the one this process applied. This keeps
  // repeated /start calls from burning Discord's avatar rate limit.
  const previous = appliedAvatars.get(guild.id) || {};
  const liveAvatar = me?.avatar ?? null;
  const needsAvatar =
    previous.sourceHash !== identity.sourceHash ||
    !previous.apiHash ||
    liveAvatar !== previous.apiHash;

  if (needsAvatar) {
    try {
      if (typeof guild.members.editMe !== 'function') throw new Error('guild.members.editMe is unavailable (discord.js < 14.28)');
      const member = await guild.members.editMe({ avatar: identity.avatar });
      let apiHash = member?.avatar ?? null;
      if (!apiHash && guild.members.fetchMe) {
        const fresh = await guild.members.fetchMe().catch(() => null);
        apiHash = fresh?.avatar ?? null;
      }
      appliedAvatars.set(guild.id, {
        sourceHash: identity.sourceHash,
        apiHash,
      });
      result.avatarApplied = true;
    } catch (err) {
      result.avatarError = err.message;
      error(`identity avatar ${identity.agent} in ${guild.id}: ${err.message}`);
    }
  } else {
    result.avatarSkipped = true;
  }

  // Nickname is a separate PATCH: a missing CHANGE_NICKNAME permission must
  // not prevent the avatar from being applied.
  if (me?.nick !== identity.nick) {
    try {
      if (typeof guild.members.editMe === 'function') await guild.members.editMe({ nick: identity.nick });
      else await me?.setNickname?.(identity.nick);
      result.nickApplied = true;
    } catch (err) {
      result.nickError = err.message;
      error(`identity nickname ${identity.agent} in ${guild.id}: ${err.message}`);
    }
  } else {
    result.nickSkipped = true;
  }

  if (result.avatarApplied || result.nickApplied) {
    log(
      `identity ${identity.agent} -> ${guild.name || guild.id}:`,
      result.nickApplied ? 'nick' : 'nick-cached',
      result.avatarApplied ? `avatar(${result.avatar})` : 'avatar-cached',
    );
  }
  return result;
}
