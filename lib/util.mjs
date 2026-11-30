import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const PKG_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const supportsColor = process.stderr.isTTY && !process.env.NO_COLOR;
const paint = (code) => (text) => (supportsColor ? `\x1b[${code}m${text}\x1b[0m` : String(text));

export const cyan = paint(36);
export const green = paint(32);
export const yellow = paint(33);
export const red = paint(31);
export const dim = paint(2);

let quiet = false;
export function setQuiet(value) {
  quiet = Boolean(value);
}

export function log(message = '') {
  if (!quiet) process.stderr.write(`${cyan('[discord-opencode-live]')} ${message}\n`);
}

export function warn(message) {
  process.stderr.write(`${yellow('[discord-opencode-live]')} ${message}\n`);
}

export function die(message) {
  process.stderr.write(`${red('[discord-opencode-live]')} ${message}\n`);
  process.exit(1);
}

export function packageDir() {
  return PKG_DIR;
}

export function readPackage() {
  return JSON.parse(fs.readFileSync(path.join(PKG_DIR, 'package.json'), 'utf8'));
}

export function npmBin() {
  return process.platform === 'win32' ? 'npm.cmd' : 'npm';
}

export function run(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, {
    cwd: opts.cwd,
    env: { ...process.env, ...opts.env },
    stdio: opts.capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    encoding: 'utf8',
  });
  if (res.error) throw new Error(`${cmd} failed: ${res.error.message}`);
  if (res.status !== 0) {
    const detail = opts.capture ? String(res.stderr || res.stdout || '').trim() : '';
    throw new Error(`${cmd} ${args.join(' ')} exited with ${res.status}${detail ? `\n${detail}` : ''}`);
  }
  return res.stdout ?? '';
}

export function runQuiet(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, {
    cwd: opts.cwd,
    env: { ...process.env, ...opts.env },
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
  });
  if (res.error) return { ok: false, stdout: '', stderr: '', error: res.error.message };
  if (res.status !== 0) {
    return { ok: false, stdout: res.stdout ?? '', stderr: res.stderr ?? '', error: (res.stderr || '').trim().split('\n')[0] };
  }
  return { ok: true, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
}

export function compareVersions(a, b) {
  const parse = (value) => String(value).split('-')[0].split('.').map((n) => Number.parseInt(n, 10) || 0);
  const left = parse(a);
  const right = parse(b);
  for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
    const x = left[i] ?? 0;
    const y = right[i] ?? 0;
    if (x !== y) return x > y ? 1 : -1;
  }
  return 0;
}

export function stamp() {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

export function homePaths() {
  const home = os.homedir();
  return {
    home,
    configDir: path.join(home, '.config', 'opencode'),
    configFile: path.join(home, '.config', 'opencode', 'discord-voice.json'),
    opencodeFile: path.join(home, '.config', 'opencode', 'opencode.json'),
    runtimeDir: path.join(home, '.opencode', 'discord-voice'),
    stateFile: path.join(home, '.opencode', 'discord-voice', 'installed.json'),
  };
}

export function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

export function writeJson(file, data, mode) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`, mode ? { mode } : undefined);
  if (mode) fs.chmodSync(file, mode);
}

export function exists(file) {
  return fs.existsSync(file);
}
