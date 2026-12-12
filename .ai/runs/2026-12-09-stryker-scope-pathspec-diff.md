# Execution Plan: Scope Stryker `git diff` to in-scope files

- **Slug:** `stryker-scope-pathspec-diff`
- **Branch:** `feat/stryker-scope-pathspec-diff`
- **Base:** `main`
- **Engine:** `om-auto-create-pr (steps: 3, --loop: no)`

## Goal

Narrow `scripts/stryker/scope.mjs` so `readChangedLineRanges` only diffs files that already passed package allowlist, path-scope, and `DEFAULT_MAX_FILES` filtering (using literal git pathspecs), and skips invoking `git diff` entirely when no files are in scope.

## Scope

- `scripts/stryker/scope.mjs` — extract `selectScopedFiles` helper, add optional `paths` filtering with `:(literal)` pathspecs to `readChangedLineRanges`, skip `git diff` when `paths` is empty, and wire it in `main()`.
- `scripts/__tests__/stryker-scope.test.mjs` — add unit tests covering pathspec narrowing, empty-scope short-circuiting (no `git diff` call), and Next.js `[id]` literal pathspec safety in a real git repo.

### Non-goals

- Do not modify `defaultRunGit` (handled separately by PR #12009 to avoid merge conflicts).
- Do not change `ALLOWLISTED_PACKAGES`, `DEFAULT_MAX_FILES`, or the CLI flags/output schema of `scripts/stryker/scope.mjs`.

## Implementation Plan

### Phase 1: Pathspec-scoped diffing and tests

- **1.1** Extract `selectScopedFiles` in `scripts/stryker/scope.mjs`, update `readChangedLineRanges` to accept optional `paths` (short-circuiting on empty array and passing `:(literal)<path>` pathspecs), and wire `main()` to pass only selected in-scope paths.
- **1.2** Add unit and real-git regression tests in `scripts/__tests__/stryker-scope.test.mjs` covering pathspec narrowing, zero-call skip when nothing is in scope, and literal `[id]` bracket paths.

### Phase 2: Verification

- **2.1** Run targeted node tests (`scripts/__tests__/stryker-scope.test.mjs` and related stryker script tests) and the configured repository validation gate.

## Risks

- Git pathspecs interpret `[id]` as a glob character class by default; prefixing paths with `:(literal)` avoids missing Next.js dynamic route files (`[id]/.../page.meta.ts`).
- `readChangedLineRanges(baseRef, runGit)` keeps its existing two-argument signature intact so any external caller remains compatible.

## Progress

PR: #12010

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Pathspec-scoped diffing and tests

- [x] 1.1 Narrow `readChangedLineRanges` to selected in-scope files with literal pathspecs — `02a9da7402`
- [x] 1.2 Add unit and real-git tests for pathspec scoping and empty-scope skip — `e41c69e8bf`

### Phase 2: Verification

- [x] 2.1 Run stryker script tests and full validation gate — `node --check` + `node --test scripts/__tests__/stryker-*.test.mjs` (133/133 passed); full monorepo `yarn` gate skipped locally due to absent `node_modules` in linked worktree (pure `scripts/` change; hosted CI running)
