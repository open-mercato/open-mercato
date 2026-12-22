# Qualification evidence — @open-mercato/enterprise-cache-provider-google-memorystore

## Live profiles

| Profile | Status | Reason |
|---|---|---|
| `gcp-valkey-cluster-enabled-iam-tls` — Memorystore for Valkey · cluster mode enabled · IAM · TLS with server CA | **passed** (2026-12-10) | Live harness on an authorized non-production deployment on unmodified `main` (`8ff3bcf8`, after [#12132](https://github.com/open-mercato/open-mercato/issues/12132) / [#12150](https://github.com/open-mercato/open-mercato/pull/12150), zero `NODE_OPTIONS` overrides): `42/42` passed (`15/15` live conformance tests + `27` harness unit tests), `0` failed, `0` skipped. See [Re-verification on clean main (2026-12-10)](#re-verification-on-clean-main-2026-12-10) and [Hosted GCP run (Stage 1) 2026-12-09](#hosted-gcp-run-stage-1-2026-12-09). |

`gcp-valkey-cluster-enabled-iam-tls` meets the RUNBOOK.md promotion rule (`passed`, zero failed or skipped) on unmodified `main` (`8ff3bcf8`) using the stock `test:live` script and is promoted to supported in [Supported matrix](README.md#supported-matrix).

## Re-verification on clean main (2026-12-10)

Package `0.11.0` · unmodified commit `8ff3bcf8` on `main` (includes [#12132](https://github.com/open-mercato/open-mercato/issues/12132) / [#12150](https://github.com/open-mercato/open-mercato/pull/12150)) · Google Cloud Memorystore for Valkey (`europe-west3`) · runner: fresh GCP VPC Compute Engine VM (`Node v24.24.0`), ADC via attached least-privilege service account, zero local patches and `NODE_OPTIONS` unset. Generic identifiers only; no project IDs, project numbers, emails, private IPs, or credentials are recorded.

- **`yarn workspace @open-mercato/enterprise-cache-provider-google-memorystore test:live`**: **passed** (`2` suites, `42` passed, `0` failed, `0` skipped in `42.056 s`):
  - `src/__tests__/live-harness.unit.test.ts`: **passed**
  - `src/__tests__/provider.live.test.ts`: **passed** (`39.525 s`, `[cache-live] profile gcp-valkey-cluster-enabled-iam-tls: passed`)
- Infrastructure torn down immediately after (`terraform destroy`, CLI verified `0` remaining Memorystore/Compute/VPC resources).

## Hosted GCP run (Stage 1) 2026-12-09

Package `0.11.0` · commit `cd638dcb` on `main` (prior to the [#12036](https://github.com/open-mercato/open-mercato/pull/12036) `enterprise-` package rename) · Google Cloud Memorystore for Valkey (`7.2.14`, `europe-west3`) · runner: GCP VPC Compute Engine VM (`Node v24.24.0`), ADC via attached least-privilege service account (and separate zero-role denied identity via metadata-server impersonation; zero static SA keys). Generic identifiers only; no project IDs, project numbers, emails, private IPs, or credentials are recorded.

Deployment parameters: `mode = CLUSTER`, `node_type = SHARED_CORE_NANO`, `shard_count = 3` (scaled to `4` during the scale-out drill; `replica_count = 0` for base/soak/scale-out, `replica_count = 1` for the failover drill), `authorization_mode = IAM_AUTH` (`roles/memorystore.dbConnectionUser` scoped via IAM condition on `resource.name`), `transit_encryption_mode = SERVER_AUTHENTICATION`, `server_ca_mode = GOOGLE_MANAGED_PER_INSTANCE_CA`.

| Check | Result |
|---|---|
| `yarn workspace @open-mercato/enterprise-cache-provider-google-memorystore test:live` (stock Jest CJS, unmodified) | **failed** (`5.87 s`): all `15/15` live tests failed in the readiness probe (`blocked (credentials:unavailable)`), while `25/25` unit tests in `live-harness.unit.test.ts` passed (`15 failed, 25 passed, 40 total`). `src/provider.ts` uses `await import('google-auth-library')` without `--experimental-vm-modules`, throwing a Jest VM dynamic-import `TypeError` misclassified as `credentials:unavailable` ([#12132](https://github.com/open-mercato/open-mercato/issues/12132)). |
| `NODE_OPTIONS='--experimental-vm-modules' yarn workspace @open-mercato/enterprise-cache-provider-google-memorystore test:live` (`gcp-valkey-cluster-enabled-iam-tls`) | **passed** (`32.708 s`): `15/15` live conformance tests passed, `0` failed, `0` skipped (`40/40` including `live-harness.unit.test.ts`). |
| TLS server certificate & IP SAN verification | **passed**: discovery endpoint (`port 6379`) and all `3` initial primaries present IP SANs (`Verification: OK; Verify return code: 0 (ok)` under Google CAS-Managed CA). Post-scale-out (`4` shard certs) and failover (`6` primary + replica certs) checks also confirmed IP SANs on all advertised nodes. |
| Denied credentials (`cache-denied-credentials`) | **passed** (`8/8` checks, `3.80 s`): missing ADC failed `healthcheck`, `set`, and `get` within timeout budget (`5 ms`, `0 ms`, `0 ms`) with `CacheProviderError('unavailable')`; `0` AUTHs accepted or attempted; `0` secret/resource leaks. |
| Denied IAM auth (`cache-denied-auth`) | **8/9 checks** (`17.92 s`): `WRONGPASS` observed on the wire (`2` rejected AUTHs, `0` accepted); `healthcheck`, `set`, and `get` failed within budget (`1099 ms`, `0 ms`, `1 ms`) with `CacheProviderError('unavailable')`; `0` leaks. Single mismatch was an outdated QA script expectation looking for raw `WRONGPASS`/`NOAUTH`/`NOPERM` strings in redacted provider warnings, whereas `origin/main` (`RUNBOOK.md` §7 via PR #11984 / #11982) intentionally redacts warnings to `{ error: { name: 'ClusterAllFailedError' } }`. |
| 75-minute soak & ADC token rotation | **passed** (`10/10` checks, `75 min` / `4,500.9 s`): `1` cluster client kept for the full run; `899/899` set/get operations succeeded (`0` failed, `0` mismatched); `22/22` AUTHs accepted (`18` re-AUTHs); `1` full ADC token rotation (`2,234 s` → `3,599 s` lifetime); `0` expired tokens presented or held; `0` provider warnings; `0` leaks. Confirmed wire compatibility: `HELLO 3 AUTH default <token>` accepted on shards, `AUTH <token>` accepted on discovery, and `resource.name` IAM condition honoured. |
| Scale-out `3 → 4` shards on `SHARED_CORE_NANO` | **passed** (`5/5` checks, `12 min` / `721.1 s`): `16,578/16,578` operations succeeded (`0` failed); `0` error windows (`maxErrorWindowMs: 0`); `5` topology changes; `70/70` AUTHs accepted (including the new shard); `12/12` fresh clients succeeded (`10` after the last topology change); `0` leaks; all `4` shard certificates carried IP SANs. |
| Failover via `--simulate-maintenance-event` (`replica_count = 1`) | **passed** (`5/5` checks, `15 min` / `901.4 s`): `20,808/20,808` operations succeeded (`0` failed); `0` error windows (`maxErrorWindowMs: 0`); `8` topology changes; `105/105` AUTHs accepted (including promoted/reconnected nodes); `15/15` fresh clients succeeded (`10` after the last topology change); `0` leaks; all `6` primary + replica certificates carried IP SANs. |

## Multi-replica & 8-hour soak run (Stage 2) 2026-12-09 → 2026-12-10

Full Open Mercato `linux/amd64` production Docker image deployed on **Compute Engine Managed Instance Group (MIG, 2× `e2-standard-2` VMs) behind a Global External HTTPS ALB** (not GKE or Cloud Run; `AUTO_SPAWN_WORKERS=true`, `AUTO_SPAWN_SCHEDULER=false`, `ENABLE_CRUD_API_CACHE=true`, `DB_POOL_MAX=6`, `RATE_LIMIT_TRUST_PROXY_DEPTH=2`, Cloud SQL PostgreSQL 17 `max_connections=100`, Memorystore for Valkey `clusterMode='enabled'`, `auth.kind='iam'`, TLS server CA). Running alongside `@open-mercato/enterprise-queue-gcp-pubsub` with the 1-line `testPermissions` runner patch tracked in [#12131](https://github.com/open-mercato/open-mercato/issues/12131) and image flattened to 1 layer due to a 126-layer `overlay2` issue on Debian 12 `docker.io`. Generic identifiers only; no project IDs, project numbers, emails, private IPs, or credentials are recorded.

| Check | Result |
|---|---|
| One-off `init-or-migrate.sh` (`yarn mercato init`) + HTTPS ALB readiness | **passed**: `INIT_RC=0` (`332` entities reindexed) prior to scaling MIG `0 → 2`; Google-managed TLS cert `ACTIVE`; HTTPS landing check `307` in `395.91 ms` (ALB health check pointed at `/login` `HTTP 200`). |
| Cross-replica CRUD cache attribution (direct VPC requests per replica) | **passed** (`5/5` steps): warm on replica-1 (`miss`) → read on replica-2 (`hit`, matching value) → `PUT` on replica-1 / read on replica-2 (`miss`, updated value) → `PUT` on replica-2 / read on replica-1 (`miss`, updated value) → `DELETE` on replica-1 / read on replica-2 (`miss`, `deleted=true`). |
| Proxy trust depth behind GCP Global External ALB (`RATE_LIMIT_TRUST_PROXY_DEPTH=2`) | **passed**: 9 spoofed leading `X-Forwarded-For` attempts against `/api/auth/login` from one NAT IP hit `429` (`[401×8, 429]`, `retry_after: 60`), while immediate requests from a second distinct client IP returned `401, 401`. |
| Rolling deployment (`200%` surge: `max-surge=2, max-unavailable=0`) | **passed**: `4` concurrent `HEALTHY` replicas overlapped cleanly (`~12.3 min`); `364/364` continuous `GET /login` probes over ALB returned `HTTP 200` (`0` errors / 5xx; latency `277 ms` min / `953 ms` p95 / `4,179 ms` max); Cloud SQL `pg_stat_activity` peaked at `10/100` connections. |
| 8-hour unattended soak + 60-minute quiet gap in hour 5 (`480.0 min`, `28,801.7 s`) | **passed** (`total_errors=0`): `http_ok=1,526` (`http_err=0`), `cache_cross_ok=763` (`cache_cross_fail=0`), `replica_probes_ok=1,526` (`err=0`), `reauth=0`. Full 60-min zero-traffic pause (`240.3–300.0 min`) executed and recovered cleanly (`post_quiet_verified=true`). |

Environment torn down immediately after collecting evidence (`terraform destroy` across Stage 2 and Stage 1; CLI verified `0` remaining Memorystore/Compute/SQL/Pub/Sub/NAT/Secret/VPC resources).

## Preflight (not live evidence)

Recorded 2026-11-24 · package `0.11.0` · branch `cez/84f89130` · runner: local macOS (Docker 29.9.2, Node 26.12.1):

| Suite | Command | Result |
|---|---|---|
| Unit (Docker-free, default `yarn test`) | `yarn workspace @open-mercato/enterprise-cache-provider-google-memorystore test` | 39 passed, 0 failed (24 container/live tests skipped by design) |
| Container preflight — 3-primary valkey/valkey:8.1 cluster, TLS on client and bus ports, ACL (default user off), single discovery seed | `yarn workspace @open-mercato/enterprise-cache-provider-google-memorystore test:containers` | 23 passed, 0 failed (v1 conformance 16 incl. independent process + 6 managed identity/TLS/gate/packed + shard coverage) |
| Packed install (inside the container suite) | `yarn pack` of cache, cache-redis-protocol, enterprise-cache-provider-managed-kit and this package → `npm install` into a fresh temp app | passed: only these four @open-mercato packages installed; gate closed ⇒ `unavailable` without evaluating settings; injected identity connects over TLS; provider tarball has LICENSE/README/RUNBOOK and kit tarball LICENSE/README, neither has tests/test-support, no secret patterns, no `workspace:` ranges; registration file typechecks |

Container preflight simulates the cloud identity with a fake credential source whose ACL password rotates; it proves re-AUTH on rotation, reconnect with the rotated credential, denied-credential failure without leakage, CA + hostname verification, non-mutating healthcheck, idempotent close and zero connections while the Enterprise gate is closed. It does not exercise the cloud's own identity service.

## Pinned client versions

Valkey `7.2.14` · `ioredis 6.0.0` · `google-auth-library 10.9.1` (Apache-2.0) · `zod` (workspace) · `@open-mercato/cache-redis-protocol 0.11.0` (workspace) · `@open-mercato/enterprise-cache-provider-managed-kit 0.11.0` (workspace, private)
