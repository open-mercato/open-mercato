# Checkpoint 1 — Phase 1 (Steps 1.1..1.5)

- **Timestamp (UTC):** 2026-12-29T23:49:10Z
- **Branch:** `feat/eval-scorer-and-judge-foundations`
- **Commit range:** `857a7294892..dec14af8a5b`
- **Steps covered:** `1.1`, `1.2`, `1.3`, `1.4`, `1.5` (Workstream A — Eval Scorer & Threshold Foundations: G14, G21, G24, G25)
- **Runner:** local (`yarn ...`)

## Touched Areas
- `packages/enterprise/src/modules/agent_orchestrator/lib/eval/registry/{shared,text,structured,index}.ts`
- `packages/enterprise/src/modules/agent_orchestrator/lib/sdk/{evalScorers,defineAgent}.ts`
- `packages/enterprise/src/modules/agent_orchestrator/data/{entities,validators}.ts` + `migrations/Migration20261230120000_eval_suite_min_pass_score.ts` + `.snapshot-open-mercato.json`
- `packages/enterprise/src/modules/agent_orchestrator/commands/evalRuns.ts` + `lib/eval/{suiteRunFields,evalGate}.ts`
- `packages/enterprise/src/modules/agent_orchestrator/api/{eval-scorers/route,eval-runs/route,eval-runs/[id]/route}.ts`
- `packages/enterprise/src/modules/agent_orchestrator/components/evalRunTypes.ts` + `backend/agents/[id]/components/{RunEvaluationDrawer,EvaluationTab}.tsx` + `backend/eval-runs/[id]/page.tsx`
- `packages/enterprise/src/modules/agent_orchestrator/i18n/{en,de,es,ko,pl}.json`

## Checks

| Check | Status | Notes |
|-------|--------|-------|
| `yarn workspace @open-mercato/enterprise typecheck` | PASS | 0 TypeScript errors |
| Scoped Phase 1 Jest suites (15 suites, 208 tests) | PASS | `eval-wildcard-paths`, `eval-registry`, `eval-custom-scorers`, `eval-assertion-resolution`, `eval-scorers-route-rubrics`, `eval-runs-commands`, `eval-runs-create-route`, `eval-runs-list-route`, `eval-run-detail-route`, `run-evaluation-drawer-threshold`, `run-evaluation-snapshot`, `eval-run-evidence-view`, `evaluation-tab-wildcard-toggle`, `schema-eval-set-snapshots`, `Migration20261230120000_eval_suite_min_pass_score` |
| `yarn i18n:check-sync` | PASS | All 105 modules in sync across `en`, `de`, `es`, `ko`, `pl` |
| `yarn i18n:check-usage` | PASS | 0 missing translation keys |
| Browser / live UI smoke check | SKIPPED | 2026-12-29T23:49:10Z — skipped at Checkpoint 1: no running dev server in this worktree and Step 1.3 introduces a new `min_pass_score` DB migration that must not be applied locally (`yarn db:migrate` forbidden). UI behavior is verified via React unit tests (`run-evaluation-drawer-threshold.test.tsx`, `evaluation-tab-wildcard-toggle.test.tsx`). |
