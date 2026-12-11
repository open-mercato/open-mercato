# Qualification evidence — @open-mercato/enterprise-queue-sqs

## Hosted AWS run 2026-12-04

Package 0.11.0 · commit `e26ee648` on `main` (includes the `FifoQueue` fix from #11666) · Amazon SQS Standard, `eu-central-1` · runner: operator workstation, Node 24, a least-privilege IAM role assumed through the SDK default chain. Generic identifiers only; no queue URLs, account ids or credentials are recorded.

Fixtures: three disposable Standard queues named `om-queue-qa-source`, `om-queue-qa-dlq` and `om-queue-qa-quarantine`, SSE-SQS on. Source retention 1 h with a redrive policy to the DLQ at `maxReceiveCount` 2; DLQ retention 2 days; quarantine retention 4 days. The test role may read attributes on all three queues, publish to source and quarantine, receive and delete on source and DLQ, and change visibility on source, as the README requires. A permission boundary caps it to `om-queue-qa-*` queues.

| Check | Result |
|---|---|
| `yarn workspace @open-mercato/enterprise-queue-sqs test:live` | passed in 21 s: delayed delivery, lease renewal, acknowledgement, poison movement to the DLQ, quarantine of a malformed payload, selective redrive, shutdown |
| Before the fix (`main` before #11666) | failed at startup: real SQS rejects the `FifoQueue` attribute on Standard queues (`InvalidAttributeName`); LocalStack accepts it |
| Denied-access startup (role without its SQS policy) | driver startup failed with `QueueDriverError` `unavailable` within 1.3 s; output carried no URL, ARN or account id; the smoke reported `AccessDenied` as the failed stage |
| Dead-letter movement | 3 jobs that kept returning `retry` were received twice each and moved to the DLQ by the native `maxReceiveCount` in about 19 s |
| Native redrive of an isolated recoverable-only DLQ (`StartMessageMoveTask` back to the source) | passed: all 3 jobs were redelivered from the source and acknowledged on attempt 1; all three queues ended empty |
| Reprocessing of a healthy message | passed: the redriven jobs succeeded on their first delivery after the move |

Operational notes:

- A native move task started right after messages land in the DLQ can finish as `COMPLETED` with nothing moved, and `ApproximateNumberOfMessagesMoved` stayed at 0 even when a later task did move the messages. Confirm the DLQ count drops after a native redrive and start another task if it did not.
- `ApproximateNumberOf*` counters lag by up to a minute after deletes and purges. Wait for them to settle before a run that requires empty queues.
- A passing smoke leaves one message each in the DLQ and quarantine queue; purge both before the next run.

Cleanup: DLQ and quarantine purged after each run; the fixture queues were kept for later runs.

## Multi-replica & 8-hour soak run 2026-12-07

Package 0.11.0 · clean `main` commit `2e0cc608` (includes external worker outcome logging from #11743 and routed-queue guard from #11750, zero local patches in `packages/*`) · full Open Mercato ARM64 production Docker image on Amazon ECS Fargate (2 competing replicas, `AUTO_SPAWN_WORKERS=true`, `AUTO_SPAWN_SCHEDULER=false`, `DB_POOL_MAX=6`) with Amazon SQS Standard (`eu-central-1`, `visibilitySeconds=15`, `maxReceiveCount=3`, SSE-SQS on) routing `example-todos-bulk-complete`. Generic identifiers only; no queue URLs, account ids, IPs or credentials are recorded.

| Check | Result |
|---|---|
| Burst on 2 competing ECS replicas (100 jobs × 2 items) | passed: 100/100 completed in 15 s, 0 failed, 0 pending; CloudWatch confirmed both tasks consumed jobs |
| Long-running job exceeding `visibilitySeconds=15` | passed: 1 job × 300 items completed 300/300 in 17 s with 0 duplicate deliveries (duration and duplicate count only; `ChangeMessageVisibility` calls were not directly logged) |
| External worker logging (#11743), DLQ & quarantine isolation | passed: CloudWatch recorded `Job completed` (`disposition: "ack"`), `Job failed` ×3 with full handler error + stack (`disposition: "retry"`) moving the poison envelope to DLQ, and `Job quarantined` moving malformed JSON to quarantine |
| Rolling deployment (`200%` max / `50%` min healthy) under live SQS load | passed: 17/17 jobs completed, 0 lost messages |
| 8-hour soak (480 min, 1 job every 2 min + 60-min idle window at hours 5→6; ECS Task Role rotation inferred from elapsed time) | passed: 205/205 completed (100%), 0 failed, 0 timed out (`p50=2.02 s`, `p95=2.27 s`, `max=2.46 s`); first post-idle job completed in 2.19 s (credential rotation across the ~6 h window was inferred from elapsed time and 0 `ExpiredToken` errors rather than directly logged) |
| CloudWatch SQS accounting & error logs over 8 h | 205 sent / 205 received / 205 deleted, 0 DLQ, 0 quarantine; 0 `ExpiredToken`, 0 `Job failed`, 0 `Job quarantined`, 0 application `level:50` errors |

Cleanup: DLQ and quarantine purged after the active poison/malformed tests; full ECS/SQS app environment torn down immediately after the soak (`terraform destroy`, 56/56 resources removed).
