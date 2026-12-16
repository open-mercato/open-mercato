# Qualification evidence — @open-mercato/enterprise-cache-provider-aws-elasticache

Preflight recorded 2026-11-24 · package 0.11.0 · branch `cez/84f89130` · runner: local macOS (Docker 29.9.2, Node 26.12.1). Generic profile ids and stable codes only.

## Live profiles

| Profile | Status | Reason |
|---|---|---|
| `aws-valkey-node-cmd-disabled-iam-tls` — Valkey · node-based · cluster mode disabled · IAM · TLS | **passed** (2026-12-04) | Live harness on an authorized non-production deployment: probe + v1 conformance kit, 15 passed, 0 failed, 0 skipped. See [Live run 2026-12-04](#live-run-2026-12-04). |

`aws-valkey-node-cmd-disabled-iam-tls` meets the RUNBOOK.md promotion rule (`passed`, zero failed or skipped). No other profile has live evidence.

## Live run 2026-12-04

Package 0.11.0 · commit `2c4b6b82` on `main` · runner `aws-eu-central-1-ec2-ssm` (EC2 in the deployment VPC, instance role through the SDK default chain, Node 24.23.0). Generic identifiers only; no endpoints, account ids or credentials are recorded.

Deployment: ElastiCache Valkey 8.2.0, `cache.t4g.micro`, one node, cluster mode disabled, in-transit and at-rest encryption, an IAM-enabled user with the RUNBOOK access string, runner role limited to `elasticache:Connect` on that replication group and user.

| Check | Result |
|---|---|
| `yarn workspace @open-mercato/enterprise-cache-provider-aws-elasticache test:live` | **passed**: 15 live tests (probe + v1 conformance) passed, 0 failed, 0 skipped; 40/40 including harness unit tests |
| Connection older than the 15-minute token lifetime | passed: one client kept for 22 minutes, a set + get every 30 s, 44/44 succeeded, including every operation after 900 s |
| Reconnect after forced disconnect (node reboot at minute 17) | passed: one redacted `connection error; the client is reconnecting` warning, next operation 24 s after the restart succeeded, 0 failed operations |
| Runner role without `elasticache:Connect` | denied as expected: provider `unavailable` (`failed to initialize`); warnings carried only the error class (`ReplyError`), no endpoint, user or token |
| Failover to a new primary | passed on a separate two-node Multi-AZ deployment (see below) |

Failover drill, same day, separate deployment: Valkey 8.2.0, two `cache.t4g.micro` nodes in two availability zones, automatic failover and Multi-AZ on, same user, access string and runner role.

| Check | Result |
|---|---|
| `test:live` on the two-node deployment | passed: 15 passed, 0 failed, 0 skipped |
| `TestFailover` with a client already connected (set + get every 2 s) | operations failed with `unavailable` for 44 s (8 failed of 345 in the run), starting 2 s after the API call; ElastiCache reported the failover complete after 21 s; the same client recovered 25 s later without a restart and kept working |
| New client created during the failover | initialization failed (`unavailable`, then `timeout` after 10 s) until the new primary was reachable, then succeeded at the same moment as the existing client |

Plan for roughly 45 s of cache errors during a primary failover: callers must tolerate a temporarily unavailable cache.

Evidence file `aws-valkey-node-cmd-disabled-iam-tls.json`: `status: passed`, `reason: null`, tests total 15 / passed 15 / failed 0 / skipped 0.

Client versions resolved on the runner: ioredis 6.0.0 · @smithy/signature-v4 5.6.12 · @aws-sdk/credential-provider-node 3.972.76.

Operational note: ElastiCache rejects `no-password-required` users for the Valkey engine, and a Valkey user group does not need a `default` user, so the group can hold only the IAM-enabled user.

## Multi-replica & 8-hour soak run 2026-12-07

Package 0.11.0 · clean `main` commit `2e0cc608` (includes the `@open-mercato/cache-redis-protocol` consumer-program type fix from #11710, zero local patches in `packages/*`) · full Open Mercato ARM64 production Docker image on Amazon ECS Fargate (2 replicas behind an HTTPS ALB, `AUTO_SPAWN_WORKERS=true`, `AUTO_SPAWN_SCHEDULER=false`, `ENABLE_CRUD_API_CACHE=true`, `DB_POOL_MAX=6`) with Aurora PostgreSQL 16.13 Serverless v2 and ElastiCache Valkey 8.2 (`cache.t4g.micro`, cluster mode disabled, IAM auth + TLS, `eu-central-1`). Traffic generated from an isolated VPC runner (`t4g.nano`, `Connection: close` per request). Generic identifiers only; no endpoints, account ids, IPs or credentials are recorded.

| Check | Result |
|---|---|
| Clean production ARM64 Docker build with provider registered | passed: compiled cleanly from `main` without patches |
| CRUD cache consistency with two replicas deployed (2 ECS tasks behind ALB, `Connection: close`) | passed: 5 rounds × 8 `GET`s after `PUT` — 5 `miss`, 35 `hit`, 0 stale reads (per-task request attribution was not captured, so cross-replica read/write routing was not proven per request) |
| Rolling deployment (`200%` max / `50%` min healthy) under live traffic | passed: 122/122 HTTP OK, 0× 5xx during task replacement |
| 8-hour soak (480 min, 70/30 read/write hot-set + 60-min idle window at hours 5→6) | passed: 821 reads + 247 writes (1,068 ops), 0 errors, 0 stale reads (`p50=97 ms`, `p95=247 ms`, `max=789 ms`) |
| CloudWatch ElastiCache throughput & stability over 8 h | 35,029 `GetTypeCmds`, 20,002 `SetTypeCmds`; `CurrConnections` flat at 8.53 → 8.29 avg (max 9); `BytesUsedForCache` flat at 7.58 MB → 7.58 MB |
| 8-hour auth & connection stability (IAM re-AUTH and ECS Task Role rotation inferred from elapsed time) | passed: 0 `WRONGPASS`, 0 `NOAUTH`, 0 `ExpiredToken`, 0 `reconnecting`, 0 application `level:50` errors over 480 min; 2/2 ECS tasks healthy with 0 restarts (RAM flat at 13.2% → 14.5%); re-AUTH cycles (default 10-min `reauthIntervalMs`) and ~6 h ECS Task Role rotation were inferred from elapsed time rather than directly logged |

Environment torn down immediately after collecting telemetry (`terraform destroy`, 56/56 resources removed).

## Preflight (not live evidence)

| Suite | Command | Result |
|---|---|---|
| Unit (Docker-free, default `yarn test`) | `yarn workspace @open-mercato/enterprise-cache-provider-aws-elasticache test` | 43 passed, 0 failed (23 container/live tests skipped by design) |
| Container preflight — valkey/valkey:8.1 standalone, TLS-only, ACL (default user off) | `yarn workspace @open-mercato/enterprise-cache-provider-aws-elasticache test:containers` | 22 passed, 0 failed (v1 conformance 16 incl. independent process + 6 managed identity/TLS/gate/packed) |
| Packed install (inside the container suite) | `yarn pack` of cache, cache-redis-protocol, enterprise-cache-provider-managed-kit and this package → `npm install` into a fresh temp app | passed: only these four @open-mercato packages installed; gate closed ⇒ `unavailable` without evaluating settings; injected identity connects over TLS; provider tarball has LICENSE/README/RUNBOOK and kit tarball LICENSE/README, neither has tests/test-support, no secret patterns, no `workspace:` ranges; registration file typechecks |

Container preflight simulates the cloud identity with a fake credential source whose ACL password rotates; it proves re-AUTH on rotation, reconnect with the rotated credential, denied-credential failure without leakage, CA + hostname verification, non-mutating healthcheck, idempotent close and zero connections while the Enterprise gate is closed. It does not exercise the cloud's own identity service.

## Pinned client versions

ioredis 6.0.0 · @smithy/signature-v4 5.6.12 (Apache-2.0) · @aws-sdk/credential-provider-node 3.972.76 (Apache-2.0) · zod (workspace) · @open-mercato/cache-redis-protocol 0.11.0 (workspace) · @open-mercato/enterprise-cache-provider-managed-kit 0.11.0 (workspace, private)
