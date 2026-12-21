# @open-mercato/enterprise-rate-limit-cloudflare-durable-objects

Commercial Open Mercato Enterprise rate-limit provider (`open-mercato/cloudflare-durable-objects`) for **Cloudflare Durable Objects**, shipping both the zero-retry HTTPS Node.js client adapter (zero `ioredis`) and the pre-bundled companion Worker (`dist/worker/index.js`, `worker/wrangler.jsonc`, `MercatoRateLimitBucketDO`).

Requires `OM_ENABLE_ENTERPRISE_MODULES=true`, `OM_ENABLE_ENTERPRISE_MODULES_RATE_LIMIT_PROVIDERS=true`, `OM_RATE_LIMIT_PROVIDER=open-mercato/cloudflare-durable-objects`, and `OM_RATE_LIMIT_NAMESPACE=<namespace>`. See [`RUNBOOK.md`](RUNBOOK.md).
