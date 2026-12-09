import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SKILL_PATH = path.join(ROOT, 'plugin', 'skills', 'discord-voice-session', 'SKILL.md');
const PLUGIN_PATH = path.join(ROOT, 'plugin', 'src', 'index.ts');

// The skill is delivered with the plugin and registered by index.ts; assert
// both the wiring and the anti-interruption rules the agent must follow.
test('the injected voice-session skill carries the anti-interruption rules', () => {
  const plugin = fs.readFileSync(PLUGIN_PATH, 'utf8');
  assert.match(plugin, /skills', 'discord-voice-session', 'SKILL\.md'/);

  const skill = fs.readFileSync(SKILL_PATH, 'utf8');
  assert.match(skill, /## Never interrupt, never monologue/);
  assert.match(skill, /Never talk over a human/i);
  assert.match(skill, /waits for a silence gap/i);
  assert.match(skill, /do not spam retries/i);
  assert.match(skill, /More than two sentences/);
  assert.match(skill, /15-20 seconds/);
  assert.match(skill, /One fact, one sentence/);
  assert.match(skill, /If you are cut off, stop/);
  assert.match(skill, /takes minutes in voice and bothers everyone/);
  assert.match(skill, /If anyone is in the VAD tracker/);
  assert.match(skill, /bargeInMs/);
});
