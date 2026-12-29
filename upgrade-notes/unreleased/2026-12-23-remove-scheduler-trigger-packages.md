---
pr: 14128
spec: .ai/specs/2026-12-07-scheduler-trigger-providers.md
---

## Removed deprecated `@open-mercato/scheduler-trigger-*` packages and legacy provider aliases (#14128)

No database migration.

- **Removed compatibility packages (`earliest-removal=0.12.0`, deprecated in `0.11.0`):** `@open-mercato/scheduler-trigger-bullmq` and `@open-mercato/scheduler-trigger-postgres` have been removed. Downstream apps referencing either package in `package.json`, `src/providers/scheduler.ts`, or direct imports must replace them with `@open-mercato/scheduler-provider-bullmq` and `@open-mercato/scheduler-provider-postgres` (updating the dependency, package metadata import, and lazy module loader together, then running `yarn generate`).
- **Removed legacy `OM_SCHEDULER_TRIGGER_PROVIDER` selectors:** The legacy aliases `@open-mercato/scheduler-trigger-bullmq` and `@open-mercato/scheduler-trigger-postgres` are no longer accepted by `OM_SCHEDULER_TRIGGER_PROVIDER` and now fail closed with `not_registered`. Update deployment environments to use the canonical provider IDs `open-mercato/bullmq` or `open-mercato/postgres` (or the current package names `@open-mercato/scheduler-provider-bullmq` / `@open-mercato/scheduler-provider-postgres`). Leaving `OM_SCHEDULER_TRIGGER_PROVIDER` unset continues to preserve default local/BullMQ scheduling behavior.
