# Deployment Access — Open Mercato Enterprise Prototype

Interactive design prototype derived from:

- `.ai/specs/enterprise/2026-11-24-cloudflare-zero-trust-access.md`
- `.ai/specs/enterprise/2026-12-02-vercel-deployment-access-provider.md`

Built with Open Mercato’s design system tokens (`tokens.css` generated from `apps/mercato/src/app/globals.css`), standard backend `AppShell`, `PortalShell`, `LoginPage`, `MfaChallengePanel`, and Enterprise `SsoConfigDetailPage` layouts.

## Review & Launch

Open `index.html` directly in a browser, or serve this directory locally:

```bash
python3 -m http.server 8899 --bind 127.0.0.1 --directory .ai/prototypes/deployment-access
```

The sticky toolbar includes screen navigation, **Click-through**, **Presentation**, and **Comments** modes (`prototype.js`), plus a **Theme** toggle for light and dark verification. Comments remain local to the browser until exported to `comments.js`.

## Screen Inventory

| Screen | Route / Surface | Source Component / Spec Reference | Interactive States |
|---|---|---|---|
| `s1` Overview | Deployment profile simulator | §CF-1, §CF-2, §V-1, §P-1 | Cloudflare vs Vercel provider switch; 3 independent surface toggles (8 combinations); journey launchers |
| `s2` Cloudflare gate | `northwind.cloudflareaccess.com` | §CF-1, §CF-2 (hosted edge challenge) | Challenge (`Google Workspace` / PIN) · Access Denied (403) |
| `s3` Vercel gate | `vercel.com/sso-api` | §V-1, §V-2, §V-3 (hosted project gate) | Challenge (`Continue with Vercel`) · Access Denied / Policy Drift (403) |
| `s4` Staff login | `staff.northwind.example/login` | `packages/core/src/modules/auth/frontend/login.tsx`, `sso/widgets/injection/login-sso` | SSO HRD (Auth0) · SSO HRD (Cloudflare) · Signed out (auto-SSO paused) · SSO error / retry · Private recovery password |
| `s5` Open Mercato MFA | `staff.northwind.example/login?step=mfa` | `security/components/MfaChallengePanel.tsx`, `TotpChallengeVerify.tsx` | TOTP ready · Invalid code error · Admission unavailable / authority revoked (completion disabled) · Expandable `More options` (TOTP, Passkey, Email OTP, Recovery code) · Dynamic SSO provenance badge |
| `s6` Staff backend (Orders) | `staff.northwind.example/backend/sales/orders` | `packages/ui/src/backend/AppShell.tsx`, `sales/backend/sales/orders/page.tsx` | Restored deep link flash · Orders DataTable · `Sign out` → `s4` signed-out · `Single Sign-On` → `s8` |
| `s7` Customer portal login | `portal.northwind.example/northwind/portal/login` | `packages/ui/src/portal/PortalShell.tsx`, `portal/frontend/[orgSlug]/portal/login/page.tsx` | Open portal host · Perimeter-protected portal host · Simulated customer sign-in |
| `s8` Enterprise SSO settings | `staff.northwind.example/backend/sso/config/[id]` | `packages/enterprise/src/modules/sso/backend/sso/config/[id]/page.tsx` | Cloudflare OIDC vs Auth0 OIDC preset switcher · All 5 tabs (`General`, `Domains`, `Role Mappings`, `Provisioning`, `Activity`) · `Verify Discovery`, `Activate`/`Deactivate`, `Change` secret, `Save` |

## Browser Verification (2026-12-02)

Headless Playwright Chromium verified all 8 screens (`s1`–`s8`) over local HTTP with zero console errors, zero page errors, and zero external network requests:

- Desktop (`1440×960`, 2x retina): provider toggle (`Cloudflare Access` / `Vercel Protection`), 3-surface matrix switches, Cloudflare & Vercel 403 states, all 5 staff login modes (`SSO Auth0`, `SSO Cloudflare`, `Signed out`, `SSO error`, `Recovery`), MFA `More options` accordion, Orders deep-link banner, Customer Portal open/protected modes + submit, Enterprise SSO `Cloudflare OIDC` / `Auth0 OIDC` presets, all 5 SSO tabs, `Verify Discovery`, and dark theme toggle.
- Mobile (`375×812`): verified `0px` horizontal overflow across the full document.
- Token sync: `sync-tokens.mjs --check .ai/prototypes/deployment-access` passed against the then-current design tokens.
- Captured screenshots: `.ai/specs/enterprise/assets/deployment-access/` (`01-overview-matrix.png` through `12-sso-settings-dark.png`).

## Limitations & Status

- Static pre-implementation prototype using fictional Northwind EU data (`*.northwind.example`). No backend, IdP, or external network requests occur.
- Hosted Cloudflare Access (`s2`) and Vercel Authentication (`s3`) screens are illustrative edge-gate mockups; those UIs are owned by their respective vendors.
- `tokens.css` is generated from `apps/mercato/src/app/globals.css`; refresh via `.ai/skills/om-mockup-prototype/scripts/sync-tokens.mjs` rather than editing by hand.
- **Acceptance:** pending human design review.

## Current admission contract and evidence boundaries (2026-12-17)

The existing OIDC callback already invokes canonical Security MFA admission and can send a short-lived pending `auth_token` while clearing `session_token`. SSO creates a provisional persisted session before admission. This design adds protected-binding obligations, not a second MFA pipeline: unavailable admission denies even with assurance claims; configured verified IdP assurance may substitute only when explicitly permitted; enrollment and emergency bypass cannot silently complete the protected handoff; authority changes during a pending factor require a fresh guarded start and revocation. See the [protected admission table](../../specs/enterprise/2026-11-24-cloudflare-zero-trust-access.md#existing-sso-admission-and-protected-handoff-obligations).

Screen 5 adds illustrative `Admission unavailable` and `Authority revoked` states with a disabled completion button and explicit retry path. These states demonstrate the required UX only. The existing screen presets, MFA `Verify`, account sign-in, discovery and settings controls are simulations; arbitrary local navigation is possible and is never a security test. Configured IdP assurance, enrollment/bypass, pending-cookie containment, refresh denial and authority concurrency remain documentary acceptance cases requiring real entry-point tests in the future implementation. The simulator starts in a representative staff-protected scenario; all production protection and auto-handoff defaults remain off. Screen 8 now displays auto handoff off pending the Phase 2 pilot.

The original twelve PNGs are preserved byte-for-byte as historical 2026-12-02 source evidence. Their enabled-pilot example and earlier MFA wording are superseded by this current prototype and new exact-head QA screenshots on the replacement PR. The historical browser verification above is attributed source evidence, not a claim that it was rerun on this revision. Human design acceptance is still pending. No Cloudflare, Google Workspace, Auth0 or Vercel pilot is certified by this consolidation.

The consolidation refreshes generated `tokens.css` through the installed sync script against current base CSS; no design-system governance file is edited. Fresh screenshots supersede historical source images for current visual conformance.
