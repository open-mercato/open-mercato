# Remediate Open GitHub Vulnerabilities and Security Advisories

## Goal

Resolve all open GitHub Dependabot vulnerability alerts (`websocket-driver`, `dompurify`) and address all open draft security advisories (`GHSA-w32x-583w-gx4c`, verifying `GHSA-2hw3-grpq-p8rx`) in a single pull request against `main`.

## Scope

1. **Dependency vulnerabilities (5 open Dependabot alerts)**:
   - Update `websocket-driver` resolution to `0.8.3` (Dependabot #616, #621, #622 — `CVE-2026-140000`, `CVE-2026-144302`, `CVE-2026-144303`).
   - Update `dompurify` resolution to `3.5.0` (Dependabot #617, #618 — `CVE-2026-140391`, `CVE-2026-144292`).
   - Regenerate `yarn.lock` and verify resolution/age-gate/audit checks.
2. **Attachment parent-record & owning-module authorization (`GHSA-w32x-583w-gx4c`)**:
   - Add a `sync_excel` attachment access resolver (`packages/core/src/modules/sync_excel/data/attachment-access.ts`) enforcing `sync_excel.view` / `sync_excel.run` and scoped parent `SyncExcelUpload` record ownership.
   - Add a shared parent-entity authorization helper (`packages/core/src/modules/attachments/lib/parent-entity-access.ts`) backed by `entities/lib/entityAcl.ts`, custom-entity classification, and registered attachment owner resolvers, failing closed for unregistered entity types.
   - Enforce parent-entity authorization across `attachments.list_record_attachments`, `attachments.read_attachment`, `attachments.transfer_record_attachments`, `GET /api/attachments`, `GET /api/attachments/library`, private `/api/attachments/file/[id]` and `/api/attachments/image/[id]`, `AttachmentService`, `AttachmentTargetAccessService`, and `DocumentStructureService`.
3. **Messages action audit visibility verification (`GHSA-2hw3-grpq-p8rx`)**:
   - Verify whether any remaining exposure path exists beyond `#11511` (`messages` action-log redaction across list/export/history routes) and harden any gap found.
4. **Tests & Full Validation Gate**:
   - Add focused unit tests for `sync_excel` attachment access, parent-entity authorization (including fail-closed unregistered entity types), AI attachment tools, and the generic `/api/attachments` route.
   - Run full `validation.commands` gate and dependency checks.

## Non-goals

- Do not touch unrelated modules, database migrations, or design-system governance files.
- Do not close or publish GitHub security advisories automatically (maintainer disclosure step).

## Implementation Plan

### Phase 1: Dependency Vulnerability Remediation
- 1.1 Bump `websocket-driver` to `0.8.3` and `dompurify` to `3.5.0` in `package.json`, update `yarn.lock`, and verify lockfile integrity, resolution checks, and audit output.

### Phase 2: Attachment Parent-Entity Authorization (`GHSA-w32x-583w-gx4c`)
- 2.1 Add `packages/core/src/modules/sync_excel/data/attachment-access.ts` and register missing attachment-owning entities in `packages/core/src/modules/entities/lib/entityAcl.ts`.
- 2.2 Implement `packages/core/src/modules/attachments/lib/parent-entity-access.ts` and wire `requireParentEntityAccess` through `evaluateAttachmentAccess`, `AttachmentService`, `access-query`, `access-rows`, `target-access-service`, `documentStructure`, REST routes, and `attachments-pack` AI tools.
- 2.3 Run `yarn generate` so generated attachment-access registrations include `sync_excel`.

### Phase 3: Messages Audit History Verification (`GHSA-2hw3-grpq-p8rx`)
- 3.1 Audit all `audit_logs` read/export/history paths and `messages` commands for any remaining gap beyond `#11511`; harden if any gap is found.

### Phase 4: Regression Tests & Full Validation Gate
- 4.1 Add unit tests covering `sync_excel` attachment access, parent-entity authorization (including fail-closed unregistered entities), `attachments-pack` tools, and `GET /api/attachments`.
- 4.2 Run the full `validation.commands` gate and review the diff before finalizing the PR.

## Risks

- Tightening parent-entity authorization on `GET /api/attachments`, `GET /api/attachments/library`, and private `/file`/`/image` routes could reject legitimate entity types not listed in `ENTITY_ACL_REQUIREMENTS`; mitigated by auditing all attachment-owning modules in the monorepo and preserving public partition rendering for anonymous/public assets.
- `websocket-driver@0.8.3` may require Yarn's per-command age-gate bypass if published within the 5-day cooldown; mitigated by verifying package integrity and ensuring `yarn install --immutable` succeeds without weakening `.yarnrc.yml`.

## Progress

PR: #11942

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Dependency Vulnerability Remediation

- [x] 1.1 Patch `websocket-driver` (0.8.3) and `dompurify` (3.5.0) resolutions and regenerate `yarn.lock` — d3d077dd06

### Phase 2: Attachment Parent-Entity Authorization (`GHSA-w32x-583w-gx4c`)

- [x] 2.1 Add `sync_excel` attachment access resolver and complete attachment entity ACL mappings — 26055c8ec4
- [x] 2.2 Enforce parent-entity authorization across attachment REST routes, services, and AI tools — 26055c8ec4
- [x] 2.3 Regenerate module registries with `yarn generate` — 26055c8ec4

### Phase 3: Messages Audit History Verification (`GHSA-2hw3-grpq-p8rx`)

- [x] 3.1 Verify and harden any remaining `messages` audit-log exposure paths — 0b0b595657

### Phase 4: Regression Tests & Full Validation Gate

- [x] 4.1 Add unit tests for attachment parent-entity authorization, `sync_excel` resolver, AI tools, and REST routes — 213f8fd3dc
- [x] 4.2 Run full validation gate and self-review — verified via local build/generate/i18n/typecheck/unit tests + CI fixes

### Phase 5: Human QA (#12327, #12328), Review & CI Remediation

- [x] 5.1 Merge `origin/main` and harmonize PR #12445 upload-owner-access, PR #12250 customer attachment resolver, and `dompurify@3.5.1` — d93d41df68
- [x] 5.2 Enforce `.manage` grants in customer attachment resolver (#12327), decouple organization branding logo checker via DI (#12328), batch search/referenceResolver parent reads, report `em` resolution errors, and fix `opencode-runner.test.ts` — 8b26a95b3a
- [x] 5.3 Add live Playwright integration coverage (`TC-ATT-034`), update `TC-ATT-017` for upload manage guard, and verify both QA fixes in headless Chromium with screenshots — verified against ephemeral production build

### Phase 6: Integration failures in run 49324505784

The CI traces showed both forwarding fixtures uploading to a reply as its recipient (404). In the two-user test the admin PUT succeeded before the superadmin PUT (409). The authorized claim override preserved the QA co-assignment and retest requirement.

- [x] 6.1 Upload each attachment as its message author and verify the first company save commits before the stale save. — 3d339d1caf

- [x] 6.2 Register the branding checker without importing optional attachments, and accept a stale edit rejected by enterprise validation before PUT — 681c5e7dbd

- [x] 6.3 Parse stored logo references by exact attachment ID and verify the Empty starter against the CI merge with #12542 — a58f9b356f

- [x] 6.4 Exclude the instance-wide onboarding notice ledger added on main from tenant exports and verify the planner denies strategy reads (same classification as #12595) — 602775e118

- [x] 6.5 Merge main and sync the five Promotions compatibility locales for the optional dependency keys from #12564. All 381 compatibility tests pass in Pacific/Auckland — 4a74734f45

- [x] 6.6 Return the shared interceptor refusal status and body for pricing override POST and DELETE, with regression tests for both handlers — e7c2fa476b

- [x] 6.7 Refresh the RLS inventory and verify pricing coverage, wait for the requested message search, scroll mobile navigation into view and isolate dictionary translation scenarios — 47da98ef09

- [x] 6.8 Run order undo cleanup in Playwright fixture teardown with the existing assertion timeout — f536c27b11

- [x] 6.9 Align the onboarding notice ledger regression with the secrets denylist from main, preserving exclusion from strategy reads — e5e801e089

- [x] 6.10 Forward the existing CI app-build Node heap to the fullapp Docker build, with a regression test for the argument — 1504188219

- [x] 6.11 Register fixture document owner access for the storage routing tests added on main. Verify missing owner access prevents driver lookup and staging — 57ff805591
