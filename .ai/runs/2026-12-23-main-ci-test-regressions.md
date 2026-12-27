# Fix stale test mocks breaking main CI (`test` and `core-timezone (2/4)`)

- **Goal:** Restore green `test` and `core-timezone (2/4)` jobs on `main` by updating two stale unit-test mocks that fell behind merged changes (`#13219` / `#13652`).
- **Base branch:** `main`
- **Branch:** `fix/main-ci-test-regressions`
- **Evidence:** `main` CI runs `51261952095` (`0da0713`), `51195758692` (`4d11e42`), `51171000564` (`3637332`), and `51151977244` (`bbf58aa`) all fail consistently in both jobs.

## Scope

1. `packages/core/src/modules/attachments/lib/__tests__/pdfRenderScale.test.ts` — update the mock PDF page object to provide `streamTextContent().getReader()` matching `readPdfPageTextWithinBudget` in `pdfProcessing.ts` (introduced by `7986ddbf51d` / `#13219`).
2. `apps/mercato/src/__tests__/instrumentation-password-schedule.test.ts` — replace the stale `@/.mercato/generated/enabled-module-ids.generated` mock with `@/.mercato/generated/instrumentation-hooks.generated` matching `instrumentation.ts` (introduced by `0ce955f76b5` / `#13652`).

## Non-goals

- Do not touch production code in `pdfProcessing.ts` or `instrumentation.ts`.
- Do not touch unrelated flaky `ephemeral-integration` tests.

## Risks

- Low: test-mock-only changes matching the exact production imports/calls already on `main`.
- Local Jest cannot run in this linked worktree because `node_modules` is not installed here; GitHub CI will verify both test suites on the PR head.

## Progress

PR: #14124

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Fix stale unit-test mocks

- [x] 1.1 Mock `streamTextContent` in `pdfRenderScale.test.ts` — `4e22faa8e29`
- [x] 1.2 Mock `instrumentation-hooks.generated` in `instrumentation-password-schedule.test.ts` — `3f47da1fd37`
