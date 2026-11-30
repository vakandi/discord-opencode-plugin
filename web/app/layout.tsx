import type { Metadata, Viewport } from 'next';
import './globals.css';

export const metadata: Metadata = {
  title: 'discord-opencode-plugin — Discord voice bridge for OpenCode V2',
  description:
    'A Discord bot that joins a voice channel, transcribes every speaker locally on the Mac GPU, and forwards the conversation to a real OpenCode session. The agent speaks back through one tool: voice_speak.',
  applicationName: 'discord-opencode-plugin',
  openGraph: {
    title: 'discord-opencode-plugin',
    description:
      'Discord voice bridge for OpenCode V2. Local ASR on Metal, one speech path, no cloud transcription.',
    type: 'website',
  },
};

export const viewport: Viewport = {
  themeColor: '#08090a',
  colorScheme: 'dark',
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
