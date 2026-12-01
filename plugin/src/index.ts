import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HOME = os.homedir();
const RUNTIME_PATH = path.join(HOME, '.opencode', 'discord-voice', 'runtime.json');
const LOG_PATH = path.join(HOME, '.opencode', 'discord-voice', 'daemon.log');
const CONFIG_PATH = path.join(HOME, '.config', 'opencode', 'discord-voice.json');
const LOG_MAX_BYTES = Number(process.env.DISCORD_VOICE_LOG_MAX_BYTES || 5_000_000);
const LOG_KEEP_LINES = 4000;
const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SKILL_PATH = path.join(PLUGIN_ROOT, 'skills', 'discord-voice-session', 'SKILL.md');
const TEAM_SKILL_PATH = path.join(PLUGIN_ROOT, 'skills', 'team-mode', 'SKILL.md');
const BASE_SKILL_HINT = 'Charge le skill `discord-voice-session` pour le protocole de session vocale longue.';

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

// /voice-team accepts: on, off, on 4, 6, size 6, status. It returns null
// when the argument is not a team setting, so the command can show status.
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
  const child = spawn(nodeBinary(), [DAEMON_PATH, '--no-join'], {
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

export default {
  id: 'discord-voice',
  async setup(ctx: any) {
    log('plugin loaded; daemon is started on demand');
    log('ctx keys', Object.keys(ctx || {}).join(','));
    trimLog();
    const logTimer = setInterval(trimLog, 5 * 60_000);
    (logTimer as any).unref?.();
    let pinnedSession: string | null = null;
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

    const start = async (
      sessionID: string | undefined,
      channel: string | undefined,
      mode: 'live' | 'wake',
      agent?: string,
    ) => {
      const previous = bind(sessionID);
      try {
        const runtime = await ensureDaemon();
        const result = await call(runtime, '/start', {
          method: 'POST',
          body: { channel, mode, sessionID: pinnedSession, agent: agent || undefined },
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
        await ctx.session.prompt({ sessionID, text, delivery: 'steer' });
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

    const streamEvents = async () => {
      let backoff = 1000;
      while (!disposed) {
        abort = new AbortController();
        try {
          const runtime = await ensureDaemon();
          const res = await fetch(`http://127.0.0.1:${runtime.port}/events?claim=1`, {
            headers: { 'x-token': runtime.token },
            signal: abort.signal,
          });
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
                if (event.type === 'turn') await onTurn(event.turn as Turn);
                else if (event.type === 'partial') {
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
      return raw.replace(/^\/?(voice-start|voice-wake|start)\b/i, '').trim() || undefined;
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
        const wake = result?.transcript?.wakeName || input.agent || 'mon nom';
        const team = result?.team;
        await ctx.session.prompt({
          sessionID: input.sessionID,
          text: `[Système] Session vocale Discord démarrée dans ${result?.voice?.channelName || 'le salon'}. Toutes les paroles sont enregistrées ; je n’interviens que quand on m’appelle par « ${wake} », avec voice_speak. ${skillHint(team)}\n${teamProtocol(team)}`,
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

      add('voice-team', 'Enable/disable team mode and set the subagent count (default 2, minimum 2)', async (input) => {
        const raw = String(input?.prompt?.text ?? '').trim();
        // Same guard as commandArg: a replayed long prompt must not be parsed
        // as a team size. Only a short single-line argument is a setting.
        const arg = raw && !raw.includes('\n') && raw.length <= 40 ? raw : '';
        const runtime = await ensureDaemon();
        const patch = parseTeamArg(arg);
        if (!patch) {
          const result = await call(runtime, '/status');
          const team = result?.team || teamFromConfig();
          await ctx.session.prompt({
            sessionID: input.sessionID,
            text: `[Système] Mode équipe: ${team.enabled ? 'ON' : 'OFF'} — ${team.size} subagents. Utilise /voice-team on|off [taille] pour changer.`,
            delivery: 'steer',
          });
          return;
        }
        const result = await call(runtime, '/team', { method: 'POST', body: patch });
        const team = result.team;
        await ctx.session.prompt({
          sessionID: input.sessionID,
          text: `[Système] Mode équipe ${team.enabled ? 'ON' : 'OFF'} — ${team.size} subagents.\n${teamProtocol(team)}`,
          delivery: 'steer',
        });
      });

      add('voice-wake', 'Join Discord voice but only react to the wake word', async (input) => {
        const channel = commandArg(input);
        const result = await start(input.sessionID, channel, 'wake', input.agent);
        const wake = result?.transcript?.wakeName || input.agent || 'mon nom';
        const team = result?.team;
        await ctx.session.prompt({
          sessionID: input.sessionID,
          text: `[Système] Écoute vocale Discord en mode wake word dans ${result?.voice?.channelName || 'le salon'}. Réagis quand on dit « ${wake} », avec voice_speak. ${skillHint(team)}\n${teamProtocol(team)}`,
          delivery: 'steer',
        });
      });

      add('start', 'Alias of /voice-start', async (input) => {
        const channel = commandArg(input);
        const result = await start(input.sessionID, channel, 'live', input.agent);
        const wake = result?.transcript?.wakeName || input.agent || 'mon nom';
        const team = result?.team;
        await ctx.session.prompt({
          sessionID: input.sessionID,
          text: `[Système] Session vocale Discord démarrée dans ${result?.voice?.channelName || 'le salon'}. Toutes les paroles sont enregistrées ; je n’interviens que quand on m’appelle par « ${wake} », avec voice_speak. ${skillHint(team)}\n${teamProtocol(team)}`,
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
          'Speak a sentence in the Discord voice channel. Use this for every spoken reply. The text must be written for the ear, short and natural.',
        input: {
          type: 'object',
          properties: {
            text: { type: 'string', description: 'Text to say out loud' },
            tone: {
              type: 'string',
              enum: ['neutral', 'friendly', 'excited', 'angry', 'sad', 'whisper', 'boss', 'sexy'],
            },
            voice: { type: 'string', description: 'Optional edge-tts voice name or language code' },
            language: { type: 'string', description: 'Optional language code, e.g. fr or en' },
          },
          required: ['text'],
          additionalProperties: false,
        },
        async execute(input: any, context: any) {
          // Speaking never claims a session. Only /voice-start, /voice-wake
          // or voice_join may bind; otherwise any session that called
          // voice_speak once would start receiving the live transcript.
          // Recover the daemon's owner after a plugin reload.
          const owner = await recoverOwner();
          if (!owner || context?.sessionID !== owner) {
            return textResult(
              'Voice is not active in this session. Run /voice-start (or /voice-wake) in the session that should speak.',
            );
          }
          const runtime = await ensureDaemon();
          try {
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
                },
              },
              Math.min(120_000, Math.max(30_000, String(input.text).length * 400)),
            );
            return textResult(`Spoken in Discord (${result.outcome}, ${Math.round(result.duration || 0)}s).`, result);
          } catch (error) {
            return textResult(`Could not speak: ${(error as Error).message}`);
          }
        },
      });

      editor.add({
        name: 'voice_status',
        description: 'Show whether the Discord voice bot is connected and listening.',
        input: { type: 'object', properties: {}, additionalProperties: false },
        async execute(_input: any) {
          try {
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
          'Join the Discord voice channel and start listening. Omit channel to follow W into his current voice room. Both modes are wake-gated: every turn is buffered as context, only a wake-addressed turn is injected. The result includes `team` and a `hint` with the team protocol.',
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
              hint: `${skillHint(result?.team)}\n${teamProtocol(result?.team)}`,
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

