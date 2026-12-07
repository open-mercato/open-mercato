# Handoff — 2026-12-07-data-exit-gdpr-subject-export

**Last updated:** 2026-12-07T14:57:00Z
**Branch:** feat/data-exit-gdpr-subject-export
**PR:** https://github.com/open-mercato/open-mercato/pull/11885
**Current phase/step:** Phase 2 Step 2.1
**Last commit:** 118780492f — test(core): assert inert privacy declarations boot without data_exit

## What just happened
- Completed Phase 1 (Steps 1.1–1.4): `@open-mercato/shared/modules/privacy`, `Module.privacy` + CLI auto-discovery across all emitters, `checkPrivacyCoverage` + baseline (398 tables) + `identifierKinds` rule, and module-decoupling test.
- Checkpoint 1 validation passed (`shared` build/typecheck/17 tests, `cli` build/typecheck/124 tests, `core` coverage + decoupling 23 tests).

## Next concrete action
- Implement Phase 2 Step 2.1: add `readByIds` and `listByRecordRefs` seam on `DefaultAttachmentService`, add `attachments/privacy.ts` + `attachmentsPrivacyHandler`, and shrink baseline.

## Blockers / open questions
- None. Spec Q1 & Q2 documented in PR body under Decision needed.

## Environment caveats
- Dev runtime runnable: yes (Docker postgres/redis/meilisearch running; validation runner: local mode).
- Browser / UI checks: enabled (Playwright); UI screenshots will start at Phase 4 / Checkpoint 4.
- Database/migration state: clean.

## Worktree
- Path: /Users/piotrkarwatka/Projects/mercato-development/.ai/tmp/om-auto-create-pr-loop/data-exit-gdpr-subject-export-20261207-144849
- Created this run: yes
