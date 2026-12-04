import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { homePaths, readJson, writeJson, stamp, exists } from './util.mjs';

export function opencodeConfigPath(opts = {}) {
  return opts.config || process.env.OPENCODE_CONFIG || homePaths().opencodeFile;
}

// A plugin entry is ours when it points at a `plugin` directory whose parent is
// the npm package, the installed copy, or a repo checkout.
export function isOurs(entry) {
  if (typeof entry !== 'string' || !entry.startsWith('file://')) return false;
  let target;
  try {
    target = fileURLToPath(entry);
  } catch {
    return false;
  }
  if (path.basename(target) !== 'plugin') return false;
  return /^discord-(voice|opencode)/.test(path.basename(path.dirname(target)));
}

export function pluginUrl(root) {
  return pathToFileURL(path.join(root, 'plugin')).href;
}

export function cliConfigPath() {
  return path.join(path.dirname(opencodeConfigPath()), 'cli.json');
}

export function tuiPluginDir() {
  return path.join(path.dirname(opencodeConfigPath()), 'plugins-v2', 'discord-voice');
}

export function tuiPluginUrl() {
  return pathToFileURL(tuiPluginDir()).href;
}

// The server plugin lives in opencode.json; the TUI picker is a separate
// cli.json plugin with a tui.tsx entry. Install both or /voice-reset-agent
// silently stays a server command with no dialog.
export function registerTuiPlugin(root) {
  const source = path.join(root, 'tui.tsx');
  const file = cliConfigPath();
  if (!exists(source)) return { changed: false, file, installed: false };
  const dir = tuiPluginDir();
  fs.mkdirSync(dir, { recursive: true });
  fs.copyFileSync(source, path.join(dir, 'tui.tsx'));
  if (!exists(file)) return { changed: false, file, installed: true };
  let data;
  try {
    data = readJson(file);
  } catch {
    return { changed: false, file, installed: false };
  }
  const plugins = Array.isArray(data.plugins) ? data.plugins : [];
  const url = tuiPluginUrl();
  if (plugins.includes(url)) return { changed: false, file, installed: true };
  plugins.push(url);
  data.plugins = plugins;
  writeJson(file, data);
  return { changed: true, file, installed: true };
}

export function unregisterTuiPlugin() {
  const file = cliConfigPath();
  if (!exists(file)) return { changed: false, file };
  let data;
  try {
    data = readJson(file);
  } catch {
    return { changed: false, file };
  }
  if (!Array.isArray(data.plugins)) return { changed: false, file };
  const url = tuiPluginUrl();
  const kept = data.plugins.filter((entry) => entry !== url);
  if (kept.length === data.plugins.length) return { changed: false, file };
  data.plugins = kept;
  writeJson(file, data);
  return { changed: true, file };
}

export function registerPlugin(url, opts = {}) {
  const file = opencodeConfigPath(opts);
  if (!exists(file)) {
    throw new Error(
      `OpenCode config not found: ${file}\n` +
        'Start OpenCode once so it creates the file, or pass --config <path>.',
    );
  }
  let data;
  try {
    data = readJson(file);
  } catch (err) {
    throw new Error(`invalid JSON in ${file}: ${err.message}`);
  }
  if (data.plugins !== undefined && !Array.isArray(data.plugins)) {
    throw new Error(`"plugins" in ${file} is not an array`);
  }
  const plugins = data.plugins ?? [];
  const before = plugins.filter((entry) => isOurs(entry));
  const kept = plugins.filter((entry) => !isOurs(entry));
  const alreadyRegistered = before.length === 1 && before[0] === url;
  if (alreadyRegistered) return { changed: false, file, removed: 0 };

  kept.push(url);
  data.plugins = kept;
  const backup = `${file}.bak-${stamp()}`;
  fs.copyFileSync(file, backup);
  writeJson(file, data);
  return { changed: true, file, backup, removed: before.length };
}

export function unregisterPlugin(opts = {}) {
  const file = opencodeConfigPath(opts);
  if (!exists(file)) return { changed: false, file, removed: 0 };
  let data;
  try {
    data = readJson(file);
  } catch {
    return { changed: false, file, removed: 0 };
  }
  if (!Array.isArray(data.plugins)) return { changed: false, file, removed: 0 };
  const kept = data.plugins.filter((entry) => !isOurs(entry));
  const removed = data.plugins.length - kept.length;
  if (!removed) return { changed: false, file, removed: 0 };
  data.plugins = kept;
  const backup = `${file}.bak-${stamp()}`;
  fs.copyFileSync(file, backup);
  writeJson(file, data);
  return { changed: true, file, backup, removed };
}

export function readState() {
  const file = homePaths().stateFile;
  if (!exists(file)) return null;
  try {
    return readJson(file);
  } catch {
    return null;
  }
}

export function writeState(state) {
  writeJson(homePaths().stateFile, state, 0o600);
}
