# Execution Plan — Bundle 4 (v0.11.x): Platform, Privacy, Workflows, Content & UI

## Goal

Bundle 8 open `backport release/v0.11.x` maintenance-bot PRs (#12740, #12881, #12884, #12888, #12909, #12918, #12919, #12925) into one verified, review-clean, QA-verified PR against `main`, fixing all remaining review findings before closing the superseded PRs.

## Scope

- **#12740** (`packages/enterprise/src/modules/privacy`): Scope privacy requests inbox reads and intake to active organization / effective tenant; require explicit `tenantScopeWide: true` for tenant-wide intake (`Closes #12732`).
- **#12881** (`packages/core/src/modules/communication_channels`, `packages/upgrade-actions`, app/template i18n): Protect queued system email diagnostics, add historical terminal cleanup upgrade action, and fix `@haxiorz` Blocker by requiring unrestricted tenant-wide `configs.manage` authority at the shared HTTP upgrade-actions boundary (`GET`/`POST /api/upgrade_actions/actions`) with unit + real-PostgreSQL/RBAC integration coverage (`Closes #11501`).
- **#12884** (`packages/core/src/modules/customers`, `entities`, `query_index`): Honor mutation guard payloads in custom write routes, lock purge target identity, preserve optional `accessRestricted` on batch metadata updates (`Closes #11490`).
- **#12888** (`packages/core/src/modules/workflows`): Assign checkout demo Customer Information task to `{{workflow.initiatedBy}}`, exclude `trigger:` and `api_key:` machine initiators from direct human assignment, enforce workflow definition override guard coverage (`Closes #10999`, `Closes #11502`).
- **#12909** (`packages/ui/src/backend/inputs`, `packages/core/src/modules/currencies`): Preserve typed time segments at either caret position and fix `@haxiorz` Major finding by coalescing/serializing `CurrencyFetchingConfig` `syncTime` PUT saves against the latest returned `updatedAt` while preserving in-flight user drafts (`Closes #11804`).
- **#12918** (`packages/content`): Show staff account actions on public legal pages (`/privacy`, `/terms`) without altering host-scoped legal document selection (`Closes #12915`).
- **#12919** (`apps/mercato/src/components`, `packages/create-app/template/src/components`): Close cookie settings popover when following the Privacy Policy link, mirrored across app and template (`Closes #12913`).
- **#12925** (`packages/core/src/modules/directory`): Repair sidebar logo PNG fixture and await `decode()` in `TC-DIR-015`.

## Non-goals

- Do not touch design-system governance files (`.ai/ds-rules.md`, `globals.css`, etc.).
- Do not push to `main` or `release/*`, force-push, or merge any PR.

## Implementation Plan

### Phase 1: Privacy & System Email Diagnostics (#12740, #12881)
- 1.1 Port #12740 (privacy requests inbox scope & explicit tenant-wide intake) and run targeted unit tests.
- 1.2 Port #12881 (queued system email diagnostics redaction + cleanup action) and fix the shared HTTP tenant-wide upgrade-action authorization blocker with unit & integration tests.

### Phase 2: Mutation Guards & Workflows (#12884, #12888)
- 2.1 Port #12884 (custom write route mutation guard payload handling & revalidation) and run targeted unit tests.
- 2.2 Port #12888 (workflow checkout ownership, machine-initiator exclusion, override guard coverage) and run targeted unit tests.

### Phase 3: Time Input, Legal Pages, Cookie Popover & Logo Fixture (#12909, #12918, #12919, #12925)
- 3.1 Port #12909 (`TimeInput` segment editing) and fix `CurrencyFetchingConfig` in-flight save coalescing & deferred-PUT regression test.
- 3.2 Port #12918 (staff account menu on legal pages), #12919 (close cookie settings popover on privacy link, app + template parity), and #12925 (directory sidebar logo PNG fixture).

### Phase 4: Generation, Validation, Labeling & Superseded PR Closure
- 4.1 Run `yarn generate`, rebuild affected packages, run targeted Jest suites, i18n checks, `yarn template:sync`, and scoped typechecks.
- 4.2 Finalize PR body (`Closes #...`, `Supersedes #...`, SQL statement counts), apply normalized labels + `backport release/v0.11.x` + label-rationale comment, and close superseded PRs #12740, #12881, #12884, #12888, #12909, #12918, #12919, #12925.

### Phase 5: Review + QA Rounds (Port 3104) & Ready Promotion
- 5.1 Round 1: full `om-auto-review-pr --autofix` + headless `om-auto-qa-pr` on port 3104 with inline screenshot evidence.
- 5.2 Round 2 (+ Round 3 if any code changes): re-review + re-QA until 0 Critical/High/Medium findings & QA PASS.
- 5.3 Stop all started processes, promote PR to ready, release `in-progress`, and report completion.

## Risks

- Shared spec `.ai/specs/implemented/SPEC-041m1-mutation-guard-registry.md` is edited by both #12884 and #12888; merge both sections cleanly.
- Adding `packages/core/src/modules/communication_channels/upgrades.ts` requires `yarn generate` and package rebuild.
- `apps/mercato/src/i18n/*.json` and `apps/mercato/src/components/GlobalNoticeBars.tsx` must stay in parity with `packages/create-app/template/` (`yarn template:sync`).

## Progress

PR: #12983

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Privacy & System Email Diagnostics (#12740, #12881)

- [x] 1.1 Port #12740 (privacy requests inbox scope & explicit tenant-wide intake) — 0926950fbf
- [x] 1.2 Port #12881 (queued system email diagnostics) and fix HTTP tenant-wide upgrade-action authorization — 8ac6d7aed2

### Phase 2: Mutation Guards & Workflows (#12884, #12888)

- [x] 2.1 Port #12884 (mutation guard payloads in custom write routes) — 4ad2704d9f
- [x] 2.2 Port #12888 (workflow checkout ownership & guard coverage) — aee900db4e

### Phase 3: Time Input, Legal Pages, Cookie Popover & Logo Fixture (#12909, #12918, #12919, #12925)

- [x] 3.1 Port #12909 (`TimeInput`) and fix `CurrencyFetchingConfig` save coalescing — 93bafb1112, a09413712d
- [x] 3.2 Port #12918, #12919, and #12925 — 92a7b3551b, 1b8269daa5, c5457b0cbb

### Phase 4: Generation, Validation, Labeling & Superseded PR Closure

- [x] 4.1 Run generation, targeted tests, i18n, template sync, and typechecks — 175b80e205
- [x] 4.2 Finalize PR description, apply labels, and close superseded PRs — PR #12983 (`backport release/v0.11.x`), closed #12740, #12881, #12884, #12888, #12909, #12918, #12919, #12925

### Phase 5: Review + QA Rounds (Port 3104) & Ready Promotion

- [x] 5.1 Round 1 review (`om-auto-review-pr --autofix`) + headless QA (`om-auto-qa-pr`, port 3104) — decaffe626, f05b5dcf38
- [x] 5.2 Round 2 (+ Round 3 if needed) re-review + re-QA until clean — APPROVE (0 Critical/High/Medium), QA PASS (11/11)
- [x] 5.3 Promote PR to ready, release claim, and report completion


### Phase 6: Explicit-null privacy compatibility continuation (deb8d120)

- [ ] 6.1 Preserve authorized explicit `organizationId: null` (including `tenantScopeWide: false`), implicit All refusal, current access helpers, and the seven other bundled fixes; extend route/HTTP regression and compatibility specification.
- [ ] 6.2 Record failing-before/passing-after route boundaries and three substantive source review passes on the resulting privacy source tree; no self-approval.
- [ ] 6.3 Execute three actual managed native TC-PRIVACY-003 API/headless UI runs with owned disposable fixtures and screenshots on the resulting head.
- [ ] 6.4 Publish narrow evidence, current CI findings and remaining independent review/human QA limits; stop owned resources and release only this run's claim last.

This continuation starts at `7c3a9334f2e1945cf36d1c60db3d65c9ce02b112`. The earlier phases and author credits are preserved. Source-branch `2f13ae68cc` evidence is historical and does not qualify this successor or the full eight-feature bundle. Only the privacy route/tests/spec and this plan may change; `access.ts`, security privacy-013/017 fixtures, CSV and CRM are excluded. Existing human QA and independent native approval are unwaived. Full validation remains hosted; local fallback is narrow when new-head check data is unusable, and native QA uses the repository CLI with every build check enabled and the supported 12 GiB heap.
