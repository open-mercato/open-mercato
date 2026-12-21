---
pr: 12162
spec: .ai/specs/2026-12-10-guided-tours-module.md
---

## Guided tours module (#12162)

**Additive and opt-in; no action needed unless you enable it.** New package `@open-mercato/guided-tours` (module `guided_tours`) adds standalone in-app tours and an embedded tutorial host protocol, both driven by stable UI anchors. It is disabled by default: the create-app template ships the `guided_tours` entry in `src/modules.ts` commented out. Spec: `.ai/specs/2026-12-10-guided-tours-module.md`. Docs: `apps/docs/docs/framework/guided-tours/`.

- **Enabling.** Uncomment the module (or add `{ id: 'guided_tours', from: '@open-mercato/guided-tours' }`), run `yarn generate` and `yarn db:migrate`, set `GUIDED_TOUR_ENABLED=true`, then turn on the `guided_tours.standalone` feature toggle (global or per tenant). Users need the new `guided_tours.view` feature, granted by default to `admin` and `employee`.
- **New table.** `guided_tour_states` (per-user tour progress) is created by `Migration20261210120000_guided_tours`. Run migrations only if you enable the module.
- **New environment variables** (all optional, see `.env.example`): `GUIDED_TOUR_ENABLED`, `GUIDED_TOUR_EMBEDDED_ENABLED`, `GUIDED_TOUR_ALLOWED_ORIGINS`, `GUIDED_TOUR_NAV_ALLOWLIST`, `GUIDED_TOUR_ANCHOR_TIMEOUT_MS`.
- **New convention files.** `<module>/tour-anchors.ts` (exports `tourAnchors`, via `defineTourAnchors`) and `<module>/guided-tours.ts` (exports `guidedTours`, via `defineGuidedTours`) are auto-discovered; run `yarn generate`. Anchor ids are additive-only contract surface.
- **New `DataTable` prop.** `tourAnchor?: { anchor: string; params?: (row) => TourAnchorParams }` stamps `data-tour` attributes on rows. Without it nothing changes.
- **Security headers.** `apps/mercato/next.config.ts` now omits the global `X-Frame-Options: SAMEORIGIN` header only when embedded origins are configured (`GUIDED_TOUR_EMBEDDED_ENABLED` plus a non-empty `GUIDED_TOUR_ALLOWED_ORIGINS`); the CSP `frame-ancestors` directive then lists those origins. With the defaults the headers are unchanged. Standalone apps that mirror `next.config.ts` should take the same change only if they enable embedded mode. Next.js computes these headers when the app is built and started, so set `GUIDED_TOUR_ENABLED`, `GUIDED_TOUR_EMBEDDED_ENABLED` and `GUIDED_TOUR_ALLOWED_ORIGINS` in the build and deployment environment and rebuild or restart after changing them. The effective `frame-ancestors` value is logged on the first config request.
