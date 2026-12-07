import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { LANGUAGE_VOICES, TONES, findVoice } from './config.mjs';
import { log } from './log.mjs';

const execFileAsync = promisify(execFile);
const STREAM_SCRIPT = fileURLToPath(new URL('../scripts/edge_stream.py', import.meta.url));

export class Tts {
  constructor(cfg) {
    this.cfg = cfg;
  }

  resolveVoice(opts) {
    if (opts.voice) {
      const catalog = findVoice(opts.voice);
      if (catalog) return catalog.id;
      if (opts.voice.includes('-')) return opts.voice;
      if (opts.voice !== 'elia' && LANGUAGE_VOICES[opts.voice]) return LANGUAGE_VOICES[opts.voice];
    }
    const language = opts.language || this.cfg.language || 'fr';
    return LANGUAGE_VOICES[language] || LANGUAGE_VOICES.fr;
  }

  streamAvailable() {
    return fs.existsSync(STREAM_SCRIPT);
  }

  // Start speaking on the first MP3 chunk instead of waiting for edge-tts to
  // finish the whole file. Measured full-file synth: 1.5-2.5 s.
  stream(text, opts = {}) {
    const tone = TONES[opts.tone || this.cfg.tts.tone] || TONES.neutral;
    const voice = this.resolveVoice(opts);
    const proc = spawn(
      'python3',
      [
        STREAM_SCRIPT,
        '--voice', voice,
        '--rate', opts.rate || tone.rate,
        '--pitch', opts.pitch || tone.pitch,
      ],
      { stdio: ['pipe', 'pipe', 'pipe'] },
    );
    let stderr = '';
    proc.stderr.on('data', (chunk) => {
      stderr = `${stderr}${chunk.toString()}`.slice(-2000);
    });
    proc.stdin.on('error', () => {});
    proc.stdin.end(text);
    log(`tts stream voice=${voice}`);
    return { proc, voice, stderr: () => stderr };
  }

  async synth(text, opts = {}) {
    const tone = TONES[opts.tone || this.cfg.tts.tone] || TONES.neutral;
    const voice = this.resolveVoice(opts);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'discord-voice-tts-'));
    const media = path.join(dir, 'speech.mp3');
    const textFile = path.join(dir, 'text.txt');
    fs.writeFileSync(textFile, text);

    try {
      await execFileAsync(
        'python3',
        [
          '-m', 'edge_tts',
          '--file', textFile,
          '--voice', voice,
          '--rate', opts.rate || tone.rate,
          '--pitch', opts.pitch || tone.pitch,
          '--write-media', media,
          '--no-progress',
        ],
        { timeout: 60_000, maxBuffer: 4 * 1024 * 1024 },
      );
      const size = fs.statSync(media).size;
      if (size < 1000) throw new Error('TTS produced an empty file');
      let duration = null;
      try {
        const { stdout } = await execFileAsync(
          'ffprobe',
          ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', media],
          { timeout: 10_000 },
        );
        duration = Number(stdout.trim()) || null;
      } catch {
        // duration only used for the timeout
      }
      log(`tts voice=${voice} bytes=${size} duration=${duration}`);
      return { file: media, dir, size, duration, voice };
    } catch (err) {
      fs.rmSync(dir, { recursive: true, force: true });
      throw err;
    }
  }
}
