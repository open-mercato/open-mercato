# Execution Plan — Per-Tenant Branding (Enterprise)

- **Source doc:** `.ai/specs/enterprise/2026-11-13-per-tenant-branding.md`
- **Issue:** #7317
- **Spec PR:** #9436 (merged; design-only)
- **Branch:** `feat/per-tenant-branding`
- **Base branch:** `main`
- **Engine:** `om-auto-create-pr (steps: 17, --loop: no)`
- **Risk:** `risk-medium` · **Priority:** `priority-medium`

## Goal

Implement the Enterprise `branding_profiles` module and the minimal additive, no-op-by-default OSS `tenantBrandingProvider` seam so multi-tenant Open Mercato deployments can configure a tenant product name, light/dark raster logos, and WCAG-validated primary/accent colors with live preview and server-side first-paint rendering across backend, portal, and login shells — fully offline.

## Scope

- **Phase 1 — OSS seam (inert by default):**
  - Move `BrandStyle` schema/type/WCAG/CSS helpers to `@open-mercato/shared/lib/branding/brand-style` (with `selectorPrefix` support) and re-export from `@open-mercato/ui/theme/brand-style`; gallery preview (`BrandStyleRuntime`) passes `selectorPrefix: 'html'`.
  - Add `@open-mercato/shared/lib/branding/tenantBranding` (`TenantBranding`, `TenantBrandingProvider`, `noopTenantBrandingProvider`, `resolveTenantBranding`, `invalidateTenantBrandingCache`, `projectTenantBrandingToChromeBrand`) with `runWithCacheTenant` scoping, 2 s timeout, 30 s circuit breaker, telemetry runtime error reporting, field-level sanitization, protocol-relative path rejection, and strict `logo: null` style enforcement.
  - Register `tenantBrandingProvider: asValue(noopTenantBrandingProvider)` in `packages/shared/src/lib/di/container.ts` (both process root and legacy container).
  - Add `@open-mercato/ui/theme/TenantBrandStyle`, update `BackendChromeBrand` (`darkLogo`), `BackendChromePayload` (`tenantBranding`), `AppShell` (`initialBrand`, SSR-authoritative identity, light/dark logo switching, `unoptimized`), `PortalLayoutShell` / `PortalShell` (`branding` prop), and `LoginPage` (`branding` prop).
  - Append optional container injection to `getAuthFromCookies` / `resolveAuthFromCookiesDetailed` / `getStaffAuthForServerRender` so backend layout creates one request container shared across cookie auth and branding.
  - Wire `GET /api/auth/admin/nav`, `apps/mercato/src/app/(backend)/backend/layout.tsx`, `(frontend)/layout.tsx`, and `login/page.tsx`, mirroring app files into `packages/create-app/template` (`yarn template:sync:fix`).
- **Phase 2 — Enterprise `branding_profiles` data, provider, commands & API:**
  - Scaffold `packages/enterprise/src/modules/branding_profiles/` (`index.ts`, `acl.ts`, `setup.ts`, `events.ts`, `data/entities.ts`, `data/validators.ts`, `lib/palette.ts`, `lib/logo.ts`, `lib/provider.ts`, `di.ts`, `commands/profile.ts`, `api/profile/route.ts`, `api/logo/[tenantId]/[variant]/route.ts`, migrations + snapshot).
  - Enable `branding_profiles` in `apps/mercato/src/modules.ts` base `OM_ENABLE_ENTERPRISE_MODULES` list.
  - Implement write-once `branding_logo_assets` with replay-aware, serialized cleanup retention (`TC-BRAND-013`) and post-commit tenant-scoped resolver + nav cache invalidation (`TC-BRAND-014`).
- **Phase 3 — Admin settings UI:**
  - Server page `backend/branding/page.meta.ts` + `page.tsx`, route-local client leaves (`BrandingEditor.tsx`, `BrandingPreview.tsx`, split field leaves ≤ 300 LOC each) with `CrudForm`, optimistic locking, contrast table, Save gating, confirmation dialog for reset, keyboard shortcuts, and 5-locale i18n (`en`, `pl`, `de`, `es`, `ko`).
- **Phase 4 — Integration tests, hardening, docs & browser QA:**
  - Offline Playwright integration tests `TC-BRAND-001` through `TC-BRAND-014`.
  - Docs page, `UPGRADE_NOTES.md`, enterprise specs README check.
  - Full validation gate, client-boundary check, production bundle comparison, independent code review pass, and real browser QA screenshots posted inline on the PR.

## Non-goals

- Favicon, e-mail templates, custom web fonts, custom CSS, SVG logos, organization-level overrides, or host-to-tenant domain mapping (all explicitly out of scope for v1 per spec Q3/Q5/Q7/Q10).
- Any external network/CDN calls at render, save, or test time.
- Modifying design-system governance files (`globals.css`, `.ai/ds-rules.md`, etc.).

## Risks

- Shell regressions when no provider is registered → mitigated by no-op default, optional props, byte-identical nav `brand` snapshot tests, and `TC-BRAND-012`.
- Cross-tenant branding leaks or stale caches → mitigated by `runWithCacheTenant` scoping, tenant-specific tags (`tenant-branding:{tenantId}`, `nav:sidebar:tenant:{tenantId}`), authoritative SSR identity, and `TC-BRAND-007` / `TC-BRAND-014`.
- Stored XSS / CSS injection on anonymous login → mitigated by raster-only magic-byte validation, `nosniff` + sandbox CSP on logo route, and strict allow-listed hex-only `brandStyleCss` serialization.
- Extra request container overhead → mitigated by additive container injection into cookie auth and container construction-count tests.
- Shared-file coordination with concurrent #5423 work → isolated worktree on clean `origin/main`, minimal localized edits in shared registries/layouts.

## Progress

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: OSS seam (inert by default)

- [x] 1.1 Create shared `brand-style.ts`, `tenantBranding.ts`, identity projection, and unit tests — 5849c03120
- [x] 1.2 Register no-op `tenantBrandingProvider` in DI, add `darkLogo`/`tenantBranding` chrome types, and add optional container injection to cookie auth — e3fbc9e5d3
- [x] 1.3 Re-export `brand-style` in UI, update `BrandStyleRuntime` (`html` prefix), add `TenantBrandStyle`, and wire `AppShell` and `PortalLayoutShell`/`PortalShell` with RTL tests — 3c3f5a0ccd
- [x] 1.4 Wire `GET /api/auth/admin/nav` (`tenantBranding` without altering `brand`) and `LoginPage` (`branding` prop) with unit tests — 34b1be3f42
- [x] 1.5 Wire `apps/mercato` backend layout, portal layout, and login page with single-container auth/branding and mirror into `create-app` template — ddc8648e91
- [x] 1.6 Run Phase 1 targeted validation (`yarn generate`, `yarn build:packages`, `yarn typecheck`, `yarn test`) — 1de7227083

### Phase 2: Enterprise data, provider, API

- [x] 2.1 Scaffold `branding_profiles` module metadata, ACL, setup, events, entities, logo decoder, and 5-locale i18n — 3b82a602a9
- [x] 2.2 Implement `lib/palette.ts`, `data/validators.ts`, `lib/provider.ts`, and `di.ts` override with unit tests — a34b7ef298
- [x] 2.3 Implement undoable `commands/profile.ts` (post-commit tenant-scoped cache invalidation, serialized replay-safe asset cleanup) and unit tests — af1055a10b
- [x] 2.4 Implement `api/profile/route.ts` (GET/PUT/DELETE, mutation guards, optimistic lock, openApi) and public `api/logo/[tenantId]/[variant]/route.ts` — efe80205cf
- [x] 2.5 Enable `branding_profiles` in `apps/mercato/src/modules.ts`, run `yarn generate` and `yarn db:generate` (branding tables migration + snapshot only) — c90b469962

### Phase 3: Admin settings page

- [x] 3.1 Implement server `backend/branding/page.meta.ts` + `page.tsx` and route-local `BrandingEditor.tsx` (CrudForm, logos, colors, contrast table, Save gating, reset dialog, shortcuts) — be17353f73
- [x] 3.2 Implement `BrandingPreview.tsx` (Login/Backend/Portal × Light/Dark scoped CSS variables) and component tests — 6ffe35a937
- [x] 3.3 Complete i18n checks (`yarn i18n:check-sync`, `yarn i18n:check-usage`) and verify client-leaf LOC budgets — 6ffe35a937

### Phase 4: Integration tests, hardening, docs & QA

- [x] 4.1 Implement offline Playwright integration suite (`TC-BRAND-001` through `TC-BRAND-014`) and run against ephemeral enterprise instance — 40c448d4fd
- [x] 4.2 Add framework docs page, `UPGRADE_NOTES.md` entry, and verify enterprise specs README — 2fb2014227
- [x] 4.3 Run full validation gate, `yarn check:client-boundaries`, production bundle comparison, independent code review pass, and browser QA with inline PR screenshots — 36c1335bff
