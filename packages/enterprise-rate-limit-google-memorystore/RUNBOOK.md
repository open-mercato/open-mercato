# Google Cloud Memorystore Rate-Limit Provider Runbook

## First Release Profile & Qualification Status

| Profile | Product | Topology | Auth | TLS | Live Qualification |
| --- | --- | --- | --- | --- | --- |
| `gcp-valkey-cluster-iam` | Memorystore for Valkey | Cluster mode enabled | Google IAM / Workload Identity (ADC) | Required instance CA (`tls.ca`) | `blocked` (unit/preflight verified; live GCP Memorystore sandbox & shard TLS SAN qualification pending) |

## Provisioning Requirements

1. Provision a **dedicated** Memorystore for Valkey cluster with `maxmemory-policy=noeviction` and IAM authentication enabled.
2. Grant the runtime service account `roles/memorystore.dbConnectionUser` scoped to the target instance.
3. Supply the instance's private server CA PEM in `tls.ca` (strict `rejectUnauthorized: true` is always enforced; `scaleReads: 'master'` prevents replica reads).
4. Roll out `OM_RATE_LIMIT_PROVIDER`, `OM_RATE_LIMIT_NAMESPACE`, and `OM_RATE_LIMIT_DIGEST_KEY` across all replicas as one cohort.
