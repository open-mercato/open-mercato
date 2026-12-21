# Execution plan — Fix failing CI and remaining review blockers (adopted from PR #12644)

**Origin:** adopted — reconstructed by `om-auto-continue-pr` on 2026-12-15 because PR #12644 carried no execution plan.
**PR:** #12644 · **Branch:** `fix/security-canonical-findings-2026-12-15` · **Base:** `main`
**Author:** @pkarw — this plan interprets their intent; correct it by editing this file or commenting on the PR.
**Claim override:** `--force` override applied by @pkarw (explicit user request) over foreign assignees `@droalina`, `@Kapsik89` (no prior atomic lock ref or active claim comment existed).

## 🎯 Goal
Fix all failing/cancelled CI checks (`test`, `core-timezone`, `documents-multi-instance`) and resolve the remaining code-review blockers and minor findings at root cause so PR #12644 passes full local validation and is ready for re-review and human core-team KMS waiver sign-off.

## Scope
- `packages/core/src/modules/sales/commands/__tests__/documents.delete-undo-lifecycle.test.ts` and `documents.order-lifecycle-events.integration.test.ts` (align with the `sales.order.revived` delete-undo lifecycle contract).
- `packages/core/src/modules/staff/commands/__tests__/timesheets-tasks-support-cascade.test.ts` and `packages/core/src/modules/staff/__tests__/fallbackUndoLocking.integration.test.ts` (scoped project-management RBAC fixture setup + denial coverage).
- `packages/enterprise/src/modules/data_exit/lib/{subjectRegistry,subjectEstimator,subjectExecutor,subjectErasurePlanner,subjectErasureExecutor}.ts` and tests (restore optional `SubjectPrivacyRegistry.subjectKinds` compatibility).
- `packages/core/src/modules/catalog/api/prices/route.ts`, `packages/enterprise/src/modules/agent_orchestrator/lib/identity/userDisplayNames.ts`, and their unit tests (sanitized telemetry error reporting on RBAC/DI fallback catches).
- `upgrade-notes/unreleased/` (GCP KMS `apiEndpoint` restriction & `agent_orchestrator` org-scoped pricing fragments), `.ai/specs/enterprise/2026-11-25-cloud-kms-drivers.md` (Migration & Backward Compatibility update), and `upgrade-notes/security-exceptions/` (dated exception record with `waiver_by: pending`).

## Non-goals
- Do not restore arbitrary unsafe `apiEndpoint` destinations in `@open-mercato/enterprise-kms-driver-gcp`.
- Do not fabricate or self-grant the human core-team personal waiver acknowledgment required by `BACKWARD_COMPATIBILITY.md` Emergency Security Exception step 5.
- Do not alter unrelated security remediations already validated on PR #12644.

## Evidence
| Conclusion | Drawn from | Confidence |
|---|---|---|
| `test` & `core-timezone` fail 6 tests across 2 suites (`documents.delete-undo-lifecycle.test.ts`, `timesheets-tasks-support-cascade.test.ts`) | CI run 49550432057 jobs 152570548265 & 152570548274; review `PRR_kwDOPtV_vM8AAAABeqprNw` | high |
| `documents-multi-instance` cancelled after `documents.order-lifecycle-events.integration.test.ts` failure and 30s timeout/hang in `fallbackUndoLocking.integration.test.ts` | CI run 49550432057 job 152570548330 logs | high |
| `SubjectPrivacyRegistry.subjectKinds` breaks STABLE public registry construction | Review `PRR_kwDOPtV_vM8AAAABeqprNw` & `subjectRegistry.ts:43` | high |
| Swallowed RBAC/DI errors in `catalog/api/prices/route.ts:289` and `userDisplayNames.ts:63,102,106` violate checklist §23 | Review `PRR_kwDOPtV_vM8AAAABeqprNw` | high |
| KMS `apiEndpoint` compatibility artifacts & org-scoped pricing upgrade fragment missing | Review `PRR_kwDOPtV_vM8AAAABeqprNw` & `BACKWARD_COMPATIBILITY.md` | high |

## Assumptions
- The `sales.order.revived` emission on delete-undo of non-cancelled orders (introduced in `b6986bc54e` and covered in `orderLifecycleEvents.test.ts` + `2026-12-14-promotions-order-revival-reinstates-usage.md`) is the intended contract, so the two command-level tests must be aligned with it.
- The `upgrade-notes/security-exceptions/` record will use `waiver_by: pending` until a core-team member personally posts their waiver comment on PR #12644, matching existing repo records (`2026-11-15-agent-evaluation-regex-safety.md`, `2026-12-11-customer-attachment-owner-access.md`).

## Risks
- Personal core-team acknowledgment for the KMS Emergency Security Exception cannot be supplied by automation; merge/approval remains gated on that human comment.
- PostgreSQL-backed integration tests (`fallbackUndoLocking.integration.test.ts`, `documents.order-lifecycle-events.integration.test.ts`) require a reachable Docker/Postgres testcontainer or hosted CI run for full live verification.

## Progress

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Already landed on this PR (reconstructed)

- [x] 1.1 Remediate 32 canonical security audit findings and prior review feedback — 068e8bf3e6

### Phase 2: Fix failing CI suites at root cause

- [x] 2.1 Align sales delete-undo lifecycle unit and integration tests with the sales.order.revived contract — 5d2be289b7
- [x] 2.2 Grant scoped project-management RBAC in staff task cascade and fallback-undo-locking test fixtures while preserving denial cases — 5d2be289b7

### Phase 3: Address remaining code review blockers and minor findings

- [x] 3.1 Make SubjectPrivacyRegistry.subjectKinds optional with a shared derivation helper across data_exit consumers and add legacy-shape tests — f9ddbc5aff
- [x] 3.2 Add sanitized telemetry error reporting to RBAC/DI fallback catches in catalog prices route and agent_orchestrator userDisplayNames with failure assertions — 457eb7376a
- [x] 3.3 Add KMS apiEndpoint and org-scoped pricing upgrade-notes fragments, cloud-kms spec compatibility section, and dated security-exception record — 73741c102d

### Phase 4: Full validation gate and authoritative review pass

- [x] 4.1 Run full configured validation.commands gate and affected timezone/PostgreSQL verification — 89d9bb27c6
- [x] 4.2 Run om-auto-review-pr --autofix pass and finalize PR — 27dc0e004c
