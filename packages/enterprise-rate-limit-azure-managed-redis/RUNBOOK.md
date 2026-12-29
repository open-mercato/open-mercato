# Azure Managed Redis Rate-Limit Provider Runbook

## First Release Profile & Qualification Status

| Profile | Clustering Policy | Auth | Port & TLS | Live Qualification |
| --- | --- | --- | --- | --- |
| `azure-non-clustered-entra` | Non-clustered | Microsoft Entra ID (`https://redis.azure.com/.default`) | `10000`, TLS `rejectUnauthorized: true` | `blocked` (unit/preflight verified; live Azure Managed Redis sandbox qualification pending) |

## Provisioning Requirements

1. Provision a **dedicated** Azure Managed Redis database (Non-clustered policy, `noeviction` memory policy, Microsoft Entra ID authentication enabled).
2. Assign the workload's Managed Identity / Workload Identity a Redis Access Policy restricted to `~<namespace>:rl:*` with the minimal Lua command set (or Data Contributor on the dedicated rate-limit DB).
3. If your Entra token omits the `oid` claim, set `auth.objectId` to the principal's Object ID GUID.
4. Roll out `OM_RATE_LIMIT_PROVIDER`, `OM_RATE_LIMIT_NAMESPACE`, and `OM_RATE_LIMIT_DIGEST_KEY` across all web and worker replicas as one coordinated cohort.
