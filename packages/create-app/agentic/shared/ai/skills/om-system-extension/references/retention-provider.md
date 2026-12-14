# Retention Provider (Enterprise Database Usage)

Use when an app module that rotates or expires its own rows should describe that policy on the Enterprise Database Usage dashboard. The dashboard is read-only; rotation, workers and configuration stay in the owning module.

- Register one provider in the module's `di.ts`: `container.register({ [databaseUsageRetentionProviderKey('<module_id>')]: asValue(provider) })`. Import the key helper and the `ModuleRetentionPolicyProvider`/`ModuleRetentionPolicyDescriptor` types from `@open-mercato/shared/lib/db/retentionProvider` (DI key `databaseUsageRetentionProvider:<module_id>`, a stable contract).
- `provider.moduleId` and each descriptor's `moduleId`/`canonicalEntityId` (`<module_id>.<EntityExport>`) must be the module's own; a mismatch shows `unavailable`. Return `null` for entities the module does not cover (`unsupported`).
- Descriptor text (`policySourceKey`, `summaryKey`, `guidanceKeys`, rule `labelKey`/`valueKey`) is i18n keys from the module's locale files; values go into `summaryParams`/`valueParams` (strings, finite numbers, booleans only; no secrets or tenant data).
- `operatorRoute` is kept only for an internal `/backend/...` path to an existing settings page; never link to an action that runs rotation.
- `resolvePolicy` is cheap and side-effect free (read config, no large queries). A throw or construction error shows `unavailable`; an absent registration is `unsupported`.
- Do not import the Enterprise package; the module works the same when `database_usage` is disabled.
- Verify with a unit test of the provider factory (covered entity, uncovered entity → `null`); reference providers live in the installed `@open-mercato/core` `audit_logs`, `auth` and `customer_accounts` `di.ts`.
