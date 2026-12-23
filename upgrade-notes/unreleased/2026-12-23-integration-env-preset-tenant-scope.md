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
  1. **List self-service tenants holding preset credentials and side-effect rows:**
     - Compare **both** `credential_created_at` and `credential_updated_at` against `onboarding_completed_at`. `credentialsService.save()` updates an existing row in place without changing `created_at` or removing older `integration_logs`, so a row whose `credential_updated_at` is significantly later than `onboarding_completed_at` may now hold credentials entered by the tenant's own admin — **exclude** any such `(tenant_id, integration_id)` pair from Step 2.
     - Note that `channel_smtp`, `channel_ses`, and `channel_resend` do not write `integration_logs` during preset application, and `tillio_environment` / `tillio_operators` log under `integration_id = 'tillio'`; `preset_log_count = 0` is expected for those IDs. Verify them by timestamps and by checking `communication_channels` / `tillio` logs.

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

  2. **Disconnect and erase only confirmed `(tenant_id, integration_id)` preset rows:**
     - Populate the `confirmed_targets` temporary table with **only** the confirmed `(tenant_id, integration_id)` pairs from Step 1 (never list an integration that a self-service tenant's admin configured manually, and for Tillio include all three of `'tillio'`, `'tillio_environment'`, `'tillio_operators'` only when Tillio was env-preconfigured).
     - Each provider-specific cleanup statement below joins against `confirmed_targets` so unrelated providers on the same tenant remain untouched. Omit the `elevenlabs_webhook_route_keys` statement if the enterprise `elevenlabs` module is not installed.

     ```sql
     BEGIN;

     CREATE TEMP TABLE confirmed_targets (
       tenant_id uuid NOT NULL,
       integration_id text NOT NULL
     ) ON COMMIT DROP;

     -- Replace with ONLY the confirmed (tenant_id, integration_id) pairs from step 1:
     INSERT INTO confirmed_targets (tenant_id, integration_id) VALUES
       ('<affected_tenant_id>'::uuid, '<affected_integration_id>');

     UPDATE integration_credentials ic
     SET credentials = '{}'::jsonb,
         deleted_at = NOW(),
         updated_at = NOW()
     FROM confirmed_targets ct
     WHERE ic.tenant_id = ct.tenant_id
       AND ic.integration_id = ct.integration_id
       AND ic.user_id IS NULL
       AND ic.credential_key IS NULL
       AND ic.deleted_at IS NULL;

     UPDATE integration_states s
     SET is_enabled = false,
         updated_at = NOW()
     FROM confirmed_targets ct
     WHERE s.tenant_id = ct.tenant_id
       AND s.integration_id = ct.integration_id
       AND s.deleted_at IS NULL;

     -- Soft-delete (and bump lifecycle_generation) ONLY for confirmed system-email presets so
     -- system email resolution falls back cleanly instead of matching a disconnected row and
     -- raising SYSTEM_EMAIL_CHANNEL_UNAVAILABLE.
     UPDATE communication_channels cc
     SET is_active = false,
         status = 'disconnected',
         deleted_at = NOW(),
         lifecycle_generation = cc.lifecycle_generation + 1,
         updated_at = NOW()
     FROM confirmed_targets ct
     WHERE cc.tenant_id = ct.tenant_id
       AND cc.user_id IS NULL
       AND cc.deleted_at IS NULL
       AND (
         (ct.integration_id = 'channel_smtp' AND cc.provider_key = 'smtp')
         OR (ct.integration_id = 'channel_ses' AND cc.provider_key = 'ses')
         OR (ct.integration_id = 'channel_resend' AND cc.provider_key = 'resend')
       );

     -- Remove Akeneo preset mappings only for tenants confirmed for 'sync_akeneo':
     DELETE FROM sync_mappings sm
     USING confirmed_targets ct
     WHERE sm.tenant_id = ct.tenant_id
       AND ct.integration_id = 'sync_akeneo'
       AND sm.integration_id = 'sync_akeneo';

     -- Disable & soft-delete Tpay reconciliation schedule only for tenants confirmed for 'gateway_tpay':
     UPDATE scheduled_jobs sj
     SET is_enabled = false,
         deleted_at = NOW(),
         trigger_revision = sj.trigger_revision + 1,
         updated_at = NOW()
     FROM confirmed_targets ct
     WHERE sj.tenant_id = ct.tenant_id
       AND ct.integration_id = 'gateway_tpay'
       AND sj.source_type = 'module'
       AND sj.source_module = 'gateway_tpay'
       AND sj.deleted_at IS NULL;

     -- Run ONLY if the enterprise `elevenlabs` module is installed and tenants are confirmed for 'elevenlabs'
     -- (after deleting stale rows, rotate the operator ElevenLabs API key in Step 3 or rerun
     -- `yarn mercato elevenlabs configure-from-env --tenant <operatorTenantId> --org <operatorOrgId> --force`
     -- if a self-service tenant was the first registrant for the shared route key):
     DELETE FROM elevenlabs_webhook_route_keys rk
     USING confirmed_targets ct
     WHERE rk.tenant_id = ct.tenant_id
       AND ct.integration_id = 'elevenlabs';

     COMMIT;
     ```

  3. **Rotate exposed credentials and check sync activity:** Check `sync_runs` for any unexpected imports triggered from affected self-service tenants (for example `sync_shopify` or `sync_akeneo`), and rotate any operator provider API keys, secrets, or tokens that were exposed in deployment environment variables while self-service onboarding was enabled.
