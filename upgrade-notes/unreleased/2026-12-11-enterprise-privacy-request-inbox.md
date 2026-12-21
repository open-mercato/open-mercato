# Enterprise Privacy Request Inbox (`privacy` module + Data Exit origin linkage)

- **PR**: #12220
- **Spec**: `.ai/specs/enterprise/GDPR/2026-12-09-data-exit-privacy-request-inbox.md`
- **Severity**: additive (schema-first rollout recommended for Enterprise deployments)

## What changed

1. **Additive `data_exit_runs` origin linkage**: `Migration20261210120000_data_exit_origin` adds nullable `origin_key` and `origin_ref` columns plus a partial unique index `data_exit_runs_tenant_origin_key_unique` on `data_exit_runs`. `serializeRun` projects `originKey` and `originRef` additively.
2. **New Enterprise `privacy` module**: `packages/enterprise/src/modules/privacy/` adds `privacy_requests`, `privacy_request_actions`, and `privacy_request_events` (`Migration20261210121000_privacy`), staff inbox/detail routes (`/backend/config/privacy/requests`), customer portal self-intake (`/api/privacy/portal/requests` and `/{orgSlug}/portal/privacy-requests`), `mercato privacy requests` HTTP CLI, and the approval-gated `privacy.record_request` MCP tool.
3. **Optional module toggle**: `privacy` activates when `OM_ENABLE_ENTERPRISE_MODULES=true` and `OM_ENABLE_ENTERPRISE_MODULES_PRIVACY` is not `false`. Disabling `privacy` independently of `data_exit` removes all inbox routes, nav entries, CLI commands, and MCP tools while preserving standalone Data Exit and OSS customer portal operation.

## Upgrade steps (Enterprise deployments)

1. Deploy database migrations (`yarn db:migrate`) **before** enabling `privacy` in production traffic so `data_exit_runs.origin_key`/`origin_ref` and the `privacy_*` tables exist first.
2. Regenerate registries (`yarn generate`) if your deployment enables Enterprise modules (`OM_ENABLE_ENTERPRISE_MODULES=true`).
3. **Additive portal role grants for existing tenants**: New tenants automatically receive `portal.privacy_requests.submit` on built-in customer portal roles (`portal_admin`, `buyer`, `viewer`). For existing tenants, run:
   ```bash
   yarn om customer_accounts sync-customer-role-acls
   ```
   and verify custom portal roles if you want non-default roles to submit portal removal requests.
4. **Staff role grants**: Only `superadmin` receives `privacy.*` by default. Grant `privacy.requests.view`, `privacy.requests.intake`, `privacy.requests.review`, `privacy.requests.evidence.view`, and `privacy.requests.execute` to scoped staff roles explicitly.
5. **Trusted proxy IP capture**: Transport IP capture uses `RATE_LIMIT_TRUST_PROXY_DEPTH` (default `0`). Set `RATE_LIMIT_TRUST_PROXY_DEPTH` to match your trusted reverse-proxy hop count if you want `source_ip` recorded in restricted intake evidence.
