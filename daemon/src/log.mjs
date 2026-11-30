import fs from 'node:fs';

const LOG_PATH = process.env.DISCORD_VOICE_LOG || '';

export function log(...parts) {
  const line = `[${new Date().toISOString()}] ${parts.join(' ')}`;
  process.stderr.write(`${line}\n`);
  if (LOG_PATH) {
    try {
      fs.appendFileSync(LOG_PATH, `${line}\n`);
    } catch {
      // logging must never crash the daemon
    }
  }
}

export function error(...parts) {
  log('ERROR', ...parts);
}
