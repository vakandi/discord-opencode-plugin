#!/usr/bin/env node
import process from 'node:process';
import { install, upgrade, status, uninstall, autoinstall } from '../lib/commands.mjs';
import { log, warn, die } from '../lib/util.mjs';

const HELP = `
discord-opencode-live — install the Discord voice bridge into OpenCode

Usage
  npx discord-opencode-live [install]     install (or reinstall) the plugin
  npx discord-opencode-live upgrade       fetch the latest npm release and install it
  npx discord-opencode-live status        show what is installed and registered
  npx discord-opencode-live uninstall     remove the plugin from opencode.json
  npx discord-opencode-live doctor        check requirements (node, ffmpeg, cargo, edge-tts)

Flags
  --local          register this checkout instead of the global npm install
  --config <path>  opencode.json to edit (default ~/.config/opencode/opencode.json)
  --no-build       skip the Rust ASR build
  --force          reinstall even if the version is already current
  --json           machine-readable output (status only)
  --quiet          only errors
  -h, --help       this text
  -v, --version    package version

Docs: https://github.com/vakandi/discord-opencode-plugin
`.trim();

function parseArgs(argv) {
  const opts = { command: 'install', flags: new Set(), config: null };
  const rest = [...argv];
  const commands = new Set(['install', 'upgrade', 'status', 'uninstall', 'doctor', 'autoinstall', 'help']);
  if (rest[0] && commands.has(rest[0])) opts.command = rest.shift();
  while (rest.length) {
    const arg = rest.shift();
    if (arg === '--config') {
      opts.config = rest.shift();
      if (!opts.config) die('--config needs a path');
    } else if (arg === '-h' || arg === '--help') {
      opts.command = 'help';
    } else if (arg === '-v' || arg === '--version') {
      opts.command = 'version';
    } else if (arg.startsWith('--')) {
      opts.flags.add(arg.slice(2));
    } else {
      die(`unknown argument: ${arg}\n\n${HELP}`);
    }
  }
  return opts;
}

const opts = parseArgs(process.argv.slice(2));

try {
  switch (opts.command) {
    case 'help':
      console.log(HELP);
      break;
    case 'version': {
      const { readPackage } = await import('../lib/util.mjs');
      console.log(readPackage().version);
      break;
    }
    case 'install':
      await install(opts);
      break;
    case 'upgrade':
      await upgrade(opts);
      break;
    case 'status':
      await status(opts);
      break;
    case 'uninstall':
      await uninstall(opts);
      break;
    case 'doctor':
      await doctor();
      break;
    case 'autoinstall':
      autoinstall();
      break;
    default:
      die(`unknown command: ${opts.command}`);
  }
} catch (err) {
  warn(err instanceof Error ? err.message : String(err));
  process.exit(1);
}

async function doctor() {
  const { runQuiet, readPackage } = await import('../lib/util.mjs');
  const pkg = readPackage();
  log(`discord-opencode-live ${pkg.version}`);
  log(`node ${process.version} (${process.execPath})`);
  const checks = [
    ['ffmpeg', ['ffmpeg', '-version']],
    ['ffprobe', ['ffprobe', '-version']],
    ['cargo', ['cargo', '--version']],
    ['cmake', ['cmake', '--version']],
    ['python3', ['python3', '--version']],
    ['edge-tts', ['python3', '-c', 'import edge_tts; print(edge_tts.__name__)']],
  ];
  for (const [label, [cmd, ...args]] of checks) {
    const res = runQuiet(cmd, args);
    const detail = res.ok ? '' : String(res.stderr || res.error || 'not found').trim().split('\n').filter(Boolean).pop();
    log(`  ${res.ok ? 'ok  ' : 'MISS'} ${label}${res.ok ? '' : ` — ${detail}`}`);
  }
}
