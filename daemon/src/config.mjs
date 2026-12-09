import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

export const HOME = os.homedir();
export const CONFIG_PATH = path.join(HOME, '.config', 'opencode', 'discord-voice.json');
export const RUNTIME_DIR = path.join(HOME, '.opencode', 'discord-voice');
export const RUNTIME_PATH = path.join(RUNTIME_DIR, 'runtime.json');
export const MCP_CONFIG_PATH = path.join(HOME, '.config', 'mcp', 'mcp_servers.json');
export const DEFAULT_PORT = Number(process.env.DISCORD_VOICE_PORT || 8789);
export const ASR_PORT = Number(process.env.DISCORD_VOICE_ASR_PORT || 8790);
// Optional Discord user id the bot follows when `channel` is empty.
// Set `ownerId` in the config file or DISCORD_VOICE_OWNER_ID in the environment.
export const OWNER_ID = process.env.DISCORD_VOICE_OWNER_ID || '';

export const LANGUAGE_VOICES = {
  fr: 'fr-FR-DeniseNeural',
  en: 'en-US-AriaNeural',
  es: 'es-ES-ElviraNeural',
  de: 'de-DE-KatjaNeural',
  it: 'it-IT-ElsaNeural',
  pt: 'pt-PT-FernandaNeural',
  nl: 'nl-NL-ColetteNeural',
  pl: 'pl-PL-ZofiaNeural',
  cs: 'cs-CZ-VlastaNeural',
  sk: 'sk-SK-ViktoriaNeural',
  hu: 'hu-HU-NoemiNeural',
  ro: 'ro-RO-AlinaNeural',
  bg: 'bg-BG-KalinaNeural',
  hr: 'hr-HR-GabrijelaNeural',
  sl: 'sl-SI-PetraNeural',
  sv: 'sv-SE-SofieNeural',
  da: 'da-DK-ChristelNeural',
  nb: 'nb-NO-PernilleNeural',
  fi: 'fi-FI-NooraNeural',
  et: 'et-EE-AnuNeural',
  lv: 'lv-LV-EveritaNeural',
  lt: 'lt-LT-OnaNeural',
  el: 'el-GR-AthinaNeural',
  tr: 'tr-TR-EmelNeural',
  uk: 'uk-UA-PolinaNeural',
  ru: 'ru-RU-SvetlanaNeural',
};

// Curated edge-tts voices exposed to the agent through GET /voices. Every id
// below was synthesized successfully on this machine. `gender` is what the
// agent uses to pick a voice that fits the session; `language` is the full
// locale so a filter on `fr` or `en` still works. Unknown edge voices are
// still accepted by Tts.resolveVoice when they contain a dash, but the agent
// gets this list as the supported, tested surface.
export const VOICE_CATALOG = [
  // French (France)
  { id: 'fr-FR-DeniseNeural', name: 'Denise', gender: 'female', language: 'fr-FR' },
  { id: 'fr-FR-HenriNeural', name: 'Henri', gender: 'male', language: 'fr-FR' },
  { id: 'fr-FR-YvetteNeural', name: 'Yvette', gender: 'female', language: 'fr-FR' },
  { id: 'fr-FR-YvesNeural', name: 'Yves', gender: 'male', language: 'fr-FR' },
  { id: 'fr-FR-RemyMultilingualNeural', name: 'Remy', gender: 'male', language: 'fr-FR' },
  { id: 'fr-FR-VivienneMultilingualNeural', name: 'Vivienne', gender: 'female', language: 'fr-FR' },
  // French (Canada, Belgium, Switzerland)
  { id: 'fr-CA-SylvieNeural', name: 'Sylvie', gender: 'female', language: 'fr-CA' },
  { id: 'fr-CA-AntoineNeural', name: 'Antoine', gender: 'male', language: 'fr-CA' },
  { id: 'fr-CA-JeanNeural', name: 'Jean', gender: 'male', language: 'fr-CA' },
  { id: 'fr-CA-ThierryNeural', name: 'Thierry', gender: 'male', language: 'fr-CA' },
  { id: 'fr-BE-CharlineNeural', name: 'Charline', gender: 'female', language: 'fr-BE' },
  { id: 'fr-BE-GerardNeural', name: 'Gerard', gender: 'male', language: 'fr-BE' },
  { id: 'fr-CH-ArianeNeural', name: 'Ariane', gender: 'female', language: 'fr-CH' },
  { id: 'fr-CH-FabriceNeural', name: 'Fabrice', gender: 'male', language: 'fr-CH' },
  // English
  { id: 'en-US-AriaNeural', name: 'Aria', gender: 'female', language: 'en-US' },
  { id: 'en-US-JennyNeural', name: 'Jenny', gender: 'female', language: 'en-US' },
  { id: 'en-US-GuyNeural', name: 'Guy', gender: 'male', language: 'en-US' },
  { id: 'en-GB-SoniaNeural', name: 'Sonia', gender: 'female', language: 'en-GB' },
  { id: 'en-GB-RyanNeural', name: 'Ryan', gender: 'male', language: 'en-GB' },
  // Arabic
  { id: 'ar-MA-MounaNeural', name: 'Mouna', gender: 'female', language: 'ar-MA' },
  { id: 'ar-MA-JamalNeural', name: 'Jamal', gender: 'male', language: 'ar-MA' },
  { id: 'ar-SA-ZariyahNeural', name: 'Zariyah', gender: 'female', language: 'ar-SA' },
  { id: 'ar-SA-HamedNeural', name: 'Hamed', gender: 'male', language: 'ar-SA' },
  // Spanish, German, Italian, Portuguese
  { id: 'es-ES-ElviraNeural', name: 'Elvira', gender: 'female', language: 'es-ES' },
  { id: 'es-ES-AlvaroNeural', name: 'Alvaro', gender: 'male', language: 'es-ES' },
  { id: 'de-DE-KatjaNeural', name: 'Katja', gender: 'female', language: 'de-DE' },
  { id: 'de-DE-ConradNeural', name: 'Conrad', gender: 'male', language: 'de-DE' },
  { id: 'it-IT-ElsaNeural', name: 'Elsa', gender: 'female', language: 'it-IT' },
  { id: 'it-IT-DiegoNeural', name: 'Diego', gender: 'male', language: 'it-IT' },
  { id: 'pt-PT-DuarteNeural', name: 'Duarte', gender: 'male', language: 'pt-PT' },
  { id: 'pt-BR-FranciscaNeural', name: 'Francisca', gender: 'female', language: 'pt-BR' },
  { id: 'pt-BR-AntonioNeural', name: 'Antonio', gender: 'male', language: 'pt-BR' },
  // Zero-shot clones (Chatterbox). `engine: 'chatterbox'` routes synthesis to
  // daemon/scripts/clone_server.py instead of edge-tts; `reference` is a wav
  // under data/voices, and `language` is what the model is asked to speak.
  // Cloned voices are not streamable: Voice.speak uses the file path.
  {
    id: 'clone-paul-bettany',
    name: 'Bettany',
    gender: 'male',
    language: 'en-GB',
    engine: 'chatterbox',
    reference: 'paul-bettany.wav',
    exaggeration: 0.45,
    cfgWeight: 0.4,
    temperature: 0.75,
  },
  {
    id: 'clone-benedict-cumberbatch',
    name: 'Sherlock EN',
    gender: 'male',
    language: 'en-GB',
    engine: 'chatterbox',
    reference: 'benedict-cumberbatch.wav',
    exaggeration: 0.4,
    cfgWeight: 0.45,
    temperature: 0.75,
  },
];

const VOICE_INDEX = new Map();
for (const voice of VOICE_CATALOG) {
  VOICE_INDEX.set(voice.id.toLowerCase(), voice);
  VOICE_INDEX.set(voice.name.toLowerCase(), voice);
}

// Accept an exact edge id ("fr-FR-HenriNeural") or a catalog name ("Henri").
// Returns the canonical catalog entry, or null. The agent-facing tool uses
// this so a short name cannot silently select the language default.
export function findVoice(input) {
  const key = String(input || '').trim().toLowerCase();
  return key ? VOICE_INDEX.get(key) || null : null;
}

export const TONES = {
  neutral: { rate: '+0%', pitch: '+0Hz' },
  friendly: { rate: '+5%', pitch: '+2Hz' },
  excited: { rate: '+12%', pitch: '+4Hz' },
  angry: { rate: '+8%', pitch: '-4Hz' },
  sad: { rate: '-8%', pitch: '-3Hz' },
  whisper: { rate: '-10%', pitch: '-2Hz' },
  boss: { rate: '-3%', pitch: '-6Hz' },
  sexy: { rate: '-8%', pitch: '-1Hz' },
};

// Exported so tests can guard the shipped defaults (e.g. the utterance
// hangover must tolerate a natural mid-sentence pause).
export const DEFAULTS = {
  guildId: process.env.DISCORD_VOICE_GUILD_ID || '',
  ownerId: '',
  channel: '',
  autoJoin: false,
  bargeIn: true,
  // A human takes the floor only after this much REAL voiced speech since the
  // playback started: a cough, a "yep" or any micro-sound below bargeInMs
  // never cuts the bot. Measured on voiced VAD frames, not wall-clock time,
  // and reset at every playback start. Separate from humanSpeakingMs, which
  // guards a voice_speak call made before the bot talks.
  bargeInMs: 1000,
  // A human talking continuously for this long takes the floor: an in-progress
  // playback is cut and returns heardMs / humanSpokeMs instead of talking over
  // them. A voice_speak called while someone holds the floor now waits for a
  // silence gap instead of failing immediately (see speakWaitMs / speakGapMs).
  humanSpeakingMs: 2000,
  // Turn-taking wait: when voice_speak is called while a human speaks, the
  // daemon holds the call for up to speakWaitMs (15 s default) until nobody is
  // in the VAD tracker for speakGapMs (300 ms, guards against starting between
  // two words), then plays the audio in that gap. At the deadline it returns
  // blocked:"human-speaking". 0 disables the wait and restores the immediate
  // block. Per-call override: POST /speak {waitMs}.
  // Total observed silence before speaking = silenceMs (1200 hangover) +
  // speakGapMs (300) ≈ 1500 ms, which is the gap Wael wants.
  speakWaitMs: 15000,
  speakGapMs: 300,
  // Team mode: the voice agent keeps the main session free and delegates
  // medium/large work to subagents that coordinate through a filesystem
  // mailbox. Default is ON with the minimum viable team (doer + reviewer).
  teamMode: true,
  teamSize: 2,
  language: 'fr',
  wakeWords: ['elia', 'elya', 'ellia', 'ilia'],
  stopPhrases: ['stop elia', 'merci elia', "c'est bon elia", 'laisse tomber elia'],
  contextSeconds: 180,
  contextMaxChars: 8000,
  bufferMaxEntries: 600,
  bufferMaxChars: 60000,
  notesMaxEntries: 20,
  engagedSeconds: 120,
  turnGapMs: 400,
  minUtteranceMs: 400,
  // End-of-utterance hangover: how long the VAD must hear silence before it
  // finalizes the utterance. 1200 ms tolerates a natural pause inside a
  // sentence (a breath, a "euh", thinking) without cutting the turn; 400 ms
  // split those pauses into separate turns. Keep it in 1000-1500 ms: longer
  // delays the final transcript and the answer; `speakGapMs` (turn-taking
  // wait, 300 ms) sits on top of this value, so the bot starts ~1500 ms after
  // the last word.
  silenceMs: 1200,
  // A shorter hangover once the wake word was heard in the current utterance:
  // the speaker is issuing a command, not making a speech, and 1.2 s of extra
  // wait before the ASR even starts is what makes the reply feel late.
  silenceMsWake: 600,
  maxUtteranceSeconds: 8,
  partialEveryMs: 400,
  partialWindowMs: 1800,
  partialMinAudioMs: 1200,
  allowUsers: [],
  asr: {
    url: `http://127.0.0.1:${ASR_PORT}`,
    model: '',
  },
  // discord_show: post a photo/video in a text channel, delete it after N s.
  // requireVoice keeps the tool tied to a live voice session, as W asked.
  show: {
    requireVoice: true,
    channel: '',
    defaultSeconds: 20,
    maxSeconds: 600,
    maxBytes: 8_000_000,
  },
  tts: { voice: 'elia', tone: 'friendly' },
  // Chatterbox clone engine. The server keeps the model warm; the daemon
  // spawns it on the first clone voice and reuses it across sessions. `python`
  // points at the venv created by the installer (see daemon/scripts/setup-clones.sh);
  // `voicesDir` holds the reference wavs named by the catalog entries.
  ttsClone: {
    url: 'http://127.0.0.1:8791',
    python: path.join(HOME, '.opencode', 'chatterbox', 'venv', 'bin', 'python'),
    script: '',
    voicesDir: '',
    timeoutMs: 240000,
    maxChars: 240,
  },
  // Music / arbitrary audio played in the voice channel through yt-dlp and
  // ffmpeg (voice_play). volume is the default gain (0-2); maxDurationSeconds
  // stops a track after that many seconds (0 disables the cap). The binary
  // paths are overridable for tests or a non-Homebrew install.
  media: {
    volume: 0.6,
    maxVolume: 2,
    maxDurationSeconds: 900,
    ytdlp: 'yt-dlp',
    ffmpeg: 'ffmpeg',
    ffprobe: 'ffprobe',
  },
  // Per-agent bot identity in the guild: nickname + avatar. Photos are read
  // from <repo>/data/avatars/<agent>.{png,jpg,jpeg,gif}; when no photo
  // exists the daemon generates a colored initials avatar. An entry here can
  // override the nickname (and optionally point at another avatar file).
  identities: {},
};

function deepMerge(base, patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return patch ?? base;
  const out = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    out[key] = value && typeof value === 'object' && !Array.isArray(value) && base?.[key] && typeof base[key] === 'object'
      ? deepMerge(base[key], value)
      : value;
  }
  return out;
}

export function loadConfig() {
  let user = {};
  try {
    user = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  } catch {
    // first run: defaults only
  }
  return deepMerge(DEFAULTS, user);
}

export function saveConfig(patch) {
  const next = deepMerge(loadConfig(), patch);
  fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
  fs.writeFileSync(CONFIG_PATH, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  return next;
}

export function readDiscordToken() {
  if (process.env.DISCORD_BOT_TOKEN) return process.env.DISCORD_BOT_TOKEN;
  try {
    const raw = JSON.parse(fs.readFileSync(MCP_CONFIG_PATH, 'utf8'));
    const env = raw?.mcpServers?.['discord-server-mcp']?.env || raw?.servers?.['discord-server-mcp']?.env;
    if (env?.DISCORD_BOT_TOKEN) return env.DISCORD_BOT_TOKEN;
  } catch {
    // fall through
  }
  throw new Error(`DISCORD_BOT_TOKEN not found (env or ${MCP_CONFIG_PATH})`);
}

export function ensureRuntimeDir() {
  fs.mkdirSync(RUNTIME_DIR, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(RUNTIME_DIR, 0o700);
  } catch {
    // best effort
  }
}

export function readRuntime() {
  try {
    return JSON.parse(fs.readFileSync(RUNTIME_PATH, 'utf8'));
  } catch {
    return null;
  }
}

export function writeRuntime(runtime) {
  ensureRuntimeDir();
  fs.writeFileSync(RUNTIME_PATH, `${JSON.stringify(runtime, null, 2)}\n`, { mode: 0o600 });
}

export function removeRuntime() {
  try {
    fs.unlinkSync(RUNTIME_PATH);
  } catch {
    // already gone
  }
}

export function newToken() {
  return crypto.randomBytes(24).toString('hex');
}

export function resolveParakeetModel(explicit) {
  if (explicit && fs.existsSync(explicit)) return explicit;
  const base = path.join(
    HOME,
    '.cache',
    'huggingface',
    'hub',
    'models--handy-computer--parakeet-ultra-gguf',
    'snapshots',
  );
  try {
    const snapshots = fs.readdirSync(base, { withFileTypes: true }).filter((d) => d.isDirectory());
    const candidates = [];
    for (const snap of snapshots) {
      const dir = path.join(base, snap.name);
      for (const entry of fs.readdirSync(dir)) {
        if (entry.endsWith('.gguf')) candidates.push(path.join(dir, entry));
      }
    }
    candidates.sort((a, b) => Number(b.includes('Q8_0')) - Number(a.includes('Q8_0')));
    return candidates[0] || '';
  } catch {
    return '';
  }
}
