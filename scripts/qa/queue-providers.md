# Queue provider QA

Use a dedicated checkout with Node 24, Yarn, Docker, and the Playwright Chromium browser. The QA launcher uses the repository's ephemeral app runner. The runner creates a fresh Testcontainers Postgres database and resets the checkout's ephemeral queue and cache paths.

```bash
yarn install --immutable
yarn playwright install chromium
yarn build:packages
yarn generate
yarn build:packages
yarn tsx scripts/qa/queue-providers.ts --artifacts .ai/qa/test-results/queue-providers
```

The launcher runs providers sequentially. A cold run includes the production application build. It validates each browser submission with the web producer and a separately started CLI worker. Before the worker starts, the selected queue must contain the job and neither selected todo may be marked done. After the worker runs, the queue must drain without a failure, the durable operation must complete, and both selected todos must be done.

| Provider | Package | QA infrastructure |
| --- | --- | --- |
| Local | `@open-mercato/queue-provider-local` | Default strategy, ephemeral checkout queue directory, and Testcontainers Postgres |
| BullMQ | `@open-mercato/queue-provider-bullmq` | Testcontainers Postgres and `redis:7.4.2-alpine` |

Each profile writes selection, queued, and completed screenshots under its artifact directory. The directory also contains an `environment.json` with the Git revision, checkout state, runtime, and container image profiles. Use a clean checkout at the candidate commit for release evidence. A screenshot proves the browser behavior accompanying the recorded test assertions.

Run a focused check with `--provider local` or `--provider bullmq`. Use `--unit-only` to run queue regressions without building or booting the web app. Use `--browser-only` to repeat the screenshot scenarios after the package build and generation steps. The BullMQ regression suite runs the existing publication timeout and coalescing tests against the real Redis server. The Redis control command executes inside the disposable Redis container. Use `--ipv6` on hosts where a development port forwarder occupies IPv4 loopback.

## Packed standalone verification

```bash
yarn tsx scripts/qa/queue-providers.ts --packed-only
```

This mode uses the isolated Verdaccio package registry and installs the packed dependencies in a fresh standalone app on Testcontainers Postgres. Separate Node processes publish and consume one job per profile. The Local profile leaves `QUEUE_STRATEGY` empty to verify the default path. The smoke checks the published package metadata and absence of the Queue Enterprise adapter packages in the standalone install.

## Re-run broker and emulator acceptance

Start Docker and build the workspace packages before running the provider suites. RabbitMQ is an open-source broker. Its Open Mercato driver is an Enterprise package, and its broker and mixed-worker tests both run locally.

| Provider | Test environment | Command |
| --- | --- | --- |
| Local | File-backed jobs and Testcontainers Postgres for browser QA | `yarn tsx scripts/qa/queue-providers.ts --provider local` |
| BullMQ | Testcontainers Redis and Postgres | `yarn tsx scripts/qa/queue-providers.ts --provider bullmq` |
| RabbitMQ | Testcontainers RabbitMQ 4.3.8, including TLS. Requires OpenSSL. | `yarn workspace @open-mercato/enterprise-queue-rabbitmq test:containers` |
| RabbitMQ with a Local baseline | Testcontainers RabbitMQ and Postgres, with a separate CLI worker | `node scripts/qa/queue-rabbitmq-mixed.mjs` |
| Amazon SQS Standard | Testcontainers LocalStack | `yarn workspace @open-mercato/enterprise-queue-sqs test:containers` |
| Azure Queue Storage | Testcontainers Azurite | `yarn workspace @open-mercato/enterprise-queue-azure-storage test:containers` |
| Google Cloud Pub/Sub | Testcontainers Pub/Sub emulator | `yarn workspace @open-mercato/enterprise-queue-gcp-pubsub test:containers` |

For broker provisioning and Docker context setup, see the [RabbitMQ runbook](../../packages/enterprise-queue-rabbitmq/RUNBOOK.md#re-run-qualification). Hosted acceptance needs explicitly authorized disposable resources and workload identities. Follow the [SQS](../../packages/enterprise-queue-sqs/README.md#qualification), [Azure](../../packages/enterprise-queue-azure-storage/README.md#qualification), and [Pub/Sub](../../packages/enterprise-queue-gcp-pubsub/README.md#verification-and-evidence) runbooks. Record the service and deployment modes exercised when publishing evidence.

## Verify Local and BullMQ data across upgrade and rollback

From the repository root with Node 24, Docker, and the candidate packages built, run the retained-data check against a pre-extraction commit.

```sh
yarn tsx scripts/qa/queue-default-compatibility.mts --baseline 5bc43e26d9
```

The check loads the baseline queue source in separate producer and worker processes and uses the built candidate package for the other side. It verifies both directions for the same disposable Local files and Testcontainers Redis server, including the pending probe and delivered payload.

## Verify the external provider contract

```sh
node packages/queue/fixtures/check-packed-partner.mjs
```

The independently packed fixture delivers jobs between producer and worker processes with Enterprise both disabled and enabled. It also verifies the reserved recovery queue on the configured baseline.

## Verify mixed RabbitMQ and Local routing through the CLI

From the repository root with Node 24, installed dependencies, built packages, and a local Docker context, run:

```sh
yarn build:packages
node scripts/qa/queue-rabbitmq-mixed.mjs
```

The smoke generates a standalone fixture, starts disposable RabbitMQ and Postgres containers, and invokes the built Open Mercato CLI. It checks a direct RabbitMQ delivery and a Local recovery job that republishes to RabbitMQ. The producer, worker, and CLI must report the same routing fingerprint. The script also checks that Local directory drift blocks cutover, queue status shows both routes drained, the external route rejects clearing, and the worker exits cleanly on SIGTERM. The script prints a JSON summary and removes the fixture and containers.

Verified on Node 24.22.3 with `rabbitmq:4.3.8-management` and `pgvector/pgvector:pg16`. All three deliveries completed. The Local queue recorded one completion and zero failures. RabbitMQ reported zero ready and dead-letter messages, and its consumer count went from one to zero after the worker exited.
