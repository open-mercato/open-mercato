# Runbook — Google Cloud Memorystore cache provider (Enterprise)

Protected live verification and operations for `@open-mercato/enterprise-cache-provider-google-memorystore`. A profile is **supported only after** this runbook's live job passes against an authorized non-production instance and its redacted evidence is published.

## 1. Prerequisites (environment owner)

- An approved **non-production** Memorystore for Valkey instance with cluster mode enabled, IAM authentication and in-transit encryption; record Valkey version, shard count, replicas and region in the release record (not in Git).
- The instance's server CA certificate, delivered through the approved runtime channel (file path for the job).
- A service account / GKE workload identity with the Memorystore data-plane connect permission on **that instance only** (`roles/memorystore.dbConnectionUser` or the documented equivalent).
- A runner with approved network reachability (PSC endpoint / VPC) to the discovery endpoint and all shard addresses.
- A dedicated namespace prefix (`OM_CACHE_LIVE_NAMESPACE_PREFIX`, 1–24 chars) and synthetic data only.
- Separate authorization for scaling (resharding), failover or permission-revocation drills.

Never paste tokens, key files or CA material into chat, Git, PRs, command arguments or artifacts.

## 2. Profile `gcp-valkey-cluster-enabled-iam-tls`

| Variable | Required | Meaning |
|---|---|---|
| `OM_CACHE_LIVE_PROFILE` | yes | `gcp-valkey-cluster-enabled-iam-tls` |
| `OM_CACHE_LIVE_GCP_DISCOVERY_HOST` | yes | Discovery endpoint address |
| `OM_CACHE_LIVE_GCP_SERVER_CA_FILE` | yes | Path to the server CA PEM |
| `OM_CACHE_LIVE_NAMESPACE_PREFIX` | yes | Isolated namespace prefix |
| `OM_CACHE_LIVE_GCP_DISCOVERY_PORT` | no | Default `6379` |
| `OM_CACHE_LIVE_GCP_TLS_SERVERNAME` | no | Name to verify on shard certificates |
| `OM_CACHE_LIVE_EVIDENCE_DIR` / `OM_CACHE_LIVE_RUNNER_REF` | no | Evidence location / job reference |

Identity: Application Default Credentials of the job (workload identity federation or attached service account).

## 3. Run (protected job only)

```bash
yarn workspace @open-mercato/enterprise-cache-provider-google-memorystore test:live
```

- No profile → skipped. Missing variables or an endpoint unreachable from the runner (DNS, refused/unreachable, timeout; checked at test collection) → every live test registered as **skipped**, never passed; `blocked` evidence with `missing:<names>` or `network:<kind>` (variable **names** only).
- Readiness probe failure → every live test **fails** (never green). Evidence `blocked` only for an unavailable environment (`credentials:unavailable`, `network:*`); `failed` for settings errors, auth rejections from a reachable endpoint (`auth:WRONGPASS`/`auth:NOAUTH`/`auth:NOPERM`), TLS verification errors and anything else.
- Ready → probe + full v1 conformance kit in an isolated namespace; per-test totals recorded; `passed` only when every test ran and passed.

Manual drills (approval required): connections older than one token lifetime keep working (re-AUTH), new shard connections after a scale-out authenticate, identity without the connect role is denied, failover, redaction of failing output. Confirm the server certificate is verified with the configured name on every shard.

## 4. Evidence and promotion

Evidence `<profile>.json`: package, version, profile id, status, stable reason code, date, runner reference, test totals only. Attach Valkey version and client versions (`ioredis`, `google-auth-library`). Promote only on `passed` with zero failed/skipped. Re-run after SDK, auth, routing or wire changes.

Current record: `gcp-valkey-cluster-enabled-iam-tls` — **passed**, 2026-12-10 (`15/15` live conformance tests on unmodified `main` `8ff3bcf8`, plus TLS/IP SAN, denied-identity, 75-min token-rotation soak, 3 → 4 shard scale-out, failover, and 8-hour MIG soak drills). See [EVIDENCE.md](EVIDENCE.md#re-verification-on-clean-main-2026-12-10).

## 5. Cleanup

Tests delete keys per namespace (all keys of a namespace live on one hash slot). After an aborted run, delete `om:{<prefix>-*}:*` on the owning shard(s) with an admin identity or confirm TTL expiry; record the result.

## 6. Rollout and rollback

1. Confirm ADC, permission and network reachability to the discovery endpoint **and every shard** from all web/worker/CLI hosts.
2. [Register the provider](README.md#register-and-select) in `src/providers/cache.ts` and run `yarn generate`. Deploy with both Enterprise flags, `CACHE_PROVIDER=open-mercato/google-memorystore` and a new `CACHE_PROVIDER_NAMESPACE`.
3. Watch readiness and redacted `[cache] provider open-mercato/google-memorystore:` warnings.
4. Rollback by restoring the previous `CACHE_PROVIDER`/namespace; then expire only the abandoned namespace.

## 7. Troubleshooting

| Symptom | Likely cause |
|---|---|
| `unavailable` — "not activated" | Enterprise flag missing in that process |
| `unavailable` — "could not obtain a credential from Google Application Default Credentials" | No ADC on the host |
| `unavailable` — "failed to initialize", with `ClusterAllFailedError` in the connection warning | Missing connect permission on the instance (check first); otherwise network path to the discovery endpoint, server CA or TLS name. The warning is the same for all of them |
| `timeout` / `CLUSTERDOWN` | Network path to a shard, TLS name mismatch, or resharding in progress |

Redacted warnings carry only the error name, never the server reply (`WRONGPASS`/`NOAUTH`). To confirm an authentication rejection, run the live profile (section 3) and read the evidence reason code.

## 8. Known risks

- **TLS hostname / IP SAN mismatch on shard connections.** Memorystore for Valkey advertises the discovery endpoint and every shard (from `CLUSTER SLOTS`) as private **IP addresses**, and the provider always verifies the server certificate name (there is no bypass). With no `tls.servername` the client sends no SNI and Node verifies the dialled IP against the certificate's **IP SANs**; with `tls.servername` set, that single name is verified on **every** shard connection. If the instance's server certificate does not list each shard IP as an IP SAN (or does not carry the configured DNS name), connections to the seed may succeed while new or failed-over shard connections fail with `ERR_TLS_CERT_ALTNAME_INVALID`, surfacing as `timeout` / `CLUSTERDOWN` or a `failed` live probe. Mitigation: before rollout, inspect the server certificate of the discovery endpoint and of at least one shard (`openssl s_client -connect <shard-ip>:6379 -CAfile <server-ca.pem>`), confirm which names it carries and set `tls.servername` accordingly; repeat the scale-out and failover drills (section 3) to confirm shards that join later verify too. Google may rotate the server CA or change certificate contents — re-run the live profile after CA rotation. The 2026-12-09/2026-12-10 live runs confirmed IP SAN verification on every initial, scaled-out, and failover shard (see [EVIDENCE.md](EVIDENCE.md#hosted-gcp-run-stage-1-2026-12-09)).
