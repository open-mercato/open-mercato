# Evaluation scorer and judge foundations

## TLDR

Extend the existing evaluation workbench with wildcard paths, reusable deterministic scorers, explicit suite thresholds and opt-in judge gating. Record judge usage separately from agent execution, using the platform Money contracts for all new judge monetary values.

## Overview

This completes scorer and judge workstreams of the existing [evaluation workbench](next/2026-07-19-agent-eval-workbench-and-gate.md) and [reproducible evaluation reports](2026-10-21-eval-reports-and-reproducible-regression.md). The implementation stays in the Enterprise `agent_orchestrator` module.

## Problem Statement

Evaluation authors need array-aware assertions and input-grounded quotes. Suite owners need an explicit minimum score and an explicit choice about stochastic judge gating. Judge costs must be observable without changing the historical costs or token counts of the evaluated agent.

## Proposed Solution

- Support guarded wildcard paths, `list_recall`, `input_quote_match` and namespaced deterministic scorer registration.
- Store an optional nullable `min_pass_score` on suite runs. Omitted thresholds preserve existing outcomes; explicit thresholds fail unmeasurable or below-threshold runs.
- Preserve wildcard gate assertions while letting agent-specific warn assertions shadow inherited values.
- Resolve frozen file-backed case names through a bounded tenant/organization/snapshot cache and evict those entries during privacy erasure.
- Fence and bound optional judge input. Judge failures fail closed when judge gating is explicitly enabled; default CI and online judging remain non-gating.
- Record separate judge spans and evidence. Existing agent-run monetary fields, pricing calculators and OTel wire attributes keep their established contracts.

## Architecture and Money Boundaries

The existing pricing calculator remains a legacy adapter. The new judge boundary resolves `Currency` through `currencyPrecisionService` with the trusted tenant and organization and converts integer micros into `Money` using explicit six-place rounding. The unchanged legacy calculator rounds sub-micro amounts before this adapter; Money serialization and rendering preserve the resulting decimal value exactly. Missing currency resolution leaves cost unavailable while retaining usage; it never invents ISO precision.

`JudgeTelemetry.cost` is `Money` in domain code. Assertion-preview responses use `serializeMoney` (`MoneyInput`: exact amount string and currency code). Persisted evidence uses `snapshotMoney` (`MoneySnapshot`: exact amount, currency code and configured decimal places). The existing JSON evidence column retains those snapshots, so no additional scalar money column or MoneyColumns migration is introduced. Browser projections validate the snapshot and use the exact currency formatter with all digits visible. Legacy OTel monetary attributes are serialized only at the existing export boundary.

## Data Models

`agent_eval_suite_runs.min_pass_score` is a nullable `real` column, constrained to `0..1` by command and HTTP validators. Existing rows remain null. No new table is added. Judge evidence is retained and erased with its existing evaluation-result data class; no independent retention store is introduced.

## API Contracts

- `POST /eval-runs` accepts optional nullable `minPassScore`; list/detail responses expose it additively.
- `GET /eval-scorers` reflects the loaded built-in and custom registry.
- `POST /eval-assertions/preview` returns optional judge telemetry with a canonical `MoneyInput` cost.
- Case assertion-result responses expose canonical Money snapshots in trusted evidence JSON.
- Eval-set export preserves gate-severity judge assertions; execution still requires the explicit `judgeMayGate` / `allowJudgeGate` policy.

All endpoints retain their existing auth, feature and tenant/organization checks. Registration accepts code-defined deterministic scorers; it does not execute user-submitted source.

## Migration & Backward Compatibility

The module is pre-GA and ships the scoped nullable `Migration20261230120000_eval_suite_min_pass_score`. No existing pricing table, AgentRun monetary field or shared/core contract is migrated. The new judge telemetry has not shipped; canonical Money shapes replace its draft numeric fields before merge. Existing deterministic defaults and online warn-only behavior remain intact. The upgrade fragment describes the opt-in judge gate and Money boundaries.

## Integration Coverage

- `TC-AGENT-14897-judge-money.spec.ts` uses a local fake provider, scoped currency and price fixtures, the real preview handler, encrypted evidence writer, live result API and browser detail page to prove exact sub-cent MoneyInput/MoneySnapshot boundaries and configured four-place currency precision. Every row and fake server is cleaned up.
- `TC-AGENT-EVAL-SET-001.spec.ts` covers threshold validation/persistence/list/detail and judge-gate export behavior.
- `TC-AGENT-14354-eval-run-case-names-scope.spec.ts` covers selected organization, foreign scope, frozen manifest names and bounded query counts.
- Focused unit suites cover missing currency, exact large decimal formatting, API serialization, wildcard parsing/scoring, failure-closed judge gating, span isolation and threshold outcomes.
- Current-head UI QA must cover assertion controls, threshold validation, judge telemetry, localization and mobile layout. A telemetry-shape change requires fresh evidence for its preview/result/detail paths; older-head screenshots are supporting evidence only.

## Risks & Impact Review

| Risk | Severity / area | Mitigation | Residual risk |
| --- | --- | --- | --- |
| Judge errors silently let a gated case pass. | High / evaluation integrity | Explicit gating policy fails closed; default non-gating paths remain best effort. | Provider nondeterminism remains explicit opt-in. |
| Judge charges contaminate agent execution totals. | High / accounting telemetry | Separate system spans and evaluation evidence; no mutation of AgentRun cost/token fields. | Historical agent pricing contracts remain legacy. |
| Monetary precision is invented or lost. | High / monetary data | Scoped currency resolution, Money domain values and exact canonical serialization; no float round-trip in rendering. | Cost is unavailable when the currency is not configured. |
| Cached names cross tenant boundaries or outlive erasure. | High / tenant privacy | Full scope in cache keys and misses; bounded cache and privacy eviction. | Cache invalidation must run in each serving process. |

## Final Compliance Report

No new module, production dependency or table is introduced. Existing protected shared/core surfaces remain unchanged. The nullable threshold migration and snapshot ship together; no local migration is applied by the review. Judge Money uses trusted JSON snapshots, so there is no new MoneyColumns embed or scalar monetary migration. Privacy retention and data-exit declarations cover the existing result and suite tables. Hosted CI and current-head QA are the required execution evidence; earlier-head evidence is attributed explicitly.

## Changelog

- 2026-12-30 — Documented scorer/judge foundations and canonical new judge-money boundaries during PR #14897 review.
