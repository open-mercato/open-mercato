# Configs Module

The **configs** module provides shared instance and module configuration storage, system/cache/queue/module status views, and core-module operational upgrade actions.

## Operational Retention Schedule Upgrade Action (`configs.register-retention-schedules`)

New installations register operational retention schedules from each owning module's `setup.ts` (`seedDefaults`). Existing installations upgrading to `0.11.0` register the schedules declared by all enabled modules through the tenant-scoped upgrade action, including `webhooks`, `onboarding`, and `ai_assistant`.

Each owner declares its schedules in `privacy.ts` under `operationalRetention` and uses `registerModuleRetentionSchedules` during seeding. The upgrade discovers those same declarations through the enabled module registry. Schedules default to a daily UTC cron (`0 3 * * *`).

Registration skips absent or disabled modules and handles installations without a scheduler. The upgrade forwards transaction options so schedule upserts commit with the upgrade ledger before BullMQ synchronization. Deterministic schedule IDs make re-registration idempotent and preserve administrator disable settings.
