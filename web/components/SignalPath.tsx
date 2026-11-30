import Section from './Section';
import styles from './SignalPath.module.css';

const CHAIN = [
  { name: 'Discord voice', meta: 'opus, per user' },
  { name: 'daemon', meta: '16 kHz mono' },
  { name: 'asr-server', meta: 'text' },
  { name: 'plugin', meta: 'prompt' },
  { name: 'session', meta: 'agent turn' },
];

const PROCESSES = [
  {
    index: '01',
    path: 'plugin/',
    runtime: 'Bun · TypeScript',
    role: 'OpenCode V2 server plugin',
    owns: [
      '7 commands, 7 tools',
      'session injection',
      'daemon lifecycle',
      'SSE to ctx.session.prompt',
    ],
  },
  {
    index: '02',
    path: 'daemon/',
    runtime: 'Node 24',
    role: 'Discord gateway and audio sidecar',
    owns: [
      'voice receive, opus decode',
      'energy VAD and turn aggregation',
      'wake logic and rolling buffer',
      'edge-tts streaming',
      'local HTTP API + SSE',
    ],
  },
  {
    index: '03',
    path: 'asr-server/',
    runtime: 'Rust · Metal',
    role: 'Parakeet Ultra GGUF, loaded once',
    owns: [
      '16 kHz mono PCM in',
      'transcribe-cpp 0.5.2',
      'one model per process',
      'text out over localhost',
    ],
  },
];

export default function SignalPath() {
  return (
    <Section
      id="signal-path"
      index="02"
      kicker="Architecture"
      title="Three processes, one signal path."
      lede={
        <>
          OpenCode V2 plugins run inside the OpenCode server under Bun. Discord
          voice needs native Node addons, proven under Node 24. Rather than load
          them inside Bun, the bridge is split into a sidecar daemon and a Rust
          ASR server.
        </>
      }
    >
      <ol className={styles.chain} aria-label="Audio and text path">
        {CHAIN.map((node) => (
          <li key={node.name} className={styles.node}>
            <span className={styles.nodeName}>{node.name}</span>
            <span className={styles.nodeMeta}>{node.meta}</span>
          </li>
        ))}
      </ol>

      <div className={styles.processes}>
        {PROCESSES.map((process) => (
          <article key={process.path} className={styles.process}>
            <span className={styles.index} aria-hidden="true">
              {process.index}
            </span>
            <div className={styles.processMain}>
              <div className={styles.processHead}>
                <h3 className={styles.path}>
                  <code>{process.path}</code>
                </h3>
                <span className={styles.runtime}>{process.runtime}</span>
              </div>
              <p className={styles.role}>{process.role}</p>
              <ul className={styles.owns} role="list">
                {process.owns.map((item) => (
                  <li key={item}>{item}</li>
                ))}
              </ul>
            </div>
          </article>
        ))}
      </div>

      <p className={styles.footnote}>
        One model is loaded at a time. Qwen3-ASR was benchmarked on the same
        server and kept on disk as an offline option, never loaded alongside
        Parakeet.
      </p>
    </Section>
  );
}
