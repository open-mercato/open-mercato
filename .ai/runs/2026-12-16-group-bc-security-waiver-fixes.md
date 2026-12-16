# Execution Plan: Group 13 Approved Backward-Compatibility Security Hardening Fixes

- **Slug:** `group-bc-security-waiver-fixes`
- **Branch:** `fix/group-bc-security-waiver-fixes`
- **Base:** `main`
- **Maintainer Waiver:** `@pkarw` (core team maintainer) explicitly approved all 13 Emergency Security Exception waivers on 2026-12-16 (`waiver_by: "@pkarw"`).

## Goal

Consolidate 13 maintainer-approved backward-compatibility Emergency Security Exception PRs (`#12369`, `#9437`, `#9689`, `#9794`, `#9969`, `#10460`, `#9894`, `#10916`, `#10777`, `#11189`, `#11031`, `#9808`, `#10982`) onto `origin/main` in a single, clean, merge-ready PR, fixing unresolved review blockers on `#11031` and `#9808`, reconciling all drift cleanly against `main`, and documenting every waiver strictly as fragments under `upgrade-notes/unreleased/` and `upgrade-notes/security-exceptions/`.

## Scope

- Port all 13 security fixes and their unit/integration tests onto `origin/main`.
- Fix `@haxiorz`'s Major blocker on `#11031` (detect agreeing positive underpayments against stored transaction expected amount via additive `GetStatusInput.expectedAmount`).
- Fix `@haxiorz`'s unresolved blocker on `#9808` (enforce destination allowlist / URL safety policy on already-persisted tenant rows at load/use time, not only on save).
- Mirror `apps/mercato/src/i18n/*.json` changes into `packages/create-app/template/src/i18n/*.json` (`yarn template:sync`).
- Record all 13 Emergency Security Exception waivers under `upgrade-notes/security-exceptions/*.md` (`waiver_by: "@pkarw"`, exact `pr:` number) and corresponding upgrade notes under `upgrade-notes/unreleased/*.md`.

### Non-goals

- Never edit `UPGRADE_NOTES.md` or `BACKWARD_COMPATIBILITY.md` directly.
- Do not touch unrelated pre-existing lint/test failures on `origin/main` (`actionConflictFixtures.ts`, `ScheduleActivityDialog.test.tsx`).
- Do not close the 13 original PRs in this run (handled after QA and independent review).

## Implementation Plan

### Phase 1: Low-Drift Security Hardening (6 PRs)
- 1.1 Port `#12369` (`Closes #12368`) — `forms`: require active actors for portal submission detail.
- 1.2 Port `#9437` (`Closes #9018`) — `channel-discord`: verify interaction channel ownership and reject ambiguous signature matches.
- 1.3 Port `#9689` (`Closes #8281`) — `dashboards`: scope user widget overrides to target scope.
- 1.4 Port `#9794` (`Closes #9111`) — `channel-resend` / `channel-ses` / `channel-smtp`: restrict operator-backed email senders.
- 1.5 Port `#9969` (`Closes #6001`) — `data_sync`: hide schedule infrastructure error details (`500` generic), reconciled with `#12028`.
- 1.6 Port `#10460` (`Closes #3487`) — `messages` + `ui`: restrict message action hrefs to same-origin relative paths.

### Phase 2: Communications, Notifications, Auth, CRUD & Payments (5 PRs)
- 2.1 Port `#9894` (`Closes #7671`, `Closes #10388`, `Closes #10390`) — `communication_channels`: require message read access for reactions + widget fixes.
- 2.2 Port `#10916` (`Closes #7674`) — `notifications` + `workflows` + `shared`: enforce target mutation guards before notification action dispatch.
- 2.3 Port `#10777` (`Closes #7380`) — `auth`: emit `auth.logout` events after access token expiry (refresh-session-only logout).
- 2.4 Port `#11189` (`Closes #9220`) — `shared/crud` + `core/directory` + i18n/template: fail closed on org scope resolution failure.
- 2.5 Port `#11031` (`Closes #9477`) — `gateway-tpay` + `payment_gateways`: require settlement amounts before capture and verify expected amount against underpayments.

### Phase 3: High-Drift AI & Search Endpoint/Runtime Isolation & Gate (3 Steps)
- 3.1 Port `#9808` (`Closes #9135`) — `search`: isolate tenant embedding runtime and enforce destination policy on already-persisted tenant rows at load/embed time.
- 3.2 Port `#10982` (`Closes #7616`) — `ai-assistant`: refuse disallowed saved endpoints with HTTP 400 (reconciled with `#11022`).
- 3.3 Finalize upgrade-notes/security-exceptions PR metadata, run full validation gate, and complete review/autofix pass.

## Risks

- High-drift files in `packages/search` (`di.ts`, `embedding-config.ts`), `packages/ai-assistant` (`baseurl-allowlist.ts`, `model-factory.ts`, `agent-runtime.ts`), `packages/shared/src/lib/crud/factory.ts`, and `packages/core/src/modules/notifications/lib/notificationService.ts` require careful manual reconciliation with recent `main` changes.
- Broad cross-package surface requires full package builds, codegen, i18n/template sync, typecheck, targeted package tests, eslint on changed files, and Next.js app build.

## Progress

PR: #12784

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Low-Drift Security Hardening

- [x] 1.1 Port #12369 (forms portal submission active actor check) — e2e3f4d60d
- [x] 1.2 Port #9437 (channel-discord interaction credential ownership verification) — c243d82c85
- [x] 1.3 Port #9689 (dashboards user widget override target scoping) — 37a0f70341
- [x] 1.4 Port #9794 (channel-resend/ses/smtp operator-backed email sender restriction) — 94435722c5
- [x] 1.5 Port #9969 (data_sync schedule write infrastructure error sanitization) — a156b73979
- [x] 1.6 Port #10460 (messages and ui same-origin relative action href policy) — f60ab9fcb5

### Phase 2: Communications, Notifications, Auth, CRUD & Payments

- [x] 2.1 Port #9894 (communication_channels reaction read access and widget fixes) — 1d0157152c
- [x] 2.2 Port #10916 (notifications target mutation guard enforcement before action dispatch) — 59007071ad
- [x] 2.3 Port #10777 (auth refresh-session-only logout event emission) — 0d3dec1b40
- [x] 2.4 Port #11189 (shared/crud and directory fail-closed org scope resolution and i18n sync) — b9fbaa1bfe, c752d4ed99
- [x] 2.5 Port #11031 (gateway-tpay and payment_gateways settlement amount and underpayment verification) — 861bde824c

### Phase 3: High-Drift AI & Search Endpoint/Runtime Isolation & Gate

- [x] 3.1 Port #9808 (search tenant embedding runtime isolation and persisted destination policy enforcement) — 5107d3a5f1
- [x] 3.2 Port #10982 (ai-assistant refuse disallowed saved endpoints with HTTP 400) — b2ecade609
- [x] 3.3 Finalize upgrade-notes fragments, run full validation gate, and complete review — 3a709ebf17, 0dd2d4c6bf
