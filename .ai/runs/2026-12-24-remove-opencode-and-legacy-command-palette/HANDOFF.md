# Handoff — 2026-12-24-remove-opencode-and-legacy-command-palette

**Last updated:** 2026-12-24T19:00:00Z
**Branch:** feat/remove-opencode-and-legacy-command-palette
**PR:** https://github.com/open-mercato/open-mercato/pull/14316
**Current phase/step:** Phase 2 Step 2.1
**Last commit:** 70b8450b6ef — fix(ui): update AiAssistantLauncher setup instructions to OM_AI_PROVIDER
**Claim lock:** `refs/om-locks/pr-14316` (sha `2e53d51c377b6a80c333117622b5feb03e8a34cc`, run `1320fafd-a570-4ae5-a3be-664b48c67bbf`, comment `8043205266`)

## What just happened
- Completed Phase 1 (Steps 1.1..1.5) and Checkpoint 1: added OSS single-stage removal compatibility record & `BACKWARD_COMPATIBILITY.md` pointer, migrated `inbox-ops` and `ai-assistant` settings off `opencode-provider`, removed `OPENCODE_*` env fallbacks from `model-factory` & adapters, and updated `AiAssistantLauncher.tsx` setup instructions.

## Next concrete action
- Start Phase 2 Step 2.1: delete OpenCode-exclusive runtime files and OpenCode-only test suites in `packages/enterprise/src/modules/agent_orchestrator`.

## Blockers / open questions
- none

## Environment caveats
- Dev runtime runnable: not started yet (local mode; no compose app container running)
- Browser / UI checks: deferred to end-of-run `om-auto-qa-pr` (skipped at Checkpoint 1 — copy-only UI edit)
- Database/migration state: clean (migrations start in Phase 2 Step 2.7)

## Worktree
- Path: /Users/kris/Programming/open-mercato-folder/open-mercato/.ai/cezar/worktrees/2b637a7a-dcc0-4526-ba33-0f3cc13456da
- Created this run: no
