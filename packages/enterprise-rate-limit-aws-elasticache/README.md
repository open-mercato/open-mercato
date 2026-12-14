# @open-mercato/enterprise-rate-limit-aws-elasticache

Commercial Open Mercato Enterprise rate-limit provider (`open-mercato/aws-elasticache`) for **Amazon ElastiCache** (Node-based Valkey, cluster mode disabled, IAM SigV4 authentication, strict TLS).

## Activation

Requires both Enterprise runtime flags and `OM_RATE_LIMIT_PROVIDER=open-mercato/aws-elasticache`:

```bash
OM_ENABLE_ENTERPRISE_MODULES=true
OM_ENABLE_ENTERPRISE_MODULES_RATE_LIMIT_PROVIDERS=true
OM_RATE_LIMIT_PROVIDER=open-mercato/aws-elasticache
OM_RATE_LIMIT_NAMESPACE=prod-eu
OM_RATE_LIMIT_DIGEST_KEY=<shared-hmac-secret>
```

Register via `@open-mercato/enterprise-rate-limit-aws-elasticache/registration` in `src/providers/rate-limit.ts` and run `yarn generate`. See [`RUNBOOK.md`](RUNBOOK.md) for IAM policy, `noeviction`, and live qualification guidance.
