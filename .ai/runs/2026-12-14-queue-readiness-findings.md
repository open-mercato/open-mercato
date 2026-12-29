# Queue and scheduler readiness fixes

## Goal

Resolve QD-01 through QD-09 from the Open Mercato 1.0 readiness review in one PR. Recheck each finding on the current code, preserve queue and scheduler compatibility, and verify the resulting operator flows and failure paths.

## Scope and evidence

The source is the `queue-drivers.md` chapter and the queue findings CSV from the review of `6ff36ab4`. The implementation starts from `6d05e228`, which already includes the scheduler provider split. The review's offline probes record baseline behavior and use surrogates for several brokers and database operations. Verification combines scoped regression tests, disposable services where available, and headless scheduler UI QA.

| Findings | Work | Acceptance |
| --- | --- | --- |
| QD-01, QD-02 | Scheduler execution history | An execution stays visible after queue cleanup and restart. Read by scoped schedule before sorting and paging. The UI distinguishes unavailable history and offers retry. |
| QD-03 | PostgreSQL publication leases | A reservation does not consume an attempt. A publish uses the current lease and retains the deterministic delivery ID across ambiguous retries. |
| QD-04 | PostgreSQL incident resolution | An authorized operator can inspect and resolve an occurrence with an audit trail. Repeating resolution causes no additional execution. Resolved incidents clear the count and are eligible for pruning. |
| QD-05 | PostgreSQL worker backlog | Status identifies accepted occurrences awaiting claim independently of clock and publication health. The warning clears when the backlog is claimed. |
| QD-06, QD-07, QD-08 | Enterprise delivery | Partial redrive reports progress and uncertainty. Expired polling receipts cannot settle or transfer messages. Intentional delay does not affect queue wait metrics. |
| QD-09 | Local cancellation | Another instance or process preserves jobs reserved by the live consumer, accurately reporting active and removed work. Fulltext cancellation records the correct progress and fences replacement runs. Related to #6083. |

## Risks

Scheduler database changes must preserve tenant scope and existing schedule data. Queue redelivery can precede publication acknowledgement. An uncertain transfer or execution needs reconciliation and must not be silently retried by an operator action. Broker-specific guarantees need provider-specific evidence.

## Progress

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Implement the findings

- [x] 1.1 Persist and page scheduler execution history (QD-01–QD-02) — 88564b0bbc
- [x] 1.2 Safeguard PostgreSQL occurrence publication (QD-03) — ca5c4588cf
- [x] 1.3 Resolve exhausted incidents and surface an unclaimed backlog (QD-04–QD-05) — ca5c4588cf
- [x] 1.4 Fix enterprise redrive, receipt expiry, and delay measurements (QD-06–QD-08) — ef3f049bf5
- [x] 1.5 Preserve active local jobs during cancellation (QD-09) — 596cc93ff6

### Phase 2: Verify and deliver

- [x] 2.1 Run focused tests and review the integrated diff — 55eb1769dc
- [x] 2.2 Verify scheduler operator workflows with om-auto-qa-pr and record evidence — 009ff49f04
- [x] 2.3 Link verified tracker matches and finalize the single PR — #12549

Eight headless scheduler checks passed on `009ff49f04`. The real PostgreSQL controller stayed healthy while BullMQ execution was paused, reported the aged backlog, and cleared it on worker recovery. The final search changes passed 166 focused tests. Replays with real PostgreSQL, a local worker and Meilisearch verified held work, scoped acknowledgement and operation logs, replacement progress, a concurrent first start, and a 31-second live producer scan. Related issues are #6083, #9343 and #12174.

Complex QA was partial. Hosted broker qualification and RabbitMQ multi-node failover still require dedicated environments.
