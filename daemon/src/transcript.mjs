import { EventEmitter } from 'node:events';
import { log } from './log.mjs';

function deaccent(text) {
  return text.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

function escapeRe(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export class Transcript extends EventEmitter {
  constructor(cfg) {
    super();
    this.cfg = cfg;
    this.mode = 'off'; // off | wake | live
    this.owner = null; // OpenCode sessionID that explicitly started voice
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
    this.wakeRe = new RegExp(`\\b(${cfg.wakeWords.map(escapeRe).join('|')})\\b`, 'i');
    this.stopPhrases = cfg.stopPhrases.map((phrase) => deaccent(phrase).toLowerCase());
  }

  setMode(mode) {
    this.mode = mode;
    if (mode === 'off') {
      this.engaged = false;
      this.pendingWake = false;
      this.pendingWakeAt = 0;
      this.owner = null;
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
    log(`transcript owner=${next || 'none'}`);
    this.emit('mode', { mode: this.mode, owner: this.owner });
  }

  normalize(text) {
    return deaccent(text).toLowerCase().replace(/\s+/g, ' ').trim();
  }

  isWake(text) {
    return this.wakeRe.test(this.normalize(text));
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

    const entry = { ts, userId, name, speaker: speaker || null, channel, text: clean, wake };
    this.buffer.push(entry);
    this.trim();

    if (active) {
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
