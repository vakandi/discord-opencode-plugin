import fs from 'node:fs';
import path from 'node:path';
import {
  log,
  warn,
  setQuiet,
  readPackage,
  packageDir,
  homePaths,
  readJson,
  writeJson,
  exists,
  run,
  runQuiet,
  compareVersions,
  npmBin,
  dim,
} from './util.mjs';
import { npmRoot, isGlobalPath, latestVersion, installGlobal } from './npm.mjs';
import {
  registerPlugin,
  unregisterPlugin,
  registerTuiPlugin,
  unregisterTuiPlugin,
  pluginUrl,
  opencodeConfigPath,
  readState,
  writeState,
} from './opencode.mjs';

const REQUIRED = ['plugin/index.js', 'plugin/src/index.ts', 'daemon/src/index.mjs', 'asr-server/Cargo.toml'];

function versionAt(root) {
  try {
    return readJson(path.join(root, 'package.json')).version ?? null;
  } catch {
    return null;
  }
}

function assertPayload(root) {
  const missing = REQUIRED.filter((rel) => !exists(path.join(root, rel)));
  if (missing.length) {
    throw new Error(`package payload incomplete in ${root}: missing ${missing.join(', ')}`);
  }
}

function ensureDeps(root) {
  if (exists(path.join(root, 'node_modules', 'discord.js'))) return;
  log('installing runtime dependencies');
  run(npmBin(), ['install', '--omit=dev', '--no-audit', '--no-fund'], { cwd: root });
}

function seedConfig(root) {
  const { configFile, configDir } = homePaths();
  if (exists(configFile)) return { created: false, file: configFile };
  const example = path.join(root, 'config.example.json');
  if (!exists(example)) return { created: false, file: configFile };
  fs.mkdirSync(configDir, { recursive: true });
  writeJson(configFile, readJson(example), 0o600);
  return { created: true, file: configFile };
}

function configIsPlaceholder(file) {
  try {
    return readJson(file).guildId === '000000000000000000';
  } catch {
    return false;
  }
}

function asrHint(root) {
  const manifest = path.join(root, 'asr-server', 'Cargo.toml');
  return `cargo build --release --manifest-path "${manifest}"`;
}

function maybeBuildAsr(root, opts) {
  const binary = path.join(root, 'asr-server', 'target', 'release', 'asr-server');
  if (exists(binary)) {
    log(`asr-server ready ${dim(binary)}`);
    return true;
  }
  if (opts.flags.has('no-build')) {
    warn(`asr-server not built — run: ${asrHint(root)}`);
    return false;
  }
  if (!runQuiet('cargo', ['--version']).ok) {
    warn('cargo not found — the ASR server cannot be built on this machine.');
    warn(`install Rust, then run: ${asrHint(root)}`);
    return false;
  }
  log('building the Rust ASR server (first build takes several minutes)');
  try {
    run('cargo', ['build', '--release', '--manifest-path', path.join(root, 'asr-server', 'Cargo.toml')], { cwd: root });
  } catch {
    warn('ASR build failed.');
    warn(`retry with: ${asrHint(root)}`);
    return false;
  }
  const ok = exists(binary);
  log(ok ? `asr-server ready ${dim(binary)}` : 'ASR build finished but the binary is missing');
  return ok;
}

async function resolveRoot(opts, pkg) {
  const here = packageDir();
  if (opts.flags.has('local')) return here;
  if (isGlobalPath(here)) return here;
  log('installing globally so the plugin survives the npx cache being cleared');
  installGlobal(`${pkg.name}@${pkg.version}`);
  const root = path.join(npmRoot(), pkg.name);
  if (!exists(path.join(root, 'package.json'))) {
    throw new Error(`global install not found at ${root}`);
  }
  return root;
}

export async function install(opts = {}) {
  setQuiet(opts.flags.has('quiet'));
  const pkg = readPackage();
  if (Number(process.versions.node.split('.')[0]) < 22) {
    warn(`node ${process.version} is too old for the daemon — Node 22.12+ required (24 recommended)`);
  }
  const root = await resolveRoot(opts, pkg);
  assertPayload(root);
  ensureDeps(root);

  const url = pluginUrl(root);
  const registration = registerPlugin(url, opts);
  const tui = registerTuiPlugin(root);
  const config = seedConfig(root);
  const version = versionAt(root) ?? pkg.version;

  writeState({
    package: pkg.name,
    version,
    root,
    plugin: url,
    installedAt: new Date().toISOString(),
  });

  const asrReady = maybeBuildAsr(root, opts);

  log(`installed ${pkg.name}@${version}`);
  log(`plugin      ${url}`);
  log(`opencode    ${registration.file}${registration.changed ? ' (updated)' : ' (already registered)'}`);
  if (tui.installed) {
    log(`tui         ${tui.file}${tui.changed ? ' (updated)' : ' (already registered)'}`);
  } else {
    warn('tui.tsx not installed — /voice-reset-agent will not open the picker');
  }
  if (registration.backup) log(`backup      ${registration.backup}`);
  log(`config      ${config.file}${config.created ? ' (created from config.example.json)' : ''}`);
  if (config.created || configIsPlaceholder(config.file)) {
    warn('set "guildId" in that config file before starting voice — it ships as a placeholder');
  }
  if (!asrReady) warn('ASR server not built — transcription stays off until you run npm run build:asr');
  log('restart OpenCode, then run /voice-start in a Discord voice channel');
  log(`upgrade later with: npx ${pkg.name} upgrade`);
}

export async function upgrade(opts = {}) {
  setQuiet(opts.flags.has('quiet'));
  const pkg = readPackage();
  const here = packageDir();
  const root = isGlobalPath(here) ? here : path.join(npmRoot(), pkg.name);
  const state = readState();
  const current = versionAt(root) ?? state?.version ?? null;

  const latest = await latestVersion(pkg.name);
  if (!latest) throw new Error(`could not read the latest ${pkg.name} version from npm`);
  log(`installed ${current ?? 'unknown'} · latest ${latest}`);

  if (current && compareVersions(latest, current) <= 0 && !opts.flags.has('force')) {
    log('already up to date');
    return;
  }

  installGlobal(`${pkg.name}@${latest}`);
  const newRoot = path.join(npmRoot(), pkg.name);
  const cli = path.join(newRoot, 'bin', 'cli.mjs');
  if (!exists(cli)) throw new Error(`new global install is missing its CLI at ${cli}`);

  log(`registering ${latest}`);
  const args = [cli, 'install', '--no-build'];
  if (opts.config) args.push('--config', opts.config);
  run(process.execPath, args);

  log(`upgraded ${current ?? 'unknown'} → ${latest}`);
  log('restart OpenCode to load the new plugin');
}

export async function status(opts = {}) {
  setQuiet(true);
  const pkg = readPackage();
  const state = readState();
  const file = opencodeConfigPath(opts);
  let registered = false;
  try {
    const plugins = readJson(file).plugins;
    registered = Array.isArray(plugins) && plugins.some((entry) => entry === state?.plugin || entry.endsWith('/discord-voice/plugin'));
  } catch {
    registered = false;
  }

  const runtimeFile = path.join(homePaths().runtimeDir, 'runtime.json');
  let daemon = 'stopped';
  if (exists(runtimeFile)) {
    try {
      const runtime = readJson(runtimeFile);
      process.kill(runtime.pid, 0);
      daemon = `running pid ${runtime.pid} on port ${runtime.port}`;
    } catch {
      daemon = 'stale runtime file';
    }
  }

  const asr = state?.root && exists(path.join(state.root, 'asr-server', 'target', 'release', 'asr-server'));
  const config = homePaths().configFile;

  if (opts.flags.has('json')) {
    console.log(
      JSON.stringify(
        {
          package: pkg.name,
          installedVersion: state?.version ?? null,
          root: state?.root ?? null,
          plugin: state?.plugin ?? null,
          registered,
          opencodeConfig: file,
          configFile: config,
          configPresent: exists(config),
          asrBuilt: Boolean(asr),
          daemon,
        },
        null,
        2,
      ),
    );
    return;
  }

  console.log(`version      ${state?.version ?? 'not installed'}`);
  console.log(`root         ${state?.root ?? '-'}`);
  console.log(`plugin       ${state?.plugin ?? '-'}`);
  console.log(`opencode     ${registered ? 'registered' : 'NOT registered'} ${dim(file)}`);
  console.log(`config       ${exists(config) ? 'present' : 'missing'} ${dim(config)}`);
  console.log(`asr-server   ${asr ? 'built' : 'not built'}`);
  console.log(`daemon       ${daemon}`);
}

export async function uninstall(opts = {}) {
  setQuiet(opts.flags.has('quiet'));
  const result = unregisterPlugin(opts);
  const tui = unregisterTuiPlugin();
  const { stateFile } = homePaths();
  if (exists(stateFile)) fs.rmSync(stateFile, { force: true });
  if (result.changed) {
    log(`removed ${result.removed} plugin entr${result.removed === 1 ? 'y' : 'ies'} from ${result.file}`);
    log(`backup ${result.backup}`);
  } else {
    log('nothing registered in opencode.json');
  }
  if (tui.changed) log(`removed the TUI command from ${tui.file}`);
  log('the daemon runtime and your discord-voice.json config were left in place');
}

export function autoinstall() {
  if (process.env.DISCORD_OPENCODE_NO_AUTOINSTALL === '1') return;
  if (process.env.npm_config_global !== 'true') return;
  try {
    const root = packageDir();
    assertPayload(root);
    registerPlugin(pluginUrl(root));
    registerTuiPlugin(root);
    seedConfig(root);
    writeState({
      package: readPackage().name,
      version: versionAt(root),
      root,
      plugin: pluginUrl(root),
      installedAt: new Date().toISOString(),
    });
    log('registered in OpenCode — restart OpenCode, then run /voice-start');
  } catch (err) {
    warn(`automatic registration skipped: ${err instanceof Error ? err.message : String(err)}`);
    warn('run: npx discord-opencode-live install');
  }
}
