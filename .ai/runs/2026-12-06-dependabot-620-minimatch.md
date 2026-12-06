# Update minimatch for Dependabot alert 620

## Goal

Resolve all copies of minimatch in the monorepo outside the affected range of Dependabot alert 620 (GHSA-3924-r96c-gp9w).

## Scope

Update the existing root minimatch resolution from 11.0.9 to 11.0.10 and regenerate yarn.lock with the repository's pinned Yarn 4.17.1. The installed glob 14.0.6 already declares `^11.0.5`. The latest glob release declares the same range, so updating it would leave the existing vulnerable pin in effect. The npm registry published minimatch 11.0.10 on November 30 at 19:39 UTC, which satisfies the five-day gate.

## Implementation plan

### Phase 1: Resolve and verify minimatch

1. Confirm baseline dependency resolution, bump the pin, and verify all lockfile and installed copies. Exercise ordinary glob and minimatch callers and check an immutable install.
2. Run the configured validation gate locally and request `ci-full` for repository integration coverage.

### Phase 2: Review and hand off

1. Obtain independent review on the committed dependency diff and record evidence on the draft. Mark the PR ready when the verification and review requirements pass.

## Risks

Minimatch is shared by globbing, linting and test tooling. The patch retains the existing major version and dependency constraints. Use the full validation gate and verify glob and minimatch behavior through installed consumers.

## Validation

All eight configured commands passed on the local runner. The first unit run hit a runner temporary path limit in two bootstrap tests. The targeted retry and the complete ordered rerun passed with short task-local temporary paths. A clean production app build passed before the rerun. The PR requests full integration coverage through `ci-full`.

Independent review approved the dependency patch at `2670769c0c`. The reviewer confirmed the lockfile and installed versions, the five-day age gate, and normal glob and minimatch behavior.

## Progress
PR: #11812

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Resolve and verify minimatch

- [x] 1.1 Bump minimatch and verify dependency resolution and compatibility — 94e0be0f2c
- [x] 1.2 Run the ordered local gate and request full CI — 2670769c0c

### Phase 2: Review and hand off

- [x] 2.1 Obtain independent review and record the disposition — 2670769c0c
