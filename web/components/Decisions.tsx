import Section from './Section';
import styles from './Decisions.module.css';

const DECISIONS = [
  {
    index: '01',
    title: 'Audio never leaves the machine.',
    body: (
      <>
        Opus is decoded and resampled locally, Parakeet runs on the Metal GPU,
        and the rolling transcript lives in RAM only. TTS streams from edge-tts
        to the player without writing a file; the file-based fallback deletes
        its temp directory after playback.
      </>
    ),
  },
  {
    index: '02',
    title: 'Speaker identity comes from the transport layer.',
    body: (
      <>
        Discord delivers one independent PCM stream per user, so the speaker is
        known before any model runs. No diarization. Every{' '}
        <code>partial</code> and every <code>turn</code> carries a speaker
        object and the voice channel name.
      </>
    ),
  },
  {
    index: '03',
    title: 'Exactly one speech path.',
    body: (
      <>
        The only way the bot speaks is the <code>voice_speak</code> tool.
        Assistant text is never parsed or auto-spoken, so it cannot double-speak
        or talk over itself. The agent decides when to speak; the tool does the
        rest.
      </>
    ),
  },
  {
    index: '04',
    title: 'Energy VAD, not Discord’s speaking stop.',
    body: (
      <>
        The <code>speaking stop</code> event never fired reliably under DAVE and
        left utterances open forever. Segmentation is an energy VAD: adaptive
        noise floor, 60 ms onset, 200 ms pre-roll, 400 ms silence hangover, 28 s
        cap.
      </>
    ),
  },
];

export default function Decisions() {
  return (
    <Section
      id="decisions"
      index="03"
      kicker="Design decisions"
      title="Four choices that shape everything."
      lede="These are the constraints the rest of the code follows. Each one removes a failure mode rather than adding a feature."
    >
      <ol className={styles.list}>
        {DECISIONS.map((item) => (
          <li key={item.index} className={styles.item}>
            <span className={styles.index} aria-hidden="true">
              {item.index}
            </span>
            <div className={styles.content}>
              <h3 className={styles.title}>{item.title}</h3>
              <p className={styles.body}>{item.body}</p>
            </div>
          </li>
        ))}
      </ol>
    </Section>
  );
}
