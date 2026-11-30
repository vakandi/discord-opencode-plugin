import test from 'node:test';
import assert from 'node:assert/strict';
import { PermissionFlagsBits } from 'discord.js';
import { Voice } from '../daemon/src/voice.mjs';

function channel(id, name) {
  return { id, name, isVoiceBased: () => true };
}

function makeVoice({ ownerId = 'owner', channel: configured = null, ownerChannel = null, configChannel = null, extra = [] } = {}) {
  const channels = new Map();
  const add = (item) => {
    if (!item) return;
    channels.set(item.id, item);
    channels.set(item.name, item);
  };
  add(ownerChannel);
  add(configChannel);
  for (const item of extra) add(item);

  const voice = Object.create(Voice.prototype);
  voice.cfg = { ownerId, channel: configured };
  voice.guild = {
    voiceStates: {
      cache: new Map(ownerChannel ? [[ownerId, { channelId: ownerChannel.id }]] : []),
    },
    channels: {
      cache: {
        get: (id) => channels.get(id) || null,
        find: (fn) => [...new Set(channels.values())].find(fn) || null,
      },
      fetch: async (id) => channels.get(id) || null,
    },
  };
  return voice;
}

test('no channel follows the owner into their current room', async () => {
  const ownerRoom = channel('owner-ch', 'Owner Room');
  const configRoom = channel('config-ch', 'Config Room');
  const voice = makeVoice({
    ownerId: 'owner',
    channel: 'config-ch',
    ownerChannel: ownerRoom,
    configChannel: configRoom,
  });
  const resolved = await voice.resolveChannel();
  assert.equal(resolved.id, 'owner-ch');
});

test('no channel falls back to the configured room when the owner is absent', async () => {
  const configRoom = channel('config-ch', 'Config Room');
  const voice = makeVoice({ ownerId: 'owner', channel: 'config-ch', configChannel: configRoom });
  const resolved = await voice.resolveChannel();
  assert.equal(resolved.id, 'config-ch');
});

test('an explicit channel still wins over the owner', async () => {
  const ownerRoom = channel('owner-ch', 'Owner Room');
  const explicitRoom = channel('explicit-ch', 'Explicit Room');
  const voice = makeVoice({
    ownerId: 'owner',
    ownerChannel: ownerRoom,
    extra: [explicitRoom],
  });
  const resolved = await voice.resolveChannel('explicit-ch');
  assert.equal(resolved.id, 'explicit-ch');
});

function guild(id, name, { ownerId = 'owner', ownerChannel = null, channels = [] } = {}) {
  const cache = new Map();
  for (const item of channels) {
    cache.set(item.id, item);
    cache.set(item.name, item);
  }
  const voiceStates = new Map();
  if (ownerChannel) voiceStates.set(ownerId, { channelId: ownerChannel.id });
  return {
    id,
    name,
    voiceStates: { cache: voiceStates },
    channels: {
      cache: {
        get: (key) => cache.get(key) || null,
        find: (fn) => [...new Set(cache.values())].find(fn) || null,
        values: () => [...new Set(cache.values())].values(),
      },
      fetch: async (key) => (key ? cache.get(key) || null : undefined),
    },
    members: { me: null, fetch: async () => null },
  };
}

function makeMultiGuildVoice({
  guilds,
  configuredGuildId = null,
  ownerId = 'owner',
  channel: configured = null,
} = {}) {
  const cache = new Map(guilds.map((item) => [item.id, item]));
  const voice = Object.create(Voice.prototype);
  voice.cfg = { ownerId, guildId: configuredGuildId, channel: configured };
  voice.client = {
    isReady: () => true,
    user: { id: 'bot' },
    guilds: {
      cache: {
        get: (id) => cache.get(id) || null,
        values: () => cache.values(),
        size: cache.size,
        first: () => guilds[0] || null,
      },
    },
  };
  voice.guild = (configuredGuildId && cache.get(configuredGuildId)) || guilds[0] || null;
  return voice;
}

test('no channel follows the owner into another mutual guild', async () => {
  const ownerRoom = channel('owner-ch', 'Owner Room');
  const configRoom = channel('config-ch', 'Config Room');
  const guildA = guild('guild-a', 'Guild A', { channels: [configRoom] });
  const guildB = guild('guild-b', 'Guild B', { ownerChannel: ownerRoom, channels: [ownerRoom] });
  const voice = makeMultiGuildVoice({
    guilds: [guildA, guildB],
    configuredGuildId: 'guild-a',
    channel: 'config-ch',
  });
  const resolved = await voice.resolveTarget();
  assert.equal(resolved.guild.id, 'guild-b');
  assert.equal(resolved.channel.id, 'owner-ch');
});

test('an explicit channel resolves in another mutual guild', async () => {
  const explicitRoom = channel('explicit-ch', 'Explicit Room');
  const guildA = guild('guild-a', 'Guild A');
  const guildB = guild('guild-b', 'Guild B', { channels: [explicitRoom] });
  const voice = makeMultiGuildVoice({ guilds: [guildA, guildB], configuredGuildId: 'guild-a' });
  const resolved = await voice.resolveTarget('explicit-ch');
  assert.equal(resolved.guild.id, 'guild-b');
  assert.equal(resolved.channel.id, 'explicit-ch');
});

test('no owner and no fallback returns an error naming every guild', async () => {
  const guildA = guild('guild-a', 'Guild A');
  const guildB = guild('guild-b', 'Guild B');
  const voice = makeMultiGuildVoice({ guilds: [guildA, guildB], configuredGuildId: 'guild-a' });
  await assert.rejects(() => voice.resolveTarget(), /could not find W.*Guild A, Guild B/);
});

test('assertCanJoin reports missing Connect and Speak permissions', async () => {
  const room = channel('room', 'Room');
  const guildA = guild('guild-a', 'Guild A', { channels: [room] });
  const voice = makeMultiGuildVoice({ guilds: [guildA], configuredGuildId: 'guild-a' });
  guildA.members.me = { id: 'bot' };
  room.permissionsFor = () => ({
    has: (flag) => flag === PermissionFlagsBits.ViewChannel,
  });
  await assert.rejects(() => voice.assertCanJoin(guildA, room), /Connect, Speak/);
});

test('assertCanJoin accepts a room with View, Connect and Speak', async () => {
  const room = channel('room', 'Room');
  const guildA = guild('guild-a', 'Guild A', { channels: [room] });
  const voice = makeMultiGuildVoice({ guilds: [guildA], configuredGuildId: 'guild-a' });
  guildA.members.me = { id: 'bot' };
  room.permissionsFor = () => ({ has: () => true });
  room.userLimit = 0;
  room.members = new Map();
  await voice.assertCanJoin(guildA, room);
});
