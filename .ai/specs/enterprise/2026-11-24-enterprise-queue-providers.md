# Pluggable queue drivers and Enterprise broker packages

Extends: .ai/specs/2026-09-08-queue-job-coalescing.md
Extends: .ai/specs/implemented/2026-05-07-lazy-auto-spawn-queue-workers.md

## 📝 TLDR

Open Mercato currently runs background jobs on local files or Redis-backed BullMQ. This proposal lets OSS and Enterprise deployments register installed npm drivers in `src/providers/queue.ts` and select one through `QUEUE_STRATEGY`. The four first-party broker drivers for RabbitMQ, Amazon SQS Standard, Azure Queue Storage, and Google Cloud Pub/Sub ship as separate commercial Enterprise npm packages.

## Confirmed requirements

- OSS and Enterprise operators register packages explicitly in the app's `src/providers/queue.ts`. The web app, workers, and queue-aware CLI commands resolve `QUEUE_STRATEGY` through the shared early provider bootstrap. Partner packages require no change to Mercato packages.
- Move the existing file-based and BullMQ implementations to separate npm packages and ship both as default registrations. Preserve strategy names, configuration precedence, and behavior for existing applications and direct queue consumers.
- RabbitMQ, SQS, Azure Queue Storage, and Pub/Sub each ship as an independently installable Enterprise npm package. The Enterprise base package can run without any of them.

## Resolved assumptions (autonomous defaults)

| # | Question | Default and rationale |
| --- | --- | --- |
| Q1 | Separate specs or one design? | Use one spec for the shared contract and four independently gated driver phases. A deployment can adopt any qualified driver on its own. |
| Q2 | Which Azure and Google services? | Use Azure Queue Storage and Pub/Sub pull subscriptions. Queue Storage matches the Azure request and Pub/Sub matches the existing feature request and pull-worker model. |
| Q3 | Which queues switch? | Select one npm driver per deployment and opt in by qualified queue name. Explicitly set a built-in baseline for other queues. This makes gradual adoption and rollback possible and limits exposure to provider differences. |
| Q4 | Emulate missing broker features? | Use broker capabilities where supported and reject incompatible routing or operations explicitly. Defer a general-purpose delay store, cross-provider job inspection, and recurring scheduler changes. |
| Q5 | What qualifies a driver? | Require a real containerized RabbitMQ broker, and local emulator coverage plus hosted sandbox acceptance for SQS, Azure, and Pub/Sub. Require explicit authorization for hosted test resources. |

## 📝 Overview

Deployments that already operate a supported broker can use it for qualified job queues while retaining the existing transport for the rest. The first release supports one npm transport per deployment, selected through `QUEUE_STRATEGY`, with a documented list of qualified queues and their capability requirements. The example module's existing todo bulk-complete flow (`example-todos-bulk-complete`) is the first in-app qualification case. Custom module workers can opt in through the same contract after checking their producer, lifecycle, and payload requirements.

[Enterprise queue feature request #9343](https://github.com/open-mercato/open-mercato/issues/9343) covers three brokers, dead-letter handling, scheduler changes, and SSE replay. This spec covers the transport and dead-letter work, adds Azure Queue Storage, and leaves recurring scheduler redesign and SSE replay with that broader request. The four first-party drivers are separate Enterprise workspaces. The shared queue runtime owns selection and loading. Commercial package access follows the existing Enterprise activation policy. Existing queue status UI, tenant-level queue inspection, and a unified purge or cross-broker migration tool are outside this release.

## 📝 Problem Statement

| Area | Current code | Consequence for a new transport |
| --- | --- | --- |
| Producer and public types | [Queue types](../../../packages/queue/src/types.ts), [factory](../../../packages/queue/src/factory.ts) | `QueueStrategyType`, `Queue.strategy`, and explicit factory overloads describe local/BullMQ. The module factory's transport options are borrowed from BullMQ. A new string alone falls through to local. |
| Worker lifecycle | [Worker runner](../../../packages/queue/src/worker/runner.ts), [CLI](../../../packages/cli/src/mercato.ts), [worker supervisor](../../../packages/cli/src/lib/queue-worker-supervisor.ts), [pending probe](../../../packages/queue/src/pending-probe.ts) | Runner, probes, and CLI branch independently on the built-ins. A producer can publish successfully while the worker consumes from the wrong backend. Direct CLI clear/status also assume a built-in. |
| Producers outside the module factory | [Webhook dispatch](../../../packages/webhooks/src/modules/webhooks/lib/queue.ts), [checkout emails](../../../packages/checkout/src/modules/checkout/lib/emailQueue.ts), [payment webhook](../../../packages/core/src/modules/payment_gateways/api/webhook/%5Bprovider%5D/route.ts) | Some producers start local processing inline or build queues explicitly. These paths need deliberate qualification before external routing, even if their worker is auto-discovered. |
| Events and scheduler | [Event bus](../../../packages/events/src/bus.ts), [core bootstrap](../../../packages/core/src/bootstrap.ts), [scheduler DI](../../../packages/scheduler/src/modules/scheduler/di.ts) | Persistent subscriber delivery has its own selection and fallback. Scheduler repeatables and execution inspection depend on BullMQ. Treat these as reserved routes. |
| Workload-specific semantics | [Queue types](../../../packages/queue/src/types.ts), [data-sync worker](../../../packages/core/src/modules/data_sync/workers/sync-import.ts), [coalescing spec](../2026-09-08-queue-job-coalescing.md) | Callers may require delay, scoped job removal, or abandonment reconciliation. Native deduplication can discard work that must run again after an active job. |

The built-in lazy worker design probes for ready work before spawning. The existing probe and supervisor still implement that for local and BullMQ. Queues routed to an npm driver need an eager worker because approximate counts can report zero while jobs are available. The coalescing contract already permits executing every trigger on a backend without lossless coalescing, so each driver can preserve correctness by enqueueing each request.

## 📝 Proposed Solution

Add a versioned driver contract for publishing, consuming, and releasing resources. The consuming app owns the typed `queueProviders` registry in `src/providers/queue.ts`, alongside `src/providers/cache.ts` and `src/providers/kms.ts`. The common `QUEUE_STRATEGY` resolver selects one explicitly registered driver by package name. Early provider bootstrap validates the registration and routes before the shared queue runtime can publish or consume work.

Ship the queue registry and a registration example in `apps/mercato/src/providers/queue.ts` and the standalone template's `src/providers/queue.ts`. Point the root `AGENTS.md` and standalone harness architecture guide to these paths. Driver imports are literal lazy imports so Next.js and CLI builds can include them. Generation references the app registry without evaluating it or scanning installed packages.

Celery illustrates why worker delivery, monitoring, and remote control need separate capabilities. Its brokers support different subsets of operations. This proposal adopts explicit capabilities and provider runbooks. A result store and remote worker control would add infrastructure that job delivery does not require. [Celery broker support](https://docs.celeryq.dev/en/stable/getting-started/backends-and-brokers/index.html)

## 📝 Delta

### Capability: npm-queue-drivers

#### ADDED Requirement: Package the stock strategies behind the provider bootstrap

Open Mercato SHALL ship the stock file and BullMQ implementations as `@open-mercato/queue-provider-local` and `@open-mercato/queue-provider-bullmq`. Preserve selection, configured resources, and `Queue<T>` behavior for existing applications and for deployments using a stock baseline alongside an npm transport.

##### Scenario: Existing app or standalone queue script upgrades

- WHEN the operator upgrades an app or script that uses `local`, `async`, or an implicit stock strategy without an app provider file
- THEN the same strategy opens the same resources and processes existing jobs with the existing factory signatures, using the packaged stock implementation

##### Scenario: Explicit stock settings in an app

- WHEN the app registers either default provider with a typed settings thunk in `src/providers/queue.ts`
- THEN the corresponding producer, worker, probe, and CLI operations use the same settings, with explicit factory options and the existing defaults retaining their precedence

#### ADDED Requirement: Explicit queue routing

The queue runtime SHALL route each explicitly configured and qualified queue to the same selected transport in its producer and worker processes.

##### Scenario: Mixed deployment

- WHEN the example todo bulk-complete queue is qualified and assigned to an npm driver and the events queue uses BullMQ
- THEN a bulk job reaches a worker using that npm driver and the events worker continues consuming its own BullMQ queue

##### Scenario: Invalid or unavailable provider

- WHEN a named queue requests a missing, unqualified, or unreachable npm transport
- THEN invalid configuration or failed broker readiness is surfaced for that path and the producer and worker avoid local or BullMQ fallback

#### ADDED Requirement: Installable queue driver packages

OSS and Enterprise deployments SHALL explicitly register compatible installed drivers and select one through `QUEUE_STRATEGY`. Packages declaring Enterprise scope require Enterprise activation.

##### Scenario: Partner package published after Mercato

- WHEN an operator installs a compatible partner package with a name absent from Mercato's source, adds it to `src/providers/queue.ts`, regenerates, and selects it through configuration
- THEN an unchanged OSS deployment can publish and consume a qualified job in separate processes using a package compatible with OSS

##### Scenario: Commercial package selection

- WHEN a deployment selects an installed Enterprise driver through `QUEUE_STRATEGY`
- THEN the shared loader uses it with Enterprise activation, and a deployment without activation rejects selection before evaluating the module

##### Scenario: Invalid driver package

- WHEN the selected package is absent, absent from a stale registry, or has an incompatible driver contract
- THEN startup fails with a redacted error that identifies the package and corrective action before the opted-in queues accept work

##### Scenario: Installed driver without app registration

- WHEN a compatible package is installed but absent from `queueProviders`
- THEN it is unavailable for selection and its driver code is never evaluated

##### Scenario: Independent first-party install

- WHEN the app installs only one first-party queue driver
- THEN that driver and its SDK are sufficient for its qualified queues, and the other three packages and SDKs are unnecessary

#### ADDED Requirement: Safe settlement and dead-letter recovery

Queue drivers SHALL acknowledge successful jobs, permit redelivery after interrupted work within the provider's retention window, and document dead-letter isolation and redrive, including their guarantees and retention limits. Pub/Sub forwarding is best effort. Its delivery threshold is approximate, its attempt counter can reset, and a message can expire before forwarding. The host SHALL reject a route for a queue that requires guaranteed dead-letter transfer unless the driver and configured topology provide that guarantee under the queue's required retention and failure conditions. [Pub/Sub dead-letter semantics](https://docs.cloud.google.com/pubsub/docs/dead-letter-topics#how_maximum_delivery_attempts_are_calculated)

##### Scenario: Worker loss

- WHEN a worker is stopped before settling a job that remains within source retention
- THEN the job is eligible for redelivery

##### Scenario: Poison handling and route qualification

- WHEN a payload repeatedly fails on a route that provides guaranteed dead-letter transfer and the configured guarantee conditions hold
- THEN poison work reaches the configured dead-letter destination and healthy work continues
- WHEN a payload repeatedly fails on a Pub/Sub route
- THEN healthy work continues and any forwarded message is available for inspection and redrive subject to destination retention
- WHEN a queue requires guaranteed dead-letter transfer and the operator selects Pub/Sub or another route that cannot meet the requirement
- THEN startup rejects the assignment before accepting jobs

##### Scenario: Operator redrive

- WHEN an operator redrives a recoverable job after correcting the failure
- THEN the job returns to its associated source queue with its original Mercato job ID and a fresh delivery budget

#### ADDED Requirement: Explicit limitations

The shared queue runtime SHALL reject incompatible queue requirements and surface unsupported administrative operations.

##### Scenario: Unsupported delayed workload

- WHEN a queue requiring future delivery is assigned to a transport without a compatible delay
- THEN startup rejects the assignment, and an unexpected delayed enqueue also fails before publication

##### Scenario: Unsupported counts or clear

- WHEN an operator requests complete counts or clear on a queue routed to an npm driver without that capability
- THEN the CLI reports the unavailable operation or fields for the selected provider and avoids a destructive fallback

## 📝 Architecture

### Package boundary

| Stock package | Strategy | Implementation and settings |
| --- | --- | --- |
| `@open-mercato/queue-provider-local` | `local` | Existing queue files, locks, polling and watcher logic. Uses `baseDir`, then `QUEUE_BASE_DIR`, then `.mercato/queue` resolved from the same working directory. |
| `@open-mercato/queue-provider-bullmq` | `async` | Existing BullMQ producer, worker, pending probe, retries, and abandonment logic. Uses explicit `connection` options and existing `QUEUE_REDIS_URL` / `REDIS_URL` resolution. Owns the BullMQ and BullMQ telemetry dependencies. |

The standard app and standalone template register both packages by default. `@open-mercato/queue` also provides default registrations with literal npm imports for existing applications that upgrade without adding an app registry and scripts that use its public factory directly. Ship those packages as dependencies of `@open-mercato/queue` so an existing consumer still works when updating only `@open-mercato/queue`. Share provider-neutral types below both packages without a runtime dependency from the stock adapters back to the host. A missing or incompatible stock package fails explicitly. Keep the legacy deep strategy exports as delegating entry points where the package exposes them.

The factory continues to synchronously return a `Queue<T>` with its existing `name`, `strategy`, and method surface. Preserve immediate option validation and the existing missing-Redis error for synchronous callers. Early bootstrap prepares the registry before first use. Calls from module imports or standalone scripts can create handles synchronously and await the same registration loader in their existing asynchronous methods. Keep initialization memoized by effective strategy and configuration, and keep each queue handle's existing ownership and close semantics. In mixed deployments, the host may need the selected npm adapter and the stock baseline or an explicitly selected stock strategy in the same process.

| Published Enterprise package | Workspace | Broker dependency |
| --- | --- | --- |
| `@open-mercato/enterprise-queue-rabbitmq` | `packages/enterprise-queue-rabbitmq` | `amqplib` |
| `@open-mercato/enterprise-queue-sqs` | `packages/enterprise-queue-sqs` | `@aws-sdk/client-sqs` |
| `@open-mercato/enterprise-queue-azure-storage` | `packages/enterprise-queue-azure-storage` | `@azure/storage-queue` and `@azure/identity` |
| `@open-mercato/enterprise-queue-gcp-pubsub` | `packages/enterprise-queue-gcp-pubsub` | `@google-cloud/pubsub` |

Each first-party package has its own npm manifest, compiled entry, commercial license and restricted publication, release version, runtime dependencies, tests, and deployment runbook. Each declares the supported `@open-mercato/queue` range as a peer dependency and owns the runtime dependencies it imports. Review the candidate SDKs during implementation. The OSS queue package, Enterprise base package, CLI, and stock scaffold take no dependency on any of the four commercial drivers or their broker SDKs. Installing a first-party driver does not install another. Partner packages may use any valid scoped or unscoped npm name and declare the same queue peer dependency and driver contract. First-party packages declare Enterprise edition metadata. A compatible package that declares OSS edition is usable with or without Enterprise activation.

### Discovery, selection, and injection

1. The operator installs the driver as a production dependency and pins the resolved version in the app lockfile. The package exposes its `package.json` data through `./package.json` with `"openMercato": { "queueDriver": { "contractVersion": 1, "edition": "oss" } }` for an OSS driver or `"edition": "enterprise"` for an Enterprise driver. The root server entry exposes `queueDriver` and its types.
2. The app exports `queueProviders`, a typed list of registrations in `src/providers/queue.ts`. Each entry pairs the package's static metadata and a literal lazy npm import. Static metadata provides the package name, installed version, contract version, and edition before the driver code runs. `yarn generate` creates a server-only reference to the app file without evaluating it or scanning `node_modules`. New registrations require regeneration, rebuild, and restart. Changing the selection among registrations already in the deployment requires a restart. Verify the runtime artifacts include the registry and its dependencies, including in [Next.js standalone output](https://nextjs.org/docs/app/api-reference/config/next-config-js/output).
3. Use the same server-only `QUEUE_STRATEGY` setting in every edition. The existing values `local` and `async` select their built-in transports. Set `QUEUE_STRATEGY=npm:<package-name>` to select an installed package by its exact scoped or unscoped npm name. The `npm:` prefix makes the operator's intent explicit, so missing package names fail closed while existing unrecognized legacy values retain their current behavior. Accept `QUEUE_ROUTES` only in npm mode and require it to contain `baseline: "local" | "async"` and a non-empty `queues` map keyed by exact qualified logical queue names. The baseline handles unlisted and reserved built-in queues. The legacy built-in strategy getter returns that baseline in npm mode. Managed producers resolve through an additive routed producer factory exposing the logical name and capability-checked `enqueue(data, options): Promise<string>`. Workers and operator commands resolve the same descriptor through separate lifecycle and administration interfaces. Existing built-in factory callers retain `Queue<T>`, including its numeric counts, lifecycle, and clear contracts. Migrate qualified call sites explicitly. An invalid or unavailable npm route fails closed. The npm driver validates route values and owns their resource identifiers and non-secret options. It reads credentials through its documented server-only secret references or SDK identity chain.
4. Web, explicit CLI workers, the supervisor and its worker children, and queue-aware maintenance commands call the same early provider bootstrap. Commands such as queue status and the reset guard can initialize providers without starting the web app or workers. The loader uses the app's stock registrations when supplied and the host's stock defaults otherwise. It evaluates a package loader only when its strategy is needed. Check Enterprise eligibility from the selected registration's static package metadata before calling its loader. Each commercial package also enforces the existing Enterprise activation check before it initializes the broker client. Reject partial config, invalid npm names, duplicate or missing registrations, load failures, invalid exports, contract mismatches, and incompatible route capabilities. The selector matches an exact key in the app registry and serves no role in resolving an import specifier. A driver runs with process privileges and belongs in the deployment's dependency review.
5. Validate configuration once per process and inject the driver instance and immutable route map into the shared queue composition before ready or before the first managed operation. Routed handles built during module import wait for that same initialization. The legacy synchronous factory remains built-in-only. Reject changed configuration in a running process. Validate the driver-provided canonical resource identities for duplicate sources and source/DLQ aliasing. Pub/Sub also rejects reused work topics. Each web and worker process exposes to trusted deployment tooling a redacted routing fingerprint derived from its effective configuration after defaults are applied. It includes the selected strategy, built-in baseline, package name, resolved version, contract version, edition, effective capabilities, and a deterministic mapping from each logical queue to its resolved transport and resource identities. Include npm routes and the built-in mappings for reserved and unlisted queues, including the recovery dispatcher. For BullMQ include the Redis service identity, database, key prefix, and queue name. For local queues include the storage identity and resolved queue directory so identical paths on isolated filesystems compare differently. Use stable, sanitized identifiers that preserve resource distinctions while excluding credentials and raw connection URLs. An operator or deployment job verifies matching fingerprints from all producer and worker instances and confirms worker readiness before resuming affected producers. Missing or mismatched evidence blocks cutover. Each process validates its own configuration at startup.

- Qualify a queue only when all of its producers use that route, its consumers use the normal worker registry and per-job DI, and the driver covers its required capabilities. Seed the supported list with the example bulk-complete queue and cover its existing public flow. Keep the scheduler-driven `example-todos-bulk-dispatch` recovery queue on the built-in transport and route its republish of the execution job through the qualified producer. Document the registration and qualification path for custom module workers. Reject activations for unmatched routes, reserved event/scheduler queues, direct built-in producers, or required capabilities the driver cannot preserve. A scheduled job can target a qualified queue only when its producer has been migrated to the same routing seam and covered by integration tests.
- Use explicit `mercato queue worker <name>` and `mercato queue worker --all` for npm-routed queues. When an existing supervisor is configured, start opted-in workers eagerly and supervise their restart with bounded backoff, even at zero reported backlog. For a mixed `worker --all` start, a startup failure closes consumers already opened by that process and exits non-zero. The supervisor retries when enabled. Built-in-only startup maintains its current behavior. Preserve worker concurrency limits and the `worker --all` DB connection budget across all selected queues. Preserve per-job request context and cleanup on each delivery.

### Envelope, settlement, and operations

- Persist a versioned broker envelope containing the logical queue, application job ID, creation time, payload, and supported metadata. Generate an opaque job ID before publish and preserve it across broker retries and redrive. Pass the existing job and context shapes to handlers, with a 1-based delivery attempt derived from the best available provider counter. Keep envelope versions readable during a rolling deploy. Validate queue, envelope, and encoded size before dispatch. Handle invalid envelopes through dead-lettering or quarantine without invoking business logic. Preserve tenant and organization identifiers in the payload, and enforce scope in the handler as today. Broker resources are deployment-scoped. Producers, consumers, and separately authorized operators use distinct access policies where supported.
- Resolve enqueue after broker acceptance. Apply bounded timeouts to connection and publish. A lost publish response may leave the outcome uncertain. Report it as such and make no exactly-once or cross-database transaction promise. Acknowledge only after handler success. Handler errors follow provider retry policies. Renew leases where applicable and serialize renewal with settlement so the latest receipt is used. On lease loss, avoid a stale acknowledgement and allow redelivery. The worker must remain idempotent even after a side effect succeeded and the acknowledgement was lost.
- Cap consumer prefetch and dispatch at the resolved concurrency. On shutdown, stop fetching, drain for a bounded grace period, and release unsettled work for redelivery. On startup, invalid settings or topology fail explicitly. An unavailable broker prevents the affected worker from reporting ready and causes routed enqueue to fail within its bound. Existing supervisor mode can retry worker startup. On disconnect, resume consumption after bounded, jittered retries or exit for supervision. Keep failure logs and telemetry free of payloads, credentials, receipt handles, and unredacted provider URLs.
- Treat retry thresholds, delivery counts, and dead-letter guarantees as provider-specific. Qualify routes against the effective dead-letter guarantee and verify the configured behavior and redrive with a broker-backed test. Redrive uses a restricted operator identity and returns a recoverable envelope to the source paired with the DLQ in trusted deployment configuration. Validate the envelope's logical queue against that pairing before publication. For manual receive/publish redrive, acknowledge the DLQ source only after destination acceptance. A crash between the two can produce duplicates with the same job ID. Leave malformed envelopes quarantined. Expose operator instructions and observable telemetry for publish, delivery, retries, lease loss, dead-letter movement, and redrive. Use provider dashboards or tooling for inspection and keep payload access restricted.
- Azure, SQS, RabbitMQ and Pub/Sub report redrive progress for deliveries observed before a failure or deadline. Successful redrive still returns the numeric transfer count. On failure, the CLI prints the application job IDs where available, confirmed destination publications, uncertain publications, removal requests and their local outcomes, and quarantine transfers or invalid entries intentionally left unacknowledged. A completed removal request can mean a locally issued acknowledgement. The broker's remaining backlog and final settlement require separate inspection. Retry with the same application job ID and preserve downstream idempotency.
- Azure and SQS bound receipt use by monotonic elapsed time from the receive request and any renewal confirmed within the previous lease. Workers check the current lease before copying or settling a message. The `queue.polling_lease_lost` signal records expiry, failed renewal or interrupted work that loses its receipt. A redelivery can still overlap an old handler, so business effects remain idempotent.
- Azure and SQS use whole seconds for native delay. The host measures initial queue wait from the configured eligibility time when the envelope can carry it. Older and full-size envelopes with unknown eligibility still execute and omit the wait sample. Retry deliveries omit wait samples. Azure's maximum initial visibility delay stays one second below message TTL. Delivery in that last second depends on the worker and broker, and expiration and dead-lettering are separate outcomes.
- Keep `clear`, complete counts, and scoped removal available through existing surfaces where supported. For npm-routed queues, disallow `clear` and scoped deletion in v1, report the limitation explicitly, and fence any reinstall/reset path that would otherwise treat the selected queues as cleared. The reset fence runs after environment resolution and before connecting for destructive database work or flushing Redis. Serve only available, labeled signals from the CLI status command and never substitute zero for an unknown number. Keep built-in dashboard and purge paths from presenting Enterprise queues as empty or wiping unrelated resources. The legacy numeric counts contract stays applicable to built-in queues.

## 📝 Data Model

No database entities, migrations, or credentials tables. The broker envelope and source/dead-letter topology are the new durable data. Set source/DLQ retention, size, and ownership limits in deployment configuration. Document payload residency, at-rest encryption, retention, and least-privilege access for each broker.

## 📝 Migration & Backward Compatibility

Existing built-in installations need no migration. A cutover to an npm driver pauses every producer of the opted-in queue, including recovery dispatchers, and drains or reconciles ready, leased, delayed, and dead-letter work. Restart producers and workers with the same map, check route fingerprints and worker readiness, then resume producers. Roll back by repeating the same procedure in reverse. Jobs stay in their original transport until processed or explicitly reconciled.

## 📝 API Contracts

### Public npm driver contract

Publish a server-oriented, vendor-neutral `@open-mercato/queue/driver` export with the v1 TypeScript contract and a driver conformance harness. The harness can run in a partner package's test suite without bringing in any vendor SDK or the Enterprise base package. The host validates the untrusted shape at the npm boundary before calling it. It accepts v1 only. It checks the generated registry's edition, contract version, and package version against the loaded module export. Existing `Queue<T>`, `QueueStrategyType`, legacy `Queue.strategy`, explicit built-in factory overloads, worker metadata, and handler shapes remain supported. Keep the selected driver identity in a separate routed descriptor.

| Driver member | Contract |
| --- | --- |
| `contractVersion` | Numeric contract version, starting at `1`. Manifest and runtime export must agree. The npm package version is separate. |
| `edition` | `oss` or `enterprise`. Must match the manifest. The host checks Enterprise eligibility before loading an Enterprise driver. |
| `packageVersion` | Release version embedded from the package manifest at build time. A mismatch with the registry calls for repacking or regenerating and redeploying. |
| `prepareRoute(input)` | Validate one provider-specific route without I/O and return its typed settings, canonical source/DLQ identities, and capabilities, including maximum delay and payload size, lease and abandonment support, the dead-letter guarantee and its applicable conditions, and available status metrics. Validation errors must be redacted. |
| `createDriver(context)` | Create process-owned resources for the validated routes with cancellation, deadlines, and redacted diagnostics. Expose publish, consumer startup/readiness, and bounded close to the host. Provide optional status and operator redrive hooks where applicable. |
| Delivery and settlement | Deliver the validated Mercato envelope plus opaque broker delivery state and a 1-based attempt. The driver owns broker handles, acknowledgement, retry, lease renewal, and dead-letter operations. The host owns job dispatch, per-job DI, and the concurrency budget. |

The host routes through this interface without switching on npm package names. Extend v1 additively within the repository's compatibility policy. Record the driver export, manifest, app registry contract, and deployment settings as stable surfaces in `BACKWARD_COMPATIBILITY.md` when implementing the contract. A future incompatible shape needs a new contract version and an explicit migration path. Author documentation must show package metadata, the minimal export, route validation, runtime lifecycle, and conformance tests.

### Default provider settings

The stock packages publish `queueDriver` descriptors with the existing stock queue factory, pending probe, and resource identity operations. The registration helper accepts `strategy` and a typed `settings` thunk for stock providers. Explicit factory options take precedence over app settings. With no override, each package applies its existing environment resolution and defaults. Validate and evaluate settings only for the stock strategies in use.

The app registry can configure both stock providers as follows. The BullMQ host retains its existing validation when neither Redis variable supplies a connection URL.

```typescript
import { defineQueueProviderRegistration } from '@open-mercato/queue/driver'
import bullmqMetadata from '@open-mercato/queue-provider-bullmq/package.json'
import localMetadata from '@open-mercato/queue-provider-local/package.json'

export const queueProviders = [
  defineQueueProviderRegistration({
    strategy: 'local',
    packageMetadata: localMetadata,
    load: () => import('@open-mercato/queue-provider-local').then(({ queueDriver }) => queueDriver),
    settings: () => ({ baseDir: process.env.QUEUE_BASE_DIR || '.mercato/queue' }),
  }),
  defineQueueProviderRegistration({
    strategy: 'async',
    packageMetadata: bullmqMetadata,
    load: () => import('@open-mercato/queue-provider-bullmq').then(({ queueDriver }) => queueDriver),
    settings: () => ({ connection: { url: process.env.QUEUE_REDIS_URL || process.env.REDIS_URL } }),
  }),
]
```

### Optional npm provider settings

An app that installs the fictional `@partner/mercato-queue-example` package adds the following registration to `src/providers/queue.ts`.

```typescript
import { defineQueueProviderRegistration } from '@open-mercato/queue/driver'
import packageMetadata from '@partner/mercato-queue-example/package.json'

export const queueProviders = [
  defineQueueProviderRegistration({
    packageMetadata,
    load: () => import('@partner/mercato-queue-example').then(({ queueDriver }) => queueDriver),
  }),
]
```

Run `yarn generate`, then set the deployment selection and routes.

```dotenv
QUEUE_STRATEGY=npm:@partner/mercato-queue-example
QUEUE_ROUTES='{"baseline":"async","queues":{"example-todos-bulk-complete":{"source":"todo-work","deadLetter":"todo-dead"}}}'
```

The JSON keys inside each route are defined by the selected package. Unlisted queues in this example use BullMQ. An Enterprise package uses the same settings, for example `QUEUE_STRATEGY=npm:@open-mercato/enterprise-queue-rabbitmq`, in an Enterprise-activated deployment.

### Runtime and operator behavior

No new HTTP endpoints. Existing in-app APIs and handlers retain their request, response, and payload contracts. Queue routing and capability diagnostics are deployment and CLI interfaces. Report logical queue names and redacted errors for unsupported delay, payload limit, unavailable transport, and unsupported administration. CLI status exits successfully when it can report the provider's available metrics and marks unavailable fields explicitly. Invalid configuration, broker connectivity failure, and an attempted clear on an npm-routed queue return a non-zero exit code. A delayed enqueue is accepted only when a documented native limit covers it and it will become available at or after the requested delay. Round fractional seconds up where the provider uses integer seconds. Drop no enqueues to simulate coalescing.

| Transport | Delivery and failure | Delay and verification |
| --- | --- | --- |
| RabbitMQ AMQP 0-9-1 | Durable quorum queues, persistent messages, mandatory confirmed publish with return handling, bounded prefetch, and manual settlement. On RabbitMQ 4.3, use per-delivery reject with requeue for handler failures that count toward the delivery limit and use the acquisition count for the handler's attempt context. Use delivery-limit and at-least-once dead-lettering with checked quorum topology. Redrive with confirmed republish before acknowledging the DLQ delivery. [Publisher confirms](https://www.rabbitmq.com/docs/confirms), [quorum queues](https://www.rabbitmq.com/docs/quorum-queues) | Immediate enqueues in v1. Pin a real RabbitMQ image in CI with Docker or `RabbitMQContainer`. Verify the exact TLS/topology and redelivery configuration supported by the driver. [Testcontainers RabbitMQ](https://node.testcontainers.org/modules/rabbitmq/) |
| Amazon SQS Standard | Long-poll receives with bounded visibility extension, delete on success using the current receipt, and broker redrive policy. Transfer malformed envelopes to a separate quarantine queue before deleting the delivery. Use selective manual transfer when a DLQ may contain mixed validity, including after failed quarantine transfer. Use native queue-wide redrive only on an isolated DLQ known to contain recoverable envelopes during a maintenance window. Use configured queue URLs and AWS SDK credential chain. [Visibility timeout](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/sqs-visibility-timeout.html), [DLQ redrive](https://docs.aws.amazon.com/en_en/AWSSimpleQueueService/latest/SQSDeveloperGuide/sqs-configure-dead-letter-queue-redrive.html) | Native per-message timers up to 15 minutes. Run LocalStack plus an explicitly authorized disposable AWS account/role sandbox. Hosted evidence must include IAM, visibility renewal, DLQ movement, native redrive, and continued isolation of quarantined messages. [SQS timers](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/sqs-message-timers.html), [LocalStack SQS](https://docs.localstack.cloud/aws/services/sqs/) |
| Azure Queue Storage | Poll with bounded backoff. Renew message visibility and keep the latest pop receipt for deletion. Once the dequeue threshold is reached, publish to a dedicated poison queue before deleting the original. A transfer failure preserves the original for another attempt. Use Entra workload identity in hosted acceptance. [Update Message](https://learn.microsoft.com/en-us/rest/api/storageservices/update-message) | Native initial invisibility up to the provider and message TTL limit. Validate the encoded 64 KiB limit, including Base64 overhead when used. Run Azurite and a hosted sandbox for identity, receipt renewal, poison transfer and redrive. [Put Message](https://learn.microsoft.com/en-us/rest/api/storageservices/put-message), [Azurite](https://learn.microsoft.com/en-us/azure/storage/common/storage-install-azurite) |
| Google Cloud Pub/Sub | One topic and one shared pull subscription per logical queue with a dedicated dead-letter topic and inspection subscription. Bound flow control and ack deadline extensions. Configure service-agent permissions on source and dead-letter resources. Dead-letter forwarding is best effort, the attempt threshold is approximate, and the tracked count can reset. Source retention can expire before forwarding. On redrive, unwrap the forwarded envelope and publish to the configured source before acknowledging the DLQ delivery. Use Application Default Credentials. [Pull subscription properties](https://docs.cloud.google.com/pubsub/docs/subscription-properties), [dead-letter topics](https://docs.cloud.google.com/pubsub/docs/dead-letter-topics) | Immediate enqueues in v1. Use the official Pub/Sub emulator plus a hosted sandbox for IAM, subscription leases, and dead-letter forwarding/redrive. The emulator cannot verify IAM. [Pub/Sub emulator](https://docs.cloud.google.com/pubsub/docs/emulator) |

SQS FIFO, Azure Service Bus, Cloud Tasks, and exactly-once or global FIFO guarantees are outside the design. RabbitMQ and Pub/Sub queues with delayed workloads require a different routing choice until an independently specified durable delay capability exists.

## 📝 Risks & Impact Review

| Severity | Failure | Mitigation and residual risk |
| --- | --- | --- |
| High | Producer and worker select different brokers or reuse another deployment's queues. | Share resolution and bootstrap validation. Require explicit isolated resource mappings and compare the resolved npm and built-in queue mappings in process route fingerprints before cutover. Config drift across independently deployed services still needs an operator check. |
| High | Crashed handler is replayed after committing its side effect, or DLQ transfer is interrupted. | Qualify idempotency before activation, keep a stable job ID, and release the source only after destination acceptance. Duplicates remain possible. |
| High | Provider change strands jobs or causes jobs from a wiped database to run later. | Require a drain and reconcile runbook for ready, leased, delayed, and dead-letter jobs. Block a reset that cannot account for activated remote routes. Cutover may require a maintenance window. |
| Medium | Lease renewal, retries, or status behavior differ between an emulator and hosted services. | Run the hosted acceptance gates and publish exact exercised capabilities. A provider remains unavailable for release if its gate is pending. |
| Medium | An eager worker exceeds the database or broker capacity budget. | Apply the existing per-queue limits and DB connection budget to mixed workers. Track idle and active load, bound prefetch, retry rate, and backoff. |
| Medium | Broker retention or payload size limits prevent processing. | Validate encoded size and declared delay, document retention and privacy posture, and keep incompatible workloads on a suitable route. |

## 🧪 Verification

**Design-stage evidence.** A disposable Docker broker running RabbitMQ 4.3.8 passed an AMQP smoke test with confirmed publish, requeue, manual acknowledgement, quorum dead-lettering, and confirmed republish from the DLQ. A second probe confirmed that repeated rejects hit the configured delivery limit, move poison work to the DLQ, and let a healthy message complete. The test used a standalone client. The Mercato adapters and cloud sandboxes remain implementation acceptance work.

Run built-in queue regressions with both local and real Redis/BullMQ. Cover existing factory and explicit overload behavior, pending probe, CLI and workers, redelivery behavior, and dependency isolation using an OSS standalone build plus the Enterprise build. Verify that unset, `local`, `async`, and unrecognized legacy values keep their current behavior. In npm mode, reject missing packages, missing or invalid baseline, and routes without a valid `QUEUE_STRATEGY` selection. Verify the additive producer interface and existing built-in factory types and operations. Exercise partial npm status without numeric placeholders. Start independent web and worker processes and verify the deployment gate keeps producers paused for each mismatch in isolation. First vary only the npm broker resource while the built-in mappings match. Then keep all npm settings and the baseline strategy identical and vary only the resolved built-in recovery queue mapping. Exercise that case with distinct BullMQ namespaces and with distinct local queue storage. Verify missing evidence also blocks cutover, and matching fingerprints with ready workers permit it. Verify reserved and unlisted queues use the configured baseline even where existing code previously read `QUEUE_STRATEGY` directly, including the local-only topology guard, inline execution decisions, and scheduler/event bootstrap. Test producer and consumer startup in fresh processes to cover module import ordering, route validation and startup failure, restart after broker loss, and mixed local/BullMQ and external routing. Exercise shared and per-queue supervision with zero reported backlog and mixed-worker startup cleanup on partial failure.

Use a standalone consumer app to pack and install an out-of-repo fixture under a previously unknown scoped npm name. The OSS fixture uses the published driver contract and a test transport. Register it in `src/providers/queue.ts`, generate, and build without changing Mercato packages. Verify `QUEUE_STRATEGY` selects the driver and delivers a job from the production web build to the separately started CLI worker with Enterprise inactive and with Enterprise active. Exercise direct queue status in a fresh CLI process and compare its resolved route with the worker's. Cover installed-but-unregistered packages, deterministic generated output, missing registrations, duplicates, malformed metadata and exports, contract and package-version mismatches, edition mismatches, and refusal to evaluate the selected Enterprise driver when Enterprise is inactive. Use throwing unselected driver loaders to verify that bootstrap evaluates only the needed package factories in both stock and npm modes. Verify the clean OSS scaffold and Enterprise base include the default stock packages and run without any commercial driver or broker SDK. Pack and install each commercial package independently in a clean consumer and verify its peer range, publish metadata, and activation.

Run the same provider acceptance suite against every adapter. Use a unique resource namespace, synthetic payloads, bounded timeouts, readiness checks, and cleanup in teardown. The suite covers publish → worker → acknowledgement and context, concurrency ceiling, forced disconnect before ack, restart/redelivery, healthy work after poison, DLQ destination and redrive, uncertain publish, failed quarantine transfer or equivalent provider failure, shutdown, and encoded size boundaries. Test lease renewal and lost leases where applicable. For a best-effort driver, verify observed forwarding and redrive in a controlled broker scenario without asserting a fixed delivery count or guaranteed forwarding before expiry. Verify startup rejects that driver for a queue requiring guaranteed transfer. For native delay, test earliest delivery and over-limit rejection. For immediate-only transports, test route and enqueue rejection for delay. Add a provider-aware variant of the existing [todo bulk-complete integration flow](../../../apps/mercato/src/modules/example/__integration__/TC-EXAMPLE-003-todo-bulk-progress.spec.ts) with real app producer and worker processes for each released driver. Verify completion after outbox republish when the broker was unavailable, using the built-in recovery dispatcher alongside the Enterprise execution worker. Verify a second scoped job remains isolated, the mixed worker DB budget holds, and a destructive reset refusal leaves both DB and brokers untouched. CLI coverage includes a status command with unavailable metrics, clear refusal, and built-in routing inside a mixed deployment. There are no new API or UI paths.

Hosted checks must use explicitly authorized sandbox credentials and resources scoped to the run. Document provider/image versions, exact suite command, run or redacted log references, and teardown result in the implementation PR. Use the hosted row above as an acceptance gate for each managed cloud driver. Missing sandbox access leaves that driver's release gate open while local verification continues.

## 📋 Phasing

1. **Stock provider packaging.** Extract the local and BullMQ factories and probes to their own default npm packages. Prove upgrade parity and packaged operation for both strategies.
2. **Published contract and routing.** Extend the app registry with the public npm driver contract and gated routing. Prove an independently packed partner fixture works end to end before shipping any commercial packages.
3. **RabbitMQ.** Activate the first qualified driver after the real-broker gate passes.
4. **Amazon SQS.** Activate Standard queues after both the local and AWS gates pass.
5. **Azure Queue Storage.** Activate after Azurite and hosted sandbox gates pass.
6. **Google Cloud Pub/Sub.** Activate after emulator and hosted sandbox gates pass.

Phase 2 builds on the stock strategy registry from phase 1. The four commercial drivers in phases 3–6 each depend on phase 2 and can be delivered independently.

## 📋 Implementation Plan

1. Characterize factory behavior, direct producer exceptions, worker startup, lazy probes, events and scheduler, and queue commands on the two built-ins. Record a route inventory including modules and standalone bootstrap paths.
2. Publish local and BullMQ stock provider packages and wire their default registrations into early bootstrap. Carry forward the current file and BullMQ formats, strategy resolution, settings defaults, option precedence and factory overloads. Verify the app/template pair and direct npm consumers with no app registry. Pack all three packages. Enqueue with the previous version and consume with the new web and worker processes, and verify reverse compatibility, on both retained local files and retained Redis namespace. Exercise coalescing, delays, pending probes, scoped removal, counts, retry/abandonment, and shutdown. Verify a missing adapter fails with the selected strategy and no fallback.
3. Publish the v1 external driver contract and its conformance harness. Extend the stock `src/providers/queue.ts` registry and early bootstrap, and update the registration example and agent guidance in the monorepo and standalone scaffold. Extend `QUEUE_STRATEGY` and inject the selected driver into the routed producer, worker, CLI, and supervisor paths with fail-closed config and compatibility checks. Make existing built-in-only consumers use the resolved baseline in npm mode. Propagate the same operator settings to child processes and keep deployment defaults from overriding explicit npm selection. Generate the registry reference and verify app and template parity.
4. Pack the out-of-repo partner fixture and prove config-based selection in the built standalone web app and CLI worker with Enterprise inactive and active. Exercise mixed routes through the existing example job and verify OSS and Enterprise-base dependency isolation.
5. Implement and independently pack the RabbitMQ Enterprise driver and its topology/runbook. Run the conformance and app suites against pinned Docker RabbitMQ, including confirm/return, broker restart, requeue, DLQ, and redrive.
6. Implement and independently pack the SQS Standard Enterprise driver and its topology/runbook. Run LocalStack and AWS sandbox checks, including native redrive, IAM and timers. Record evidence before marking the driver supported.
7. Implement and independently pack the Azure Queue Storage Enterprise driver and its topology/runbook. Run Azurite and Azure sandbox checks, including pop-receipt races, poison transfer uncertainty and redrive.
8. Implement and independently pack the Pub/Sub Enterprise driver and its topology/runbook. Run the emulator and GCP sandbox checks, including service-agent IAM, lease renewal and DLQ envelope redrive.
9. Publish the qualified matrix and operations notes for the completed phases. Archive implemented Delta requirements in the Enterprise capability spec with the dated design as source. Keep unimplemented phases visible until their evidence passes.

## Final Compliance Report

- **Edition and compatibility.** Each first-party driver owns its broker SDK, configuration schema, and acceptance suite. The consuming app owns package registration. The shared queue runtime owns selection and routing for both editions. Enterprise eligibility applies to packages declaring Enterprise scope. Existing public types, commands, worker discovery, and built-in behavior remain supported.
- **Security and data.** Existing handler ownership and tenant/organization scoping apply at execution. Broker topology separates deployments and operator privileges. The proposal adds no persisted credentials or database changes.
- **Review evidence.** The design traces current producer, worker, probe, CLI, event, and scheduler paths and compares provider semantics against primary documentation. Implementation acceptance requires the broker and cloud evidence above.

## Changelog

- 2026-11-24 — Proposed the shared queue seam and four independently verified Enterprise drivers. Revised the design for separate npm packages and edition-neutral selection via `QUEUE_STRATEGY`.
- 2026-11-24 — Clarified Pub/Sub dead-letter guarantees and added cutover checks for resolved built-in queue resources.
- 2026-11-26 — Adopted explicit app registry configuration and shared early bootstrap for infrastructure providers.
- 2026-11-26 — Scheduled extraction of local and BullMQ into default npm packages, with existing resource and factory compatibility gates.
- 2026-12-05 — Clarified that "payload-free" failure logs and telemetry mean the external worker never logs the envelope or payload itself. The worker logs the handler error's class, the messages and stacks of the error and its causes, and the first `code` found in that chain, without other properties, and passes the thrown error to the telemetry error reporter (#11712).
- 2026-12-14 — Added partial redrive reporting, polling receipt expiry fences, and native delay wait-time corrections (QD-06–QD-08).
