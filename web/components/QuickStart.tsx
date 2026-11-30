import CopyCommand from './CopyCommand';
import Section from './Section';
import styles from './QuickStart.module.css';

type Step = {
  title: string;
  body: string;
  code?: string;
  copy?: boolean;
  label?: string;
};

const STEPS: Step[] = [
  {
    title: 'Install with npx',
    body: 'Installs the package globally, registers the plugin in opencode.json and seeds the config. Backs up opencode.json before touching it. It never joins voice by itself.',
    code: 'npx discord-opencode-live',
    copy: true,
    label: 'install',
  },
  {
    title: 'Point it at your server',
    body: 'The seeded config ships with a placeholder guildId. Set yours, and channel if you want to pin one. autoJoin stays false. The bot token is read from your existing MCP config, never from this package.',
    code: `{
  "guildId": "your-server-id",
  "channel": ""
}`,
  },
  {
    title: 'Build the ASR server',
    body: 'The installer compiles it when cargo is present. If it skipped the build, install Rust and run the installer again: it only builds what is missing. doctor reports what the machine lacks.',
    code: 'npx discord-opencode-live install',
    copy: true,
    label: 'build',
  },
  {
    title: 'Restart OpenCode',
    body: 'The plugin starts the daemon on first use. /voice-start is an explicit action, never a startup side effect. Then talk, and run /voice-stop to leave.',
  },
  {
    title: 'Upgrade later',
    body: 'Reads the latest version from npm, reinstalls it globally and re-registers the new path. status tells you what is installed, registered and running; uninstall removes the entry and keeps your config.',
    code: 'npx discord-opencode-live upgrade',
    copy: true,
    label: 'upgrade',
  },
];

export default function QuickStart() {
  return (
    <Section
      id="install"
      index="06"
      kicker="Install"
      title="One command, then your server id."
      lede="The package installs from npm, registers itself in OpenCode and writes its config. The ASR server still compiles on the machine that runs it, because a Metal binary is not something to ship."
    >
      <ol className={styles.steps}>
        {STEPS.map((step, i) => (
          <li key={step.title} className={styles.step}>
            <span className={styles.number} aria-hidden="true">
              {String(i + 1).padStart(2, '0')}
            </span>
            <div className={styles.content}>
              <h3 className={styles.title}>{step.title}</h3>
              <p className={styles.body}>{step.body}</p>
              {step.code && step.copy ? (
                <CopyCommand command={step.code} label={step.label ?? step.title} />
              ) : step.code ? (
                <pre className={styles.pre}>
                  <code>{step.code}</code>
                </pre>
              ) : null}
            </div>
          </li>
        ))}
      </ol>
    </Section>
  );
}
