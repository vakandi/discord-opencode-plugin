import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { log } from './log.mjs';
import { RUNTIME_DIR } from './config.mjs';

// The owning OpenCode session must survive a daemon restart. Without this, a
// crash or a manual restart resets owner to null and the next session that
// happens to talk to the daemon silently steals the voice (observed
// 2026-12-10: a restart reassigned it to the wrong session). Persist it so the
// session W started voice in keeps it across restarts.
const OWNER_FILE = path.join(RUNTIME_DIR, 'owner.json');

function readOwnerFile() {
  try {
    const raw = JSON.parse(fs.readFileSync(OWNER_FILE, 'utf8'));
    const owner = raw && raw.owner ? String(raw.owner) : null;
    return owner && /^ses_/.test(owner) ? owner : null;
  } catch {
    return null;
  }
}

function writeOwnerFile(owner) {
  try {
    fs.mkdirSync(RUNTIME_DIR, { recursive: true, mode: 0o700 });
    fs.writeFileSync(OWNER_FILE, `${JSON.stringify({ owner: owner || null, at: Date.now() }, null, 2)}\n`, {
      mode: 0o600,
    });
  } catch (err) {
    log(`owner persist failed: ${err.message}`);
  }
}

function deaccent(text) {
  return text.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

function escapeRe(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function letters(text) {
  return deaccent(text)
    .toLowerCase()
    .replace(/[^a-z]/g, '');
}

// ASR spells the same sound several ways ("Gilfoyle" → "Guilfoy" → "Gilles
// Foy"). Reduce a word to a consonant skeleton so those spellings compare.
function skeletonWord(word) {
  let text = letters(word)
    .replace(/ph/g, 'f')
    .replace(/th/g, 't')
    .replace(/ch/g, 's')
    .replace(/sh/g, 's')
    .replace(/qu/g, 'k')
    .replace(/gu([ei])/g, 'g$1')
    .replace(/g([ei])/g, 'j$1')
    .replace(/c([eiy])/g, 's$1')
    .replace(/c/g, 'k')
    .replace(/q/g, 'k')
    .replace(/x/g, 'ks')
    .replace(/z/g, 's')
    .replace(/v/g, 'f')
    .replace(/b/g, 'p')
    .replace(/d/g, 't')
    .replace(/j/g, 'k')
    .replace(/g/g, 'k')
    .replace(/[aeiouy]/g, '')
    .replace(/(.)\1+/g, '$1');
  // French silent endings: "Gilles" → "Gill"; "Setbon" keeps its n.
  return text.replace(/[stx]$/, '');
}

function skeleton(text) {
  return String(text || '')
    .toLowerCase()
    .split(/[^a-z]+/)
    .filter(Boolean)
    .map(skeletonWord)
    .join('');
}

// The skeleton maps g/j/k and s/c/z onto the same consonant, which is right
// inside a word but wrong at the start: "quel" (kl) would otherwise open
// "Gilfoyle" (klfl), and "c'est bon" (stpn) would open "Setbon" (stpn).
// Compare the raw first letter against the sounds the wake name can start
// with, before any skeleton collapsing.
const FIRST_SOUND = {
  g: 'gjk',
  j: 'jg',
  k: 'kgj',
  s: 'sz',
  z: 'zs',
  c: 'csz',
  f: 'fvph',
  v: 'vf',
  p: 'pb',
  b: 'bp',
  t: 'td',
  d: 'dt',
  w: 'wv',
  y: 'yi',
  i: 'iy',
  q: 'qk',
  x: 'xz',
  // Vowel-initial names take a silent h in French ASR: "Elia" -> "Hélia".
  a: 'ah',
  e: 'eh',
  o: 'oh',
  u: 'uh',
  h: 'h',
};

function firstSoundOk(word, wakeFirstLetter) {
  const first = deaccent(String(word || ''))
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '')[0] || '';
  if (!first || !wakeFirstLetter) return false;
  if (first === wakeFirstLetter) return true;
  const allowed = FIRST_SOUND[wakeFirstLetter] || wakeFirstLetter;
  return allowed.includes(first);
}

function levenshtein(a, b) {
  if (a === b) return 0;
  const m = a.length;
  const n = b.length;
  if (!m) return n;
  if (!n) return m;
  let previous = Array.from({ length: n + 1 }, (_, index) => index);
  for (let i = 1; i <= m; i += 1) {
    const current = [i];
    for (let j = 1; j <= n; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      current[j] = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + cost);
    }
    previous = current;
  }
  return previous[n];
}

// Build the spellings an ASR is likely to emit for a name. The regex is the
// fast exact path; the skeleton comparison below catches the rest.
function wakeVariants(name) {
  const base = deaccent(String(name || ''))
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
  if (!base) return [];
  const variants = new Set();
  const add = (value) => {
    const clean = String(value || '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, ' ')
      .trim();
    if (clean.length >= 2) variants.add(clean);
  };
  add(base);
  add(base.replace(/\s+/g, ''));
  add(String(name).replace(/([a-z])([A-Z])/g, '$1 $2'));
  const substitutions = [
    [/gu/g, 'g'],
    [/g/g, 'gu'],
    [/g/g, 'j'],
    [/ph/g, 'f'],
    [/f/g, 'ph'],
    [/y/g, 'i'],
    [/i/g, 'y'],
    [/oy/g, 'oi'],
    [/oi/g, 'oy'],
    [/c/g, 'k'],
    [/k/g, 'c'],
    [/qu/g, 'k'],
    [/q/g, 'k'],
    [/ll/g, 'l'],
    [/l/g, 'll'],
    [/tt/g, 't'],
    [/t/g, 'tt'],
    [/s/g, 'z'],
    [/z/g, 's'],
  ];
  for (const [pattern, replacement] of substitutions) {
    for (const value of [...variants]) {
      add(value.replace(pattern, replacement));
      if (variants.size > 240) break;
    }
    if (variants.size > 240) break;
  }
  const words = base.split(' ');
  if (words.length === 1 && base.length >= 6) {
    add(`${base.slice(0, 3)} ${base.slice(3)}`);
    add(`${base.slice(0, 4)} ${base.slice(4)}`);
  }
  for (const value of [...variants]) {
    add(value.replace(/e$/, ''));
    add(value.replace(/s$/, ''));
    add(value.replace(/t$/, ''));
  }
  // French ASR drops the final consonant cluster: "Gilfoyle" comes back as
  // "Guilfoy", "Gilfoil", "Guilfo". Without these truncated forms the regex
  // never matches and the skeleton fallback is two edits away. Strip the
  // trailing l / y / i of every variant we already have.
  for (const value of [...variants]) {
    if (value.length < 6) continue;
    if (/[lyi]$/.test(value)) add(value.slice(0, -1));
    if (/[lyi]$/.test(value.slice(0, -1))) add(value.slice(0, -2));
  }
  return [...variants].slice(0, 300);
}

export class Transcript extends EventEmitter {
  constructor(cfg) {
    super();
    this.cfg = cfg;
    this.mode = 'off'; // off | wake | live
    this.owner = readOwnerFile(); // OpenCode sessionID that explicitly started voice
    // TTS voice chosen for this session through voice_set_voice. It is an
    // entry from VOICE_CATALOG, not a global config: /voice-start clears it so
    // the agent picks a voice again, and /voice-stop clears it with the mode.
    this.voice = null;
    this.buffer = [];
    this.notes = [];
    this.pending = [];
    this.pendingTimer = null;
    this.engaged = false;
    this.pendingWake = false;
    this.pendingWakeAt = 0;
    this.lastTurn = 0;
    this.lastAddressedAt = 0;
    this.lastPartial = null;
    this.wakeName = '';
    this.wakeNames = [];
    this.wakeVariants = [];
    this.wakeSkeleton = '';
    this.wakeSkeletonTargets = [];
    this.wakeShortTargets = [];
    this.wakeFirstLetter = '';
    this.wakeRe = null;
    this.stopPhrases = cfg.stopPhrases.map((phrase) => deaccent(phrase).toLowerCase());
    this.setWakeNames([cfg.wakeName || cfg.wakeWords?.[0] || 'elia', ...(cfg.wakeAliases || [])]);
  }

  // The wake word is the agent's name, not a fixed "Elia". Called by /start
  // with the agent from the OpenCode session, so /voice-start with Gilfoyle
  // listens for "Gilfoyle", /voice-start with Elia listens for "Elia", etc.
  // Aliases let one voice session answer to several names (agent + config).
  setWakeName(name) {
    this.setWakeNames([name]);
  }

  setWakeNames(names) {
    const clean = [
      ...new Set(
        (Array.isArray(names) ? names : [names])
          .map((name) => String(name || '').trim())
          .filter(Boolean),
      ),
    ];
    if (!clean.length) return;
    this.wakeNames = clean;
    this.wakeName = clean.join(' / ');
    this.wakeVariants = [...new Set(clean.flatMap((name) => wakeVariants(name)))];
    this.wakeSkeletonTargets = clean
      .map((name) => ({
        name,
        skeleton: skeleton(name),
        firstLetter: this.normalize(name).replace(/[^a-z0-9]/g, '')[0] || '',
      }))
      .filter((entry) => entry.skeleton.length >= 3);
    this.wakeSkeleton = this.wakeSkeletonTargets[0]?.skeleton || '';
    this.wakeFirstLetter = this.wakeSkeletonTargets[0]?.firstLetter || '';
    // A short name ("Elia", "Setbon") has a skeleton too thin for the sliding
    // window, so it only matched the exact regex — and the ASR writes it many
    // ways ("Hélia", "Elya", "Elia" cut in two). These targets give it a
    // near-exact word match instead: same first sound, same length ±1, one
    // edit. "Elia" then catches "Helia" and "Elya" without opening on "elle"
    // or "école".
    this.wakeShortTargets = clean
      .map((name) => ({
        target: this.normalize(name).replace(/[^a-z0-9]/g, ''),
        firstLetter: this.normalize(name).replace(/[^a-z0-9]/g, '')[0] || '',
        skeleton: skeleton(name),
      }))
      .filter((entry) => entry.target.length >= 3 && entry.target.length <= 8 && entry.skeleton.length < 3);
    const alternatives = this.wakeVariants.length ? this.wakeVariants : clean.map((n) => this.normalize(n));
    this.wakeRe = new RegExp(`\\b(${alternatives.map(escapeRe).join('|')})\\b`, 'i');
    log(
      `wake names=${this.wakeName} variants=${alternatives.length} skeletons=${
        this.wakeSkeletonTargets.map((entry) => `${entry.name}:${entry.skeleton}`).join(',') || 'none'
      }`,
    );
  }

  setMode(mode) {
    this.mode = mode;
    if (mode === 'off') {
      this.engaged = false;
      this.pendingWake = false;
      this.pendingWakeAt = 0;
      this.owner = null;
      this.voice = null;
      writeOwnerFile(null);
      this.flush('mode-off');
      this.buffer = [];
      this.notes = [];
      this.lastAddressedAt = 0;
    }
    log(`transcript mode=${mode}`);
    this.emit('mode', { mode, owner: this.owner });
  }

  setOwner(owner) {
    const next = owner ? String(owner) : null;
    if (this.owner === next) return;
    this.owner = next;
    writeOwnerFile(next);
    log(`transcript owner=${next || 'none'}`);
    this.emit('mode', { mode: this.mode, owner: this.owner });
  }

  setVoice(voice) {
    this.voice = voice
      ? { id: voice.id, name: voice.name, gender: voice.gender, language: voice.language }
      : null;
    log(`transcript voice=${this.voice?.id || 'default'}`);
  }

  normalize(text) {
    return deaccent(text).toLowerCase().replace(/\s+/g, ' ').trim();
  }

  isWake(text) {
    const normalized = this.normalize(text);
    if (this.wakeRe?.test(normalized)) return true;
    // Short names ("Elia") are too thin for the consonant skeleton below, so
    // they get a near-exact word match: same first sound, length ±1, one edit.
    if (this.wakeShortTargets?.length) {
      const words = normalized.split(/[^a-z0-9]+/).filter(Boolean);
      for (const entry of this.wakeShortTargets) {
        for (const word of words) {
          if (Math.abs(word.length - entry.target.length) > 1) continue;
          // Same ending: "Elie" is a different first name, "Elya" is the ASR
          // spelling of "Elia". Without this, one substitution anywhere wakes.
          if (word[word.length - 1] !== entry.target[entry.target.length - 1]) continue;
          if (!firstSoundOk(word, entry.firstLetter)) continue;
          if (levenshtein(word, entry.target) <= 1) return true;
        }
      }
    }
    // The consonant-skeleton path is a fallback for ASR misspellings, not a
    // general resemblance test. On 2026-12-03 15:04 the sentence "…compte
    // Zen… Revolute… j'envoie l'argent…" woke the bot on "Gilfoyle" (klfl)
    // through the trailing "j envoie l" (knfl): one edit, no name spoken.
    // Three guards keep the fallback honest — the name must be near the start
    // of the utterance, its first word must be a real word (not "j"), and the
    // first sound must be compatible with the name. Short names ("Elia")
    // never reach this path.
    if (!this.wakeSkeletonTargets.length) return false;
    const words = normalized.split(/[^a-z0-9]+/).filter(Boolean);
    if (!words.length) return false;
    const maxWindow = Math.min(3, words.length);
    for (const target of this.wakeSkeletonTargets) {
      const minLength = target.skeleton.length - 1;
      for (let size = 1; size <= maxWindow; size += 1) {
        for (let start = 0; start + size <= words.length && start < 2; start += 1) {
          const window = words.slice(start, start + size);
          const firstWord = window[0].replace(/[^a-z0-9]/g, '');
          if (firstWord.length < 3) continue;
          if (!firstSoundOk(window[0], target.firstLetter)) continue;
          const candidate = skeleton(window.join(' '));
          if (candidate.length < minLength) continue;
          if (levenshtein(candidate, target.skeleton) <= 1) return true;
        }
      }
    }
    return false;
  }

  isStop(text) {
    const normalized = this.normalize(text);
    return this.stopPhrases.some((phrase) => normalized.includes(phrase));
  }

  push({ userId, name, speaker, channel = null, text, ts = Date.now() }) {
    const clean = (text || '').trim();
    if (!clean || this.mode === 'off') return null;
    const explicitWake = this.isWake(clean);
    // A wake word seen in a partial covers the final of the same utterance,
    // even when ASR splits "Elia" away from the sentence it introduced. The
    // 5 s expiry stops a stale partial from opening a much later utterance.
    const freshPartialWake = this.pendingWake && Date.now() - this.pendingWakeAt < 5000;
    const wake = explicitWake || freshPartialWake;
    const stop = this.isStop(clean);
    this.pendingWake = false;
    this.pendingWakeAt = 0;
    if (wake) this.engaged = true;
    // Only a turn opened by the wake word (or a stop phrase) is forwarded.
    // Everything else is buffered for the next time Elia is addressed.
    const active = wake || stop || this.engaged;
    log(`push ${name || userId} wake=${wake} eng=${this.engaged} "${clean.slice(0, 70)}"`);

    const entry = { ts, userId, name, speaker: speaker || null, channel, text: clean, wake };
    this.buffer.push(entry);
    this.trim();

    if (active) {
      // A wake utterance never absorbs an EARLIER wake utterance. Without this,
      // two back-to-back wake words merge into one turn: the first is seen only
      // in its partial (gap timer pending), then the second's explicit wake
      // flushes both lines together — one turn for two callers, so one wake is
      // silently lost (2026-12-09). Emit the pending turn first, then start a
      // fresh one for this utterance. Non-wake lines still aggregate normally.
      if (wake && this.pending.some((item) => item.wake)) this.flush('immediate');
      this.pending.push(entry);
      // An explicit "Elia" in the final flushes at once. A wake seen only in a
      // partial waits one turn gap so the whole sentence is aggregated.
      this.scheduleFlush(explicitWake || stop);
    }

    if (stop) {
      this.flush('stop');
      this.engaged = false;
      log('stop phrase heard, engagement closed');
    }

    return entry;
  }

  scheduleFlush(immediate) {
    if (this.pendingTimer) clearTimeout(this.pendingTimer);
    if (immediate) {
      this.flush('immediate');
      return;
    }
    this.pendingTimer = setTimeout(() => this.flush('gap'), this.cfg.turnGapMs);
  }

  trim() {
    const now = Date.now();
    const windowMs = now - this.cfg.contextSeconds * 1000;
    // Keep everything since the last time Elia was addressed, so a wake-up
    // after a long side conversation still carries what was said. The 30 min
    // hard cap stops an idle voice session from growing without bound.
    const sinceAddress = this.lastAddressedAt ? Math.min(windowMs, this.lastAddressedAt) : windowMs;
    const cutoff = Math.max(sinceAddress, now - 30 * 60 * 1000);
    while (this.buffer.length && this.buffer[0].ts < cutoff) this.dropOldest();

    // Hours-long meetings: cap the raw buffer by count and by characters.
    // Important lines (decisions, numbers, questions, wake/stop) are copied
    // into `notes` before being dropped, so the next wake still carries them.
    const maxEntries = this.cfg.bufferMaxEntries || 600;
    while (this.buffer.length > maxEntries) this.dropOldest();

    const maxChars = this.cfg.bufferMaxChars || 60_000;
    let chars = this.buffer.reduce((total, entry) => total + entry.text.length, 0);
    while (chars > maxChars && this.buffer.length) {
      const dropped = this.dropOldest();
      chars -= dropped.text.length;
    }
  }

  dropOldest() {
    const entry = this.buffer.shift();
    if (!entry) return { text: '' };
    if (this.isImportant(entry)) this.remember(entry);
    return entry;
  }

  isImportant(entry) {
    if (entry.wake) return true;
    const text = entry.text;
    if (text.includes('?')) return true;
    if (
      /\b(décision|decision|action|todo|deadline|budget|prix|coût|cout|deploy|déploiement|deploiement|bug|erreur|client|contrat|date|demain|lundi|mardi|mercredi|jeudi|vendredi|samedi|dimanche)\b/i.test(
        text,
      ) ||
      /à faire/i.test(text)
    ) {
      return true;
    }
    return /\d+\s*(€|euros?|%|k|m|h|min)\b/i.test(text);
  }

  remember(entry) {
    const key = this.normalize(entry.text).slice(0, 160);
    if (!key) return;
    if (this.notes.some((note) => note.key === key)) return;
    const line = `[${new Date(entry.ts).toLocaleTimeString('fr-FR')}] ${entry.name}: ${entry.text}`.slice(0, 200);
    this.notes.push({ key, line, ts: entry.ts });
    const max = this.cfg.notesMaxEntries || 20;
    if (this.notes.length > max) this.notes.splice(0, this.notes.length - max);
  }

  // Live partial hypothesis from the streaming decoder. Never buffered as a
  // final line, but a wake word seen early opens the engagement window.
  partial({ userId, name, speaker, text, audioMs = 0, channel = null }) {
    const clean = (text || '').trim();
    if (!clean || this.mode === 'off') return null;
    const wake = this.isWake(clean);
    if (wake) {
      this.pendingWake = true;
      this.pendingWakeAt = Date.now();
    }
    const event = {
      userId,
      name,
      speaker: speaker || null,
      channel,
      text: clean,
      audioMs,
      wake,
      ts: Date.now(),
      mode: this.mode,
    };
    this.lastPartial = event;
    this.emit('partial', event);
    return event;
  }

  flush(reason) {
    if (this.pendingTimer) {
      clearTimeout(this.pendingTimer);
      this.pendingTimer = null;
    }
    if (!this.pending.length) return;
    const lines = this.pending
      .map((entry) => `${entry.name}: ${entry.text}`)
      .join('\n');
    const wake = this.pending.some((entry) => entry.wake);
    const channel = this.pending.find((entry) => entry.channel)?.channel || null;
    const speakers = [];
    const seen = new Set();
    for (const entry of this.pending) {
      const key = entry.userId || entry.name;
      if (seen.has(key)) continue;
      seen.add(key);
      speakers.push(entry.speaker || { id: entry.userId, displayName: entry.name, username: null });
    }
    this.pending = [];
    this.lastPartial = null;
    const turn = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      ts: Date.now(),
      reason,
      wake,
      owner: this.owner,
      channel,
      speakers,
      text: lines,
      context: this.context(),
      engagedUntil: 0,
    };
    this.lastTurn = turn.ts;
    log(`turn id=${turn.id} owner=${turn.owner || 'none'} wake=${wake} reason=${reason} chars=${lines.length}`);
    this.emit('turn', turn);
    if (wake) this.lastAddressedAt = turn.ts;
    // The wake turn is the only forwarded turn. Close the gate as soon as it
    // is emitted so the next sentence is buffered, not injected.
    this.engaged = false;
    this.pendingWake = false;
    this.pendingWakeAt = 0;
  }

  context(seconds = this.cfg.contextSeconds) {
    const cutoff = this.lastAddressedAt || Date.now() - seconds * 1000;
    const recent = this.buffer
      .filter((entry) => entry.ts >= cutoff)
      .map((entry) => `[${new Date(entry.ts).toLocaleTimeString('fr-FR')}] ${entry.name}: ${entry.text}`);
    const notesText = this.notes.map((note) => note.line).join('\n');
    const label = notesText ? `NOTES IMPORTANTES (plus anciennes):\n${notesText}\n\nRÉCENT:\n` : '';
    const recentText = recent.join('\n');
    let text = label + recentText;
    const maxChars = this.cfg.contextMaxChars || 8000;
    if (text.length > maxChars) {
      const room = maxChars - label.length;
      if (room > 120) {
        const omitted = recentText.length - room;
        text = `${label}[… ${omitted} caractères récents omis …]\n${recentText.slice(-Math.max(0, room - 60))}`;
      } else {
        // Notes alone exceed the budget: keep the newest notes.
        text = `NOTES IMPORTANTES (tronquées):\n${notesText.slice(-Math.max(0, maxChars - 40))}`;
      }
    }
    return text;
  }

  status() {
    return {
      mode: this.mode,
      owner: this.owner,
      voice: this.voice,
      wakeName: this.wakeName,
      wakeNames: this.wakeNames,
      wakeVariants: this.wakeVariants.length,
      buffered: this.buffer.length,
      bufferChars: this.buffer.reduce((total, entry) => total + entry.text.length, 0),
      notes: this.notes.length,
      engaged: this.engaged,
      engagedUntil: 0,
      lastTurn: this.lastTurn,
      partial: this.lastPartial,
    };
  }

  recent(limit = 30) {
    return this.buffer.slice(-limit);
  }
}
