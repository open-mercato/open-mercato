# Execution Plan: Ephemeral Boot Order and Concurrency

- **Branch:** `fix/ephemeral-boot-order-concurrency`
- **Owner:** `kmrosiek`
- **Engine:** `om-auto-create-pr (steps: 7, --loop: no)`

## Goal

Fix cold-worktree `yarn mercato test:ephemeral` failures and reduce boot time by reordering `startEphemeralEnvironment` in `packages/cli/src/lib/testing/integration.ts` so package builds + generation precede `initialize`, Postgres starts concurrently with package builds, and `initialize` runs concurrently with the Next.js build with fail-fast cancellation and clean teardown.

## Scope

- `packages/cli/src/lib/testing/integration.ts`:
  - Fix build artifact verification (`APP_BUILD_ARTIFACTS` / `resolvePrebuiltArtifactRequirements`) so missing package outputs (including `packages/core/dist/generated/entities.ids.generated.js`) trigger a rebuild in cached mode or fail fast with a clear message in prebuilt mode.
  - Add cancellable yarn command execution (`AbortSignal` + process-tree termination) so if either `initialize` or `next build` fails, the sibling is stopped immediately and teardown runs through `stop()`.
  - Start the Postgres container concurrently with the package build pipeline (`build:packages -> generate -> build:packages`), ensuring `stop()` awaits and tears down the container even if package build fails mid-startup.
  - Run `initialize` and `next build` concurrently once packages + generated files + Postgres are ready, with an opt-out env switch (`OM_INTEGRATION_CONCURRENT_BOOT=false`) for memory-constrained machines.
  - Preserve existing `[ephemeral] <step> completed in Ns.` log lines.
- `packages/cli/src/lib/testing/__tests__/integration.test.ts` & `integration-prebuilt-artifacts.test.ts` (or a dedicated test file):
  - Unit tests covering boot step ordering, concurrency, fail-fast cancellation + teardown for both `initialize` and `next build` failures and mid-startup Postgres teardown, cached/prebuilt missing package outputs, and the concurrency env switch.
- Real-boot benchmarks (before vs after, 2 runs each: cold fresh worktree, warm cache valid, `--force-rebuild`) recorded in the PR description.

## Non-goals

- Changing `yarn initialize` internals, Next.js build config, or CI workflow definitions.
- Refactoring unrelated Playwright / integration discovery code in `integration.ts`.

## Risks

- Peak RAM when `initialize` (~1–2 GB) and `next build` (default 8 GB heap, up to 14–16 GB via `OM_BUILD_NODE_OPTIONS`) run together; mitigated by verifying peak RSS during real boots and providing `OM_INTEGRATION_CONCURRENT_BOOT=false`.
- Orphaned Docker container or child processes on partial failure; mitigated by tracking active child processes + Postgres start promise in `stop()` and testing all failure paths.

## Implementation Plan

### Phase 1: Baseline & build artifact verification
- 1.1 Measure baseline `yarn mercato test:ephemeral` timings on `origin/main` (cold fresh worktree, warm cached, `--force-rebuild`, 2 runs each)
- 1.2 Fix build artifact verification for cached and prebuilt modes when package outputs (including `entities.ids.generated.js`) are missing

### Phase 2: Concurrent boot orchestration & unit tests
- 2.1 Add cancellable yarn runner and concurrent boot orchestration (Postgres || package build, then `initialize` || Next build) with fail-fast teardown and `OM_INTEGRATION_CONCURRENT_BOOT` switch
- 2.2 Add unit tests for boot ordering, concurrency, failure/cancellation/teardown paths, cached/prebuilt missing package outputs, and env switch

### Phase 3: Post-change benchmarks & validation
- 3.1 Measure post-change `yarn mercato test:ephemeral` timings (cold fresh worktree, warm cached, `--force-rebuild`, 2 runs each) and record before/after comparison
- 3.2 Run validation checks, build `@open-mercato/cli`, and verify unit tests pass
- 3.3 Run `om-auto-review-pr`, address findings, and finalize PR

## Progress
PR: #12348

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Baseline & build artifact verification

- [x] 1.1 Measure baseline `yarn mercato test:ephemeral` timings on `origin/main` — baseline captured (cold: 2/2 failed at ~19s; warm: 47.7s / 45.4s; --force-rebuild: ~267s cold turbo / 173.7s warm turbo)
- [x] 1.2 Fix build artifact verification for cached and prebuilt modes — 667d0e1237

### Phase 2: Concurrent boot orchestration & unit tests

- [x] 2.1 Add cancellable yarn runner and concurrent boot orchestration — d0d124cd76
- [x] 2.2 Add unit tests for ordering, concurrency, failure/teardown, and artifact checks — 6a336dfda2

### Phase 3: Post-change benchmarks & validation

- [x] 3.1 Measure post-change `yarn mercato test:ephemeral` timings — 2x cold (176.2s / 137.8s, fixed from 100% failure), 2x warm (42.2s / 50.4s), 2x --force-rebuild (141.3s / 136.4s vs 173.7s before); fixed signal-exit ordering in dff4fcd5fe
- [x] 3.2 Run validation checks and verify tests — 124/124 CLI tests + `@open-mercato/cli` typecheck + build green
- [x] 3.3 Run `om-auto-review-pr`, address findings, and finalize PR — diff reviewed, PR #12348 updated with timings, labeled, and marked ready
