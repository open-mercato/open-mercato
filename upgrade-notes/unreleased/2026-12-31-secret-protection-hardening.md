---
title: Secret Protection and Encryption Hardening
area: security
---

## Summary

This release tightens secret handling, tenant encryption boundaries, webhook and workflow credential management, log redaction, deployment defaults, and Enterprise plain-mode exports.

## Breaking Changes & Operator Actions

1. **Git ignore check in `mercato deploy railway`:** `.env.*` (except `.env.example`) is now ignored by default and `mercato deploy railway` refuses tracked or unignored env files. Add `.env.*` + `!.env.example` to `.gitignore` in existing apps and verify git history contains no committed `.env.production` or `.env.recovery` files.
2. **Backfill encryption rules, legacy plaintext rows & nested ciphertext repair:** Run database migrations (includes `Migration20261231120000_backfill_declared_encryption_maps`), then run the `entities.encrypt-legacy-secrets-and-reindex` upgrade action (or `yarn mercato entities seed-encryption`, `yarn mercato entities rotate-encryption-key`, and a full search reindex) per tenant while tenant encryption and KMS are active. The upgrade action merges missing module-declared fields non-destructively (preserving custom fields), rewrites legacy plaintext rows in compare-and-swap batches, unwraps and re-seals any legacy double-encrypted (nested ciphertext) values before request-time nested decryption removal takes effect, and scrubs/re-tokenizes search indexes. Rotate any payment provider keys that were previously entered in Sales payment method metadata.
3. **Module-declared encryption maps are now locked:** `POST /api/entities/encryption` rejects disabling encryption (`isActive: false`) or removing module-declared fields with HTTP `400`.
4. **Webhook custom headers are write-only:** `GET /api/webhooks/[id]` masks `customHeaders` values for all callers (including `webhooks.secrets`), and changing a webhook `url` requires re-entering stored custom headers.
5. **Workflows & Business Rules `CALL_WEBHOOK` headers & `workflows.instances.view` defaults:** Hand-typed `Authorization` and other secret-bearing headers are rejected on new/updated definitions; store credentials in Integrations and reference them as `{{secret.<integrationId>.<field>}}` (existing stored definitions using `{{env.*}}` / `{{context.*}}` templates should be migrated to `{{secret.*}}`). Removing `workflows.instances.view` from default `employee` setup features applies to newly seeded tenants only and does not silently revoke grants from existing customized roles — audit and revoke `workflows.instances.view` from existing non-privileged roles manually where appropriate.
6. **Workflow `CALL_API` under initiator permissions:** Workflows without explicit `grantedFeatures` cannot call sensitive secret/credential/key/encryption/auth endpoints. Declare explicit `grantedFeatures` on definitions that legitimately need them.
7. **MCP API keys expire by default and require password confirmation:** `POST /api/ai_assistant/mcp-key` now defaults to a 90-day expiry (max 365 days via `ttlDays` or `expiresAt`) and requires `password` confirmation for password-authenticated accounts (or a valid `x-sudo-token` for passwordless accounts when Enterprise security is active). Use `yarn mercato api_keys list`, `revoke`, and `revoke-all` for key management and incident response.
8. **Queue payload encryption defaults to `write` when keyed:** Setting `QUEUE_PAYLOAD_ENCRYPTION_KEY` without `QUEUE_PAYLOAD_ENCRYPTION_MODE` now encrypts new payloads immediately. Explicitly set `QUEUE_PAYLOAD_ENCRYPTION_MODE=read-only` first if performing a zero-downtime rolling rollout across older workers.
9. **Enterprise Data Exit plain exports (`mode: 'plain'`):** Plain exports now require `archivePassword` and apply module `gdprReturn` allowlist projections.
10. **Production startup validation:** Published repo dev/CI `JWT_SECRET`/`AUTH_SECRET` values and weak `TENANT_DATA_ENCRYPTION_FALLBACK_KEY` values now fail closed in `NODE_ENV=production`.
11. **Dev server bind host:** `mercato server dev` now defaults to `--hostname 127.0.0.1`. Set `OM_DEV_HOSTNAME=0.0.0.0` (or `OM_SERVER_HOSTNAME=0.0.0.0`) inside containers/devcontainers when LAN or port-forwarded access is required.
12. **Tillio & Storage-S3 destination checks:** `detachOperator` refuses to send a stored operator token to a drifted Tillio environment (use `force: true` to detach locally), and S3 partitions using tenant integration credentials cannot override the S3 `endpoint` or conflicting `region`.
