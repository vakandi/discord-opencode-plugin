import Section from './Section';
import styles from './Requirements.module.css';

const REQUIREMENTS: Array<{ label: string; value: React.ReactNode }> = [
  { label: 'OS', value: 'macOS on Apple Silicon (Metal)' },
  { label: 'Node', value: 'Node 24 — the default node may be v20' },
  { label: 'Rust', value: 'cargo toolchain, for the ASR server' },
  { label: 'Media', value: 'ffmpeg, ffprobe, python3 -m edge_tts' },
  {
    label: 'Voice',
    value: '@discordjs/voice 0.19.2+ and @snazzah/davey for DAVE/E2EE',
  },
  {
    label: 'Model',
    value: (
      <>
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          className={styles.modelLogo}
          src="/handy.png"
          alt="Handy"
          width={16}
          height={16}
        />
        Parakeet Ultra GGUF already in the{' '}
        <a
          className={styles.modelLink}
          href="https://handy.computer"
          target="_blank"
          rel="noreferrer noopener"
        >
          Handy
        </a>{' '}
        cache: ~/.cache/huggingface/hub/models--handy-computer--parakeet-ultra-gguf/
      </>
    ),
  },
  {
    label: 'Token',
    value:
      'Discord bot token read from the existing ~/.config/mcp/mcp_servers.json — never copied into the repo',
  },
];

export default function Requirements() {
  return (
    <Section
      id="requirements"
      index="07"
      kicker="Requirements"
      title="What the machine needs."
      lede="The model is already on disk if Handy has run on this Mac. Everything else is a local build dependency."
    >
      <dl className={styles.list}>
        {REQUIREMENTS.map((item) => (
          <div key={item.label} className={styles.row}>
            <dt>{item.label}</dt>
            <dd>{item.value}</dd>
          </div>
        ))}
      </dl>
    </Section>
  );
}
