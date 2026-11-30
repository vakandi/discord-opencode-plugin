import Hero from '@/components/Hero';
import Modes from '@/components/Modes';
import SignalPath from '@/components/SignalPath';
import Decisions from '@/components/Decisions';
import Measurements from '@/components/Measurements';
import Interface from '@/components/Interface';
import QuickStart from '@/components/QuickStart';
import Requirements from '@/components/Requirements';
import PartnerBanner from '@/components/PartnerBanner';
import SiteFooter from '@/components/SiteFooter';
import styles from './page.module.css';

const STATUS = [
  'local ASR',
  'node 24 daemon',
  'rust · metal',
  'input audio stays local',
];

export default function Page() {
  return (
    <>
      <a className="skipLink" href="#main">
        Skip to content
      </a>

      <header className={styles.header}>
        <div className={`container ${styles.headerInner}`}>
          <span className={styles.brand}>discord-opencode-plugin</span>
          <div className={styles.headerMeta}>
            <span className={styles.headerTag}>OpenCode V2</span>
            <a
              className={styles.headerLink}
              href="https://github.com/vakandi/discord-opencode-plugin"
              target="_blank"
              rel="noreferrer noopener"
            >
              github
              <span aria-hidden="true"> ↗</span>
            </a>
          </div>
        </div>
      </header>

      <div className={styles.statusBar}>
        <div className={`container ${styles.statusInner}`}>
          {STATUS.map((item, i) => (
            <span key={item} className={styles.statusItem}>
              {i === 0 ? (
                <span className={styles.statusDot} aria-hidden="true" />
              ) : null}
              {item}
            </span>
          ))}
        </div>
      </div>

      <PartnerBanner variant="strip" />

      <main id="main">
        <Hero />
        <div className="container">
          <Modes />
          <SignalPath />
          <Decisions />
          <Measurements />
          <Interface />
          <QuickStart />
          <Requirements />
          <PartnerBanner variant="panel" />
        </div>
      </main>

      <SiteFooter />
    </>
  );
}
