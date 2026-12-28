# Checkpoint 1 — Phase 1 (Steps 1.1..1.5)

- **Timestamp (UTC):** 2026-12-24T19:00:00Z
- **Steps covered:** `1.1..1.5` (`a19a853c6dc..70b8450b6ef`)
- **Touched areas:** `BACKWARD_COMPATIBILITY.md`, `upgrade-notes/compatibility-records/`, `packages/inbox-ops`, `packages/ai-assistant` (settings API, model-factory, presets, adapters), `packages/ui/src/ai/AiAssistantLauncher.tsx`.

## Checks run
- `node scripts/check-upgrade-notes-fragments.mjs` — **PASS** (`BACKWARD_COMPATIBILITY.md` 47,960 bytes ≤ 48,000; compatibility record valid).
- `yarn workspace @open-mercato/inbox-ops test src/modules/inbox_ops/__tests__/llmProvider.factory.test.ts src/modules/inbox_ops/lib/__tests__/translationProvider.test.ts` — **PASS** (2 suites, 23/23 tests).
- `yarn jest --config packages/ai-assistant/jest.config.cjs` (`settings/route`, `model-factory`, `llm-adapters-{anthropic,google,openai}`, `llm-bootstrap`) — **PASS** (6 suites, 201/201 tests).
- `yarn jest --config packages/ui/jest.config.cjs packages/ui/src/ai/__tests__/AiAssistantLauncher.test.tsx` — **PASS** (1 suite, 22/22 tests).
- **UI browser check:** **SKIPPED** at Checkpoint 1 (2026-12-24T19:00:00Z) — no local dev server booted yet and Phase 1 UI change is a 3-line setup string copy/font-class update in `AiAssistantLauncher.tsx`; full browser QA runs via `om-auto-qa-pr` after implementation completes.
