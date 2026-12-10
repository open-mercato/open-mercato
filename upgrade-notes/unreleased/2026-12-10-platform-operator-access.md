---
pr: 12212
spec: .ai/specs/2026-12-10-platform-operator-access-rollout.md
---

## Installation monitoring access and production key configuration (#12212)

- **Monitoring clients**. Tenant-admin sessions with `configs.system_status.view` or `configs.queues_status.view` now receive 403 from the corresponding status endpoint. Move these diagnostics to an existing installation superadmin using a live interactive session. Move unattended probes to deployment-owned health or infrastructure monitoring. Keep tenant administrators' existing authority scoped to their tenant.
- **Production startup**. When tenant encryption is enabled, configure a usable key source before rollout. Use `OM_KMS_DRIVER` with its provider configuration, an existing Vault configuration, or the supported `TENANT_DATA_ENCRYPTION_FALLBACK_KEY` or `TENANT_DATA_ENCRYPTION_KEY` setting. Preserve existing key material when moving deployments so previously encrypted values remain readable. Verify startup, reads of existing data, and new encrypted writes on a canary. Inventory data written during past plaintext operation and handle it through the deployment's encryption migration procedure.
- **Production sign-in and fallback**. Remove `OM_AUTOLOGIN_*` credentials from production and use ordinary sign-in. Isolated production-mode demos that still use autologin require `OM_AUTOLOGIN_ALLOW_PRODUCTION=true`. Deployments using `OM_ENCRYPTION_UNAVAILABLE_POLICY=plaintext` now default to refusal in production unless they also set `OM_ENCRYPTION_ALLOW_PRODUCTION_PLAINTEXT=true`. A selected KMS driver continues to refuse writes on outage regardless of the plaintext setting.
