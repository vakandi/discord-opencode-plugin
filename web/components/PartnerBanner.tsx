import styles from './PartnerBanner.module.css';

// Partner placements. Kept in one place so the links can change without
// touching any other component.
export const PARTNER_URL = 'https://elia.run/';
export const TOKENS_URL = 'https://token.openbox.cl/';

type Props = {
  variant?: 'strip' | 'panel';
};

export default function PartnerBanner({ variant = 'strip' }: Props) {
  if (variant === 'strip') {
    return (
      <aside className={styles.strip} aria-label="Partner">
        <div className={`container ${styles.stripInner}`}>
          <span className={styles.tag}>
            <span className={styles.dot} aria-hidden="true" />
            partner
          </span>
          <p className={styles.stripText}>
            <strong>Elia hosts OpenCode</strong> with unlimited tokens, cloud
            or on your machine.
          </p>
          <span className={styles.stripLinks}>
            <a
              className={styles.stripLink}
              href={PARTNER_URL}
              target="_blank"
              rel="sponsored noreferrer noopener"
            >
              elia.run
              <span aria-hidden="true"> ↗</span>
            </a>
            <a
              className={styles.stripLink}
              href={TOKENS_URL}
              target="_blank"
              rel="sponsored noreferrer noopener"
            >
              token.openbox.cl
              <span aria-hidden="true"> ↗</span>
            </a>
          </span>
        </div>
      </aside>
    );
  }

  return (
    <aside className={styles.panel} aria-label="Partner">
      <div className={styles.panelBody}>
        <span className={styles.kicker}>partner · elia</span>
        <h2 className={styles.panelTitle}>
          Elia is OpenCode without token limits
        </h2>
        <p className={styles.panelText}>
          Elia is a hosted service built on OpenCode, so your sessions, tools
          and voice path stay the same. The difference is the provider:
          unlimited tokens, cloud or fully local.
        </p>
      </div>
      <div className={styles.actions}>
        <a
          className={styles.primary}
          href={PARTNER_URL}
          target="_blank"
          rel="sponsored noreferrer noopener"
        >
          elia.run
          <span aria-hidden="true"> ↗</span>
        </a>
        <a
          className={styles.secondary}
          href={TOKENS_URL}
          target="_blank"
          rel="sponsored noreferrer noopener"
        >
          token.openbox.cl
          <span aria-hidden="true"> ↗</span>
        </a>
        <span className={styles.note}>unlimited tokens · cloud or local</span>
      </div>
    </aside>
  );
}
