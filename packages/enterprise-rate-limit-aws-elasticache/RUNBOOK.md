# Amazon ElastiCache Rate-Limit Provider Runbook

## First Release Profile & Qualification Status

| Profile | Engine | Mode | Auth | TLS | Live Qualification |
| --- | --- | --- | --- | --- | --- |
| `aws-valkey-standalone-iam` | Valkey | Node-based, cluster mode disabled | AWS IAM SigV4 (900 s TTL) | Required (`rejectUnauthorized: true`) | `blocked` (unit/preflight verified; live AWS ElastiCache sandbox qualification pending) |

## Provisioning Requirements

1. Provision a **dedicated** ElastiCache for Valkey replication group with `maxmemory-policy=noeviction` (never share an LRU cache cluster or rely on `SELECT != 0`).
2. Attach a least-privilege IAM policy allowing `elasticache:Connect` scoped solely to `arn:aws:elasticache:<region>:<account>:replicationgroup:<cacheName>` and `arn:aws:elasticache:<region>:<account>:user:<userId>`.
3. Grant the ElastiCache IAM user only the minimal Lua ACL command set on `~<namespace>:rl:*`:
   `+@scripting +evalsha +eval +hmget +hset +hincrby +del +pttl +pexpire +persist +ping ~<namespace>:rl:*`
4. Roll out `OM_RATE_LIMIT_PROVIDER`, `OM_RATE_LIMIT_NAMESPACE`, and `OM_RATE_LIMIT_DIGEST_KEY` across all web and worker replicas as one coordinated cohort.

## Rollback

Revert `OM_RATE_LIMIT_PROVIDER` across the deployment cohort and verify process readiness; expired rate-limit keys reclaim automatically via Valkey TTL.
