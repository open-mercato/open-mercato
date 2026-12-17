# Execution Plan — Bundle 1 (v0.10.x + v0.11.x): Security Access Controls

- **Branch:** `fix/bundle-v010-security-access-controls`
- **Base:** `main`
- **Backport labels:** `backport release/v0.10.x`, `backport release/v0.11.x`
- **Source PRs:** #12677 (Closes #8674, supersedes #10626 & carries Piotr Karwatka's work from #10797), #12812 (GHSA-xj8m-xfq7-ggf9)
- **Source docs:** `.ai/specs/enterprise/2026-06-09-record-locks-unified-coverage.md`, `.ai/specs/implemented/SPEC-009-2026-01-27-sales-dashboard-widgets.md`

## Goal

Bundle two security access-control fixes targeting `main` with backports to `release/v0.10.x` and `release/v0.11.x`, while resolving the CI failures observed on PR #12677 (`R1:record_locks:entities` module coupling violation, missing `staff.leave_request` policy, and client widget blocking `CrudForm` saves on `404 record_not_found` for unmapped resource kinds).

## Scope

- `packages/enterprise/src/modules/record_locks/**` (target read-access enforcement on acquire, heartbeat, validate, and notification delivery; remove `entities` module import to clear coupling gate; add `staff.leave_request` policy; gracefully degrade client widget on `404 record_not_found` without flashing or blocking `CrudForm` saves)
- `packages/core/src/modules/sales/**` (require `sales.orders.view` / `sales.quotes.view` on New Orders and New Quotes dashboard widgets and their APIs, including explicit `organizationId` query overrides)
- `.ai/specs/enterprise/2026-06-09-record-locks-unified-coverage.md`, `.ai/specs/implemented/SPEC-009-2026-01-27-sales-dashboard-widgets.md`
- `upgrade-notes/unreleased/2026-12-15-record-lock-target-read-authorization.md`, `upgrade-notes/compatibility-records/2026-12-15-record-lock-target-read-authorization.md`
- `.ai/runs/2026-12-17-bundle-v010-security-access-controls.md`

### Non-goals

- Redesigning locking strategies or weakening the OSS optimistic-lock floor
- Modifying design-system governance files
- Changing default role grants or public route URLs/response schemas

## Implementation Plan

### Phase 1: Port PR #12677 (`record_locks` target read access + CI fixes)

1. Port PR #12677 changes into `packages/enterprise/src/modules/record_locks/`, spec, and upgrade notes (preserving contributor attribution).
2. Fix PR #12677 CI blockers:
   - Replace dynamic imports of `@open-mercato/core/modules/entities/*` in `recordReadAccess.ts` with metadata-backed custom-entity classification (`isOrmBackedSystemEntityId`, `getModules`, `em.getMetadata().getByClassName('CustomEntity', false)`) so `yarn check:module-coupling --fail` passes with 0 new blocking pairs.
   - Add `staff.leave_request` (`StaffLeaveRequest`, `staff.leave_requests.manage`) to `policies` so `TC-NOTIF-031` target locking passes.
   - Update `record-locking` widget (`widget.client.tsx`, `widget.ts`) to degrade gracefully on `404 record_not_found` (no false error flash on mount, no fake `record_lock_conflict` blocking `CrudForm` save, no error throw on post-save re-acquire) while keeping server routes 100% fail-closed; add unit test coverage.

### Phase 2: Port PR #12812 (`sales` dashboard widget document permissions)

1. Port PR #12812 changes into `packages/core/src/modules/sales/` and `SPEC-009`.

### Phase 3: Validation, PR finalization, review, and QA

1. Run targeted validation (package builds, `yarn generate`, `yarn check:module-coupling --fail`, i18n checks, targeted Jest suites, scoped typechecks).
2. Finalize bundled PR metadata, apply backport and normalized SDLC labels with rationale comment, and close superseded PRs #12677 and #12812.
3. Complete 2-3 rounds of `om-auto-review-pr --autofix` and headless `om-auto-qa-pr` on port 3101 until 0 Critical/High/Medium findings and QA PASS.

## Risks

- Unmapped `resourceKind` values in `recordReadAccess.ts` must continue failing closed at the API boundary (`404 record_not_found`) while never blocking legitimate `CrudForm` saves or breaking OSS optimistic-lock conflict bars (`TC-EXAMPLE-011`, `TC-LOCK-OSS-033`, `TC-UI-007`).
- Multi-org sales dashboard widget requests with explicit `organizationId` must authorize all required features in that requested organization.

## Progress

PR: #12984

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Port PR #12677 (record_locks target read access + CI fixes)

- [x] 1.1 Port PR #12677 record_locks target read-access enforcement, docs, and tests — 0b3e5befa1
- [x] 1.2 Fix module coupling violation, add staff.leave_request policy, and fix client widget 404 degradation with tests — 09a4e4b611

### Phase 2: Port PR #12812 (sales dashboard widget document permissions)

- [x] 2.1 Port PR #12812 sales dashboard widget document permission enforcement, spec update, and tests — 4754e1d730

### Phase 3: Validation, PR finalization, review, and QA

- [x] 3.1 Run targeted validation, module coupling, i18n, Jest, and scoped typecheck gates — b4912ced2c
- [x] 3.2 Finalize bundled PR labels, rationale comment, and close superseded PRs #12677 and #12812 — 358c8606e0
- [x] 3.3 Complete 2-3 rounds of om-auto-review-pr (--autofix) and headless om-auto-qa-pr on port 3101 — b04f1dc440
