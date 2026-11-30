import Section from './Section';
import styles from './Requirements.module.css';

const REQUIREMENTS = [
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
    value:
      'Parakeet Ultra GGUF already in the Handy cache: ~/.cache/huggingface/hub/models--handy-computer--parakeet-ultra-gguf/',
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
