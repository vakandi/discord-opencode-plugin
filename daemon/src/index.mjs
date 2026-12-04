import {
  DEFAULT_PORT,
  ensureRuntimeDir,
  loadConfig,
  newToken,
  readDiscordToken,
  readRuntime,
  removeRuntime,
  resolveParakeetModel,
  writeRuntime,
} from './config.mjs';
import { log, error } from './log.mjs';
import { Asr } from './asr.mjs';
import { Tts } from './tts.mjs';
import { Transcript } from './transcript.mjs';
import { Voice } from './voice.mjs';
import { Show } from './show.mjs';
import { HttpApi } from './http.mjs';

const args = new Set(process.argv.slice(2));
let wroteRuntime = false;

async function alreadyRunning(runtime) {
  if (!runtime?.port) return false;
  try {
    const res = await fetch(`http://127.0.0.1:${runtime.port}/health`, {
      signal: AbortSignal.timeout(900),
    });
    if (!res.ok) return false;
    const body = await res.json();
    return Boolean(body.ok);
  } catch {
    return false;
  }
}

async function main() {
  const cfg = loadConfig();
  const existing = readRuntime();
  if (existing && (await alreadyRunning(existing))) {
    log(`daemon already running on port ${existing.port} (pid ${existing.pid})`);
    return;
  }

  ensureRuntimeDir();
  const token = readDiscordToken();
  const modelPath = resolveParakeetModel(cfg.asr.model);
  const runtime = {
    pid: process.pid,
    port: Number(process.env.DISCORD_VOICE_PORT || DEFAULT_PORT),
    token: newToken(),
    asrToken: newToken(),
    modelPath,
    startedAt: Date.now(),
    version: 1,
  };
  log(`starting daemon pid=${runtime.pid} port=${runtime.port} model=${modelPath || 'none'}`);

  const asr = new Asr(cfg, runtime);
  const tts = new Tts(cfg);
  const transcript = new Transcript(cfg);
  const voice = new Voice(cfg, { token, asr, tts, transcript });
  const show = new Show(cfg, voice);
  const api = new HttpApi({ cfg, runtime, asr, voice, transcript, show });

  // Bind first, publish the runtime file only after the port is ours. A
  // losing racer must never overwrite or delete the live daemon's runtime.
  await api.start();
  writeRuntime(runtime);
  wroteRuntime = true;

  asr
    .ensure()
    .then((health) => {
      if (health) log(`asr ready via ${asr.mode}`);
      else log(`asr mode: ${asr.mode}`);
    })
    .catch((err) => error(`asr startup: ${err.message}`));

  if (cfg.autoJoin && !args.has('--no-join')) {
    voice
      .start()
      .then(() => transcript.setMode('wake'))
      .catch((err) => error(`auto join: ${err.message}`));
  }

  let closing = false;
  const shutdown = async (signal) => {
    if (closing) return;
    closing = true;
    log(`shutdown (${signal})`);
    try {
      await voice.shutdown();
    } catch (err) {
      error(`voice shutdown: ${err.message}`);
    }
    try {
      await api.close();
    } catch (err) {
      error(`http shutdown: ${err.message}`);
    }
    if (asr.child) {
      try {
        asr.child.kill('SIGTERM');
      } catch {
        // gone
      }
    }
    if (wroteRuntime) removeRuntime();
    process.exit(0);
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('uncaughtException', (err) => error(`uncaught: ${err.stack || err.message}`));
  process.on('unhandledRejection', (err) => error(`unhandled: ${err?.stack || err}`));
}

main().catch((err) => {
  error(err.stack || err.message);
  if (wroteRuntime) removeRuntime();
  process.exit(1);
});
