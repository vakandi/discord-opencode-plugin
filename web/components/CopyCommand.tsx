'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import styles from './CopyCommand.module.css';

type State = 'idle' | 'copied' | 'failed';

type Props = {
  command: string;
  label: string;
};

export default function CopyCommand({ command, label }: Props) {
  const [state, setState] = useState<State>('idle');
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timer.current !== null) clearTimeout(timer.current);
    };
  }, []);

  const copy = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(command);
      setState('copied');
    } catch {
      setState('failed');
    }
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = setTimeout(() => setState('idle'), 2400);
  }, [command]);

  const status =
    state === 'copied'
      ? `${label} copied to clipboard.`
      : state === 'failed'
        ? 'Copy failed. Select the commands and copy them manually.'
        : '';

  return (
    <div className={styles.terminal}>
      <div className={styles.bar}>
        <span className={styles.barLabel}>{label}</span>
        <button
          type="button"
          className={styles.button}
          data-state={state}
          onClick={copy}
        >
          <span className={styles.icon} aria-hidden="true">
            {state === 'copied' ? (
              <svg viewBox="0 0 16 16" width="14" height="14" fill="none">
                <path
                  d="M2.5 8.5 6 12l7.5-8"
                  stroke="currentColor"
                  strokeWidth="1.6"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            ) : (
              <svg viewBox="0 0 16 16" width="14" height="14" fill="none">
                <rect
                  x="5.75"
                  y="5.75"
                  width="8.5"
                  height="8.5"
                  rx="1.5"
                  stroke="currentColor"
                  strokeWidth="1.4"
                />
                <path
                  d="M10.25 3.75v-.5a1.5 1.5 0 0 0-1.5-1.5h-5a1.5 1.5 0 0 0-1.5 1.5v5a1.5 1.5 0 0 0 1.5 1.5h.5"
                  stroke="currentColor"
                  strokeWidth="1.4"
                  strokeLinecap="round"
                />
              </svg>
            )}
          </span>
          <span>
            {state === 'copied'
              ? 'copied'
              : state === 'failed'
                ? 'copy failed'
                : 'copy'}
            <span className="srOnly"> {label}</span>
          </span>
        </button>
      </div>
      <pre className={styles.pre}>
        <code>{command}</code>
      </pre>
      <p className="srOnly" role="status" aria-live="polite">
        {status}
      </p>
    </div>
  );
}
