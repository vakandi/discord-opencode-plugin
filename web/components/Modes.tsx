import Section from './Section';
import styles from './Modes.module.css';

export default function Modes() {
  return (
    <Section
      id="modes"
      index="01"
      kicker="Listening modes"
      title="Two ways to be in the channel."
      lede="The bot stays connected until /voice-stop. The mode decides what actually reaches the agent."
    >
      <div className={styles.rows}>
        <article className={styles.row}>
          <div className={styles.head}>
            <span className={styles.marker} aria-hidden="true" />
            <h3 className={styles.name}>live</h3>
            <code className={styles.command}>/voice-start</code>
            <span className={styles.alias}>alias /start</span>
          </div>
          <p className={styles.claim}>
            Every finished human turn is queued to the pinned session.
          </p>
          <p className={styles.body}>
            Turns are aggregated by a 400 ms speech gap, so a quick exchange
            becomes one prompt instead of three. While someone is still talking,
            the last 2.5 s are decoded every 800 ms and published as{' '}
            <code>partial</code> events. Partials never wake the agent: only the
            finished utterance does.
          </p>
        </article>

        <article className={styles.row}>
          <div className={styles.head}>
            <span className={styles.marker} aria-hidden="true" />
            <h3 className={styles.name}>wake</h3>
            <code className={styles.command}>/voice-wake</code>
            <span className={styles.alias}>no alias</span>
          </div>
          <p className={styles.claim}>
            Only when someone says “Elia”.
          </p>
          <p className={styles.body}>
            Chatter stays in a rolling buffer in RAM. Saying “Elia” flushes the
            last 3 minutes into the session as context and opens a 120 s
            engagement window, extended by speech. Stop phrases close it. Nothing
            is sent to the agent while people talk to each other.
          </p>
        </article>
      </div>

      <p className={styles.note}>
        The bot’s own audio is never subscribed to, so there is no
        self-transcription loop. Human speech also stops playback: barge-in is
        immediate.
      </p>
    </Section>
  );
}
