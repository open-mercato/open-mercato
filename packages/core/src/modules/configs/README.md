# Configs Module

The **configs** module provides shared instance and module configuration storage, system/cache/queue/module status views, and core-module operational upgrade actions.

## Operational Retention Schedule Upgrade Action (`configs.register-retention-schedules`)

New installations register operational retention schedules from each owning module's `setup.ts` (`seedDefaults`). Existing installations upgrading to `0.11.0` register the core modules' daily UTC cron schedules (`0 3 * * *`) via the tenant-scoped upgrade action declared in `upgrades.ts` / `upgrades/0.11.0-register-retention-schedules.ts`.

### Covered Core Modules

`lib/retention-schedules.ts` (`CORE_RETENTION_SCHEDULE_REGISTRARS`) coordinates owner registrations for all 16 core operational-retention modules (17 schedules):

| Module | Owner registration helper | Schedule key(s) | Target queue |
| --- | --- | --- | --- |
| `auth` | `@open-mercato/core/modules/auth/lib/retention` → `registerAuthRetentionSchedule` | `auth:retention-prune` | `retention-prune` |
| `messages` | `@open-mercato/core/modules/messages/lib/retention` → `registerMessagesRetentionSchedule` | `messages:retention-prune` | `retention-prune` |
| `customer_accounts` | `@open-mercato/core/modules/customer_accounts/lib/retention` → `registerCustomerAccountsRetentionSchedules` | `customer_accounts:cleanup-sessions`, `customer_accounts:cleanup-tokens` | `customer-accounts-cleanup-sessions`, `customer-accounts-cleanup-tokens` |
| `integrations` | `@open-mercato/core/modules/integrations/lib/retention` → `registerIntegrationsRetentionSchedule` | `integrations:log-pruner` | `integration-log-pruner` |
| `query_index` | `@open-mercato/core/modules/query_index/lib/retention` → `registerQueryIndexRetentionSchedule` | `query_index:retention-prune` | `retention-prune` |
| `push_notifications` | `@open-mercato/core/modules/push_notifications/lib/retention` → `registerPushNotificationsRetentionSchedule` | `push_notifications:retention-prune` | `retention-prune` |
| `progress` | `@open-mercato/core/modules/progress/lib/retention` → `registerProgressRetentionSchedule` | `progress:retention-prune` | `retention-prune` |
| `data_sync` | `@open-mercato/core/modules/data_sync/lib/retention` → `registerDataSyncRetentionSchedule` | `data_sync:retention-prune` | `retention-prune` |
| `sync_excel` | `@open-mercato/core/modules/sync_excel/lib/retention` → `registerSyncExcelRetentionSchedule` | `sync_excel:retention-prune` | `retention-prune` |
| `business_rules` | `@open-mercato/core/modules/business_rules/lib/retention` → `registerBusinessRulesRetentionSchedule` | `business_rules:retention-prune` | `retention-prune` |
| `communication_channels` | `@open-mercato/core/modules/communication_channels/lib/retention` → `registerCommunicationChannelsRetentionSchedule` | `communication_channels:retention-prune` | `retention-prune` |
| `payment_gateways` | `@open-mercato/core/modules/payment_gateways/lib/retention` → `registerPaymentGatewaysRetentionSchedule` | `payment_gateways:retention-prune` | `retention-prune` |
| `inbox_ops` | `@open-mercato/core/modules/inbox_ops/lib/retention` → `registerInboxOpsRetentionSchedule` | `inbox_ops:retention-prune` | `retention-prune` |
| `notifications` | `@open-mercato/core/modules/notifications/lib/retention` → `registerNotificationsRetentionSchedule` | `notifications:retention-prune` | `retention-prune` |
| `attachments` | `@open-mercato/core/modules/attachments/lib/retention` → `registerAttachmentsRetentionSchedule` | `attachments:retention-prune` | `retention-prune` |
| `forms` | `@open-mercato/core/modules/forms/lib/retention` → `registerFormsRetentionSchedule` | `forms:retention-purge` | `forms-retention-purge` |

### Behavioral Contract

- **No direct owner entity imports:** `configs` never imports owner entities or touches owner tables; it dynamically imports only each enabled module's `lib/retention` registration helper.
- **Disabled modules skipped:** each registrar checks `isModuleEnabled('<moduleId>', enabledModules)` against `getEnabledModuleIds()` before importing or calling the owner helper.
- **No-scheduler safety:** each owner helper delegates to `registerRetentionSchedule` in `@open-mercato/shared/lib/retention/schedule`, which checks `container.hasRegistration('schedulerService')` and no-ops cleanly when the scheduler module is absent.
- **Transaction atomicity:** when executed through the upgrade-action runner, `{ em, afterCommit: deferAfterCommit }` is forwarded verbatim so schedule upserts commit alongside the completion ledger row before BullMQ sync runs.
- **Idempotent & operator-safe:** schedules use deterministic SHA-256 UUIDs and omit `isEnabled`, so re-running creates no duplicates and keeps any schedule an administrator disabled (`isEnabled: false`) disabled.

### Extending for Future Core Modules

When another core module adds a `lib/retention.ts` schedule registration helper:

1. Append one `CoreRetentionScheduleRegistrar` entry to `CORE_RETENTION_SCHEDULE_REGISTRARS` in `packages/core/src/modules/configs/lib/retention-schedules.ts` using a literal `isModuleEnabled('<moduleId>', enabledModules)` guard and dynamic `import('@open-mercato/core/modules/<moduleId>/lib/retention')`.
2. Add `'<moduleId>'` to `optionalRequires` in `packages/core/src/modules/configs/index.ts` (unless it is already listed or in the platform kernel).
3. Add `configs.optionalRequires.<moduleId>` to `packages/core/src/modules/configs/i18n/{en,de,es,ko,pl}.json`.
4. Extend `packages/core/src/modules/configs/upgrades/__tests__/registerRetentionSchedules.test.ts` to assert the new schedule key(s) and selective-skip behavior.
5. Update the operational retention upgrade note in `upgrade-notes/unreleased/` with the new table(s), default window(s), and env var(s).

Non-core packages (`webhooks`, `ai_assistant`, `onboarding`) are not called by `configs.register-retention-schedules`; existing installations register those schedules with `yarn mercato seed:defaults --module <id>`.
