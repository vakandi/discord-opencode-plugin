import CopyCommand from './CopyCommand';
import Waveform from './Waveform';
import styles from './Hero.module.css';

const INSTALL = `npx discord-opencode-live`;

const STAGES = [
  { name: 'Discord voice', meta: 'opus, per user' },
  { name: 'daemon', meta: '16 kHz mono' },
  { name: 'asr-server', meta: 'Metal' },
  { name: 'session', meta: 'prompt' },
  { name: 'voice_speak', meta: 'edge-tts' },
];

export default function Hero() {
  return (
    <section className={styles.hero} aria-labelledby="hero-title">
      <div className="container">
        <p className={styles.kicker}>
          <span className={styles.kickerDot} aria-hidden="true" />
          Discord voice bridge
          <span className={styles.sep} aria-hidden="true">
            /
          </span>
          OpenCode V2
        </p>

        <h1 id="hero-title" className={styles.title}>
          OpenCode, in the voice channel.
        </h1>

        <p className={styles.pitch}>
          A bot joins a Discord voice channel, transcribes every speaker locally on
          the Mac GPU with Parakeet Ultra, and forwards the conversation to a real
          OpenCode session. The agent decides what to say and speaks back through one
          tool: <code>voice_speak</code>.
        </p>

        <div className={styles.grid}>
          <div className={styles.main}>
            <CopyCommand command={INSTALL} label="install" />
            <div className={styles.links}>
              <a
                className={styles.primaryLink}
                href="https://github.com/vakandi/discord-opencode-plugin"
                target="_blank"
                rel="noreferrer noopener"
              >
                Repository
                <span aria-hidden="true"> ↗</span>
              </a>
              <a className={styles.secondaryLink} href="#install">
                Full setup
              </a>
            </div>
          </div>

          <dl className={styles.spec}>
            <div className={styles.specRow}>
              <dt>ASR</dt>
              <dd>Parakeet Ultra · Metal</dd>
            </div>
            <div className={styles.specRow}>
              <dt>Runtime</dt>
              <dd>Node 24 daemon</dd>
            </div>
            <div className={styles.specRow}>
              <dt>Speech</dt>
              <dd>
                <code>voice_speak</code> only
              </dd>
            </div>
            <div className={styles.specRow}>
              <dt>Input</dt>
              <dd>stays on the machine</dd>
            </div>
          </dl>
        </div>

        <div className={styles.wave}>
          <Waveform />
          <ul className={styles.stages} role="list">
            {STAGES.map((stage) => (
              <li key={stage.name} className={styles.stage}>
                <span className={styles.stageName}>{stage.name}</span>
                <span className={styles.stageMeta}>{stage.meta}</span>
              </li>
            ))}
          </ul>
        </div>
      </div>
    </section>
  );
}
