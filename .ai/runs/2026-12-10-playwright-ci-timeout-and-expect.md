# Execution Plan: Stabilize Playwright CI timeouts with targeted budgets

## Goal

Stop the spurious 20s Playwright integration-test timeouts on CI without loosening the global
budget. The first iteration of this branch raised the global CI `timeout` to `45_000` ms and
lowered `expect.timeout` to `15_000` ms. CI evidence showed this was the wrong lever, so that
change was reverted in favour of the repository convention: keep the global 20s/20s budget,
give genuinely long flows their own budget, and diagnose hangs from traces
(`.ai/lessons/stabilize-flaky-integration-tests-by-finding-the-hang.md`).

## Evidence (164 `ci.yml` runs, 564 `ephemeral-integration` shard logs, ~187k test attempts)

- 58 attempts (0.03%) ended with `Test timeout of 20000ms exceeded`, spread across 23 tests.
- `TC-APIKEY-3811-browser` caused 13 of them. Green runs take a median of 14.7s (p90 18.3s, max 19.6s),
  so the flow genuinely does not fit 20s under coverage. Every timed-out attempt passed on retry.
- `TC-WMS-P2-INT-08` "blocks invalid submits" caused 10 attempts and 5 failed jobs. It was already
  fixed on `main` with `test.slow()` in #10585.
- The other 21 tests have a 1–11s median yet stop at 20s. That pattern is a hang or a branch
  regression, not a tight budget, so 45s would only delay the failure. They are tracked in a
  separate issue.
- A global 45s timeout would also triple to 135s for the 520 spec files that call `test.slow()`.
  A 15s `expect.timeout` would shorten roughly 4.7k web-first assertions and roughly 265
  `expect.poll` calls that use the default, which raises flake risk exactly where CI is slow.

## Scope

- `packages/core/src/modules/api_keys/__integration__/TC-APIKEY-3811-browser.spec.ts`: `test.slow()`
  with the measured rationale.
- Revert `.ai/qa/tests/playwright.config.ts`,
  `packages/create-app/template/.ai/qa/tests/playwright.config.ts` and
  `packages/create-app/agentic/shared/ai/qa/tests/playwright.config.ts` to the `main` 20s/20s budget.
- Remove `scripts/__tests__/playwright-config-timeouts.test.mjs`.

**Non-goals:**
- Fixing the hanging tests (tracked separately).
- Changing `retries`, `workers`, `actionTimeout` or `navigationTimeout`.

## Risks

- Very low: one spec gains a 60s budget, which matches the existing `test.slow()` convention.

## Progress
PR: #12221

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Update Playwright timeouts and add regression test

- [x] 1.1 Update Playwright CI and expect timeouts in monorepo and template configs — 9d023d58c4 (reverted in Phase 2)
- [x] 1.2 Add unit test for Playwright config timeout settings — e8d2c357d9 (removed in Phase 2)

### Phase 2: Replace the global bump with targeted budgets

- [x] 2.1 Revert global timeout changes and the config regex test
- [x] 2.2 Give TC-APIKEY-3811-browser its own `test.slow()` budget
