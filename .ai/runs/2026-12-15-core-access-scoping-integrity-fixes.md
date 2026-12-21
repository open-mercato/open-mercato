# Execution Plan: Core Platform Access Control, Scoping & Data Integrity Bug Fixes (15 Grouped Maintenance PRs)

- **Date:** 2026-12-15
- **Branch:** `fix/core-access-scoping-integrity-fixes`
- **Base:** `main`
- **Engine:** `om-auto-create-pr (steps: 16, --loop: no)`

## Goal

Consolidate 15 validated, still-relevant OSS core-platform bug fixes from open `open-mercato-maintenance[bot]` PRs into a single coherent, fully validated PR covering authentication/authorization, module organization scoping, and data-integrity fixes across `packages/core`, `packages/shared`, `apps/mercato`, and `packages/create-app/template`.

## Relevance Validation Summary (Verified Against `origin/main` @ `1bbb483799`)

Every included fix was verified directly against `origin/main` source and its linked GitHub issue (all 15 linked issues are still `OPEN` and none of the fixes exist on `main`):

1. **#12500** (`Closes #12443`) — `auth`: `packages/core/src/modules/auth/api/sidebar/preferences/route.ts` still lacks tenant role-navigation cache invalidation on save/clear.
2. **#12170** (`Closes #8720`) — `auth`: `packages/core/src/modules/auth/lib/acl-audit-event.ts` does not exist on `main`; ACL update routes do not return `actionLogId` or emit correlated audit events.
3. **#12459** (`Closes #12446`) — `dashboards`: `apps/mercato/src/app/(backend)/backend/page.tsx` and `packages/create-app/template/src/app/(backend)/backend/page.tsx` mount the dashboard without checking `dashboards.view`.
4. **#12428** (`Closes #12238`) — `workflows`: `packages/core/src/modules/workflows/lib/task-visibility.ts` does not resolve consolidated feature overrides (`resolveFeatureCheckContext`).
5. **#11626** (`Closes #11492`) — `workflows`: `packages/core/src/modules/workflows/api/definitions/[id]/route.ts` customizes code definitions without command-bus guards/auditing.
6. **#12588** (`Closes #12561`) — `wms`: `packages/core/src/modules/wms/components/backend/AssignPutawayTaskDialog.tsx` blocks self-assignment when user-directory access is absent.
7. **#12011** (`Closes #11990`) — `wms`: `packages/core/src/modules/wms/commands/configuration.ts` checks stock only within a single organization instead of across all organizations in the tenant before warehouse deletion/undo.
8. **#11397** (`Closes #7134`) — `staff`: `packages/core/src/modules/staff/api/timesheets/time-entries/route.ts` computes totals without aligning to effective intercepted list IDs.
9. **#10969** (`Closes #6999`) — `staff`: `packages/core/src/modules/staff/commands/timesheets-entries.ts` does not enforce project access on timer-start commands.
10. **#12593** (`Closes #12578`) — `communication_channels`: `packages/core/src/modules/communication_channels/lib/email-delivery-policy.ts` is missing on `main`; connected mailbox delivery and test-send bypass outbound email policy.
11. **#11858** (`Closes #11760`) — `notifications`: `packages/core/src/modules/notifications/lib/notificationVisibility.ts` filters only by channel and ignores `expiresAt`.
12. **#12635** (`Closes #12579`) — `customers` / `query_index` / `shared`: `packages/core/src/modules/query_index/lib/search-tokens.ts` ignores explicit `hashOnly` declarations for identifier-shaped tax IDs.
13. **#11921** (`Refs #11762`) — `catalog`: `packages/core/src/modules/catalog/commands/products.ts` writes product custom fields outside the product update transaction.
14. **#11401** (`Closes #7338`) — `attachments`: `packages/core/src/modules/attachments/lib/storageReferences.ts` has a copy-vs-delete race where a copy committed during lock wait can lose its stored object.
15. **#10580** (`Closes #10528`) — `customer_accounts`: `packages/core/src/modules/customer_accounts/backend/customer_accounts/users/[id]/page.tsx` and `PortalUserDetailPageClient.tsx` render write controls for view-only users.

## Scope & Non-Goals

- **In scope:** Applying the 15 validated fixes with their unit/integration tests, resolving minor context drift cleanly against `origin/main`, verifying full validation gate, code review (`om-auto-review-pr --autofix`), and browser QA (`om-auto-qa-pr`).
- **Non-goals:** No database schema migrations, no enterprise-only package changes, no design-system governance file edits, no unrelated refactors, and no touching PRs currently under active maintainer runs.

## Implementation Plan

### Phase 1: Auth, Dashboards & Workflows Access Control

- Step 1.1: Apply `#12500` (`auth` sidebar cache invalidation) + unit tests
- Step 1.2: Apply `#12170` (`auth` ACL audit correlation + event) + unit/integration tests
- Step 1.3: Apply `#12459` (`dashboards` landing-page permission guard + template sync) + tests
- Step 1.4: Apply `#12428` (`workflows` feature override task authorization) + tests
- Step 1.5: Apply `#11626` (`workflows` code definition override guards & auditing) + tests

### Phase 2: Backoffice Module Scoping, Visibility & Policy Enforcement

- Step 2.1: Apply `#12588` (`wms` putaway self-assignment without directory access) + tests
- Step 2.2: Apply `#12011` (`wms` cross-organization stocked warehouse protection) + tests
- Step 2.3: Apply `#11397` (`staff` timesheet totals visibility alignment) + tests
- Step 2.4: Apply `#10969` (`staff` project access enforcement on timer starts) + tests
- Step 2.5: Apply `#12593` (`communication_channels` outbound email policy enforcement) + tests

### Phase 3: Data Integrity, Expiry, Search & Viewer Permissions

- Step 3.1: Apply `#11858` (`notifications` in-app expiry enforcement) + tests
- Step 3.2: Apply `#12635` (`customers`/`query_index` hash-only tax ID search) + tests
- Step 3.3: Apply `#11921` (`catalog` atomic product custom-field save) + tests
- Step 3.4: Apply `#11401` (`attachments` copy/delete storage reference preservation) + tests
- Step 3.5: Apply `#10580` (`customer_accounts` viewer-mode write control hiding) + tests

### Phase 4: Full Validation Gate & Finalization

- Step 4.1: Run full `validation.commands` gate + template sync check + prepare for review & QA

## Risks

- Four PRs (`#11626`, `#10969`, `#11401`, `#10580`) have minor context drift against current `origin/main` and require careful manual conflict reconciliation and regression test verification.
- Grouped PR touches multiple modules across `packages/core`, `packages/shared`, `apps/mercato`, and `packages/create-app/template`, requiring full package build, codegen, i18n checks, typecheck, Jest suite, Next.js build, code review, and browser QA.

## Progress
PR: #12695

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Auth, Dashboards & Workflows Access Control

- [x] 1.1 Invalidate cached role sidebars on role layout save/clear (#12500) — 8858c7e365
- [x] 1.2 Correlate auth ACL updates with audit entries and emit scoped event (#12170) — 8b5a4371bb
- [x] 1.3 Enforce dashboards.view permission on backend home page and create-app template (#12459) — f5b0377347
- [x] 1.4 Honor consolidated feature overrides in workflow task authorization (#12428) — 0079da02eb
- [x] 1.5 Guard and audit code workflow definition overrides (#11626) — 1ffa2b729d

### Phase 2: Backoffice Module Scoping, Visibility & Policy Enforcement

- [x] 2.1 Allow WMS putaway self-assignment without user-directory access (#12588) — 7254d3c06e
- [x] 2.2 Protect stocked warehouses across organizations during archive/undo (#12011) — 665eff4c13
- [x] 2.3 Align staff timesheet totals with intercepted list visibility (#11397) — 4b34537395, df0b0cd8e7
- [x] 2.4 Enforce project access on staff timer start commands (#10969) — 11edfd7f92
- [x] 2.5 Honor outbound email delivery policy in communication channels (#12593) — b03c769733

### Phase 3: Data Integrity, Expiry, Search & Viewer Permissions

- [x] 3.1 Honor in-app notification expiry across queries, unread counts, and emits (#11858) — cd17d88c53
- [x] 3.2 Restore hash-only company tax ID search in Companies list and token index (#12635) — 3bfd7edfbd
- [x] 3.3 Save catalog product custom fields atomically inside product update transaction (#11921) — a0eb8999db
- [x] 3.4 Preserve stored files when attachments are copied concurrently with deletion (#11401) — eb2c37b301
- [x] 3.5 Hide customer account user-detail write controls from view-only users (#10580) — 0ec75ea878

### Phase 4: Full Validation Gate & Finalization

- [x] 4.1 Run full validation gate and template sync checks — 87fd49d60d
