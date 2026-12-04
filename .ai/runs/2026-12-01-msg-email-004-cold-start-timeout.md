# Execution plan: TC-MSG-EMAIL-004 cold-start timeout

## Goal

Stop `packages/core/src/modules/messages/__integration__/TC-MSG-EMAIL-004.spec.ts` from timing out when it is the first test of a shard against a freshly started app.

## Scope

- Root cause: the spec runs six steps (fixture setup, two inbox renders, three thread pages, an API check) under the Playwright default `timeout: 20_000` (`.ai/qa/tests/playwright.config.ts`), and `expect.timeout` is also 20s, so a single cold page render can consume the whole test budget. Failed on #8467 (run 46684650372, shard 10/15) and #8670 (run 46684894061); passes in 9–15s on warm shards.
- The line-148 assertion (`expectInboxLabels` at 390x844) runs on rows seeded in the DB before step 1 and already asserted in step 1, so it has no data-visibility race; `toBeVisible()` already auto-waits. The retry failure was the test budget expiring mid-step, not a missing row.
- Fix: add `test.slow()` (the repo's dominant convention for multi-step UI specs, 3x the default budget = 60s).

## Non-goals

- No product code changes; no change to assertions or to the shared Playwright config.

## Risks

- None for product behavior. A genuinely broken page still fails, within 60s instead of 20s.

## Implementation Plan

### Phase 1: Spec budget

- 1.1 Mark TC-MSG-EMAIL-004 as slow

## Progress

PR: #11446

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Spec budget

- [x] 1.1 Mark TC-MSG-EMAIL-004 as slow — 0be4d8f6fa
