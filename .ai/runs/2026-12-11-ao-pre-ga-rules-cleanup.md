# Execution Plan: Retire squash-only/zero-DDL and Pre-GA backward-compatibility restrictions for `agent_orchestrator`

- **Date:** 2026-12-11
- **Slug:** `ao-pre-ga-rules-cleanup`
- **Branch:** `feat/ao-pre-ga-rules-cleanup`
- **Base branch:** `main`
- **Engine:** `om-auto-create-pr (steps: 12, --loop: no)`

## Goal

Retire the obsolete `squash-only` / `zero-DDL` migration rules and add a clear Pre-GA backward-compatibility exemption for the unreleased `agent_orchestrator` enterprise module across rules, docs, specs, skills, and the migration-helper tests, without changing any runtime code or database schema.

## Scope

1. **`BACKWARD_COMPATIBILITY.md`**: Add a concise English **Pre-GA / Unreleased Modules Exemption** section for `agent_orchestrator`, remove the 4 purely AO-only dated waiver entries (`#9117`, `#9118`, `2026-11-24 — Trace ingest`, `#10605`), preserve the OSS MCP disclosure in `#12234`, and satisfy both the upper and lower byte bounds of `packages/create-app/src/lib/compatibility-context-budget.test.ts`.
2. **`packages/enterprise/AGENTS.md`**: Document `agent_orchestrator`'s Pre-GA exemption from `BACKWARD_COMPATIBILITY.md` ceremony and its switch to standard stacked MikroORM migrations.
3. **`packages/enterprise/src/modules/agent_orchestrator/AGENTS.md` + `.ai/docs/agent-orchestrator/*.md` + `scripts/agents-md-budget.baseline.json`**: Remove squash-only / zero-DDL debt sections, document Pre-GA policy, fix `Always #1` (`research | proposal | artifact`), preserve all security & architectural invariants, slim `AGENTS.md` to <= 10 KB while extracting detailed reference docs to `.ai/docs/agent-orchestrator/`, and register the chain in `scripts/agents-md-budget.baseline.json`.
4. **Migration scripts & tests**: Delete `migrations/adopt-squash.mjs` and `__tests__/adopt-squash-guard.test.ts`; replace `__tests__/helpers/squashMigration.ts` with `__tests__/helpers/migrations.ts` (`readAllMigrationsSql()`); update all 6 test files importing it so every schema assertion still passes.
5. **Skill & review checklist alignment**: Update `packages/enterprise/src/modules/agent_orchestrator/.ai/skills/om-create-opencode-agent/SKILL.md` (proposal envelope, result kinds, `OM_WEB_SEARCH_ADAPTERS`) and align `.ai/review-checklist.md` + `.ai/skills/om-implement-spec/references/code-review-compliance.md` with `packages/core/AGENTS.md` migration workflow.
6. **Superseded AO specs & metadata fixes**: Update `.ai/specs/2026-10-21-agent-platform-capabilities-roadmap.md`, add a 1-line superseded banner to the 7 AO specs citing squash-only / no-DDL, fix `@open-mercato/core` → `@open-mercato/enterprise` in `2026-06-19-agent-orchestrator-conventions.md`, and update the June 2026 status note in `.ai/specs/enterprise/agent-orchestrator/README.md`.

### Non-Goals

- No changes to runtime TypeScript source files (`api/`, `commands/`, `lib/`, `components/`, `backend/`, `data/entities.ts`, `encryption.ts`), `packages/enterprise/package.json`, or `scripts/deprecation-allowlist.json`.
- No database migrations created or applied (`yarn db:migrate` is not run).

## Implementation Plan

### Phase 1: Pre-GA backward-compatibility policy & enterprise guidelines
- **1.1** Update `BACKWARD_COMPATIBILITY.md` with the Pre-GA exemption, remove the 4 AO-only waivers, keep the OSS MCP part of `#12234`, and pass `compatibility-context-budget.test.ts`.
- **1.2** Update `packages/enterprise/AGENTS.md` with `agent_orchestrator`'s Pre-GA compatibility and stacked-migration policy.

### Phase 2: Slim `agent_orchestrator/AGENTS.md` & extract reference docs
- **2.1** Extract detailed reference prose/tables into `.ai/docs/agent-orchestrator/` (`taxonomy-and-caseload.md`, `process-model.md`, `trace-otel-and-integrity.md`, `identity-and-web-egress.md`, `file-agents-and-surfaces.md`, `data-model.md`).
- **2.2** Slim `packages/enterprise/src/modules/agent_orchestrator/AGENTS.md` to <= 10 KB, apply Pre-GA policy and `Always #1` fix, preserve every invariant, and register the chain in `scripts/agents-md-budget.baseline.json`.

### Phase 3: Retire dead squash script & update migration-helper tests
- **3.1** Delete `migrations/adopt-squash.mjs` and `__tests__/adopt-squash-guard.test.ts`; replace `__tests__/helpers/squashMigration.ts` with `__tests__/helpers/migrations.ts` (`readAllMigrationsSql()`).
- **3.2** Update all 6 migration test files to import `readAllMigrationsSql` and verify every schema assertion passes.

### Phase 4: Fix stale skill & review checklist contradictions
- **4.1** Update `packages/enterprise/src/modules/agent_orchestrator/.ai/skills/om-create-opencode-agent/SKILL.md`.
- **4.2** Align `.ai/review-checklist.md` and `.ai/skills/om-implement-spec/references/code-review-compliance.md` with `packages/core/AGENTS.md`.

### Phase 5: Mark historical zero-DDL / squash-only specs as superseded
- **5.1** Update `.ai/specs/2026-10-21-agent-platform-capabilities-roadmap.md` and add the 1-line superseded banner to the 7 AO specs.
- **5.2** Fix packaging reference in `2026-06-19-agent-orchestrator-conventions.md` and update `.ai/specs/enterprise/agent-orchestrator/README.md`.

### Phase 6: Full validation, PR finalization, and authoritative review
- **6.1** Run all required checks (`yarn agents:check-budget`, `compatibility-context-budget.test.ts`, all 6 AO migration tests, zero-reference grep, and full validation gate).
- **6.2** Refresh PR body, apply labels + rationale comment, run `om-auto-review-pr --autofix`, post summary comment, and mark PR ready.

## Risks

- **`BACKWARD_COMPATIBILITY.md` tight byte band:** `compatibility-context-budget.test.ts` enforces both an upper cap (`bytes <= maxTotalContextBytes`) and a lower unused-budget cap (`maxTotalContextBytes - bytes <= 4096`). Removing 4 AO entries and adding the Pre-GA exemption must stay within that exact window without loosening test bounds.
- **Preserving all AO invariants when slimming `AGENTS.md`:** Moving reference tables to `.ai/docs/agent-orchestrator/` must retain every security and architectural invariant in `AGENTS.md` itself while staying <= 10 KB.
- **Test assertions on concatenated migrations:** Two of the 6 migration tests inspect `down()` via `sql.indexOf('override down()')` — verify the exact assertions still match when multiple `Migration*.ts` files are concatenated chronologically.

## Progress

PR: #12312

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Pre-GA backward-compatibility policy & enterprise guidelines

- [x] 1.1 Update BACKWARD_COMPATIBILITY.md with Pre-GA exemption and remove 4 AO-only waivers — b717b8691a
- [x] 1.2 Update packages/enterprise/AGENTS.md with Pre-GA compatibility and migration policy — b717b8691a

### Phase 2: Slim agent_orchestrator/AGENTS.md & extract reference docs

- [x] 2.1 Extract detailed AO reference docs to .ai/docs/agent-orchestrator/ — 9bfee6424e
- [x] 2.2 Slim agent_orchestrator/AGENTS.md to <= 10 KB and register chain in agents-md-budget.baseline.json — 9bfee6424e

### Phase 3: Retire dead squash script & update migration-helper tests

- [x] 3.1 Delete adopt-squash script/test and replace squashMigration helper with migrations.ts — 33709a79cd
- [x] 3.2 Update all 6 AO migration test files to use readAllMigrationsSql — 33709a79cd

### Phase 4: Fix stale skill & review checklist contradictions

- [x] 4.1 Fix stale envelope, result kind, and web search env in om-create-opencode-agent SKILL.md — 48191c4bf2
- [x] 4.2 Align review-checklist.md and code-review-compliance.md with core AGENTS.md migration workflow — 48191c4bf2

### Phase 5: Mark historical zero-DDL / squash-only specs as superseded

- [x] 5.1 Update roadmap spec and add superseded banner to 7 AO specs — 5a0a9df01b
- [x] 5.2 Fix packaging in agent-orchestrator conventions spec and update AO specs README — 5a0a9df01b

### Phase 6: Full validation, PR finalization, and authoritative review

- [x] 6.1 Run required checks and full validation gate — local mode green (all 9 validation.commands + agents:check-budget + compatibility-context-budget.test.ts + 6 AO migration tests + template:sync)
- [x] 6.2 Finalize PR body/labels, run om-auto-review-pr --autofix, post summary, and promote to ready — PR #12312 reviewed & promoted to ready
