# @open-mercato/enterprise-rate-limit-vercel-upstash

Commercial Open Mercato Enterprise rate-limit provider (`open-mercato/vercel-upstash`) for **Vercel Marketplace Upstash Redis** over connectionless HTTPS REST (`retry: false`, `enableAutoPipelining: false`, per-request `AbortSignal.timeout`, single-key Lua `EVALSHA` for reads & writes).

Requires `OM_ENABLE_ENTERPRISE_MODULES=true`, `OM_ENABLE_ENTERPRISE_MODULES_RATE_LIMIT_PROVIDERS=true`, `OM_RATE_LIMIT_PROVIDER=open-mercato/vercel-upstash`, and `OM_RATE_LIMIT_NAMESPACE=<namespace>`. See [`RUNBOOK.md`](RUNBOOK.md).
