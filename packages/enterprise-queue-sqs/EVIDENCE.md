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
