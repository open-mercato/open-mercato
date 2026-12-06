# Queue provider implementation

Source doc: .ai/specs/enterprise/2026-11-24-enterprise-queue-providers.md
Spec PR: #10510

Open Mercato runs its existing Local and BullMQ strategies from default npm packages. An explicit npm strategy can route qualified queues to a separately installed driver while other queues use the selected baseline. Deliver all six first-party providers, reusable QA scripts, and screenshots for the OSS routes.

## Implementation plan

1. Characterize the existing queue API and on-disk and Redis formats. Move the Local and BullMQ implementations to separate npm packages and preserve the legacy namespace, options, behavior, and imports.
2. Add default provider settings, the generated app-owned registry, external driver validation, and routing across producers, workers, probes, and operators. Verify a packed independent OSS provider.
3. Package and qualify RabbitMQ, SQS Standard, Azure Queue Storage, and Pub/Sub independently. Record hosted qualification separately from container or emulator results. Unqualified profiles remain unavailable for release.
4. Re-run the OSS flows in Testcontainers and capture app screenshots. Publish the executable QA setup, rerun commands, support matrix, migration notes, and capability archive.

## Risks

Existing queued jobs must remain readable on upgrade and rollback. Workers and producers must agree on the resource mapping. Cloud qualification requires explicitly authorized sandbox resources and identities.

## Progress

PR: #11289

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Default provider packages

- [x] 1.1 Characterize the existing default factory, worker, and retained-storage behavior
- [x] 1.2 Package Local and BullMQ and validate default and standalone consumers — `5a3a373235`

### Phase 2: Provider host

- [x] 2.1 Add the public driver contract and validation
- [x] 2.2 Wire default settings and the generated app registry
- [x] 2.3 Route qualified producers, workers, and operator commands — `5a3a373235`
- [x] 2.4 Pack and verify an independent OSS provider

### Phase 3: Enterprise brokers

- [x] 3.1 Implement and verify RabbitMQ with a real broker
- [ ] 3.2 Implement SQS Standard and record local and hosted qualification
- [ ] 3.3 Implement Azure Queue Storage and record local and hosted qualification
- [ ] 3.4 Implement Pub/Sub and record local and hosted qualification

### Phase 4: QA and handoff

- [x] 4.1 Verify OSS routes with Testcontainers and publish screenshots and rerun scripts — `e6d18cbac0`
- [x] 4.2 Document supported profiles and archive the capability delta
- [ ] 4.3 Run the validation gate and review the implementation

## Verification record

- Local and BullMQ retained-file and retained-Redis tests passed in both directions against `5bc43e26d9`. The OSS provider regression runner passed 83 Local and 31 BullMQ tests with a disposable Redis Testcontainer.
- Both npm tarballs passed in a fresh standalone installation from an isolated Verdaccio registry. Separate producer and worker processes used Local with `QUEUE_STRATEGY` unset and BullMQ with disposable Redis. The registry and its volumes were removed.
- The independent packed OSS fixture passed between separate producer and worker processes with Enterprise disabled and enabled.
- RabbitMQ 4.3.8 passed 17 tests. LocalStack 4.8.1 and Azurite 3.35.0 passed the shared delivery, lease, quarantine and redrive smoke. Pub/Sub passed two emulator scenarios.
- RabbitMQ mixed with either baseline delivered direct and recovered jobs across independent processes. `node scripts/qa/queue-rabbitmq-mixed.mjs` passed mixed worker startup, status, routing, fingerprint matching, external clear refusal, and graceful shutdown with a generated standalone CLI fixture on RabbitMQ and Postgres. The RabbitMQ Next.js browser flow remains unverified.
- The production app and a separate CLI worker passed the same browser flow with Local and BullMQ on disposable Postgres and Redis. The [PR verification comment](https://github.com/open-mercato/open-mercato/pull/11289#issuecomment-7283457765) contains all six screenshots and the rerun command.
- The merged candidate at `4073f98d48` passed all 57 local test tasks, 59 workspace type checks, and 59 package build tasks. GitHub CI and the latest review are tracked on [PR #11289](https://github.com/open-mercato/open-mercato/pull/11289).
- Hosted SQS, Azure Queue Storage and Pub/Sub qualification still requires approved disposable resources and protected runner identities. The local evidence does not promote any managed profile.
