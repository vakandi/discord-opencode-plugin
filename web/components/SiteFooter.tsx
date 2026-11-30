import styles from './SiteFooter.module.css';

export default function SiteFooter() {
  return (
    <footer className={styles.footer}>
      <div className="container">
        <div className={styles.top}>
          <a
            className={styles.repo}
            href="https://github.com/vakandi/discord-opencode-plugin"
            target="_blank"
            rel="noreferrer noopener"
          >
            github.com/vakandi/discord-opencode-plugin
            <span className={styles.arrow} aria-hidden="true">
              ↗
            </span>
          </a>
          <p className={styles.status}>
            <span className={styles.dot} aria-hidden="true" />
            Milestones 1–5 are proven by tests and local runs. The live
            end-to-end turn in a real channel is still the open milestone.
          </p>
        </div>

        <div className={styles.notes}>
          <p>
            Source only. The npm package ships the plugin, the daemon and the ASR
            sources; the Metal binary is compiled locally with{' '}
            <code>cargo build --release</code>, never downloaded.
          </p>
          <p>
            Captured audio is transcribed on the machine and never sent to a
            cloud ASR service. The Discord token is read from the existing MCP
            config, not from this repo.
          </p>
          <p>
            Design notes and trade-offs live in <code>PLAN.md</code>; setup and
            proofs live in <code>README.md</code>.
          </p>
        </div>

        <div className={styles.bottom}>
          <span>OpenCode V2</span>
          <span>macOS / Apple Silicon</span>
          <span>One speech path</span>
        </div>
      </div>
    </footer>
  );
}
