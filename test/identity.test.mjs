import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// These tests call applyIdentityToGuild, which persists its avatar cache in
// DISCORD_VOICE_STATE (default ~/.opencode/discord-voice). Point it at a temp
// dir before importing, so running the suite never writes into the live state
// of the running daemon.
process.env.DISCORD_VOICE_STATE = fs.mkdtempSync(path.join(os.tmpdir(), 'identity-test-'));

const {
  AVATAR_DIR,
  applyIdentityToGuild,
  avatarPathFor,
  colorFor,
  cooldownFromRetryAfter,
  defaultNickFor,
  identityFor,
  initialsFor,
  renderAvatarPng,
} = await import('../daemon/src/identity.mjs');

test('initials: single words use the first three letters', () => {
  assert.equal(initialsFor('gilfoyle'), 'GIL');
  assert.equal(initialsFor('elia'), 'ELI');
  assert.equal(initialsFor('rh'), 'RH');
});

test('initials: hyphenated and underscored names use one letter per word', () => {
  assert.equal(initialsFor('refund-ops'), 'RO');
  assert.equal(initialsFor('job-hunter-ch-lu'), 'JHC');
  assert.equal(initialsFor('mirorpay_telegram'), 'MT');
});

test('initials: accents are stripped and empty names fall back to ?', () => {
  assert.equal(initialsFor('rémy'), 'REM');
  assert.equal(initialsFor(''), '?');
  assert.equal(initialsFor('---'), '?');
});

test('color is deterministic per agent and differs between agents', () => {
  assert.deepEqual(colorFor('gilfoyle'), colorFor('gilfoyle'));
  assert.notDeepEqual(colorFor('gilfoyle'), colorFor('refund-ops'));
  for (const channel of colorFor('elia')) {
    assert.ok(Number.isInteger(channel) && channel >= 0 && channel <= 255);
  }
});

test('generated avatar is a valid 128x128 PNG', () => {
  const png = renderAvatarPng('refund-ops');
  assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  assert.equal(png.readUInt32BE(16), 128);
  assert.equal(png.readUInt32BE(20), 128);
  assert.ok(png.length > 200);
  // same agent -> cached bytes; different agent -> different image
  assert.equal(renderAvatarPng('refund-ops'), png);
  assert.notEqual(renderAvatarPng('gilfoyle').toString('hex'), png.toString('hex'));
});

test('default nickname is a readable form of the agent slug', () => {
  assert.equal(defaultNickFor('gilfoyle'), 'Gilfoyle');
  assert.equal(defaultNickFor('refund-ops'), 'Refund Ops');
  assert.equal(defaultNickFor('job-hunter-ch-lu'), 'Job Hunter Ch Lu');
});

test('identityFor falls back to a generated avatar when no photo exists', () => {
  const identity = identityFor({ identities: {} }, 'no-such-agent-for-tests-xyz');
  assert.equal(identity.nick, 'No Such Agent For Tests Xyz');
  assert.equal(identity.source, 'generated');
  assert.ok(identity.sourceHash.length === 64);
  assert.equal(avatarPathFor({ identities: {} }, 'no-such-agent-for-tests-xyz'), null);
});

test('identityFor honors a nickname override', () => {
  const identity = identityFor(
    { identities: { 'refund-ops': { nick: 'Refund Ops' } } },
    'refund-ops',
  );
  assert.equal(identity.nick, 'Refund Ops');
});

test('applyIdentityToGuild patches once, then skips unchanged and re-patches on agent change', async () => {
  const calls = [];
  const me = { nick: null, avatar: null };
  const guild = {
    id: 'identity-test-guild',
    name: 'Identity test',
    members: {
      me,
      fetchMe: async () => me,
      editMe: async (options) => {
        calls.push(options);
        if (options.avatar) me.avatar = `api-avatar-${calls.length}`;
        if (options.nick !== undefined) me.nick = options.nick;
        return { ...me };
      },
    },
  };
  const cfg = { identities: {} };

  const first = await applyIdentityToGuild(guild, cfg, 'test-agent-one');
  assert.equal(first.avatarApplied, true);
  assert.equal(first.nickApplied, true);
  assert.equal(calls.length, 2);

  const again = await applyIdentityToGuild(guild, cfg, 'test-agent-one');
  assert.equal(again.avatarSkipped, true);
  assert.equal(again.nickSkipped, true);
  assert.equal(calls.length, 2);

  const switched = await applyIdentityToGuild(guild, cfg, 'test-agent-two');
  assert.equal(switched.avatarApplied, true);
  assert.equal(switched.nickApplied, true);
  assert.equal(calls.length, 4);
});

test('a nickname permission failure does not block the avatar patch', async () => {
  const calls = [];
  const me = { nick: null, avatar: null };
  const guild = {
    id: 'identity-test-guild-2',
    name: 'Identity test 2',
    members: {
      me,
      fetchMe: async () => me,
      editMe: async (options) => {
        calls.push(options);
        if (options.avatar) {
          me.avatar = 'api-avatar';
          return { ...me };
        }
        throw new Error('Missing Permissions');
      },
    },
  };
  const result = await applyIdentityToGuild(guild, { identities: {} }, 'test-agent-three');
  assert.equal(result.avatarApplied, true);
  assert.equal(result.nickApplied, undefined);
  assert.match(result.nickError, /Missing Permissions/);
});

test('AVATAR_DIR lives under the package data folder', () => {
  assert.match(AVATAR_DIR, /data[\\/]avatars$/);
});

test('a rate-limit answer never parks the guild for years', () => {
  // Live 2026-12-09: Discord answered with an absolute epoch value, the old code
  // added it to Date.now(), and the guild stayed locked until 2083 — the avatar
  // never changed again while the nickname kept working.
  const absolute = cooldownFromRetryAfter(Date.now() + 60_000);
  assert.ok(absolute > 0 && absolute <= 61_000, `absolute -> ${absolute}`);
  assert.equal(cooldownFromRetryAfter(300), 300_000); // seconds
  assert.equal(cooldownFromRetryAfter(300_000), 300_000); // milliseconds
  assert.equal(cooldownFromRetryAfter(0), 600_000); // unknown -> default
  assert.equal(cooldownFromRetryAfter(-5), 600_000);
  assert.ok(cooldownFromRetryAfter(999_999_999) <= 900_000, 'clamped to 15 min');
});
