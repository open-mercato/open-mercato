# @open-mercato/enterprise-rate-limit-azure-managed-redis

Commercial Open Mercato Enterprise rate-limit provider (`open-mercato/azure-managed-redis`) for **Azure Managed Redis** (Non-clustered policy, Microsoft Entra ID authentication, strict TLS on port `10000`).

Requires `OM_ENABLE_ENTERPRISE_MODULES=true`, `OM_ENABLE_ENTERPRISE_MODULES_RATE_LIMIT_PROVIDERS=true`, `OM_RATE_LIMIT_PROVIDER=open-mercato/azure-managed-redis`, and `OM_RATE_LIMIT_NAMESPACE=<namespace>`. See [`RUNBOOK.md`](RUNBOOK.md).
