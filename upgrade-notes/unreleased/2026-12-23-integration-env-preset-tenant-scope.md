---
pr: 14068
---

## Integration environment presets scoped away from self-service tenants (#13871, #14068)

No database migration.

- **Security fix:** Deployment-level integration environment presets (`OM_INTEGRATION_*`, `OM_CHANNEL_*`, `OM_ELEVENLABS_*`, and system email presets) no longer run inside `onTenantCreated` or `seedDefaults` for every new tenant. Previously, enabling `SELF_SERVICE_ONBOARDING_ENABLED=true` while any provider env preset was configured copied the operator's credentials into every self-service tenant and enabled the integration there.
- **New setup hook and allowlist:**
  - `ModuleSetupConfig` adds an optional `applyIntegrationPresets` hook, gated centrally by `runModuleIntegrationPresets` / `shouldApplyIntegrationEnvPresets` (`@open-mercato/shared/modules/setup`).
  - `TenantSetupContext` / `InitSetupContext` adds an optional `creationSource` (`'initialize' | 'self-service' | 'seed-defaults'`), passed to `seedDefaults` and `seedExamples` so modules can distinguish self-service tenants from operator-initialized tenants.
  - Presets now apply automatically **only** to the initial tenant created by `yarn initialize` (`mercato init`), or to tenant UUIDs explicitly listed in the comma-separated `OM_INTEGRATION_PRESET_TENANTS` environment variable (wildcard `*` is ignored) during `yarn mercato seed:defaults`. Self-service onboarding tenants (`creationSource: 'self-service'`) never receive env presets.
  - `OM_INTEGRATION_AKENEO_ENABLED` (default `true`) is now read by `sync_akeneo`'s env preset instead of always enabling the integration.
- **Required action for custom integration providers:**
  - If your custom module reads deployment credentials from `process.env` inside `setup.ts`, move that preset call from `onTenantCreated` / `seedDefaults` into `applyIntegrationPresets` so the central runner enforces tenant eligibility.
- **Required audit and remediation for operators who ran `SELF_SERVICE_ONBOARDING_ENABLED=true` with integration env presets:**
  1. **List self-service tenants holding preset credentials and side-effect rows** (compare `ic.created_at` with `r.completed_at` and check `preset_log_count` so you do not remove credentials that a tenant's own admin entered later; note that `channel_smtp`, `channel_ses`, and `channel_resend` do not write `integration_logs` entries during preset application, so `preset_log_count = 0` is expected for those three — verify `credential_created_at` against `onboarding_completed_at` and inspect `communication_channels` too):

     ```sql
     SELECT
       r.tenant_id,
       ic.organization_id,
       ic.id AS credential_id,
       ic.integration_id,
       ic.created_at AS credential_created_at,
       ic.updated_at AS credential_updated_at,
       r.completed_at AS onboarding_completed_at,
       COALESCE(s.is_enabled, false) AS is_enabled,
       (
         SELECT count(*)
         FROM integration_logs il
         WHERE il.tenant_id = ic.tenant_id
           AND il.organization_id = ic.organization_id
           AND il.integration_id = ic.integration_id
           AND il.message ILIKE '%preconfigured from environment variables%'
       ) AS preset_log_count
     FROM onboarding_requests r
     JOIN integration_credentials ic
       ON ic.tenant_id = r.tenant_id
      AND ic.user_id IS NULL
      AND ic.credential_key IS NULL
      AND ic.deleted_at IS NULL
     LEFT JOIN integration_states s
       ON s.tenant_id = ic.tenant_id
      AND s.organization_id = ic.organization_id
      AND s.integration_id = ic.integration_id
      AND s.deleted_at IS NULL
     WHERE r.tenant_id IS NOT NULL
       AND ic.integration_id IN (
         'sync_shopify', 'sync_akeneo', 'tillio', 'tillio_environment', 'tillio_operators',
         'carrier_inpost', 'gateway_stripe', 'gateway_autopay', 'gateway_tpay',
         'storage_s3', 'channel_smtp', 'channel_ses', 'channel_resend',
         'channel_discord', 'gus_regon', 'elevenlabs'
       )
     ORDER BY r.completed_at DESC, ic.integration_id;
     ```

     Also inspect tenant-scoped `communication_channels` (`user_id IS NULL AND deleted_at IS NULL AND provider_key IN ('smtp', 'ses', 'resend')`), `sync_mappings` (`integration_id = 'sync_akeneo'`), `scheduled_jobs` (`source_type = 'module' AND source_module = 'gateway_tpay' AND deleted_at IS NULL`), and — if the enterprise `elevenlabs` module is installed — `elevenlabs_webhook_route_keys` for any self-service `tenant_id` returned above.

  2. **Disconnect and erase confirmed preset rows** (replace the `<affected_tenant_id>` list with only the confirmed self-service tenant IDs from step 1 — never include tenants whose admins entered their own credentials; omit the `elevenlabs_webhook_route_keys` statement if the enterprise `elevenlabs` module is not installed):

     ```sql
     BEGIN;

     UPDATE integration_credentials
     SET credentials = '{}'::jsonb,
         deleted_at = NOW(),
         updated_at = NOW()
     WHERE tenant_id IN ('<affected_tenant_id>')
       AND user_id IS NULL
       AND credential_key IS NULL
       AND deleted_at IS NULL
       AND integration_id IN (
         'sync_shopify', 'sync_akeneo', 'tillio', 'tillio_environment', 'tillio_operators',
         'carrier_inpost', 'gateway_stripe', 'gateway_autopay', 'gateway_tpay',
         'storage_s3', 'channel_smtp', 'channel_ses', 'channel_resend',
         'channel_discord', 'gus_regon', 'elevenlabs'
       );

     UPDATE integration_states
     SET is_enabled = false,
         updated_at = NOW()
     WHERE tenant_id IN ('<affected_tenant_id>')
       AND deleted_at IS NULL
       AND integration_id IN (
         'sync_shopify', 'sync_akeneo', 'tillio', 'tillio_environment', 'tillio_operators',
         'carrier_inpost', 'gateway_stripe', 'gateway_autopay', 'gateway_tpay',
         'storage_s3', 'channel_smtp', 'channel_ses', 'channel_resend',
         'channel_discord', 'gus_regon', 'elevenlabs'
       );

     -- Soft-delete (and bump lifecycle_generation) so system email resolution falls back cleanly
     -- instead of matching a disconnected row and raising SYSTEM_EMAIL_CHANNEL_UNAVAILABLE.
     UPDATE communication_channels
     SET is_active = false,
         status = 'disconnected',
         deleted_at = NOW(),
         lifecycle_generation = lifecycle_generation + 1,
         updated_at = NOW()
     WHERE tenant_id IN ('<affected_tenant_id>')
       AND user_id IS NULL
       AND deleted_at IS NULL
       AND provider_key IN ('smtp', 'ses', 'resend');

     DELETE FROM sync_mappings
     WHERE tenant_id IN ('<affected_tenant_id>')
       AND integration_id = 'sync_akeneo';

     UPDATE scheduled_jobs
     SET is_enabled = false,
         deleted_at = NOW(),
         updated_at = NOW()
     WHERE tenant_id IN ('<affected_tenant_id>')
       AND source_type = 'module'
       AND source_module = 'gateway_tpay'
       AND deleted_at IS NULL;

     -- Run only if the enterprise `elevenlabs` module is installed (prevents stale route_key ownership):
     DELETE FROM elevenlabs_webhook_route_keys
     WHERE tenant_id IN ('<affected_tenant_id>');

     COMMIT;
     ```

  3. **Rotate exposed credentials and check sync activity:** Check `sync_runs` for any unexpected imports triggered from affected self-service tenants (for example `sync_shopify` or `sync_akeneo`), and rotate any operator provider API keys, secrets, or tokens that were exposed in deployment environment variables while self-service onboarding was enabled.
