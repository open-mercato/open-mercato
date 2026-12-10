# Execution Plan: Raise Playwright CI timeout and tighten expect timeout

## Goal

Prevent spurious 20s Playwright integration-test timeouts under CI load while keeping missing-element assertions fast-failing by raising `timeout` to `45_000` ms when `GITHUB_ACTIONS=true` and lowering `expect.timeout` to `15_000` ms in both `.ai/qa/tests/playwright.config.ts` and `packages/create-app/template/.ai/qa/tests/playwright.config.ts`.

## Scope

- `.ai/qa/tests/playwright.config.ts`
- `packages/create-app/template/.ai/qa/tests/playwright.config.ts`
- `scripts/__tests__/playwright-config-timeouts.test.mjs`

**Non-goals:**
- Modifying individual integration test files or `retries` / `workers` settings.
- Changing local default `timeout` (`20_000` ms when `GITHUB_ACTIONS` is not `'true'`).

## Implementation Plan

### Phase 1: Update Playwright timeouts and add regression test

1. Update `.ai/qa/tests/playwright.config.ts` and `packages/create-app/template/.ai/qa/tests/playwright.config.ts` to set `timeout: isGitHubActions ? 45_000 : 20_000` and `expect: { timeout: 15_000 }`.
2. Add `scripts/__tests__/playwright-config-timeouts.test.mjs` verifying both configs keep `20_000` locally, use `45_000` when `GITHUB_ACTIONS=true`, and set `expect.timeout` to `15_000`.

## Risks

- Very minor: lowering `expect.timeout` from `20_000` to `15_000` could affect any assertion that previously relied on 15–20s to pass, though 15s is generous for DOM/expect checks and prevents a single stalled assertion from consuming the entire test budget.

## Progress
PR: #12221

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Update Playwright timeouts and add regression test

- [x] 1.1 Update Playwright CI and expect timeouts in monorepo and template configs — 9d023d58c4
- [x] 1.2 Add unit test for Playwright config timeout settings — e8d2c357d9
