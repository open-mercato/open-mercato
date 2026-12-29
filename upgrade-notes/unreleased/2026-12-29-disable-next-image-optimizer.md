---
pr: 14739
---

## Disable the Next.js image optimizer (`/_next/image`) by default (#14739)

No database migration.

Open Mercato now sets `images: { unoptimized: true }` in `apps/mercato/next.config.ts`, `apps/storefront/next.config.ts`, and `packages/create-app/template/next.config.ts` so the Next.js `/_next/image` endpoint returns `404` and cannot decode user-uploaded files served from public API routes (such as `/api/storage-providers/public/...`).

- **Existing standalone apps:** add `images: { unoptimized: true }` to your app's `next.config.ts` (for example right under `distDir: '.mercato/next'`). Built-in `next/image` usages render SVGs or already opt out via `unoptimized`, so UI behavior is unchanged except that any custom raster shell logo is served at its original size.
- **If you must keep the Next.js image optimizer enabled:** configure `images.localPatterns` in `next.config.ts` to allow only static asset directories and never `/api/**`, and make sure you are running a patched Next.js release.
