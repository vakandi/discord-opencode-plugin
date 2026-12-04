import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// OpenCode V2 TUI plugin. It owns the /voice-reset-agent slash command so the
// picker is a real TUI DialogSelect, the same API the proxy plugin uses.
// The server plugin cannot render a dialog; it only exposes voice_set_agent.

const HOME = os.homedir();
const RUNTIME = path.join(HOME, ".opencode", "discord-voice", "runtime.json");
const AGENTS_DIR = path.join(HOME, ".config", "opencode", "agents");
const OPENCODE_CONFIG = path.join(HOME, ".config", "opencode", "opencode.json");

type Ctx = any;

function diskAgents(): string[] {
  const names = new Set<string>();
  try {
    for (const file of fs.readdirSync(AGENTS_DIR)) {
      if (file.endsWith(".md")) names.add(file.slice(0, -3));
    }
  } catch {}
  try {
    const config = JSON.parse(fs.readFileSync(OPENCODE_CONFIG, "utf8"));
    for (const name of Object.keys(config.agent || {})) names.add(name);
  } catch {}
  return [...names].sort((a, b) => a.localeCompare(b));
}

async function agentNames(ctx: Ctx): Promise<string[]> {
  try {
    const result = await ctx?.client?.app?.agents?.({ directory: ctx?.location?.directory });
    const list = result?.data ?? result;
    if (Array.isArray(list)) {
      const names = list
        .filter((agent: any) => agent?.name && !agent?.hidden)
        .map((agent: any) => String(agent.name));
      if (names.length) return [...new Set(names)].sort((a, b) => a.localeCompare(b));
    }
  } catch {}
  return diskAgents();
}

function runtime(): { port: number; token: string } | null {
  try {
    const data = JSON.parse(fs.readFileSync(RUNTIME, "utf8"));
    const port = Number(data.port);
    const token = String(data.token || "");
    return port && token ? { port, token } : null;
  } catch {
    return null;
  }
}

async function currentWake(): Promise<string | undefined> {
  const rt = runtime();
  if (!rt) return undefined;
  try {
    const response = await fetch(`http://127.0.0.1:${rt.port}/status`, {
      headers: { "x-token": rt.token },
    });
    const data: any = await response.json();
    return data?.transcript?.wakeNames?.[0] || String(data?.transcript?.wakeName || "").split(" / ")[0] || undefined;
  } catch {
    return undefined;
  }
}

async function setWake(agent: string): Promise<string> {
  const rt = runtime();
  if (!rt) throw new Error("daemon runtime.json missing");
  const response = await fetch(`http://127.0.0.1:${rt.port}/agent`, {
    method: "POST",
    headers: { "x-token": rt.token, "content-type": "application/json" },
    body: JSON.stringify({ agent }),
  });
  const data: any = await response.json().catch(() => ({}));
  if (!response.ok || !data?.ok) throw new Error(data?.error || `HTTP ${response.status}`);
  return String(data.wakeName || agent);
}

async function openPicker(ctx: Ctx): Promise<void> {
  const names = await agentNames(ctx);
  if (!names.length) {
    ctx.ui.toast.show({ variant: "error", title: "Voice agent", message: "No OpenCode agent found." });
    return;
  }
  const current = await currentWake();
  const options = names.map((name) => ({
    title: name,
    description: name === current ? "current wake name" : "",
    value: name,
  }));
  const choice = await ctx.ui.dialog.select({
    title: "Voice wake agent",
    placeholder: "filter agents…",
    options,
    ...(current ? { current } : {}),
  });
  if (choice === undefined) return;
  try {
    const wake = await setWake(String(choice));
    ctx.ui.toast.show({ variant: "success", title: "Voice agent", message: `Wake name set to ${wake}.` });
  } catch (error) {
    ctx.ui.toast.show({ variant: "error", title: "Voice agent", message: String((error as Error).message || error) });
  }
}

export default {
  id: "discord-voice.tui",
  setup(ctx: Ctx) {
    const removeLayer = ctx.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "voice.reset-agent",
          title: "Voice wake agent",
          group: "Plugin",
          palette: true,
          slash: { name: "voice-reset-agent" },
          run: async () => {
            await openPicker(ctx);
          },
        },
      ],
    }));
    return () => {
      if (typeof removeLayer === "function") removeLayer();
    };
  },
};
