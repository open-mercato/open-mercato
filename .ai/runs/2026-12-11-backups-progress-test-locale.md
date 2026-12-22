# Execution plan — pin the locale in the backups progress renderer test

## Goal

`engine-progress.test.ts` passes regardless of the host's `LANG` / `LC_ALL`.

## Scope

- `packages/enterprise/src/modules/backups/__tests__/engine-progress.test.ts` only.
- Non-goals: no change to `backupTranslation`, the renderer, locale files, or a global Jest locale setting.

## Implementation Plan

`backupTranslation` picks the language from `LC_ALL || LANG`, while the test asserts English text.
Pin `LC_ALL='en'` in `beforeEach` and restore it in `afterEach`, as `engine-cli-presentation.test.ts` does.
The 7 assertions that fail under `LANG=pl_PL.UTF-8` are the regression check.

## Risks

Test-only change. Other locale-dependent tests outside this file are not part of this run.

## Progress

PR: #12317

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Locale-independent test

- [x] 1.1 Pin and restore the locale in the progress renderer test — 45c96fce35
