# Qualification evidence — @open-mercato/enterprise-queue-gcp-pubsub

## Re-verification on clean main (2026-12-10)

Package `0.11.0` · unmodified commit `8ff3bcf8` on `main` (includes [#12131](https://github.com/open-mercato/open-mercato/issues/12131) / [#12165](https://github.com/open-mercato/open-mercato/pull/12165)) · Google Cloud Pub/Sub (`europe-west3`) · runner: fresh GCP VPC Compute Engine VM (`Node v24.24.0`), ADC via attached least-privilege service account, zero local patches and `NODE_OPTIONS` unset. Generic identifiers only; no project IDs, project numbers, emails, private IPs, or credentials are recorded.

- **`yarn workspace @open-mercato/enterprise-queue-gcp-pubsub test:live`**: **passed** (`1` suite, `1/1` test in `6.377 s`, `publishes and settles a synthetic message using the authorized Pub/Sub sandbox` in `5261 ms`).
- Infrastructure torn down immediately after (`terraform destroy`, CLI verified `0` remaining Pub/Sub/Compute/VPC resources).

## Hosted GCP run (Stage 1) 2026-12-09

Package `0.11.0` · commit `cd638dcb` on `main` · Google Cloud Pub/Sub (`europe-west3`) · runner: GCP VPC Compute Engine VM (`Node v24.24.0`), ADC via attached least-privilege service account (and separate zero-role denied service account via metadata-server impersonation; zero static SA keys). Generic identifiers only; no project IDs, project numbers, emails, private IPs, or credentials are recorded.

Fixtures: disposable pull source topic/subscription (`ackDeadlineSeconds: 60`, `maxDeliveryAttempts: 5`, unfiltered, no ordering, no exactly-once) and dead-letter topic/inspection subscription with Google-managed Pub/Sub service-agent IAM bindings (`roles/pubsub.publisher` on the DLQ topic, `roles/pubsub.subscriber` on the source subscription).

### Unmodified `main` (`cd638dcb`)

| Check | Result |
|---|---|
| `yarn workspace @open-mercato/enterprise-queue-gcp-pubsub test:live` (default Jest CJS) | **failed** (`30 s` timeout → `QueueDriverError('unavailable')`): `src/index.ts:238` uses `await import('@google-cloud/pubsub')` without `--experimental-vm-modules` ([#12131](https://github.com/open-mercato/open-mercato/issues/12131)). |
| `NODE_OPTIONS='--experimental-vm-modules' yarn workspace @open-mercato/enterprise-queue-gcp-pubsub test:live` on unmodified `main` | **failed** (`32.6 s` → `QueueDriverError('unavailable')`): `assertPullSubscription` at `src/index.ts:65` passes `'pubsub.subscriptions.consume'` as a **string** instead of `['pubsub.subscriptions.consume']` to `subscription.iam.testPermissions(...)`, causing an uncaught `TypeError: permissions.reduce is not a function` at `@google-cloud/pubsub/build/src/iam.js:134:48` (`if (!emulator)` bypassed this in emulator tests; tracked in [#12131](https://github.com/open-mercato/open-mercato/issues/12131)). |

### Patched runner verification (`['pubsub.subscriptions.consume']` at `src/index.ts:65`)

All checks below ran against real Google Cloud Pub/Sub with the 1-line `testPermissions` array fix in `packages/enterprise-queue-gcp-pubsub/src/index.ts:65` (and `NODE_OPTIONS='--experimental-vm-modules'` for Jest `test:live`):

| Check | Result |
|---|---|
| `yarn workspace @open-mercato/enterprise-queue-gcp-pubsub test:live` (with `--experimental-vm-modules`) | **passed** (`1/1` in `4.055 s`): authenticated publish, pull, and settlement conformance round-trip. |
| Invalid JSON payload (`invalid-json`, `8/8` checks, `40.6 s`) | **passed**: handler never invoked (`0` calls); host logged `Job quarantined`; driver settled with plain `nack` across `5` deliveries (`deliveryAttempt` `1..5`) until native DLQ forwarding (`maxDeliveryAttempts=5`, confirming no immediate quarantine); `redriveExternalQueue` moved `0` and retained the malformed message in the DLQ. |
| Handler failure & selective redrive (`handler-throws`, `12/12` checks, `46.9 s`) | **passed**: failing job ran `5` increasing attempts (`Job failed` logged with job ID + handler error, `0` acks) before native DLQ forwarding; `redriveExternalQueue` moved `1` job back to source; redriven job succeeded and `Acknowledge` RPC succeeded on the wire; DLQ ended empty. |
| Long-running job (`long-job`, `185 s` job > `60 s` subscription ack deadline / `10 s` SDK ack deadline, `10/10` checks, `351.0 s`) | **passed**: handler ran `1x`; SDK delivered `1x`; `Subscriber#modAck` extended lease `42` times (last extension at `leaseAgeMs=182169`, `42/42` wire `ModifyAckDeadline` RPCs ok); acked once at `185008 ms`; `0` in DLQ. |
| Over-lease (`over-lease`, `leaseExtensionMs=10000`, `jobMs=185000`, `3/3` driver checks at `concurrency=1` and `concurrency=2`) | **passed (driver guard) — confirmed real-GCP duplicate/DLQ behavior**: driver stopped extending at `10000 ms` and skipped late `ack()` (`0` acks). On real Pub/Sub (matching emulator behavior), once `maxExtensionTime` expired, Pub/Sub redelivered the in-flight message `5x` total and forwarded the **successfully completed** job to the DLQ. At `concurrency=1`: handler ran `1x`, `5` SDK deliveries, `5` nacks, `0` acks. At `concurrency=2`: handler ran **2x concurrently** for a single publish, `5` SDK deliveries, `4` nacks, `0` acks. |
| Graceful shutdown — short job (`shutdown --variant short`, `1.5 s` job, `8/8` checks, `160.4 s`) | **passed**: `closeQueueProviders` waited (`closeMs=1431 ms`, `WaitForProcessing`); job completed and acked before close resolved; `0` redeliveries during post-close observation. |
| Graceful shutdown — long job (`shutdown --variant long`, `8 s` job, `8/8` checks, `167.3 s`) | **passed**: `closeQueueProviders` returned within the SDK close budget (`closeMs=2030 ms < 3000 ms`) without waiting for completion; driver skipped late `ack()` (`0` worker acks); message was redelivered (`redelivered=1`) to the next consumer (at-least-once). |
| Denied-access identity (`denied`, real GCP IAM via zero-role SA impersonation, `15/15` checks, `5.6 s`) | **passed**: lazy host boot succeeded; `start worker` (`unavailable` in `1139 ms`), `publish` (`publish_uncertain` in `305 ms`), and `redrive` (`unavailable` in `887 ms`) all failed within host timeout with `QueueDriverError` and `0` secret/project/resource/token/project-number leaks in errors or raw stdout/stderr (with SDK debug logging off). |

## Multi-replica & 8-hour soak run (Stage 2) 2026-12-09 → 2026-12-10

Full Open Mercato `linux/amd64` production Docker image deployed on **Compute Engine Managed Instance Group (MIG, 2× competing `e2-standard-2` VMs) behind a Global External HTTPS ALB** (not GKE or Cloud Run; `AUTO_SPAWN_WORKERS=true`, `AUTO_SPAWN_SCHEDULER=false`, `DB_POOL_MAX=6`, `QUEUE_STRATEGY=npm:@open-mercato/enterprise-queue-gcp-pubsub`, `QUEUE_ROUTES` routing `example-todos-bulk-complete` with `leaseExtensionMs=600000` and `"baseline":"local"`), using the 1-line `testPermissions` array fix from [#12131](https://github.com/open-mercato/open-mercato/issues/12131) on the build runner and image flattened to 1 layer due to a 126-layer `overlay2` issue on Debian 12 `docker.io`. Note: `server:start` emits a cosmetic preflight warning printing `QUEUE_STRATEGY=local` when `QUEUE_STRATEGY=npm:...`, while the worker boots with `"strategy":"npm"` as configured. Generic identifiers only; no project IDs, project numbers, emails, private IPs, or credentials are recorded.

| Check | Result |
|---|---|
| End-to-end `example-todos-bulk-complete` (`verify-stage2.py`) | **passed**: `5/5` todo items completed in `7.84 s`; worker Docker logs confirmed `component="external-worker"`, `queueName="example-todos-bulk-complete"`, `packageName="@open-mercato/enterprise-queue-gcp-pubsub"`, `attemptNumber=1`, `disposition="ack"`, `msg="Job completed"`. |
| Rolling deployment (`200%` surge: `max-surge=2, max-unavailable=0`) | **passed**: `4` concurrent `HEALTHY` instances overlapped without Cloud SQL connection exhaustion (`pg_stat_activity` peak `10/100`) and `364/364` continuous `GET /login` probes returned `HTTP 200` (`0` 5xx). |
| 8-hour unattended soak + 60-minute quiet gap in hour 5 (`480.0 min`, `28,801.7 s`) | **passed** (`total_errors=0`): `78/78` queued bulk-complete jobs completed (`queue_jobs_fail=0`, duration `3.34 s` min / `4.41 s` avg / `8.28 s` max), `http_ok=1,526` (`http_err=0`), balanced `39` + `39` `disposition="ack"` completions across the two competing MIG replicas. Full 60-min zero-traffic pause (`240.3–300.0 min`) executed and recovered cleanly (`post_quiet_verified=true`). |

## Operational notes

- **Fix `#12131` verified on clean `main` (`8ff3bcf8`):** `subscription.iam.testPermissions(['pubsub.subscriptions.consume'], ...)` and stock `--experimental-vm-modules` live runner support landed in [#12165](https://github.com/open-mercato/open-mercato/pull/12165); unmodified `yarn workspace @open-mercato/enterprise-queue-gcp-pubsub test:live` now passes without patches or manual `NODE_OPTIONS`.
- **Real-GCP `over-lease` behavior:** Configure `leaseExtensionMs` comfortably above maximum expected job duration and ensure handlers remain idempotent; any job outliving `leaseExtensionMs` will be dropped from SDK leasing, redelivered concurrently (if `concurrency > 1`), and dead-lettered despite succeeding.
- Cleanup: Stage 1 and Stage 2 infrastructure torn down via `terraform destroy` immediately after telemetry collection; CLI checks confirmed `0` remaining topics, subscriptions, MIGs, VMs, Cloud SQL instances, or secrets.
