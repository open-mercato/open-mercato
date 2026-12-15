# Execution plan: stop requesting FifoQueue so the SQS driver starts on hosted AWS

## Goal

Make the Enterprise Amazon SQS queue driver (`packages/enterprise-queue-sqs`, added in #11289) start against hosted Amazon SQS Standard queues.

## Scope

- `sqsOperations().attributes()` asks `GetQueueAttributes` for `FifoQueue`. Hosted SQS rejects that name on Standard queues (`InvalidAttributeName`), LocalStack accepts it. Startup validation fails, so `createDriver` always throws `unavailable` on AWS. Remove the attribute and the dead `FifoQueue === 'true'` check (FIFO queue URLs are already rejected by `queueAddress`, whose name pattern excludes the `.fifo` suffix).
- Add a jest unit suite to the package with a regression test that inspects the `GetQueueAttributes` command input.
- `scripts/live-smoke.ts`: print a redacted failure reason (error name/code + message with URLs and ARNs stripped, walking `cause`).
- README: tell operators to purge the dead-letter and quarantine queues between live smoke runs.

## Non-goals

- No change to route settings, capabilities, or other SQS calls.
- No automatic purge in the smoke script.
- No AWS resource changes.

## Risks

- Low. One attribute name removed; the FIFO guard moves fully to URL validation, which already enforced it.

## Progress

PR: #11666

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Fix and tooling

- [x] 1.1 Stop requesting FifoQueue and add regression unit test — 4bd6feaffa
- [x] 1.2 Redact live smoke failure reason and document purge between runs — 9e22eb6884
