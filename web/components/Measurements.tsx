import Section from './Section';
import styles from './Measurements.module.css';

const ROWS = [
  {
    label: 'Parakeet Ultra · 6.2 s clip',
    value: '0.6 – 1.0 s',
    note: 'full utterance decode',
  },
  {
    label: 'Parakeet Ultra · 26.4 s clip',
    value: '1.9 – 3.4 s',
    note: 'roughly 8–14× real time, depending on GPU load',
  },
  {
    label: 'Tail window · 2.5 s',
    value: '0.3 – 1.0 s',
    note: 'decoded every 800 ms while speech is active',
  },
  {
    label: 'edge-tts · first MP3 byte',
    value: '1.6 – 2.0 s',
    note: '1.9 – 2.8 s total for a short sentence',
  },
  {
    label: 'Speech end → agent injection',
    value: '~1.4 – 1.8 s',
    note: '400 ms hangover + 400 ms aggregation + ASR; the model’s own time is extra',
  },
];

export default function Measurements() {
  return (
    <Section
      id="measurements"
      index="04"
      kicker="Measured"
      title="What it costs in seconds."
      lede="These numbers come from one Apple M5 with Metal and a persistent ASR server, on French clips. They are measurements from this machine, not a hardware benchmark."
    >
      <table className={styles.table}>
        <caption className="srOnly">
          Measured latency on an Apple M5 with Metal, French speech clips
        </caption>
        <thead>
          <tr>
            <th scope="col">Measurement</th>
            <th scope="col">Result</th>
          </tr>
        </thead>
        <tbody>
          {ROWS.map((row) => (
            <tr key={row.label}>
              <th scope="row">{row.label}</th>
              <td>
                <span className={styles.value}>{row.value}</span>
                <span className={styles.note}>{row.note}</span>
              </td>
            </tr>
          ))}
        </tbody>
      </table>

      <div className={styles.notes}>
        <p>
          Qwen3-ASR 1.7B was benchmarked through the same server and the same
          clips: same French words, 8.3 s for the 26.4 s clip. It stays on disk
          as an offline, high-accuracy option — never as the live engine, and
          never loaded alongside Parakeet.
        </p>
        <p>
          The earlier “101 ms / 68×” figure came from a different measurement and
          is not used anywhere in this project.
        </p>
      </div>
    </Section>
  );
}
