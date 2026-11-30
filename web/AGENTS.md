# WEB — Next.js landing page

**Purpose:** static marketing page for `discord-opencode-live`, deployed to Vercel. It is a
Next.js 15 App Router site exported as static HTML (`output: 'export'`), not a web app: no API
routes, no middleware, no server runtime.

## STRUCTURE
```
web/
├── app/               layout.tsx (metadata + OG), page.tsx (section order), globals.css
├── components/        13 components + one CSS module each (10 sections, 3 primitives); only CopyCommand is 'use client'
├── public/            hero-signal.webp, handy.png, og.png — served at /; og.png in metadata
├── next.config.ts     output: 'export', images.unoptimized, trailingSlash
└── package.json       next/react only; no Tailwind, no UI library
```

`app/page.tsx` is the composition root: Hero → Modes → SignalPath → Decisions → Measurements →
Interface → QuickStart → Requirements → PartnerBanner(panel) → SiteFooter, with a
`PartnerBanner variant="strip"` above `<main>`.

## WHERE TO LOOK
| Task | Location |
|---|---|
| Add/remove/reorder a section | `app/page.tsx` |
| Edit copy, CTA, partner link | the matching `components/*.tsx`; `PARTNER_URL` lives in `components/PartnerBanner.tsx` |
| Global tokens, typography, container | `app/globals.css` (`:root` variables) |
| Per-section layout | `components/<Name>.module.css` |
| Page metadata / OG image | `app/layout.tsx` (`siteUrl` from `VERCEL_PROJECT_PRODUCTION_URL`) |
| Static assets | `public/` (`/hero-signal.webp`, `/handy.png`, `/og.png`) |
| Build/deploy config | root `vercel.json`, `web/next.config.ts` |

## CONVENTIONS
- **Static export only.** No API routes, no middleware, no server actions, no `next/image`
  optimisation, no `next/font/google` (build must not fetch fonts).
- **CSS Modules.** One `Component.module.css` per component; global tokens in `app/globals.css`.
  No Tailwind, no styled-components, no CSS-in-JS.
- **Server components by default.** Only `CopyCommand.tsx` is `'use client'`; do not add
  `'use client'` unless a browser API is required.
- TypeScript strict (`web/tsconfig.json`), `@/*` maps to `web/*`.
- Metadata uses `VERCEL_PROJECT_PRODUCTION_URL`; local fallback is `http://localhost:3000`.
- `web/.env*.local` is gitignored and holds the Vercel OIDC token — never commit it.

## COMMANDS
```bash
cd web && npm run dev                         # http://localhost:3000
cd web && npm run build                       # -> web/out (static export)
cd web && npx serve out                       # preview the export
```
Use Node 24 for parity with the rest of the repo:
`PATH="/opt/homebrew/opt/node@24/bin:$PATH" npm run build`.

## DEPLOY
- Vercel project `discord-opencode-plugin` is linked in the gitignored `.vercel/project.json` at
  the repo root; the root `vercel.json` sets `framework: null`, `installCommand: cd web && npm install`,
  `buildCommand: cd web && npm run build`, `outputDirectory: web/out`.
- `.vercelignore` at the repo root excludes `node_modules`, `web/node_modules`, `web/.next`,
  `web/out`, `asr-server/target` and `.git`; it must be committed for git-based deploys.
- A push to `main` triggers the Vercel build. Do not deploy from the CLI unless asked.

## ANTI-PATTERNS
- **Do not add a server runtime.** `output: 'export'` fails the build on API routes, middleware
  or dynamic server features.
- **Do not use `next/image` optimisation**; `images.unoptimized` is deliberate for static export.
- **Do not add Google Fonts via `next/font/google`**; the build has no network guarantee.
- **Do not commit `web/.next/`, `web/out/`, `web/next-env.d.ts`, `web/*.tsbuildinfo` or
  `web/.env*.local`** — all are gitignored.
- **Do not edit the generated `out/`**; edit `app/`/`components/` and rebuild.
