# Execution plan — AO query indexes, cost-stats org predicate, docs drift

Source: post-cleanup audit of Agent Orchestrator (findings S1–S5, C8 index part, D1–D7), PR D of four disjoint PRs (A races, B encryption/hardening, C settings authority, D indexes + docs).

## Goal

Add the indexes the real agent_orchestrator query paths need, add the missing organization predicate to the cost-stats joins, and bring the AO docs back in line with the code. No behavior change.

## Scope

- `packages/enterprise/src/modules/agent_orchestrator/data/entities.ts` (index declarations only)
- One stacked migration + `migrations/.snapshot-open-mercato.json`
- `lib/costs/costStats.ts` (join predicates)
- Tests: `__tests__/schema-currencies-rollups-indexes.test.ts`, `__tests__/cost-stats.test.ts`
- Docs: `.ai/docs/agent-orchestrator/{data-model,file-agents-and-surfaces,identity-and-web-egress}.md`, module `AGENTS.md`, the module-tracked `.ai/skills/om-create-opencode-agent/SKILL.md` (root `.ai/skills/om-create-opencode-agent` is a symlink to it)

Non-goals: snapshotService (PR B), settings routes (PR C), write races (PR A), retention / rollup pruning / cockpit counter windows.

## Implementation Plan

### Phase 1: Schema + cost stats

- 1.1 Declare `agent_runs_org_source_created_idx` (partial on `deleted_at is null`), `agent_runs_parent_run_idx` (`parent_run_id` first so tenant-wide privacy lookups use it too), `agent_proposals_org_agent_source_created_idx` (partial), `agent_corrections_org_workflow_instance_idx`; stacked migration + snapshot; schema test.
- 1.2 Add `organization_id` predicates to the `process_instances` and `agent_proposals` joins in `computeCostStats`; unit test asserting them.

### Phase 2: Docs

- 2.1 data-model.md (tenant-scope exception, missing tables, cost columns, `readMigrationsSql`), AGENTS.md (scope exception, `AgentRunReview` append-only, real CLI test command).
- 2.2 file-agents-and-surfaces.md (route table regenerated from `api/**`, cockpit, module tree, renamed files), identity-and-web-egress.md (adapters), om-create-opencode-agent skill (native runtime default, enterprise typecheck).

## Risks

- Snapshot written by hand (the generator needs a built CLI and a DB connection); mirrors the existing entry shapes and is checked by the schema test.
- `agent_runs_invocation_uq` is intentionally not partial on `deleted_at` (S5): nothing soft-deletes agent runs today, and a run must keep its invocation identity even if one were soft-deleted, so a retry can never mint a second run for the same `(workflow_instance_id, step_id, invocation_id)`. Recorded here and in the PR body; no inline comment per repo rules.

## Progress

PR: #12801

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Schema + cost stats

- [x] 1.1 Declare the four indexes with a stacked migration, snapshot and schema test — f7e651dae35
- [x] 1.2 Scope the cost-stats joins by organization — bdd2b193fa8

### Phase 2: Docs

- [x] 2.1 Data model doc and module AGENTS.md — 7cc93462acc
- [x] 2.2 Surfaces doc, egress doc and opencode-agent skill — 4b874d8a7e3
