import Section from './Section';
import styles from './Interface.module.css';

const COMMANDS = [
  {
    name: '/voice-start',
    alias: '/start',
    description: 'Join the channel, start live conversation, pin this session.',
  },
  {
    name: '/voice-stop',
    alias: '/stop',
    description: 'Leave the channel and stop listening.',
  },
  {
    name: '/voice-wake',
    alias: null,
    description: 'Join, but only react when someone says “Elia”.',
  },
  {
    name: '/voice-status',
    alias: null,
    description: 'Connection, channel, mode, language, buffer size.',
  },
  {
    name: '/voice-language',
    alias: null,
    description: 'Set ASR + TTS language from an ISO code, persisted to config.',
  },
];

const TOOLS = [
  'voice_speak',
  'voice_status',
  'voice_join',
  'voice_leave',
  'voice_listen',
  'voice_language',
  'voice_context',
];

export default function Interface() {
  return (
    <Section
      id="interface"
      index="05"
      kicker="Interface"
      title="Five commands, seven tools."
      lede="Both are registered by the plugin, not by markdown files. The commands ship with the code and call the daemon directly."
    >
      <div className={styles.grid}>
        <div className={styles.commands}>
          <h3 className={styles.label}>Commands in the / menu</h3>
          <ul className={styles.list} role="list">
            {COMMANDS.map((command) => (
              <li key={command.name} className={styles.item}>
                <div className={styles.itemHead}>
                  <code className={styles.name}>{command.name}</code>
                  {command.alias ? (
                    <span className={styles.alias}>alias {command.alias}</span>
                  ) : null}
                </div>
                <p className={styles.description}>{command.description}</p>
              </li>
            ))}
          </ul>
        </div>

        <aside className={styles.tools} aria-label="Agent tools">
          <h3 className={styles.label}>Agent tools</h3>
          <ul className={styles.toolList} role="list">
            {TOOLS.map((tool) => (
              <li key={tool} className={styles.tool}>
                <span
                  className={styles.toolDot}
                  data-speech={tool === 'voice_speak' ? 'true' : 'false'}
                  aria-hidden="true"
                />
                <code>{tool}</code>
                {tool === 'voice_speak' ? (
                  <span className={styles.toolNote}>only speech path</span>
                ) : null}
              </li>
            ))}
          </ul>
          <p className={styles.toolsNote}>
            <code>voice_context</code> reads the rolling buffer so the agent can
            answer about something said before it was addressed.
          </p>
        </aside>
      </div>
    </Section>
  );
}
