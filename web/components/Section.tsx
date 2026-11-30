import type { ReactNode } from 'react';
import styles from './Section.module.css';

type Props = {
  id: string;
  index: string;
  kicker: string;
  title: string;
  lede?: ReactNode;
  children: ReactNode;
};

export default function Section({
  id,
  index,
  kicker,
  title,
  lede,
  children,
}: Props) {
  return (
    <section id={id} className={styles.section} aria-labelledby={`${id}-title`}>
      <header className={styles.head}>
        <div className={styles.meta}>
          <span className={styles.index}>{index}</span>
          <span className={styles.kicker}>{kicker}</span>
          <span className={styles.rule} aria-hidden="true" />
        </div>
        <h2 id={`${id}-title`} className={styles.title}>
          {title}
        </h2>
        {lede ? <p className={styles.lede}>{lede}</p> : null}
      </header>
      <div className={styles.body}>{children}</div>
    </section>
  );
}
