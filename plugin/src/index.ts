import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HOME = os.homedir();
const RUNTIME_PATH = path.join(HOME, '.opencode', 'discord-voice', 'runtime.json');
const LOG_PATH = path.join(HOME, '.opencode', 'discord-voice', 'daemon.log');
const CONFIG_PATH = path.join(HOME, '.config', 'opencode', 'discord-voice.json');
// This Mac has no working system resolver; the preload makes the daemon resolve
// through DoH. A plugin-spawned daemon must carry it, otherwise it starts and
// then cannot reach Discord.
const DOH_PRELOAD_PATH = path.join(HOME, '.opencode', 'discord-voice', 'doh-dns.cjs');
const LOG_MAX_BYTES = Number(process.env.DISCORD_VOICE_LOG_MAX_BYTES || 5_000_000);
const LOG_KEEP_LINES = 4000;
const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SKILL_PATH = path.join(PLUGIN_ROOT, 'skills', 'discord-voice-session', 'SKILL.md');
const TEAM_SKILL_PATH = path.join(PLUGIN_ROOT, 'skills', 'team-mode', 'SKILL.md');
const BASE_SKILL_HINT = 'Charge le skill `discord-voice-session` pour le protocole de session vocale longue.';
const VOICE_HINT =
  "Avant de parler, choisis une voix pour toute la session : appelle `voice_list` (id, genre, langue), puis `voice_set_voice` avec l'id choisi. `voice_speak` utilisera cette voix par défaut jusqu'à la fin de la session.";

// Human-readable roster of the voice channel. Injected in every start message
// so the agent knows who is in the room before the first turn arrives.
function peopleLine(members: any): string {
  const list = Array.isArray(members) ? members : [];
  if (!list.length) return 'Salon vide pour l’instant (aucun humain connecté).';
  const names = list.map((member: any) => {
    const display = member?.displayName || member?.globalName || member?.username || member?.id || 'inconnu';
    const handle =
      member?.username && String(display).toLowerCase() !== String(member.username).toLowerCase()
        ? ` (@${member.username})`
        : '';
    return `${display}${handle}`;
  });
  return `Humains dans le salon : ${names.join(', ')}.`;
}

function skillHint(team: any): string {
  return team?.enabled
    ? `${BASE_SKILL_HINT} Mode équipe actif : charge aussi \`team-mode\` et applique son protocole.`
    : BASE_SKILL_HINT;
}

// This block is injected at every /voice-start, /voice-wake and voice_join.
// It is deliberately explicit: the global team-mode skill is written for
// Devin (run_subagent), while this plugin runs in OpenCode (subagent).
function teamProtocol(team: any): string {
  if (!team?.enabled) {
    return 'MODE ÉQUIPE: OFF. Tu travailles seul, sans subagent.';
  }
  const size = Math.max(2, Number(team.size) || 2);
  return [
    `MODE ÉQUIPE: ON — ${size} subagents (minimum 2).`,
    'Tu es le lead. Utilise le skill `team-mode` pour le protocole complet ; dans OpenCode, spawn avec l’outil `subagent` (background=true), pas `run_subagent`.',
    'La session principale reste disponible pour la voix : réponds vite aux demandes simples ; délègue tout travail moyen/gros à l’inbox d’un subagent libre, ou empile sur un agent occupé.',
    'Crée `.team-mode/teams/voice-<session>/` avec `TEAM.md`, `tasks.md`, `inbox/`, `status/`.',
    'Chaque subagent documente chaque étape dans `status/<nom>.md` et `inbox/lead.md`, et vérifie `inbox/<nom>.md` + `inbox/all.md` à chaque checkpoint.',
    'Standby: une seule commande shell par cycle — `sleep 20; tail -n 12 inbox/<nom>.md; tail -n 12 inbox/all.md`. Rien → re-sleep. Message → répondre, mettre à jour le status, puis re-sleep. Pas de long raisonnement entre deux cycles vides.',
    'Toi, lead : lis `status/*.md` et `inbox/lead.md` avant de répondre sur l’avancement ; le dossier équipe est ta source.',
    'Le message de démarrage liste les humains présents ; des messages système signalent ensuite chaque arrivée ou départ. C’est du contexte, pas un appel : ne parle que si on te nomme.',
    'Ne bloque jamais la voix : les réponses vocales passent avant le travail long.',
  ].join('\n');
}

// A daemon started before team mode existed does not return `team`. Read the
// config file instead so the plugin never reports OFF by accident: the default
// is ON with the minimum viable team (2).
function teamFromConfig(): { enabled: boolean; size: number } {
  try {
    const config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')) as {
      teamMode?: unknown;
      teamSize?: unknown;
    };
    return {
      enabled: config.teamMode !== false,
      size: Math.max(2, Number(config.teamSize) || 2),
    };
  } catch {
    return { enabled: true, size: 2 };
  }
}

// /voice-team-start accepts: off, on, on 4, 6, size 6. It returns null when
// the argument is not a team setting, so the command can treat it as a channel.
function parseTeamArg(raw: string): { enabled?: boolean; size?: number } | null {
  const text = String(raw || '').trim().toLowerCase();
  if (!text || text === 'status') return null;
  if (/^(off|false|disable|0)\b/.test(text)) return { enabled: false };
  const sizeMatch = text.match(/\b(\d{1,3})\b/);
  if (sizeMatch) return { enabled: true, size: Number(sizeMatch[1]) };
  if (/^(on|true|enable|size)\b/.test(text)) return { enabled: true };
  return null;
}

// The daemon follows the owner across every mutual guild. The ID is never
// hardcoded: it comes from DISCORD_VOICE_OWNER_ID or the config file, and an
// empty value simply leaves the daemon to resolve it from its own config.
function resolveOwnerId(): string {
  if (process.env.DISCORD_VOICE_OWNER_ID) return process.env.DISCORD_VOICE_OWNER_ID;
  try {
    const config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')) as { ownerId?: unknown };
    if (typeof config.ownerId === 'string' && config.ownerId) return config.ownerId;
  } catch {
    // config is optional; the daemon has its own fallback
  }
  return '';
}

const OWNER_ID = resolveOwnerId();

// The plugin can run from the repo (plugin/src) or from an installed copy
// (~/.config/opencode/plugins-v2/discord-voice/plugin). An installed copy
// cannot infer the checkout from ../.., so repo.json or DISCORD_VOICE_REPO
// points it back at the daemon and its node_modules.
function resolveRepoRoot(): string {
  const candidates: Array<string | null | undefined> = [
    process.env.DISCORD_VOICE_REPO,
    (() => {
      try {
        const meta = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'repo.json'), 'utf8')) as {
          repoRoot?: unknown;
        };
        return typeof meta.repoRoot === 'string' ? meta.repoRoot : null;
      } catch {
        return null;
      }
    })(),
    path.resolve(PLUGIN_ROOT, '..'),
  ];
  for (const candidate of candidates) {
    if (candidate && fs.existsSync(path.join(candidate, 'daemon', 'src', 'index.mjs'))) {
      return candidate;
    }
  }
  return path.resolve(PLUGIN_ROOT, '..');
}

const REPO_ROOT = resolveRepoRoot();
const DAEMON_PATH = path.join(REPO_ROOT, 'daemon', 'src', 'index.mjs');
const NODE_CANDIDATES = [
  process.env.DISCORD_VOICE_NODE,
  '/opt/homebrew/opt/node@24/bin/node',
  '/usr/local/bin/node',
].filter((candidate): candidate is string => Boolean(candidate));

type Runtime = {
  pid: number;
  port: number;
  token: string;
  asrToken: string;
  modelPath: string;
  startedAt: number;
};

type Turn = {
  id: string;
  ts: number;
  reason: string;
  wake: boolean;
  text: string;
  context: string;
  engagedUntil: number;
  owner?: string | null;
  channel?: string | null;
  speakers?: any[];
};

type ToolResult = { content: Array<{ type: 'text'; text: string }>; metadata?: Record<string, unknown> };

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function log(...parts: unknown[]) {
  console.log('[discord-voice]', ...parts);
}

// The daemon holds the log file open with O_APPEND (spawned with stdio fd),
// so truncating and rewriting is safe: the next write still goes to the end.
// This keeps an hours-long session from filling the disk with transcript logs.
function trimLog(): void {
  try {
    const stat = fs.statSync(LOG_PATH);
    if (stat.size <= LOG_MAX_BYTES) return;
    const lines = fs.readFileSync(LOG_PATH, 'utf8').split('\n');
    fs.writeFileSync(LOG_PATH, `${lines.slice(-LOG_KEEP_LINES).join('\n')}\n`);
  } catch {
    // no log yet, or it vanished; nothing to trim
  }
}

function readRuntime(): Runtime | null {
  try {
    return JSON.parse(fs.readFileSync(RUNTIME_PATH, 'utf8')) as Runtime;
  } catch {
    return null;
  }
}

async function health(port: number): Promise<boolean> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(700) });
    if (!res.ok) return false;
    const body = (await res.json()) as { ok?: boolean };
    return Boolean(body.ok);
  } catch {
    return false;
  }
}

function nodeBinary(): string {
  for (const candidate of NODE_CANDIDATES) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return 'node';
}

let daemonStart: Promise<Runtime> | null = null;

async function ensureDaemon(): Promise<Runtime> {
  if (!daemonStart) {
    daemonStart = startDaemon().finally(() => {
      daemonStart = null;
    });
  }
  return daemonStart;
}

async function startDaemon(): Promise<Runtime> {
  const existing = readRuntime();
  if (existing && (await health(existing.port))) return existing;

  fs.mkdirSync(path.dirname(LOG_PATH), { recursive: true });
  trimLog();
  const fd = fs.openSync(LOG_PATH, 'a');
  const daemonArgs = fs.existsSync(DOH_PRELOAD_PATH)
    ? ['--require', DOH_PRELOAD_PATH, DAEMON_PATH, '--no-join']
    : [DAEMON_PATH, '--no-join'];
  const child = spawn(nodeBinary(), daemonArgs, {
    cwd: REPO_ROOT,
    detached: true,
    stdio: ['ignore', fd, fd],
    env: { ...process.env, DISCORD_VOICE_OWNER_ID: OWNER_ID },
  });
  child.unref();
  fs.closeSync(fd);

  const deadline = Date.now() + 35_000;
  while (Date.now() < deadline) {
    await sleep(400);
    const runtime = readRuntime();
    if (runtime && (await health(runtime.port))) return runtime;
  }
  throw new Error(`Discord voice daemon did not start; see ${LOG_PATH}`);
}

async function call(runtime: Runtime, route: string, init: RequestInit = {}, timeoutMs = 30_000): Promise<any> {
  const res = await fetch(`http://127.0.0.1:${runtime.port}${route}`, {
    ...init,
    headers: {
      'x-token': runtime.token,
      'content-type': 'application/json',
      ...(init.headers || {}),
    },
    body: init.body ? JSON.stringify(init.body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body?.error || `HTTP ${res.status} on ${route}`);
  return body;
}

function textResult(text: string, metadata?: Record<string, unknown>): ToolResult {
  return { content: [{ type: 'text', text }], metadata };
}

function runCommand(
  argv: string[],
  timeoutMs: number,
): Promise<{ code: number; stdout: string; stderr: string; ms: number }> {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(argv[0], argv.slice(1), { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (code: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout, stderr, ms: Date.now() - started });
    };
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // already gone
      }
    }, timeoutMs);
    child.stdout?.on('data', (chunk) => {
      stdout += String(chunk);
    });
    child.stderr?.on('data', (chunk) => {
      stderr += String(chunk);
    });
    child.on('error', (error) => {
      stderr += `\n${(error as Error).message}`;
      finish(-1);
    });
    child.on('close', (code) => finish(code ?? -1));
  });
}

// The native helper prints one JSON report per run. The agent must see, in
// plain text, whether each step really happened: VLC ready or launched,
// Discord button found/clicked, picker opened, tile found/clicked, stream
// verified. Never collapse that to "done".
function goliveSummary(report: any): string {
  const lines: string[] = [];
  const action = report?.action || 'share';
  const total = report?.timings?.totalMs;
  const ok = report?.ok === true;

  if (action === 'status') {
    lines.push(`Discord Go Live — état (${total ?? '?'} ms)`);
    lines.push(`- Direct: ${report?.streaming ? 'actif' : 'inactif'}.`);
    if (report?.shareButton?.found) {
      lines.push(
        `- Bouton « Partage ton écran »: présent (${report.shareButton.x},${report.shareButton.y}), dessus: ${report.shareButton.occludedBy}.`,
      );
    } else {
      lines.push('- Bouton « Partage ton écran »: absent.');
    }
    if (report?.vlc) {
      lines.push(`- VLC: ${report.vlc.title || '?'}${report.vlc.minimized ? ' (minimisé)' : ''}.`);
    } else {
      lines.push('- VLC: pas de fenêtre.');
    }
    return lines.join('\n');
  }

  if (action === 'stop') {
    lines.push(`Discord Go Live — arrêt ${ok ? 'OK' : 'ÉCHEC'} (${total ?? '?'} ms)`);
    if (report?.note === 'not-streaming') {
      lines.push('- Aucun direct en cours.');
    } else if (ok) {
      lines.push('- Direct arrêté (vérifié).');
    } else {
      lines.push(`- Arrêt non confirmé${report?.error ? ` (${report.error})` : ''}.`);
    }
    if (report?.occludedBy) {
      lines.push(`- Bouton masqué par ${report.occludedBy} → Discord activé puis focus restauré.`);
    }
    return lines.join('\n');
  }

  lines.push(`Discord Go Live — ${ok ? 'OK' : 'ÉCHEC'} (${total ?? '?'} ms)`);
  const vlc = report?.vlc || {};
  if (vlc.ok === true) {
    lines.push(
      `- VLC: ${vlc.action === 'already-playing' ? 'déjà en lecture' : 'lancé'} (${vlc.title || vlc.filename || '?'}), non minimisé, fenêtre placée.`,
    );
  } else {
    lines.push(`- VLC: ÉCHEC — ${vlc.error || 'fenêtre introuvable'}.`);
  }
  if (report?.discord?.pid) lines.push(`- Discord: pid ${report.discord.pid}.`);
  const share = report?.shareButton;
  if (share?.found) {
    lines.push(
      `- Bouton « Partage ton écran »: trouvé (${share.x},${share.y}) via ${share.via || '?'}${share.occludedBy ? `, masqué par ${share.occludedBy}` : ''}${share.clicked ? ', cliqué' : ', NON cliqué'}.`,
    );
  } else {
    lines.push('- Bouton « Partage ton écran »: introuvable.');
  }
  if (report?.picker) lines.push(`- Picker: ${report.picker.opened ? 'ouvert' : 'non ouvert'}.`);
  const tile = report?.tile;
  if (tile?.found) {
    lines.push(
      `- Source: tile « ${tile.title} » trouvé (${tile.x},${tile.y})${tile.occludedBy ? `, masqué par ${tile.occludedBy}` : ''}${tile.clicked ? ', cliqué' : ', NON cliqué'}.`,
    );
  } else {
    lines.push('- Source: tile introuvable.');
  }
  if (report?.verify) {
    lines.push(
      report.verify.streaming
        ? `- Vérification: direct actif (bouton « Arrêter de streamer » présent, ${report.verify.attempts} essai(s)).`
        : '- Vérification: direct NON confirmé.',
    );
  }
  if (report?.focus?.restoredTo) {
    lines.push(`- Focus: Discord activé brièvement, rendu à ${report.focus.restoredTo}.`);
  }
  if (report?.error) lines.push(`- Erreur: ${report.error}.`);
  if (report?.timings) {
    const t = report.timings;
    lines.push(
      `- Temps: VLC ${t.vlcMs ?? '?'} ms, clic partage ${t.shareClickMs ?? '?'} ms, tile ${t.tileMs ?? '?'} ms, vérif ${t.verifyMs ?? '?'} ms, total ${t.totalMs ?? '?'} ms.`,
    );
  }
  return lines.join('\n');
}

export default {
  id: 'discord-voice',
  async setup(ctx: any) {
    log('plugin loaded; daemon is started on demand');
    log('ctx keys', Object.keys(ctx || {}).join(','));
    trimLog();
    const logTimer = setInterval(trimLog, 5 * 60_000);
    (logTimer as any).unref?.();
    let pinnedSession: string | null = null;
    // Unique per setup() instance: OpenCode re-evaluates the plugin per request
    // inside one shared process, so PID alone cannot tell the instances apart.
    const instanceId = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const seen = new Set<string>();
    let disposed = false;
    let abort: AbortController | null = null;

    // Only an explicit /voice-start, /voice-wake or voice_join call may claim
    // the session. There is deliberately no "last active session" fallback:
    // that is what leaked voice turns into unrelated sessions.
    const bind = (sessionID?: string) => {
      if (!sessionID) return null;
      const previous = pinnedSession;
      pinnedSession = String(sessionID);
      return previous;
    };

    const status = async () => {
      const runtime = await ensureDaemon();
      const result = await call(runtime, '/status');
      if (!result.team) result.team = teamFromConfig();
      return result;
    };

    // Ask the daemon to make THIS session the owner if the current owner's
    // plugin instance is gone (session closed / switched away). A live owner is
    // never stolen from — the daemon decides. Returns the resulting owner.
    const claimActive = async (sessionID?: string): Promise<string | null> => {
      if (!sessionID) return null;
      try {
        const runtime = await ensureDaemon();
        const result = await call(runtime, '/active', {
          method: 'POST',
          body: { sessionID: String(sessionID), pid: process.pid, instance: instanceId },
        });
        return result?.owner ? String(result.owner) : null;
      } catch (error) {
        log('active claim failed', (error as Error).message);
        return null;
      }
    };

    // Owner of the live session for THIS caller. If the daemon's owner is
    // already this session, keep it. Otherwise try to take over — the daemon
    // only hands over when the previous owner's instance is gone, so a live
    // session is never robbed. This is what makes switching OpenCode sessions
    // seamless: the new session claims the voice instead of being refused
    // (2026-12-10).
    const resolveOwner = async (sessionID?: string): Promise<string | null> => {
      const current = await recoverOwner();
      if (sessionID && current === sessionID) return current;
      if (sessionID) {
        const claimed = await claimActive(sessionID);
        if (claimed) return claimed;
      }
      return current;
    };

    // OpenCode loads the plugin once per request, so a fresh instance starts
    // with pinnedSession=null even while the daemon still has an owner from
    // /voice-start. The daemon is the authoritative owner: recover it instead
    // of refusing to speak after a hot reload. This is not a "last active
    // session" fallback — only an owner explicitly set by /start is returned.
    const recoverOwner = async (): Promise<string | null> => {
      if (pinnedSession) return pinnedSession;
      try {
        const runtime = await ensureDaemon();
        const result = await call(runtime, '/status');
        const owner = result?.transcript?.owner || result?.owner || null;
        if (owner) {
          pinnedSession = String(owner);
          log('recovered owner', pinnedSession);
        }
        return pinnedSession;
      } catch (error) {
        log('owner recovery failed', (error as Error).message);
        return null;
      }
    };

    // The current agent name is not reliably exposed to slash commands by
    // OpenCode V2 (input.agent is often empty). The daemon keeps the name
    // chosen by /voice-reset-agent or the last /start, so read it back from
    // /status on every start: this makes /voice-start and /voice-team-start
    // apply the same identity as the reset command, automatically.
    const startAgent = async (explicit?: string): Promise<string | undefined> => {
      if (explicit) return explicit;
      try {
        const runtime = await ensureDaemon();
        const result = await call(runtime, '/status');
        const names = result?.transcript?.wakeNames;
        if (Array.isArray(names) && names.length) return String(names[0]);
        const wake = String(result?.transcript?.wakeName || '').split(' / ')[0].trim();
        return wake || undefined;
      } catch (error) {
        log('start agent lookup failed', (error as Error).message);
        return undefined;
      }
    };

    const start = async (
      sessionID: string | undefined,
      channel: string | undefined,
      mode: 'live' | 'wake',
      agent?: string,
    ) => {
      const selected = await startAgent(agent);
      const previous = bind(sessionID);
      try {
        const runtime = await ensureDaemon();
        const result = await call(runtime, '/start', {
          method: 'POST',
          body: {
            channel,
            mode,
            sessionID: pinnedSession,
            agent: selected || undefined,
            pid: process.pid,
            instance: instanceId,
          },
        });
        // A daemon started before the team-mode route existed does not return
        // `team`. Fall back to the config file (or the ON/2 default) so the
        // start prompt never tells the agent team mode is OFF by accident.
        if (!result?.team) result.team = teamFromConfig();
        log(
          'started',
          result?.voice?.channelName || 'voice',
          mode,
          'owner',
          result?.owner || 'none',
          'agent',
          result?.transcript?.wakeName || agent || 'none',
          'team',
          result?.team?.enabled ? `on/${result?.team?.size || 2}` : 'off',
        );
        return result;
      } catch (error) {
        pinnedSession = previous;
        throw error;
      }
    };

    const stop = async () => {
      const runtime = await ensureDaemon();
      const result = await call(runtime, '/stop', { method: 'POST' });
      pinnedSession = null;
      log('stopped');
      return result;
    };

    const speakerLabel = (speaker: any) => {
      if (!speaker) return null;
      const display = speaker.displayName || speaker.globalName || speaker.username || speaker.id;
      if (speaker.username && String(display).toLowerCase() !== String(speaker.username).toLowerCase()) {
        return `${display} (@${speaker.username})`;
      }
      return speaker.username ? `@${speaker.username}` : String(display);
    };

    const RULE = '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━';
    const SUB = '────────────────────────────────────────';
    const clock = (ts: number) => new Date(ts).toLocaleTimeString('fr-FR', { hour12: false });

    const injectTurn = async (sessionID: string, turn: Turn) => {
      if (disposed) return;
      const speakers = Array.isArray(turn.speakers)
        ? turn.speakers.map(speakerLabel).filter(Boolean).join(', ')
        : '';
      const room = turn.channel || 'inconnu';
      const at = clock(turn.ts || Date.now());
      const header = [
        RULE,
        ` VOCAL DISCORD — ${turn.wake ? 'APPEL DIRECT' : 'TRANSCRIPTION EN DIRECT'}`,
        ` Salon        : ${room}`,
        ` Mode         : ${turn.wake ? 'wake' : 'live'}`,
        ` Heure        : ${at}`,
        ` Participants : ${speakers || 'inconnu'}`,
        RULE,
        '',
      ];
      let body: string[];
      if (turn.wake) {
        body = [
          'CONTEXTE RÉCENT',
          SUB,
          turn.context || '(aucun contexte disponible)',
          '',
          'DERNIÈRES RÉPLIQUES',
          SUB,
          turn.text || '(aucune réplique)',
          '',
          'CONSIGNE',
          SUB,
          '- On vient de t’appeler par ton mot d’appel.',
          '- Réponds à la dernière réplique avec l’outil voice_speak.',
          '- Sois brève, naturelle, et parle français.',
          '- N’écris pas de réponse en texte seul.',
          '- Mode équipe (si actif) : délègue le travail moyen/gros ; garde la session libre pour la voix.',
        ];
      } else {
        body = [
          'DERNIÈRES RÉPLIQUES',
          SUB,
          turn.text || '(aucune réplique)',
          '',
          'CONSIGNE',
          SUB,
          '- Ceci est une transcription automatique du vocal, pas un message système.',
          '- Chaque ligne suit le format « Nom: texte ».',
          '- Si personne ne s’adresse à toi, ne réponds pas et n’appelle aucun outil.',
          '- Si tu décides de parler, appelle voice_speak. Ne réponds jamais uniquement en texte.',
        ];
      }
      const text = [...header, ...body, '', RULE].join('\n');
      try {
        // Never await the answer: session.prompt resolves only once the agent
        // has finished replying, so awaiting it here held the whole SSE stream
        // hostage. Any speech during that window sat unread in the socket and
        // the user watched his own message appear 5-20 s late (2026-12-09).
        // delivery:'steer' (not 'queue'): the wake message must land in the
        // session immediately. 'queue' parked it behind a still-running turn,
        // so the user heard nothing until the previous reply finished — the
        // message felt lost (2026-12-09). Steer injects it straight into the
        // running session so the agent reacts at once.
        const started = Date.now();
        ctx.session
          .prompt({ sessionID, text, delivery: 'steer' })
          .then(() => log(`injected ${turn.id} settled after ${Date.now() - started}ms`))
          .catch((error) => log('inject failed', (error as Error).message));
      } catch (error) {
        log('inject failed', (error as Error).message);
      }
    };

    const onTurn = async (turn: Turn) => {
      if (!turn?.id || seen.has(turn.id)) return;
      seen.add(turn.id);
      if (seen.size > 300) {
        for (const id of seen) {
          seen.delete(id);
          if (seen.size <= 200) break;
        }
      }
      // Session isolation: only the exact session that started voice may
      // receive turns. Recover the owner from the daemon first because a hot
      // reload gives this plugin instance a fresh pinnedSession=null.
      const owner = await recoverOwner();
      if (!owner) return;
      if (turn.owner !== owner) {
        log('turn ignored: owner', turn.owner || 'none', 'pinned', owner);
        return;
      }
      // Several plugin instances consume the same SSE broadcast. Claim the
      // turn in the daemon so exactly one instance injects it.
      try {
        const runtime = await ensureDaemon();
        const claim = await call(runtime, '/claim', { method: 'POST', body: { id: turn.id } });
        if (!claim?.claimed) return;
      } catch (error) {
        log('claim failed', (error as Error).message);
        return;
      }
      await injectTurn(owner, turn);
    };

    // Channel presence: the agent must know who arrives and who leaves during
    // a long session, without waiting for a wake-addressed turn to reveal it.
    // Presence is informational only — it never authorises speaking.
    const onPresence = async (presence: any) => {
      const id = presence?.id ? `presence-${presence.id}` : null;
      if (!id || seen.has(id)) return;
      seen.add(id);
      if (seen.size > 300) {
        for (const entry of seen) {
          seen.delete(entry);
          if (seen.size <= 200) break;
        }
      }
      const changes = Array.isArray(presence.changes) ? presence.changes : [];
      if (!changes.length) return;
      const owner = await recoverOwner();
      if (!owner) return;
      // Same arbitration as turns: one instance injects, the others drop it.
      try {
        const runtime = await ensureDaemon();
        const claim = await call(runtime, '/claim', { method: 'POST', body: { id } });
        if (!claim?.claimed) return;
      } catch (error) {
        log('presence claim failed', (error as Error).message);
        return;
      }
      const moved = changes
        .map((change: any) => `${speakerLabel(change?.user)} a ${change?.action === 'join' ? 'rejoint' : 'quitté'}`)
        .join(' ; ');
      const text = [
        `[Système] Vocal Discord — ${moved}.`,
        `${peopleLine(presence.members)}`,
        'Aucune action requise : ne parle que si on t’appelle par ton nom.',
      ].join('\n');
      try {
        // Presence is informational and must never interrupt a reply that is
        // already answering a wake word: queue it so it runs after that turn.
        await ctx.session.prompt({ sessionID: owner, text, delivery: 'queue' });
      } catch (error) {
        log('presence inject failed', (error as Error).message);
      }
    };

    const streamEvents = async () => {
      let backoff = 1000;
      while (!disposed) {
        abort = new AbortController();
        try {
          const runtime = await ensureDaemon();
          const res = await fetch(
            `http://127.0.0.1:${runtime.port}/events?claim=1&pid=${process.pid}&instance=${encodeURIComponent(instanceId)}`,
            {
              headers: { 'x-token': runtime.token },
              signal: abort.signal,
            },
          );
          if (!res.ok || !res.body) throw new Error(`events HTTP ${res.status}`);
          backoff = 1000;
          const reader = res.body.getReader();
          const decoder = new TextDecoder();
          let buffer = '';
          while (!disposed) {
            const { value, done } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            let index;
            while ((index = buffer.indexOf('\n\n')) >= 0) {
              const frame = buffer.slice(0, index);
              buffer = buffer.slice(index + 2);
              const line = frame.split('\n').find((entry) => entry.startsWith('data:'));
              if (!line) continue;
              try {
                const event = JSON.parse(line.slice(5).trim());
                // Handlers run detached: one slow turn (an agent that thinks
                // for 20 s) must never stop the reader from seeing the next
                // turn arrive (2026-12-09 — the message looked 20 s late).
                if (event.type === 'turn') {
                  void onTurn(event.turn as Turn).catch((error) =>
                    log('turn handler failed', (error as Error).message),
                  );
                } else if (event.type === 'presence') {
                  void onPresence(event.presence).catch((error) =>
                    log('presence handler failed', (error as Error).message),
                  );
                } else if (event.type === 'partial') {
                  const partial = event.partial || {};
                  log('partial', partial.name || '', (partial.text || '').slice(0, 90));
                }
              } catch (error) {
                log('bad event', (error as Error).message);
              }
            }
          }
        } catch (error) {
          if (disposed) return;
          log('events stream', (error as Error).message);
        }
        await sleep(backoff);
        backoff = Math.min(backoff * 2, 15_000);
      }
    };

    // A slash command's prompt text can contain the previous message when the
    // TUI replays it. Only a short single-line argument is a channel name.
    const commandArg = (input: any): string | undefined => {
      const raw = String(input?.prompt?.text ?? '').trim();
      if (!raw || raw.includes('\n') || raw.length > 80) return undefined;
      if (/^failed to run command/i.test(raw)) return undefined;
      return raw.replace(/^\/?(voice-team-start|voice-team|voice-start|voice-wake|start)\b/i, '').trim() || undefined;
    };

    await ctx.command.transform((editor) => {
      // Always register: after a plugin reload the previous instance's
      // commands can still be listed while its transform is being disposed.
      // Skipping on that stale listing is what made /voice-* disappear.
      const add = (name: string, description: string, execute: (input: any) => Promise<void>) => {
        try {
          editor.add({ name, description, execute });
        } catch (error) {
          log('command add failed', name, (error as Error).message);
        }
      };

      add('voice-start', 'Join Discord voice and start the live conversation', async (input) => {
        const channel = commandArg(input);
        const result = await start(input.sessionID, channel, 'live', input.agent);
        const wake = result?.transcript?.wakeName || result?.wakeName || 'mon nom';
        const team = result?.team;
        await ctx.session.prompt({
          sessionID: input.sessionID,
          text: `[Système] Session vocale Discord démarrée dans ${result?.voice?.channelName || 'le salon'}. Toutes les paroles sont enregistrées ; je n’interviens que quand on m’appelle par « ${wake} », avec voice_speak. ${peopleLine(result?.voice?.members)} ${skillHint(team)} ${VOICE_HINT}\n${teamProtocol(team)}`,
          delivery: 'steer',
        });
      });

      add('voice-stop', 'Leave Discord voice and stop listening', async (input) => {
        await stop();
        await ctx.session.prompt({
          sessionID: input.sessionID,
          text: '[Système] Session vocale Discord terminée. Ne parle plus dans le vocal. Si des subagents tournent encore, laisse-les finir et récupère leurs rapports dans le dossier équipe avant de conclure.',
          delivery: 'steer',
        });
      });

      add('voice-status', 'Show Discord voice status', async (input) => {
        const result = await status();
        await ctx.session.prompt({
          sessionID: input.sessionID,
          text: `[Système] Statut vocal Discord: ${JSON.stringify(result)}. Résume-le en une phrase, sans rien inventer.`,
          delivery: 'steer',
        });
      });

      add('voice-language', 'Set the voice language (fr, en, es, de, it, pt...)', async (input) => {
        const language = input.prompt?.text?.trim().toLowerCase();
        const runtime = await ensureDaemon();
        if (!language) {
          const result = await call(runtime, '/status');
          await ctx.session.prompt({
            sessionID: input.sessionID,
            text: `[Système] Langue vocale actuelle: ${result.language}. Utilise /voice-language <code> pour changer.`,
            delivery: 'steer',
          });
          return;
        }
        const result = await call(runtime, '/language', { method: 'POST', body: { language } });
        await ctx.session.prompt({
          sessionID: input.sessionID,
          text: `[Système] Langue vocale réglée sur ${result.language} (voix ${result.voice}).`,
          delivery: 'steer',
        });
      });

      add('voice-team-start', 'Join Discord voice and start live conversation with team mode enabled', async (input) => {
        const raw = String(input?.prompt?.text ?? '').trim();
        // Same guard as commandArg: a replayed long prompt must not be parsed
        // as a team size. Only a short single-line argument is a setting.
        const arg = raw && !raw.includes('\n') && raw.length <= 80 ? raw : '';
        const patch = parseTeamArg(arg);
        // A team setting (size/off) is not a channel; anything else is the
        // channel name, exactly like /voice-start.
        const channel = patch ? undefined : commandArg(input);
        const runtime = await ensureDaemon();
        await call(runtime, '/team', {
          method: 'POST',
          body: patch ? { enabled: patch.enabled ?? true, ...(patch.size ? { size: patch.size } : {}) } : { enabled: true },
        });
        const result = await start(input.sessionID, channel, 'live', input.agent);
        const wake = result?.transcript?.wakeName || result?.wakeName || 'mon nom';
        const team = result?.team || teamFromConfig();
        await ctx.session.prompt({
          sessionID: input.sessionID,
          text: `[Système] Session vocale Discord démarrée dans ${result?.voice?.channelName || 'le salon'} — mode équipe ${team.enabled ? `ON (${team.size} subagents)` : 'OFF'}. Toutes les paroles sont enregistrées ; je n’interviens que quand on m’appelle par « ${wake} », avec voice_speak. ${peopleLine(result?.voice?.members)} ${skillHint(team)} ${VOICE_HINT}\n${teamProtocol(team)}`,
          delivery: 'steer',
        });
      });

      add('voice-wake', 'Join Discord voice but only react to the wake word', async (input) => {
        const channel = commandArg(input);
        const result = await start(input.sessionID, channel, 'wake', input.agent);
        const wake = result?.transcript?.wakeName || result?.wakeName || 'mon nom';
        const team = result?.team;
        await ctx.session.prompt({
          sessionID: input.sessionID,
          text: `[Système] Écoute vocale Discord en mode wake word dans ${result?.voice?.channelName || 'le salon'}. Réagis quand on dit « ${wake} », avec voice_speak. ${peopleLine(result?.voice?.members)} ${skillHint(team)} ${VOICE_HINT}\n${teamProtocol(team)}`,
          delivery: 'steer',
        });
      });

      add('start', 'Alias of /voice-start', async (input) => {
        const channel = commandArg(input);
        const result = await start(input.sessionID, channel, 'live', input.agent);
        const wake = result?.transcript?.wakeName || result?.wakeName || 'mon nom';
        const team = result?.team;
        await ctx.session.prompt({
          sessionID: input.sessionID,
          text: `[Système] Session vocale Discord démarrée dans ${result?.voice?.channelName || 'le salon'}. Toutes les paroles sont enregistrées ; je n’interviens que quand on m’appelle par « ${wake} », avec voice_speak. ${peopleLine(result?.voice?.members)} ${skillHint(team)} ${VOICE_HINT}\n${teamProtocol(team)}`,
          delivery: 'steer',
        });
      });

      add('stop', 'Alias of /voice-stop', async (input) => {
        await stop();
        await ctx.session.prompt({
          sessionID: input.sessionID,
          text: '[Système] Session vocale Discord terminée. Si des subagents tournent encore, laisse-les finir et récupère leurs rapports dans le dossier équipe avant de conclure.',
          delivery: 'steer',
        });
      });
    });

    // Register the plugin's skills. The voice-session skill is always
    // registered. The team-mode skill is registered only if the host does not
    // already expose a skill with that name (match by id or name), because a
    // global team-mode may already be loaded by the user.
    if (typeof ctx.skill?.transform === 'function') {
      try {
        const raw = fs.readFileSync(SKILL_PATH, 'utf8');
        const content = raw.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '');
        await ctx.skill.transform((editor: any) => {
          editor.add({
            id: 'discord-voice-session',
            name: 'discord-voice-session',
            description:
              'Protocol for a live Discord voice session with Wael: fast spoken replies, wake gating, meeting memory and long-session cleanup. Load when the session is vocal.',
            autoinvoke: true,
            path: SKILL_PATH,
            content,
          });
        });
        log('skill registered: discord-voice-session');

        if (fs.existsSync(TEAM_SKILL_PATH)) {
          const teamRaw = fs.readFileSync(TEAM_SKILL_PATH, 'utf8');
          const teamContent = teamRaw.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '');
          await ctx.skill.transform((editor: any) => {
            const listed = typeof editor.list === 'function' ? Array.from(editor.list() as any) : [];
            const alreadyListed = listed.some(
              (skill: any) => skill?.name === 'team-mode' || skill?.id === 'team-mode',
            );
            const alreadyById = typeof editor.get === 'function' && Boolean(editor.get('team-mode'));
            if (alreadyListed || alreadyById) {
              log('skill already present: team-mode (plugin copy skipped)');
              return;
            }
            editor.add({
              id: 'team-mode',
              name: 'team-mode',
              description:
                'Team orchestration for OpenCode voice sessions: spawn subagents with the `subagent` tool, coordinate through a filesystem mailbox, keep the main session available, and make members document and check their inbox regularly. Default 2, minimum 2.',
              autoinvoke: true,
              path: TEAM_SKILL_PATH,
              content: teamContent,
            });
            log('skill registered: team-mode (plugin copy)');
          });
        } else {
          log('team-mode skill file missing; plugin copy not registered');
        }
      } catch (error) {
        log('skill registration failed', (error as Error).message);
      }
    } else {
      log('ctx.skill unavailable; plugin skills not registered');
    }

    await ctx.tool.transform((editor) => {
      editor.add({
        name: 'voice_speak',
        description:
          'Speak a sentence in the Discord voice channel. Use this for every spoken reply. The text must be written for the ear, short and natural. If anyone is in the VAD tracker (an utterance is open, even during its silence hangover), the tool stays waiting: it holds the call up to speakWaitMs (15 s by default) until the tracker is empty for speakGapMs, then plays your audio in that gap. Only if no gap comes before the deadline does it return ok:false with blocked:"human-speaking" (speaker, durationMs, waitedMs) — then do not spam it, wait for silence and call voice_speak again. If a human produces bargeInMs (1 s) of actually voiced speech while you are talking, your audio is cut — a cough or a short "yep" does not count. The tool then returns ok:false with blocked:"human-interrupted", heardMs (audio actually played before the cut) and humanSpokeMs (their voiced speaking time): do not retry at once, wait for silence, then call voice_speak again.',
        input: {
          type: 'object',
          properties: {
            text: { type: 'string', description: 'Text to say out loud' },
            tone: {
              type: 'string',
              enum: ['neutral', 'friendly', 'excited', 'angry', 'sad', 'whisper', 'boss', 'sexy'],
            },
            voice: {
              type: 'string',
              description:
                'Optional voice id or name from voice_list; overrides the session voice for this sentence only. Omit to use the voice set by voice_set_voice.',
            },
            language: { type: 'string', description: 'Optional language code, e.g. fr or en' },
            waitMs: {
              type: 'number',
              description:
                'Optional maximum wait in ms when a human is speaking (default: daemon speakWaitMs, 15000; max 60000). The tool waits for a silence gap and speaks in it. 0 disables the wait and returns the block immediately.',
            },
          },
          required: ['text'],
          additionalProperties: false,
        },
        async execute(input: any, context: any) {
          // Speaking never claims a session. Only /voice-start, /voice-wake
          // or voice_join may bind; otherwise any session that called
          // voice_speak once would start receiving the live transcript.
          // Recover the daemon's owner after a plugin reload.
          const owner = await resolveOwner(context?.sessionID);
          if (!owner || context?.sessionID !== owner) {
            return textResult(
              'Voice is not active in this session. Run /voice-start (or /voice-wake) in the session that should speak.',
            );
          }
          const runtime = await ensureDaemon();
          try {
            // The daemon may hold the call in the turn-taking wait before TTS
            // starts: budget the wait maximum on top of the playback estimate
            // plus a margin, or the HTTP client would abort before the gap is
            // found. With no explicit waitMs, 30 s covers the daemon default
            // (speakWaitMs 15 s) with room for a busy channel; an explicit
            // waitMs always wins so a longer configured wait still fits.
            const waitBudget = input.waitMs === undefined ? 30_000 : Math.max(0, Number(input.waitMs) || 0);
            const result = await call(
              runtime,
              '/speak',
              {
                method: 'POST',
                body: {
                  text: input.text,
                  tone: input.tone,
                  voice: input.voice,
                  language: input.language,
                  waitMs: input.waitMs,
                },
              },
              Math.min(
                180_000,
                Math.max(30_000, String(input.text).length * 400) + waitBudget + 10_000,
              ),
            );
            if (result?.blocked === 'human-speaking') {
              // A human kept the floor past the wait deadline: no gap was
              // found, nothing played. The daemon names the speaker and how
              // long it waited; the agent must not spam retries.
              return textResult(
                String(
                  result.message ||
                    'Quelqu’un parle — l’outil a attendu un trou de silence sans succès. Rappelle voice_speak quand le silence revient.',
                ),
                result,
              );
            }
            if (result?.blocked === 'human-interrupted') {
              // The bot was already talking and a human took the floor after
              // bargeInMs of real voiced speech: the daemon cut the audio.
              // Report the failure and both durations to the agent instead of
              // a success.
              return textResult(
                String(
                  result.message ||
                    `Audio coupé — quelqu’un parle. Attends la fin puis rappelle voice_speak.`,
                ),
                result,
              );
            }
            return textResult(`Spoken in Discord (${result.outcome}, ${Math.round(result.duration || 0)}s).`, result);
          } catch (error) {
            return textResult(`Could not speak: ${(error as Error).message}`);
          }
        },
      });

      editor.add({
        name: 'voice_list',
        description:
          'List the Discord TTS voices available for the session, with id, name, gender and language. Call this at the start of a voice session, then choose one with voice_set_voice. Optional language filter: fr, en, ar, es, de, it, pt.',
        input: {
          type: 'object',
          properties: {
            language: {
              type: 'string',
              description: 'Optional language prefix filter, e.g. fr, en, ar, es, de, it, pt',
            },
          },
          additionalProperties: false,
        },
        async execute(input: any) {
          try {
            const runtime = await ensureDaemon();
            const result = await call(runtime, '/voices');
            const all = Array.isArray(result.voices) ? result.voices : [];
            const filter = String(input?.language || '').trim().toLowerCase();
            const voices = filter
              ? all.filter((voice: any) => String(voice.language || '').toLowerCase().startsWith(filter))
              : all;
            if (!voices.length) {
              const languages = [...new Set(all.map((voice: any) => voice.language))].join(', ');
              return textResult(`Aucune voix pour « ${filter} ». Langues disponibles : ${languages}.`, result);
            }
            const current = result.current?.id;
            const lines = voices.map(
              (voice: any) =>
                `- ${voice.id} — ${voice.name}, ${voice.gender}, ${voice.language}${voice.id === current ? ' (voix actuelle)' : ''}`,
            );
            return textResult(
              `Voix disponibles (${voices.length}) :\n${lines.join('\n')}\n\nChoisis-en une avec voice_set_voice.`,
              { voices, current: result.current },
            );
          } catch (error) {
            return textResult(`Voice list failed: ${(error as Error).message}`);
          }
        },
      });

      editor.add({
        name: 'voice_set_voice',
        description:
          'Choose and keep the TTS voice for the current Discord voice session. Use an id or name returned by voice_list. voice_speak uses this voice by default until the session ends.',
        input: {
          type: 'object',
          properties: {
            voice: {
              type: 'string',
              description: 'Voice id or name from voice_list, e.g. fr-FR-HenriNeural or Henri',
            },
          },
          required: ['voice'],
          additionalProperties: false,
        },
        async execute(input: any, context: any) {
          const owner = await resolveOwner(context?.sessionID);
          if (!owner || context?.sessionID !== owner) {
            return textResult(
              'Voice is not active in this session. Run /voice-start (or /voice-wake) in the session that should speak.',
            );
          }
          const runtime = await ensureDaemon();
          try {
            const result = await call(runtime, '/voice', {
              method: 'POST',
              body: { voice: String(input.voice) },
            });
            return textResult(
              `Voix de la session : ${result.voice.name} (${result.voice.gender}, ${result.voice.language}) — ${result.voice.id}.`,
              result,
            );
          } catch (error) {
            return textResult(`Could not set voice: ${(error as Error).message}`);
          }
        },
      });

      editor.add({
        name: 'discord_show',
        description:
          'Show a photo, screenshot, clip or video to Wael in the Discord text channel of the live voice session. Use it instead of describing a visual in words: post the media with a caption, keep it on screen for durationSeconds, then it is deleted automatically. Requires an active voice connection (join first with voice_join or /voice-start). The bot cannot start a real screen share, so this is how Elia shows media in Discord.',
        input: {
          type: 'object',
          properties: {
            path: {
              type: 'string',
              description: 'Absolute path to a local image or video under the home directory or a temp dir',
            },
            url: { type: 'string', description: 'Public https URL of an image or video, instead of path' },
            caption: { type: 'string', description: 'Short caption above the media' },
            durationSeconds: {
              type: 'number',
              description: 'How long the media stays visible, 5 to 600 seconds (default 20)',
            },
            channel: {
              type: 'string',
              description: 'Text channel name or id; defaults to show.channel, then the voice channel category',
            },
            dryRun: { type: 'boolean', description: 'Resolve and validate without posting' },
          },
          additionalProperties: false,
        },
        async execute(input: any, context: any) {
          const owner = await resolveOwner(context?.sessionID);
          if (!owner || context?.sessionID !== owner) {
            return textResult(
              'Voice is not active in this session. Run /voice-start (or voice_join) in the session that should show media.',
            );
          }
          const runtime = await ensureDaemon();
          try {
            const result = await call(runtime, '/show', { method: 'POST', body: input }, 60_000);
            if (result.dryRun) {
              return textResult(
                `Dry run OK: ${result.kind} (${result.size} bytes) would be shown in #${result.channelName} for ${result.durationSeconds}s.`,
                result,
              );
            }
            return textResult(
              `Showing ${result.kind} in #${result.channelName} for ${result.durationSeconds}s (message ${result.messageId}), deleted at ${result.expiresAt}.`,
              result,
            );
          } catch (error) {
            return textResult(`discord_show failed: ${(error as Error).message}`);
          }
        },
      });

      editor.add({
        name: 'discord_golive',
        description:
          "Start, stop or inspect a native Discord screen share (Go Live) of a VLC window on this Mac, using Wael's own Discord client — no bot session, no logout. Returns a step-by-step report: VLC ready (or launched), Discord share button found and clicked, picker opened, source tile found and clicked, stream verified, timings, focus restoration. The helper needs Accessibility permission and VLC; macOS only.",
        input: {
          type: 'object',
          properties: {
            action: {
              type: 'string',
              enum: ['share', 'stop', 'status'],
              description: 'share (default) starts Go Live; stop ends it; status inspects the dock and VLC.',
            },
            video: {
              type: 'string',
              description: 'Absolute path of the video VLC should play and share (default /tmp/golive-live.mp4).',
            },
            timeoutMs: {
              type: 'number',
              description: 'Helper timeout in ms (default 30000, max 180000).',
            },
          },
          additionalProperties: false,
        },
        async execute(input: any) {
          const helper = path.join(REPO_ROOT, 'tools', 'native-share', 'share-vlc.sh');
          if (!fs.existsSync(helper)) {
            return textResult(
              `discord_golive: helper introuvable (${helper}). Lance tools/native-share/build.sh dans le repo.`,
            );
          }
          const action = input?.action === 'stop' || input?.action === 'status' ? input.action : 'share';
          const argv = [helper, action];
          if (action === 'share') argv.push(String(input?.video || '/tmp/golive-live.mp4'));
          const timeout = Math.min(180_000, Math.max(5_000, Number(input?.timeoutMs) || 30_000));
          const run = await runCommand(argv, timeout);
          let report: any = null;
          const lines = run.stdout.trim().split('\n');
          for (let i = lines.length - 1; i >= 0; i -= 1) {
            try {
              report = JSON.parse(lines[i]);
              break;
            } catch {
              // keep looking for the JSON line
            }
          }
          if (!report) {
            return textResult(
              `discord_golive ${action}: échec (exit ${run.code}, ${run.ms} ms).\nstdout:\n${run.stdout}\nstderr:\n${run.stderr.slice(-3000)}`,
            );
          }
          const json = report.ok === true ? '' : `\n\nJSON: ${JSON.stringify(report)}`;
          return textResult(`${goliveSummary(report)}${json}`, report);
        },
      });

      editor.add({
        name: 'voice_play',
        description:
          'Play music or any audio in the Discord voice channel where the bot is already connected. Give exactly one source: `query` (a YouTube search, e.g. "GTA San Andreas theme song"), `url` (an http(s) link yt-dlp supports) or `file` (absolute local path). The daemon resolves through yt-dlp and streams through ffmpeg, and it stops the current TTS first. Requires voice_join or /voice-start. Announce it in one short sentence BEFORE calling: any voice_speak after this call cuts the music. Resolution can take 10-20 s; the tool returns the resolved title and duration once the track is playing, not when it ends.',
        input: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'Search terms, e.g. "GTA San Andreas theme song"' },
            url: { type: 'string', description: 'http(s) URL (YouTube or another yt-dlp-supported site)' },
            file: { type: 'string', description: 'Absolute path to a local audio file' },
            volume: {
              type: 'number',
              description: 'Gain for this track (0 to 2; default from config, 0.6)',
            },
          },
          additionalProperties: false,
        },
        async execute(input: any, context: any) {
          const owner = await resolveOwner(context?.sessionID);
          if (!owner || context?.sessionID !== owner) {
            return textResult(
              'Voice is not active in this session. Run /voice-start (or voice_join) in the session that should play music.',
            );
          }
          if (!input?.query && !input?.url && !input?.file) {
            return textResult('voice_play: give one of query, url or file.');
          }
          const runtime = await ensureDaemon();
          try {
            // yt-dlp resolution (search + metadata) is the slow part: 10-20 s
            // on a cold resolver. The daemon streams while it resolves.
            const result = await call(runtime, '/play', { method: 'POST', body: input }, 45_000);
            const title = result.title
              ? `« ${result.title} »`
              : `« ${result.source || 'audio'} »`;
            const seconds = Number(result.durationSeconds);
            const length = Number.isFinite(seconds) && seconds > 0 ? ` (${Math.round(seconds)} s)` : '';
            return textResult(
              `Lecture dans #${result.channel || 'le salon'} : ${title}${length}, volume ${result.volume}.`,
              result,
            );
          } catch (error) {
            return textResult(`Could not play: ${(error as Error).message}`);
          }
        },
      });

      editor.add({
        name: 'voice_stop',
        description:
          'Stop the music and/or the TTS currently playing in the Discord voice channel, without leaving the channel. By default it stops both. Use voice_leave to disconnect from voice.',
        input: {
          type: 'object',
          properties: {
            media: { type: 'boolean', description: 'Stop the music (default true)' },
            tts: { type: 'boolean', description: 'Stop the current TTS sentence (default true)' },
          },
          additionalProperties: false,
        },
        async execute(input: any) {
          const runtime = await ensureDaemon();
          try {
            const media = input?.media !== false;
            const tts = input?.tts !== false;
            const result = await call(runtime, '/stop', { method: 'POST', body: { media, tts } }, 15_000);
            const parts: string[] = [];
            if (result.media?.stopped) {
              const title = result.media.title || result.media.source || 'piste';
              parts.push(`musique arrêtée (${title})`);
            }
            if (result.tts?.stopped) parts.push('TTS arrêté');
            return textResult(parts.length ? `${parts.join(', ')}.` : 'Rien ne jouait.', result);
          } catch (error) {
            return textResult(`Could not stop: ${(error as Error).message}`);
          }
        },
      });

      editor.add({
        name: 'discord_soundboard',
        description:
          'List or play the Discord soundboard sounds of the live voice channel, using the bot already connected to voice. Use action "list" to get every sound name and id, action "play" with a sound name or id to trigger it in the channel Wael is in. Requires an active voice connection (voice_join or /voice-start).',
        input: {
          type: 'object',
          properties: {
            action: {
              type: 'string',
              enum: ['list', 'play'],
              description: 'list (default) or play',
            },
            sound: { type: 'string', description: 'Sound name or sound id (required for play)' },
          },
          additionalProperties: false,
        },
        async execute(input: any, context: any) {
          const owner = await resolveOwner(context?.sessionID);
          if (!owner || context?.sessionID !== owner) {
            return textResult(
              'Voice is not active in this session. Run /voice-start (or voice_join) in the session that should play sounds.',
            );
          }
          const runtime = await ensureDaemon();
          try {
            if (input?.action === 'play') {
              const sound = String(input?.sound || '').trim();
              if (!sound) {
                return textResult('discord_soundboard play: "sound" required (name or id). Use action "list" first.');
              }
              const result = await call(runtime, '/soundboard', { method: 'POST', body: { sound } }, 20_000);
              return textResult(`Soundboard: « ${result.sound.name} » joué dans #${result.channel}.`, result);
            }
            const result = await call(runtime, '/soundboard', {}, 20_000);
            const sounds = result.sounds || [];
            const capacity = Number.isFinite(result.maxSounds)
              ? ` — ${sounds.length}/${result.maxSounds} slots (tier ${result.premiumTier ?? 0})`
              : '';
            if (!sounds.length) return textResult(`Soundboard: aucun son dans ce serveur${capacity}.`, result);
            const lines = sounds.map(
              (s: any) => `- ${s.name} — ${s.soundId}${s.available === false ? ' (indisponible)' : ''}`,
            );
            return textResult(`Soundboard (${sounds.length})${capacity} :\n${lines.join('\n')}`, result);
          } catch (error) {
            return textResult(`discord_soundboard failed: ${(error as Error).message}`);
          }
        },
      });

      editor.add({
        name: 'voice_status',
        description:
          'Show whether the Discord voice bot is connected and listening, plus the session voice selected with voice_set_voice.',
        input: { type: 'object', properties: {}, additionalProperties: false },
        async execute(_input: any, context: any) {
          try {
            // Checking status from a session is the first thing an agent does
            // when it wakes up; let it take the voice over if the previous
            // owner is gone, so switching sessions "just works" (2026-12-10).
            if (context?.sessionID) await claimActive(context.sessionID);
            const result = await status();
            return textResult(JSON.stringify(result, null, 2), result);
          } catch (error) {
            return textResult(`Voice status failed: ${(error as Error).message}`);
          }
        },
      });

      editor.add({
        name: 'voice_join',
        description:
          'Join the Discord voice channel and start listening. Omit channel to follow W into his current voice room. Both modes are wake-gated: every turn is buffered as context, only a wake-addressed turn is injected. After joining, call voice_list then voice_set_voice to pick the voice for the session. The result includes `team` and a `hint` with the voice and team protocol.',
        input: {
          type: 'object',
          properties: {
            channel: { type: 'string', description: 'Voice channel name or id; omit to join the channel where W is' },
            mode: { type: 'string', enum: ['live', 'wake'] },
          },
          additionalProperties: false,
        },
        async execute(input: any, context: any) {
          // start() binds and rolls back on failure. Binding here as well
          // would leave a failed join pinned to the caller.
          log(
            'voice_join context',
            JSON.stringify({ keys: Object.keys(context || {}), agent: context?.agent, sessionID: context?.sessionID }),
          );
          try {
            const result = await start(
              context.sessionID,
              input.channel,
              input.mode === 'wake' ? 'wake' : 'live',
              context?.agent,
            );
            const payload = {
              ...result,
              hint: `${VOICE_HINT}\n${skillHint(result?.team)}\n${teamProtocol(result?.team)}`,
            };
            return textResult(JSON.stringify(payload, null, 2), payload);
          } catch (error) {
            return textResult(`Voice join failed: ${(error as Error).message}`);
          }
        },
      });

      editor.add({
        name: 'voice_leave',
        description: 'Leave the Discord voice channel and stop listening.',
        input: { type: 'object', properties: {}, additionalProperties: false },
        async execute() {
          try {
            const result = await stop();
            return textResult(JSON.stringify(result, null, 2), result);
          } catch (error) {
            return textResult(`Voice leave failed: ${(error as Error).message}`);
          }
        },
      });

      editor.add({
        name: 'voice_listen',
        description: 'Pause or resume forwarding Discord speech to this session without leaving the channel.',
        input: {
          type: 'object',
          properties: { enabled: { type: 'boolean' } },
          required: ['enabled'],
          additionalProperties: false,
        },
        async execute(input: any) {
          try {
            const runtime = await ensureDaemon();
            const result = await call(runtime, '/listen', { method: 'POST', body: { enabled: input.enabled } });
            return textResult(JSON.stringify(result, null, 2), result);
          } catch (error) {
            return textResult(`Voice listen failed: ${(error as Error).message}`);
          }
        },
      });

      editor.add({
        name: 'voice_language',
        description: 'Set the language used for speech recognition and text to speech.',
        input: {
          type: 'object',
          properties: { language: { type: 'string' } },
          required: ['language'],
          additionalProperties: false,
        },
        async execute(input: any) {
          try {
            const runtime = await ensureDaemon();
            const result = await call(runtime, '/language', { method: 'POST', body: { language: input.language } });
            return textResult(JSON.stringify(result, null, 2), result);
          } catch (error) {
            return textResult(`Voice language failed: ${(error as Error).message}`);
          }
        },
      });

      editor.add({
        name: 'voice_team',
        description:
          'Read or change team mode for the voice session. `enabled` turns team mode on/off; `size` sets the number of subagents (default 2, minimum 2; 4 or 6 for bigger teams).',
        input: {
          type: 'object',
          properties: {
            enabled: { type: 'boolean', description: 'Turn team mode on or off' },
            size: { type: 'number', description: 'Number of subagents, minimum 2' },
          },
          additionalProperties: false,
        },
        async execute(input: any) {
          try {
            const runtime = await ensureDaemon();
            if (input.enabled === undefined && input.size === undefined) {
              const result = await call(runtime, '/status');
              const team = result?.team || teamFromConfig();
              return textResult(`${JSON.stringify(team, null, 2)}\n${teamProtocol(team)}`, team);
            }
            const body: any = {};
            if (typeof input.enabled === 'boolean') body.enabled = input.enabled;
            if (input.size !== undefined) body.size = Number(input.size);
            const result = await call(runtime, '/team', { method: 'POST', body });
            const team = result.team;
            return textResult(`${JSON.stringify(team, null, 2)}\n${teamProtocol(team)}`, team);
          } catch (error) {
            return textResult(`Voice team failed: ${(error as Error).message}`);
          }
        },
      });

      editor.add({
        name: 'voice_set_agent',
        description: 'Set the Discord voice wake name to an OpenCode agent name without leaving the voice channel.',
        input: {
          type: 'object',
          properties: {
            agent: { type: 'string', description: 'OpenCode agent name' },
          },
          required: ['agent'],
          additionalProperties: false,
        },
        async execute(input: any) {
          try {
            const runtime = await ensureDaemon();
            const result = await call(runtime, '/agent', {
              method: 'POST',
              body: { agent: String(input.agent) },
            });
            return textResult(`Wake name set to ${result.wakeName}.`, result);
          } catch (error) {
            return textResult(`Voice set agent failed: ${(error as Error).message}`);
          }
        },
      });

      editor.add({
        name: 'voice_context',
        description: 'Read the recent Discord voice transcript kept in memory.',
        input: { type: 'object', properties: {}, additionalProperties: false },
        async execute() {
          try {
            const runtime = await ensureDaemon();
            const result = await call(runtime, '/transcript', { method: 'GET' });
            return textResult(result.context || '(empty)', result);
          } catch (error) {
            return textResult(`Voice context failed: ${(error as Error).message}`);
          }
        },
      });
    });

    void streamEvents();

    return async () => {
      disposed = true;
      clearInterval(logTimer);
      abort?.abort();
    };
  },
};

