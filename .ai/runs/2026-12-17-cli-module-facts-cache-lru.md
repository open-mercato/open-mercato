# Execution Plan: Bound module-facts syntax-tree cache (LRU)

## Goal

Keep the extraction-scoped TypeScript syntax-tree cache in `packages/cli/src/lib/generators/module-extension-facts.ts` bounded to 256 least-recently-used entries so full-repo module-fact extraction stays within the 1024 MB Jest worker heap cap, with a regression test covering eviction and hit promotion.

## Context

This competing same-repository PR carries forward the 256-entry LRU cache idea from #13012 (credit: `@adeptofvoltron`), which remains blocked in `CHANGES REQUESTED` on a fork head waiting for regression coverage and a merge of `main` (which already includes #13002 fixing `scripts/ci/enterprise-contribution-guard.ts:228`). PR #13012 is left untouched.

## Scope

- `packages/cli/src/lib/generators/module-extension-facts.ts`: cap `activeExtractionCache.sourceFiles` at `MAX_CACHED_SOURCE_FILES = 256` with LRU refresh on hit and oldest-entry eviction on overflow.
- `packages/cli/src/lib/generators/__tests__/module-extension-facts.test.ts`: add a deterministic regression test reading 257 distinct files inside `withModuleExtensionFactExtractionCache`, promoting an older entry on hit, verifying the promoted entry stays cached, verifying the least-recently-used entry is reparsed, and confirming extracted facts remain identical before and after eviction.

## Non-goals

- Do not export `sourceFile` or alter any public CLI generator API or extracted fact shape.
- Do not change the other extraction caches (`sourceFilesBelow`, `apiExtensionHostIds`) or the root Jest heap cap (`--max-old-space-size=1024`).
- Do not modify or close PR #13012.

## Implementation Plan

### Phase 1: Cache bound and regression test

- **1.1** Bound `sourceFile` cache in `packages/cli/src/lib/generators/module-extension-facts.ts` to 256 LRU entries.
- **1.2** Add an LRU eviction and hit-promotion regression test in `packages/cli/src/lib/generators/__tests__/module-extension-facts.test.ts`.

### Phase 2: Validation and PR finalization

- **2.1** Run scoped `@open-mercato/cli` validation (targeted Jest tests including the new test and `module-facts.example-fact-coverage.test.ts`, package typecheck, and package build).
- **2.2** Refresh PR body, apply labels, run the review pass, and mark the PR ready for review.

## Risks

- Under the local lean-work configuration, full-repo `validation.commands` (`yarn generate`, `yarn build:packages`, `yarn i18n:*`, workspace `yarn typecheck`, workspace `yarn test`, `yarn build:app`) are deferred to hosted CI; pending required checks still gate merge.
- No public contract surface changes; if `ts.createSourceFile` is not configurable in the Jest runtime, spy on `fs.readFileSync` to verify re-reads deterministically without expanding exports.

## Progress

PR: #13033

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Cache bound and regression test

- [x] 1.1 Bound sourceFile cache to 256 LRU entries — dd41f38a55
- [x] 1.2 Add LRU eviction and hit-promotion regression test — 185861473a

### Phase 2: Validation and PR finalization

- [x] 2.1 Run scoped CLI validation — local (43/43 unit, 37/37 example-fact-coverage @ 512 MB, typecheck, eslint)
- [x] 2.2 Refresh PR body, apply labels, review, and mark ready
