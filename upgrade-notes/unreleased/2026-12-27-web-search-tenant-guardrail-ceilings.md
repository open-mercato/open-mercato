---
pr: 14469
spec: .ai/specs/enterprise/2026-07-11-agent-web-search-tool.md
---

## Bound tenant web-search guardrails (#14469)

No database migration.

Tenant web-search settings now reject guardrails above 200 searches per run, 400 fetches per run, 1,200 calls per tenant per minute, or 4 MiB per fetched page. Previously stored higher tenant values are bounded when read.

An operator may explicitly raise a ceiling through the corresponding `OM_WEB_SEARCH_RATE_PER_RUN`, `OM_WEB_FETCH_RATE_PER_RUN`, `OM_WEB_SEARCH_RATE_PER_TENANT_PER_MINUTE`, or `OM_WEB_FETCH_MAX_BYTES` setting. The settings API accepts that operator value so unrelated settings remain saveable, and rejects tenant values above the effective ceiling. Deployments without an operator override need no action; review intentionally larger tenant limits before upgrading.
