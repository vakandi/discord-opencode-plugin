import test from 'node:test';
import assert from 'node:assert/strict';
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
