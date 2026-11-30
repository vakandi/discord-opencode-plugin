import type { Metadata, Viewport } from 'next';
import './globals.css';

// Absolute URLs are required for og:image. Vercel exposes the production domain at
// build time, so the card works without a hardcoded domain.
const siteUrl =
  process.env.NEXT_PUBLIC_SITE_URL ??
  (process.env.VERCEL_PROJECT_PRODUCTION_URL
    ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`
    : 'http://localhost:3000');

const title = 'discord-opencode-plugin — Discord voice bridge for OpenCode V2';
const description =
  'A Discord bot that joins a voice channel, transcribes every speaker locally on the Mac GPU, and forwards the conversation to a real OpenCode session. The agent speaks back through one tool: voice_speak.';

export const metadata: Metadata = {
  metadataBase: new URL(siteUrl),
  title,
  description,
  applicationName: 'discord-opencode-plugin',
  openGraph: {
    title: 'OpenCode, in the voice channel.',
    description:
      'Discord voice bridge for OpenCode V2. Local ASR on Metal, one speech path, no cloud transcription.',
    type: 'website',
    siteName: 'discord-opencode-plugin',
    images: [
      {
        url: '/og.png',
        width: 2400,
        height: 1260,
        alt: 'OpenCode, in the voice channel.',
      },
    ],
  },
  twitter: {
    card: 'summary_large_image',
    title: 'OpenCode, in the voice channel.',
    description:
      'Discord voice bridge for OpenCode V2. Local ASR on Metal, one speech path, no cloud transcription.',
    images: ['/og.png'],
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
