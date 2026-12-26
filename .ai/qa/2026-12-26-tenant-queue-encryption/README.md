# Tenant queue encryption and rotation QA

Implementation PR [#14397](https://github.com/open-mercato/open-mercato/pull/14397) follows [design #14383](https://github.com/open-mercato/open-mercato/pull/14383) and [issue #14382](https://github.com/open-mercato/open-mercato/issues/14382). Started from main `5c3c41dfc6` with the merged design at `1301712c87`. No deployment or production qualification.

## Evidence

- [Rotation and provider test output](rotation.txt) and [Chromium screenshot](rotation.png). The Node runner emits sanitized fields from the actual audit events. The screenshot captures the saved output served as plain text over loopback.
- [CLI guard output](cli.txt) and [Chromium screenshot](cli.png). Jest invoked the existing entities command handler with synthetic DI and generic consent flags. The name filter intentionally selected one case. The unfiltered targeted CLI runs passed 90 tests.
- [Targeted checks](checks.txt) give the final suite summaries. The screenshots are of test output. No live administrative UI or production rotation was used.

## Reproduce

Use Node 24, Yarn 4.17.1 and the locked workspaces. Build packages first. Start a new empty Redis bound exclusively to loopback on a random host port. Use the assigned port in place of PORT below. Never point this exercise at a shared deployment. The Local test uses a newly allocated temporary directory. Destroy only the disposable container you created after the run.

```sh
docker run --rm -d --name om-qa-14382-synthetic-final -p 127.0.0.1::6379 redis:7-alpine redis-server --save '' --appendonly no
docker port om-qa-14382-synthetic-final 6379
export QUEUE_TEST_REDIS_URL=redis://127.0.0.1:PORT/0
OM_QUEUE_TEST_EVIDENCE=true node --test --test-reporter=spec packages/enterprise-queue-encryption/__integration__/rotation.test.mjs
node_modules/.bin/jest --config packages/core/jest.config.cjs --runInBand cli-rotate-encryption.test.ts
node_modules/.bin/jest --config packages/queue/jest.config.cjs --runInBand payload-encryption.test.ts driver-runtime.test.ts local.coalescing.test.ts
node_modules/.bin/jest --config packages/cache/jest.config.cjs --runInBand persistent-record-sealing.test.ts
node_modules/.bin/jest --config packages/enterprise-queue-encryption/jest.config.cjs --runInBand
node_modules/.bin/jest --config packages/enterprise/jest.config.cjs --runInBand 'rotation-verification/__tests__/coordinator.*test.ts'
docker stop om-qa-14382-synthetic-final
```

## Observed behavior

All 24 Node cases passed. The Local producer stored ciphertext and the worker recovered the typed payload. A persistent event used the events declaration and enqueued a webhook fixture on `webhook-inbound-dispatch`. Two tenants using the same coalescing key remained isolated. A real BullMQ worker consumed a protected synthetic job from disposable Redis. External driver v1 fixtures ran in separate child processes for RabbitMQ, SQS, Azure Queue Storage, Google Pub/Sub and Kafka. They verified opaque publication, encoded size checks and typed dispatch through the actual host. They did not contact those brokers.

The Local gate verified zero before running the operation. Waiting and delayed jobs blocked unapproved rotation. Stale approvals, changed inventory, active admission, uncertain ownership, sibling organization scope and unsupported coverage failed closed. Dedicated approval deleted two affected records. A second tenant and the system worker still received their jobs. Loss of the maintenance hold after one scoped removal produced `QUEUE_PARTIAL_PURGE` with one confirmed deletion and no key mutation.

The real Enterprise coordinator ran against an in-memory synthetic KMS, a synthetic recovery provider and a single encrypted fixture value. It refused before backup without consent. After confirmed removal it performed recovery, verification, baseline, re-encryption under a fresh DEK and post-verification. The worker consumed a new job under the replacement key. No PostgreSQL or Vault data was used. A real database maintenance window, KMS revocation, complete CLI success path, automatic replica readiness, remote broker retention and DLQ semantics, partner packages, all persistent cache drivers, scheduler ownership, standalone deployment, mixed-version upgrades and performance budgets still need qualification. Keep this PR blocked for production.
