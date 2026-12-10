# Handoff — 2026-12-10-guided-tours

**Last updated:** 2026-12-10T13:17:02.697Z
**Branch:** feat/guided-tours
**PR:** https://github.com/open-mercato/open-mercato/pull/12162 (draft)
**Current phase/step:** Phase 2 Step 2.6
**Last commit:** f862adad79 — feat(guided_tours): add lazy bootstrap widget and registry loader

## What just happened
- Steps 2.1–2.5 landed (config API, frame-ancestors, resolver/tracker, overlay/popover, bootstrap widget + registry loader); checkpoint 2 green.

## Next concrete action
- Dispatch group B (Steps 2.6 protocol + 2.7 embedded driver) — fill runtime/embedded/mount.ts.

## Blockers / open questions
- Whether to add guided_tours to .github/ci-scope.json (integration-test area scoping) — CI config change, left for the user.

## Environment caveats
- Dev runtime runnable: no (no Docker access, no Postgres)
- Browser / UI checks: skipped because chromium lacks libnspr4.so and Playwright MCP is denied
- Database/migration state: clean

## Worktree
- Path: /home/cezar/cezar/projects/open-mercato/.ai/cezar/worktrees/b5984f30-646a-4174-9f48-a5ed25e4ae30
- Created this run: no
