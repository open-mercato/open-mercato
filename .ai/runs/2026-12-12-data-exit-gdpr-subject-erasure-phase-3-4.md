# Execution Plan: GDPR Subject Erasure — Phases 3 & 4 (All-Module Rollout, Standalone Authoring & Program Closure)

- **Source doc:** `.ai/specs/enterprise/GDPR/2026-12-08-data-exit-gdpr-subject-erasure.md`
- **Companion coverage specs:** `.ai/specs/GDPR/2026-11-16-privacy-coverage.md`, `.ai/specs/enterprise/GDPR/2026-11-16-privacy-coverage-enterprise.md`, `.ai/specs/GDPR/2026-11-15-gdpr-ready-deployments-program.md`
- **Refs:** #12304, #11961, #8593, #11885
- **Branch:** `feat/data-exit-gdpr-subject-erasure-phase-3-4`
- **Base branch:** `feat/data-exit-gdpr-subject-erasure` (stacked on PR #12304, which is actively undergoing `om-auto-qa-pr` for Wave 1)

## Goal

Complete Phases 3 and 4 of `.ai/specs/enterprise/GDPR/2026-12-08-data-exit-gdpr-subject-erasure.md`:
1. Deliver owner-tested `privacy.ts` declarations and DI `PrivacyHandler` drivers (or explicit reasoned `exemptTables`) for all 55 remaining modules / 326 tables in `packages/core/src/__tests__/privacy-coverage-baseline.json` so the platform baseline shrinks to **0** (`[]`, `MAX_BASELINE_TABLES = 0`).
2. Deliver Phase 4 standalone authoring (`packages/create-app` example `privacy.ts` + DI handler, `src/__tests__/privacy-coverage.test.ts` with empty downstream baseline, standalone guides/AGENTS/scaffold parity), source-linked privacy metadata in `packages/cli/src/lib/generators/module-facts.ts`, framework module guides (`.ai/docs/module-development.md` + docs), and program closure tests (`TC-PRIVACY-013/014/016` / cross-module export+erasure+residue verification).
3. Verify the running Enterprise app in headless Playwright across the all-module registry (`notCovered` = 0) with live screenshots attached to the PR.

## Progress

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 3: All-Module Privacy Rollout (55 Modules / 326 Baseline Tables)

- [x] 3.1 Wave A — Exempt, configuration-only, operational, and statutory-ledger module declarations (22 platform modules) — `909c3c9e25`
- [x] 3.2 Wave B — Per-user (staff & team member) personal-data module handlers (`notifications`, `push_notifications`, `devices`, `api_keys`, `perspectives`, `dashboards`, `integrations`, `onboarding`, `planner`) + `readAuthUserDeletedPayload` — `0aa92dd80b`, `909c3c9e25`
- [x] 3.3 Wave C — Commerce & CRM-linked module handlers (`sales`, `shipping_carriers`, `checkout`, `payment_gateways`, `cart`, `warranty_claims`, `promotions`, `customer_groups`) — `909c3c9e25`
- [x] 3.4 Wave D — Communications, forms, staff, documents, workflows, AI assistant, and marketing automation handlers (`forms`, `messages`, `communication_channels`, `inbox_ops`, `phone_calls`, `workflows`, `ai_assistant`, `staff`, `documents`, `marketing_automation`) — `909c3c9e25`
- [x] 3.5 Wave E — Enterprise module handlers (`security`, `sso`, `record_locks`, `agent_orchestrator`) — `909c3c9e25`

### Phase 4: Standalone Authoring, Module Facts, Guides & Closure Gate

- [x] 4.1 `packages/create-app` template sample (`example`, `example_customers_sync`), standalone `privacy-coverage.test.ts` (`maxBaseline: 0`), managed harness & guides parity — `740de9a7f9`
- [x] 4.2 Empty `privacy-coverage-baseline.json` (`[]`) and enforce `MAX_BASELINE_TABLES = 0` in `privacy-table-coverage.test.ts` — `909c3c9e25`
- [x] 4.3 Source-linked privacy metadata in `packages/cli/src/lib/generators/module-facts.ts` + tests — `740de9a7f9`
- [x] 4.4 Framework module guides (`.ai/docs/module-development.md`, create-app guides, upgrade notes) — `740de9a7f9`
- [x] 4.5 Program closure tests (`TC-PRIVACY-013`, `TC-PRIVACY-014`, `TC-PRIVACY-016`), full validation, and live browser QA with screenshots — `740de9a7f9`

### Review follow-up

- Physically delete eligible sales documents, form submissions, and calls. Shared or operationally linked records are explicitly accounted for, with surviving subject roots where necessary. Form submissions with other actors refuse hard deletion because the revision payload cannot be safely split by actor.
- Report sent-message and operational staff attribution retention in preview and apply. Warehouse movements, putaway tasks, warehouse assignments, category suggestions, progress jobs, and scheduled jobs use scoped staff lookups.
- Persist scoped agent artifact cleanup intent before removing external bytes. Finalize the owner receipt only after storage deletion succeeds.
- Fail closed on incomplete cart, message, and forms scans and unreadable form revision ciphertext. Batch sales subject profile resolution per scope.
- Validate sales, forms, and calls with isolated PostgreSQL deletion, refusal, and replay fixtures. Run focused privacy, artifact-storage, and zero-baseline coverage tests.
