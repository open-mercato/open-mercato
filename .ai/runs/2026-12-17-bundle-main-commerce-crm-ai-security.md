# Execution Plan — Bundle 6 (main-only): CRM, Customer Groups, WMS & Enterprise AI

## Goal

Bundle 4 open maintenance PRs targeting `main` (no backport labels) into one verified, reviewed, QA-tested PR, fixing all existing review findings and CI failures while porting:

1. **#12715** — `fix(agent_orchestrator): identify deals in proposal facts` (Closes #12059)
   - Fix `@haxiorz` blocker (`ProposalFacts.tsx:48`): add real-path integration coverage verifying same-scope allowed, permission-denied (no `customers.deals.view`), and wrong-organization cases.
   - Fix `@haxiorz` minor (`ProposalFacts.tsx:70`): expose both full deal title and full ID in tooltip (`"<title> (<id>)"`) and stabilize React element key.
2. **#12825** — `fix(customers): reject unavailable organization selections on label writes` (Closes #12791)
   - Port shared `resolveWriteOrganizationIdOrDeny` helper and label write route enforcement; audit edge cases and verify tests.
3. **#12901** — `fix(wms): synchronize catalog deletes with stock writes (#12070)` (Closes #12070)
   - Port transactional catalog deletion stock guard + `FOR KEY SHARE` variant row locks across WMS inventory actions and reservations; verify unit and PostgreSQL concurrency tests (note: `CI-CRM-DISCONNECT-DEFAULT` is an unrelated preset blocker tracked in #12968).
4. **#12924** — `fix(customer-groups): reconcile order credit on delete and restore` (Closes #8406)
   - Port order credit lifecycle subscribers, reinstatement refusal notifications, and concurrency tests; resolve `i18n/*.json` conflicts against `origin/main` and fix the unsorted-key CI failure in `i18n:check-sync`.

## Scope

- `packages/enterprise/src/modules/agent_orchestrator/**`
- `packages/core/src/modules/customers/api/labels/**`
- `packages/shared/src/lib/auth/**`
- `packages/core/src/modules/catalog/**`
- `packages/core/src/modules/wms/**`
- `packages/core/src/modules/wms_sales/**`
- `packages/customer-groups/src/modules/customer_groups/**`
- `.ai/specs/2026-06-13-wms-ledger-integrity.md`
- `.ai/runs/2026-12-17-bundle-main-commerce-crm-ai-security.md`

### Non-goals

- Do not touch design-system governance files.
- Do not add backport labels (all 4 source PRs and linked issues target `main` only).
- Do not modify unrelated modules or fix unrelated baseline CI issues (e.g. #12968).

## Implementation Plan

### Phase 1: Agent Orchestrator deal facts (#12715 / Closes #12059)
- 1.1 Port #12715 changes and fix `@haxiorz` minor tooltip/key finding in `ProposalFacts.tsx` and `proposalFactsData.ts`.
- 1.2 Add real-path integration test covering same-scope allowed, permission-denied, and wrong-organization deal lookup (`TC-AGENT-12059-proposal-deal-facts-scope.spec.ts`), and verify unit tests.

### Phase 2: Customers label write scope (#12825 / Closes #12791)
- 2.1 Port #12825 changes (`resolveWriteOrganizationIdOrDeny` + label write routes) and verify targeted unit/route tests.

### Phase 3: Catalog-WMS delete/stock synchronization (#12901 / Closes #12070)
- 3.1 Port #12901 changes (catalog delete guard, WMS `FOR KEY SHARE` locks, reservation guard, spec changelog, tests) and verify targeted unit + PostgreSQL concurrency tests.

### Phase 4: Customer Groups order credit lifecycle (#12924 / Closes #8406)
- 4.1 Port #12924 changes, resolve `i18n/*.json` conflicts and key ordering cleanly against `origin/main`, verify module-coupling, i18n sync, and PostgreSQL concurrency tests.

### Phase 5: Bundle validation, PR lifecycle, review & QA rounds
- 5.1 Run targeted validation (typecheck, lint, i18n sync, module coupling, jest suites) and finalize bundled PR body/labels; close superseded PRs #12715, #12825, #12901, #12924.
- 5.2 Complete 2-3 full rounds of `om-auto-review-pr --autofix` and `om-auto-qa-pr` (headless on port `3106`) until 0 Critical/High/Medium findings and QA PASS; mark PR ready and release `in-progress`.

## Risks

- High risk (`risk-high`) across tenant/org scoping, financial credit ledger reconciliation, and cross-module database row locks.
- PR #12924 introduces `customer_groups` subscribers and notification definitions; verify generated registries and module coupling remain clean.
- Preserve contributor credits (`Co-authored-by`) from original PR commits.

## Progress

PR: #13000

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Agent Orchestrator deal facts (#12715 / Closes #12059)

- [x] 1.1 Port #12715 changes and fix tooltip/key review finding — 44579b117a
- [x] 1.2 Add real-path scoped deal-lookup integration test and verify unit tests — 44579b117a

### Phase 2: Customers label write scope (#12825 / Closes #12791)

- [x] 2.1 Port #12825 changes and verify unit and route tests — 8cbec91a7c

### Phase 3: Catalog-WMS delete/stock synchronization (#12901 / Closes #12070)

- [x] 3.1 Port #12901 changes and verify catalog/WMS unit and concurrency tests — 04ad546eb5

### Phase 4: Customer Groups order credit lifecycle (#12924 / Closes #8406)

- [x] 4.1 Port #12924 changes, resolve i18n conflicts/sorting, and verify coupling/concurrency tests — dbdc574ac8

### Phase 5: Bundle validation, PR lifecycle, review & QA rounds

- [x] 5.1 Run validation gate, finalize PR metadata/labels, and close superseded PRs — 63109eca45
- [x] 5.2 Complete 2-3 rounds of om-auto-review-pr --autofix and om-auto-qa-pr on port 3106 — dfc182d264
