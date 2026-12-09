// Tracks who is talking in the voice channel right now.
//
// Fed by the energy VAD (see Voice.onFrame/finalize), never by Discord's
// `speaking stop` flag: that flag is unreliable under DAVE and would leave a
// speaker stuck "active" forever, blocking voice_speak. The VAD only starts an
// entry on voiced frames and clears it on the configured silence hangover, so
// an entry always means sound that actually reached the receiver.
export class SpeakingTracker {
  constructor({ thresholdMs = 2000, ignore = () => false, now = Date.now } = {}) {
    this.thresholdMs = Math.max(0, Number(thresholdMs) || 0);
    this.ignore = ignore;
    this.now = now;
    this.speakers = new Map();
  }

  // Record the start of a continuous utterance. A duplicate start keeps the
  // original timestamp (the VAD may fire onset once per utterance only) but
  // refreshes the display name if a guild member fetch landed later.
  start(userId, name, at = this.now()) {
    if (!userId || this.ignore(userId)) return false;
    const existing = this.speakers.get(userId);
    if (existing) {
      if (name) existing.name = name;
      return false;
    }
    this.speakers.set(userId, {
      userId,
      name: name || `user-${String(userId).slice(-4)}`,
      startedAt: at,
    });
    return true;
  }

  stop(userId) {
    return this.speakers.delete(userId);
  }

  clear() {
    this.speakers.clear();
  }

  // Every current speaker with the continuous duration measured so far.
  current() {
    const now = this.now();
    return [...this.speakers.values()].map((speaker) => ({
      userId: speaker.userId,
      name: speaker.name,
      durationMs: Math.max(0, now - speaker.startedAt),
    }));
  }

  // The longest current speaker once their continuous speech reached the
  // threshold, or null. Used by /speak to refuse to talk over a human.
  active() {
    let active = null;
    for (const speaker of this.current()) {
      if (speaker.durationMs < this.thresholdMs) continue;
      if (!active || speaker.durationMs > active.durationMs) active = speaker;
    }
    return active;
  }

  status() {
    return {
      thresholdMs: this.thresholdMs,
      speaking: this.current(),
      active: this.active(),
    };
  }
}
