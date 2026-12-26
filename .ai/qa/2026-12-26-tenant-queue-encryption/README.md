# Tenant queue encryption and rotation QA

Implementation PR [#14397](https://github.com/open-mercato/open-mercato/pull/14397) follows [design #14383](https://github.com/open-mercato/open-mercato/pull/14383) and [issue #14382](https://github.com/open-mercato/open-mercato/issues/14382). Started from main `5c3c41dfc6` with the merged design at `1301712c87`. No deployment or production qualification.

## Follow-up qualification at 614cfcb6c1

**Draft.** Local synthetic tests only. The following runs supersede the corresponding initial fixture-only results. Screenshots show Chromium rendering the linked plain-text extracts from the test processes. No dashboard, customer data, real queue or hosted account was used.

- [CLI screenshot](native-cli.png) and [CLI output](native-cli.txt). The actual Core `rotate-encryption-key` handler used Enterprise DI, MikroORM, PostgreSQL 17, the native backup tools, age recovery encryption and verification. The application container factory, maintenance coordinator and stdin are harness inputs. The queue uses the real Local strategy with an injected derived-key service. This exercises the command handler, not a packaged shell launcher or a live maintenance fleet.
- [Vault matrix screenshot](vault.png) and [Jest results](vault.txt). **15 passed**, one macOS-only case skipped. A fresh development Vault served versioned synthetic KV keys. Derived→derived, derived→Vault, Vault→derived and Vault→Vault ran for one and two tenants on empty Local queues. The four negatives include a changed target after writing, deleted or missing source versions and failed source authorization. A post-write failure cannot certify successful rotation. No external key retirement was attempted.
- [Transport screenshot](brokers.png) and [extracted output](brokers.txt). The first five lines cover installed provider packages through the common producer, driver publish and worker APIs. A test probe checked the encoded argument for the synthetic secret before forwarding it to the actual client. The worker recovered the typed object. Each topology refused rotation with `QUEUE_COVERAGE_UNKNOWN` even when the discard flag was supplied. No operation callback ran. The remaining lines are independent processes for the packed module. “missing write” means absence of the commercial package correctly blocked activation.
- [25 Node tests](rotation-followup.txt) include disposable BullMQ/Redis, refusal with a waiting Redis job preserved, cancellation after approval and wrong previous key. [Additional checks](followup-checks.txt) include **15 cache cases**, **71 coordinator/presentation cases**, the package contents and main's CPU failure. Typechecks for Enterprise, queue encryption and cache passed. The full workspace gates below have not been repeated after this follow-up.

### Scope and failure evidence

The first CLI call left the spool byte-identical, created no backup and left the mapped record readable under the source key. In the second call a dedicated challenge response authorized removal of exactly one job. The gate proved zero before mutation. PostgreSQL verification compared 2/2 rows, 12/12 fields and 1,251/1,251 bytes. The mapped ciphertext no longer opened with the old key. The sibling tenant consumed its old job with the old provider, then the rotated tenant consumed a new job with the target provider. Retain the previous key for unaffected scopes. This is a derived-key nonempty spool test. The Vault matrix does not demonstrate purging Vault-encrypted pending work.

The screenshot groups the allowlisted audit fields, stdout and final verification block from the CLI evidence JSON. It omits challenge tokens. The Vault screenshot uses test status and title from Jest JSON plus the runner summary. Paths refer to disposable artifacts removed during teardown. The first native run passed, a subsequent run refused one Vault→derived case with `BACKUP_QUIESCENCE_NOT_PROVEN`. The final matrix ran on a separate PostgreSQL instance without concurrent clients and with autovacuum disabled only in that fixture. The earlier interference source was not conclusively identified. No production admission check was altered. The final scoped case passed again after adding abort propagation.

### Reproduction

Use newly created private loopback services only, random ports, freshly generated credentials and an empty environment without application secrets. Never reuse queues. Use temporary private HOME and TMPDIR on a non-temporary filesystem accepted by the recovery checks. The native suite creates and drops random databases in the specified disposable PostgreSQL container. Docker must be available from the test process. Set `OM_ROTATION_TEST_CONTAINER` to the name of the fresh `pgvector/pgvector:pg17-trixie` container, `OM_ROTATION_TEST_DATABASE_URL` to its loopback postgres URL, `OM_ROTATION_TEST_VAULT_ADDR` to the loopback development endpoint of `hashicorp/vault:1.19`, and `OM_ROTATION_TEST_VAULT_TOKEN_FILE` to a private file containing only the synthetic development token. Supply a private scratch directory in `QA`. Set `QUEUE_TEST_REDIS_URL` to a new disposable Redis 7 database zero containing no unrelated keys. Build the workspace packages first.

```sh
export OM_ROTATION_CLI_EVIDENCE_OUT="$QA/receipt.json"
node_modules/.bin/jest --config packages/enterprise/jest.config.cjs --runInBand cli-production.test.ts --json --outputFile="$QA/results.json"
jq -r '.audit[],.stdout[],.stderr[-1]' "$QA/receipt.json"
jq -r '.testResults[].assertionResults[]|.status+" "+.title' "$QA/results.json"
node_modules/.bin/jest --config packages/enterprise/jest.config.cjs --runInBand 'rotation-verification/__tests__/(coordinator.*|runtime-presentation).test.ts'
node_modules/.bin/jest --config packages/cache/jest.config.cjs --runInBand persistent-record-sealing.test.ts
export OM_QUEUE_TEST_EVIDENCE=true
node --test --test-reporter=spec packages/enterprise-queue-encryption/__integration__/rotation.test.mjs
cd packages/enterprise-queue-encryption
node build.mjs
yarn pack -o "$QA/encryption.tgz"
node __integration__/packed.mjs "$QA/encryption.tgz"
node __integration__/broker.mjs rabbitmq "$RABBIT_PORT"
node __integration__/broker.mjs kafka "$KAFKA_PORT"
node __integration__/broker.mjs azure-storage "$AZURITE_PORT"
node __integration__/broker.mjs sqs "$MOTO_PORT"
node __integration__/broker.mjs gcp-pubsub "$PUBSUB_PORT"
```

| Disposable fixture | Notes |
| --- | --- |
| RabbitMQ 4.3 Alpine | Fresh default test vhost. The generic 4-alpine image delivered 4.4.2 and was correctly rejected by the existing driver. |
| Apache Kafka 3.9.1 | One KRaft node with loopback advertised port, cluster ID from the repository container test, offsets replication factor 1. Create single-partition topics `qa14397source` and `qa14397dead` on the new broker. Wait for group metadata readiness. Initial cold consumer initialization failed before readiness. |
| Azurite 3.35.0 | npm binary with `--skipApiVersionCheck` and a synthetic devstoreaccount1 key passed as `OM_TEST_AZURITE_KEY`. The image registry returned Forbidden. |
| Moto 5.2.7 | Local SQS emulator. ElasticMQ failed driver initialization and the LocalStack image exhausted available extraction space. Only Moto passed the SQS exercise. |
| messagebird/gcloud-pubsub-emulator | Disposable local pull subscriptions with dead-letter policy. Hosted IAM was not contacted. |

The package exercise unpacks the restricted Yarn archive under a fresh app directory, linking the built shared and provider-kit workspace dependencies. Separate Node processes used the production discovery path and a synthetic derived KMS. OSS sealed writes reached compatibility readers, new writes reached compatibility, write and off readers. The archive contains seven allowlisted files without test sources, build logs or incremental caches. This does not verify a published registry install, standalone Next.js image or a rolling deployment. The cache assertion ran on JSON, SQLite, Redis and a registered in-memory provider fixture. It checked stored bytes, isolation, rotation reads, revoked-key misses, TTL and tag deletion.

### Remaining gates

The same isolated module-facts file on `origin/main` at `c52aefee6b` failed at **112,029.254 ms** with 429 passes. The feature branch previously measured **93,638.122 ms** against the same 90,000 ms gate on the same constrained machine. The control used the same Node, copied dependencies and Jest command. Other fixtures were being provisioned during the control. The failure also occurs on main, but these runs cannot establish a speedup or exclude a smaller regression. No threshold changed.

Production readiness still requires independent security review, full CI, actual maintenance and replica coverage, scheduler ownership and inspector checks, mixed-version deployment, partner packaging and broker-specific retry, DLQ, replay and retention qualification. Hosted AWS, Azure and GCP require separate authorized non-production accounts, endpoint and IAM configuration. Emulators cannot certify hosted semantics. No remote topology has demonstrated authoritative scoped purge. Keep rotation blocked for those topologies.

## Initial qualification at 1e5827d0f3

### Evidence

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

## Repository validation and review

Tested through `7b04bd47c7` on a four-CPU, 16 GiB Linux workspace. The first dependency tree was stale. Reinstalling from the immutable Yarn lock with lifecycle scripts disabled resolved the OpenAPI generator failure. Writable temporary HOME and npm cache resolved the packed fixture failure. No service credentials were needed.

| Gate | Result |
| --- | --- |
| `yarn build:packages` | First pass 136/136. The second pass timed out after 135/136. The remaining `yarn workspace create-mercato-app build` passed separately. |
| `yarn generate` | Passed on retry. |
| `yarn i18n:check-sync`, `yarn i18n:check-values --baseline`, `yarn i18n:check-usage` | Passed. |
| `yarn typecheck` | 138/138 on retry, including 94 cached tasks. |
| `yarn test` | Failed in CLI after 23 successful workspace tasks. The managed cache licensing mismatch found in an earlier run was fixed. The last CLI result was 4,102 passed, 5 skipped, 3 failed. The remaining workspaces did not all run. |
| `yarn build:app` | The default Next.js typecheck exhausted its 8 GiB heap. The repository CI split passed with both commands below. |
| `git diff --check` | Passed. |

```sh
TURBO_ENV_MODE=loose OM_BUILD_NODE_OPTIONS=--max-old-space-size=12288 OM_SKIP_NEXT_BUILD_TYPECHECK=1 yarn build:app
yarn workspace @open-mercato/app typecheck
```

Two CLI process-tree cases failed to observe exited grandchildren. The unchanged integration test file passed 97/97 when rerun with a Linux child subreaper. The CLI module-facts performance guard failed its isolated rerun with **93,638.122 ms CPU against a 90,000 ms budget**. The remaining 429 cases in the file passed. No budget or test expectation was relaxed. Reproduce with `node_modules/.bin/jest --config packages/cli/jest.config.cjs --runInBand --runTestsByPath packages/cli/src/lib/generators/__tests__/module-facts.bc-guard.test.ts`.

Review caught a missing direct coordinator guard, a concurrent rotation lock diagnostic regression and a cross-tenant coalescing risk. These were fixed and the targeted suites passed. Independent security review and complete provider qualification remain open. The GitHub draft guard deliberately fails the test job. Do not mark the change ready or release it based on the focused tests alone.
