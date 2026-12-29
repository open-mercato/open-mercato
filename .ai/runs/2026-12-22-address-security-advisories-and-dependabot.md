# Execution Plan: Address Open Security Advisories & Dependabot Alerts

- **Date:** 2026-12-22
- **Branch:** `fix/address-security-advisories-and-dependabot`
- **Base branch:** `main`
- **Owner:** `pkarw`
- **Engine:** `om-auto-create-pr` (steps: 8, `--loop: no`)

## Goal

Resolve all remaining unaddressed Dependabot security alerts, open Dependabot PRs, and open repository security advisories affecting `main` in a single, verified, backward-compatible PR.

## Scope

1. **Dependabot npm security alerts & open Dependabot PRs**
   - `domutils` → `4.1.0` (resolves high/medium DoS & stack-overflow advisories across all transitive ranges)
   - `es-toolkit` → `1.53.1` (resolves high template injection advisory)
   - `hono` → `4.13.26` (resolves low AWS Lambda Host-header advisory)
   - `postcss-selector-parser` → `6.1.6` & `7.1.8` (resolves both medium quadratic-complexity advisories; supersedes #14039)
   - `cron-parser` → `5.10.1` in `packages/scheduler/package.json` and root `resolutions` (resolves medium DoS advisory across both `@open-mercato/scheduler` and `bullmq`; supersedes #14038)
   - `.github/workflows/backport.yml`: bump `korthout/backport-action` to `v5.1.0` (`9dce6d167545b056008566103faa694b173d3b3f`, supersedes #13564)

2. **Session cookie prefix hardening & duplicate session-cookie rejection**
   - Add opt-in `OM_SESSION_COOKIE_PREFIX` (`""` default, `"__Host-"` or `"__Secure-"`) through a shared helper `@open-mercato/shared/lib/auth/cookies`.
   - Enforce `secure: true` (and `path: '/'`, no `domain` for `__Host-`) whenever setting **or clearing** prefixed session cookies.
   - Reject requests carrying duplicate session/auth cookies of the active name in both raw `Cookie` headers and Next.js `cookies()` stores to eliminate first-vs-last parsing ambiguity independently of prefix configuration.
   - Apply consistently across staff auth, customer portal auth, onboarding redirect clearing, API dispatcher clearing, cross-origin session mutation detection, Enterprise MFA, and Enterprise OIDC SSO callbacks.
   - Document `OM_SESSION_COOKIE_PREFIX` in `apps/mercato/.env.example` and sync `packages/create-app/template/.env.example`.

## Non-goals

- Already-fixed security advisories on `main` (verified in source: Sales dashboard widget view checks, Data Exit archive storage isolation, demo user deactivation under encryption, WMS inventory balance scoping, MCP API interceptor loading & advanced-filter parsing, CSV semicolon formula neutralization, internal messages audit-log redaction, attachment parent-record authorization).
- Unmerged feature-branch-only advisories (WMS packing-tasks detail route on PR #11674, not present on `main`).
- Changing default cookie names for existing HTTP / local-development deployments (prefix stays empty by default).
- Changing client-side scope cookies (`om_selected_org`, `om_selected_tenant`) or breaking exported cookie name constants.

## Implementation Plan

### Phase 1: Dependabot alerts & open Dependabot PRs

- **1.1** Update `package.json`, `packages/scheduler/package.json`, and `yarn.lock` to patched versions of `domutils`, `es-toolkit`, `hono`, `postcss-selector-parser`, and `cron-parser`, and verify `yarn check:resolutions` and `yarn check:dep-versions`.
- **1.2** Update `korthout/backport-action` in `.github/workflows/backport.yml` to `v5.1.0` (`9dce6d167545b056008566103faa694b173d3b3f`).
- **1.3** Verify affected runtime/unit tests for HTML/DOM parsing (`sanitize-html`/`html-to-text`/`cheerio`/`svgo`) and `@open-mercato/scheduler`.

### Phase 2: Session cookie prefix hardening & duplicate session-cookie rejection

- **2.1** Create `packages/shared/src/lib/auth/cookies.ts` with `OM_SESSION_COOKIE_PREFIX` resolution, cookie-name helpers, set/clear option builders, duplicate-rejecting readers, and `hasSessionCookieInHeader`; export `./lib/auth/cookies` from `packages/shared/package.json`.
- **2.2** Wire staff auth, API dispatcher, cross-origin check, onboarding redirects, and Enterprise MFA/SSO callbacks to the shared cookie helper.
- **2.3** Wire customer portal auth helpers, portal session/logout/refresh routes, second-factor gate, and Enterprise portal MFA helper to the shared cookie helper.
- **2.4** Document `OM_SESSION_COOKIE_PREFIX` in `apps/mercato/.env.example` and mirror to `packages/create-app/template/.env.example` (`yarn template:sync:fix`).
- **2.5** Add unit tests covering cookie prefixing (`__Host-`, `__Secure-`, default), `Secure` attribute on cookie-clearing responses, duplicate cookie rejection in `Cookie` headers and Next.js cookie stores, cross-origin mutation checks, and staff/portal route handling.

## Risks

- `domutils` 2.x/3.x consumers (`css-select@5`, `cheerio-select@2.1.0`, `renderkid@3.0.0`) call `DomUtils.isTag()`, which was removed in `domutils@4.0.0`, so forcing a global `domutils: 4.1.0` resolution throws `TypeError: adapter.isTag is not a function` at runtime. Therefore `domutils@^4.0.2` (used by `sanitize-html` -> `htmlparser2@12`) is upgraded to `4.1.2`, while `domutils@2.8.0`/`3.2.2` remain pinned until upstream `cheerio-select`/`html-to-text`/`renderkid`/`svgo@3` migrate to `domutils@4.x`.
- Existing tests asserting `auth_token=` or `session_token=` cookies must stay 100% green when `OM_SESSION_COOKIE_PREFIX` is unset (the default).
- Any edits to `apps/mercato/.env.example` must remain in sync with `packages/create-app/template/.env.example`.

## Progress

PR: #14049

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Dependabot alerts & open Dependabot PRs

- [x] 1.1 Upgrade vulnerable npm packages and verify resolution checks — 6c39c460ff
- [x] 1.2 Bump korthout/backport-action in backport workflow — feb0e19fe0
- [x] 1.3 Run targeted tests for upgraded DOM and scheduler dependencies — 6c39c460ff

### Phase 2: Session cookie prefix hardening & duplicate session-cookie rejection

- [x] 2.1 Add shared session cookie helper in @open-mercato/shared — d8df12058d
- [x] 2.2 Wire staff auth, dispatcher, onboarding, and Enterprise MFA/SSO routes — 6b0abfbd0f
- [x] 2.3 Wire customer portal auth helpers and routes — 0fefdb5a2f
- [x] 2.4 Document OM_SESSION_COOKIE_PREFIX and sync create-app template — 04f31f84b9
- [x] 2.5 Add unit tests for cookie prefixing and duplicate cookie rejection — 2d2ca1113b
- [x] Post-validation fix: align CookieStoreLike.getAll signature with ReadonlyRequestCookies — 3a3ed29361
- [x] Post-review test: cover __Host- cookie clearing in API dispatcher — 14e0eab9b3
