import styles from './Waveform.module.css';

const BARS = 88;
const STEP = 10;
const BOX = 100;

// Deterministic envelope + wobble so the markup is stable between builds.
const bars = Array.from({ length: BARS }, (_, i) => {
  const t = i / (BARS - 1);
  const envelope = 0.42 + 0.58 * Math.pow(Math.sin(Math.PI * t), 0.55);
  const wobble =
    Math.sin(i * 0.62) * 0.42 +
    Math.sin(i * 0.21 + 1.7) * 0.34 +
    Math.sin(i * 1.71 + 0.4) * 0.24;
  const amplitude = envelope * (0.2 + 0.8 * Math.abs(wobble));
  const height = Math.round((6 + amplitude * 82) * 100) / 100;
  return {
    x: i * STEP + 1,
    y: Math.round(((BOX - height) / 2) * 100) / 100,
    height,
    opacity: Math.round((0.28 + amplitude * 0.72) * 100) / 100,
  };
});

const playhead = Math.round(BARS * STEP * 0.66);

export default function Waveform() {
  return (
    <svg
      className={styles.svg}
      viewBox={`0 0 ${BARS * STEP} ${BOX}`}
      preserveAspectRatio="none"
      aria-hidden="true"
      focusable="false"
    >
      <line
        className={styles.baseline}
        x1="0"
        y1={BOX / 2}
        x2={BARS * STEP}
        y2={BOX / 2}
      />
      {bars.map((bar, i) => (
        <rect
          key={i}
          x={bar.x}
          y={bar.y}
          width={5}
          height={bar.height}
          rx={1}
          opacity={bar.opacity}
        />
      ))}
      <line
        className={styles.playhead}
        x1={playhead}
        y1="0"
        x2={playhead}
        y2={BOX}
      />
      <circle className={styles.tick} cx={playhead} cy={BOX / 2} r="3" />
    </svg>
  );
}
