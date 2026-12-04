# Execution Plan: Consolidate Open Dependency Bumps and Zero Out GitHub Security Advisories

## Goal

Resolve all 50 open GitHub Dependabot security alerts (`#562`–`#611`, covering 30 unique npm advisories including 2 Critical and 22 High) and supersede all open Dependabot dependency-bump PRs (`#11518`, `#11517`, `#11516`, `#11479`, `#11383`, `#11381`, `#9714`, plus `#11392`) in a single validated PR against `main`, then close the superseded PRs with links to the replacement PR.

## Scope

- **Root manifest & lockfile (`package.json`, `yarn.lock`)**:
  - Update security resolutions: `tar` (`7.5.21` → `8.0.2`), `minimatch` (`11.0.1` → `11.0.9`), `engine.io` (`6.6.11` → `6.6.13`), `websocket-driver` (`0.7.5` → `0.8.1`), `node-forge` (`1.4.3` → `1.4.4`), `ws` 7.x (`7.5.11` → `7.5.14`), `ws` 8.x (`8.21.0` → `8.23.0`, covering all requested 8.x ranges including `8.21.0`, `^8.21.0`, `^8.21.1`).
  - Add targeted security resolutions: `http-proxy-middleware@npm:^2.0.9` → `2.0.12`, `terser` → `5.51.4`, `cross-spawn` → `7.1.2`, `fast-xml-parser` → `5.12.1`.
  - Bump root `devDependencies.cross-spawn` (`^7.0.6` → `^7.1.0`).
- **Workspace manifests**:
  - `apps/mercato/package.json` & `packages/cli/package.json`: `cross-spawn` `^7.0.6` → `^7.1.0` (alert `#564`, PR `#11383`).
  - `packages/create-app/package.json` & `packages/create-app/template/package.json.template`: `tar` `^7.5.22` → `^8.0.2` (alerts `#575`–`#591`, `#598`–`#611`, PR `#11516`), sync template `node-forge` `1.4.4` and `cross-spawn` `^7.1.0`, and migrate `safe-archive.ts`/`safe-archive.test.ts` to `tar@8` `Parser` API.
  - CodeQL alerts `#240` and `#241` (`js/incomplete-url-substring-sanitization`): replace substring checks with `new URL(...)` hostname/pathname checks in `packages/sync-shopify/src/modules/sync_shopify/lib/fake-api.ts` and `packages/channel-ms365/src/modules/channel_ms365/lib/__tests__/adapter.test.ts`.
  - `packages/gus-regon/package.json`: `fast-xml-parser` `^5.3.4` → `^5.12.1` (alert `#597`, PR `#11517`) and `glob` `^13.0.6` → `^14.0.6` (alert `#566`).
  - `packages/channel-ms365/package.json` & `packages/sync-shopify/package.json`: `glob` `^13.0.6` → `^14.0.6` (alerts `#562`, `#565`, PR `#11381`, aligned with the rest of the monorepo).
  - Note: PR `#9714` (`next` `16.4.1` → `16.4.5`) is already satisfied on `main` (`16.4.5`).
- **Non-goals**:
  - No application feature changes, UI changes, or schema/API contract modifications.
  - Draft private repository code advisories (`GHSA-2hw3-grpq-p8rx`, `GHSA-w32x-583w-gx4c`) are code-level security advisories out of scope for dependency consolidation.
  - Do not weaken `.yarnrc.yml`'s `npmMinimalAgeGate: 5d` setting; only use per-call lockfile resolution for the two urgent patches published within the 5-day window (`tar@8.0.2` and `cross-spawn@7.1.2`), verified with plain `yarn install --immutable`.

## Implementation Plan

### Phase 1: Dependency Bumps & Security Resolutions
- **Step 1.1**: Update root & workspace `package.json` manifests and security `resolutions`, regenerate `yarn.lock`, and verify `yarn install --immutable`, `audit-ci.mjs --severity low`, `check-resolutions.mjs`, and `check:dep-versions`.

### Phase 2: Full Validation & Compatibility Verification
- **Step 2.1**: Run targeted tests for directly affected consumers (`packages/create-app` `tar@8` archive tests, `packages/gus-regon` `fast-xml-parser` tests, `scripts` tests).
- **Step 2.2**: Run the full configured `validation.commands` gate (`build:packages`, `generate`, `build:packages`, `i18n:check-sync`, `i18n:check-usage`, `typecheck`, `test`, `build:app`).

### Phase 3: Review, Finalize & Close Superseded PRs
- **Step 3.1**: Run `om-auto-review-pr --autofix`, finalize PR body/labels, flip draft to ready, and close superseded Dependabot PRs referencing this PR.

## Risks

- **`tar` major version bump (`7.5.21` → `8.0.2`)**: `packages/create-app` directly imports `tar` (`safe-archive.ts` and archive/template tests). Mitigated by running all `create-app` tests, full monorepo typecheck/test suite, and `build:app`.
- **Two urgent CVE fixes inside the 5d age gate**: `tar@8.0.2` (published 2026-11-28) and `cross-spawn@7.1.2` (published 2026-11-29) required `YARN_NPM_MINIMAL_AGE_GATE=0` during lockfile resolution; `.yarnrc.yml` stays untouched at `5d` and `yarn install --immutable` succeeds cleanly under the default gate.

## Progress

PR: #11532

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Dependency Bumps & Security Resolutions

- [x] 1.1 Update workspace manifests, security resolutions, and yarn.lock with zero low+ advisories — 24f31f8cf4

### Phase 2: Full Validation & Compatibility Verification

- [x] 2.1 Verify affected package test suites (create-app tar v8, gus-regon fast-xml-parser, scripts) — a8399b82d0, 0d3f834930
- [x] 2.2 Run full configured validation.commands gate — 5bb290ce30

### Phase 3: Review, Finalize & Close Superseded PRs

- [x] 3.1 Run authoritative code review, finalize PR labels/summary, and close superseded Dependabot PRs — d7d64ecbc4
