import styles from './PartnerBanner.module.css';

// Partner placement. Kept in one constant so the link can change in a single
// place, and so no other component has to know where the traffic goes.
export const PARTNER_URL = 'https://elia.run/';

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
          <a
            className={styles.stripLink}
            href={PARTNER_URL}
            target="_blank"
            rel="sponsored noreferrer noopener"
          >
            elia.run
            <span aria-hidden="true"> ↗</span>
          </a>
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
        <span className={styles.note}>unlimited tokens · cloud or local</span>
      </div>
    </aside>
  );
}
