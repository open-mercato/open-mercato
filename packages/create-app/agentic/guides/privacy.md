# Module Privacy and Tenant Data Return

Create module-root `privacy.ts` and `data-exit.ts` for every new module, including tableless modules. Revisit and update both declarations when extending a module. Record the impact in the change summary when the existing declarations already cover an extension. A truly tableless starter with no derived stores or exportable data can export `privacy: PrivacyModuleDeclaration = { dataClasses: [] }` and `dataExit: DataExitModuleDeclaration = {}`, each with a matching default export. These empty declarations cover only the tableless starter. Never add blanket exemptions or placeholder handlers.

Claim every newly owned snapshot table in `dataClasses` or `exemptTables`. Give each exemption a concrete, non-empty reason verified against stored fields, links, derived copies and tenant ownership. An exemption from subject handling does not authorize excluding a table from tenant purge or return. For personal data, declare actual `subjectKinds`, `identifierKinds`, capabilities and erasure phases, and register scoped DI handlers. Trace cached, indexed, attached and other derived data to the originating subject and implement exact-scope post-erase cleanup.

## Retention and tenant purge

- For each class declare `retentionSetting` with the `retention` capability, or `retentionPolicy` with `mode: 'operational' | 'controller_managed' | 'derived_cleanup'`. Configurable classes may explicitly declare `mode: 'configurable'` only with a setting. Document the reason for controller-managed and derived cleanup policies. Operational policies need non-empty `scheduleKeys` or a concrete reason for independent cleanup.
- Declare recurring workers in `operationalRetention` with globally unique `<moduleId>:<schedule>` keys, a name and a non-empty list of owned snapshot tables. Link operational class policies to the module's actual schedule keys and verify idempotent pruning with scope and expiry fixtures.
- Classify non-standard purge scope in the owning module's `tenantPurge`: `global` or `retained_evidence` with a concrete reason, `parent_links` or `nullable_tenant_fallback` with verified column links, or `discriminator_scope` with its exact discriminator and tenant columns. Verify dependent-table deletion order, tenant isolation and retained evidence. Never claim a foreign table or use an exception to cover unknown scope.

## GDPR tenant return

Author `dataExit: DataExitModuleDeclaration` (named and default export) using `@open-mercato/shared/modules/data-exit`. Review the standard export strategy, reasoned entity exclusions and denied fields separately from `gdprReturn`. Under `gdprReturn.entities`, use stable entity IDs with explicit `allowFields` and `allowNestedPaths` for approved JSON leaves. Keep secrets and unapproved fields out, and use the supported dynamic nested-path resolver when the allowlist depends on the row. For owned external data, use `gdprReturn.externalObjects` with a scope-aware enumerator. Test the `gdpr_return` profile for field projection and cross-tenant isolation as well as subject handling in `privacy.ts`.

## Strategy Rule

For each table, pick the first strategy that fits:

| Strategy | When | Handler behavior |
|---|---|---|
| `delete` | Record exists only for this person (preferences, saved filters, private requests) | Hard-delete the row and owned children through the owning module's service/command (`skipLog: true` where irreversible). |
| `anonymize` | Record must survive for totals or another party (shared bookings, deals with a company, order lines) | Keep non-personal facts (dates, amounts, status, IDs); clear or replace every personal field; set `anonymized_at` when later writes must be refused. |
| `retained` (`legal_retention`) | Statutory law requires the personal fields (tax/VAT invoices, consent proof) | Keep only a fixed field allowlist; report `retainedUntil`; let `pruneExpired` anonymize after the tenant's `retentionSetting` period ends. |
| exempt | Table stores no personal data (configuration, catalog, rooms/resources) | List under `exemptTables` with a one-line `reason`. |

`eraseMode` on each data class sets its default (`'delete'` or `'anonymize'`). Declare `supportedEraseModes` (`['anonymize']`, `['hard_delete']`, or both) and `capabilities` (`'export'`, `'erase'`, `'post_erase'`) explicitly.

## Phase Ordering

Erasure executes in three ordered phases (lower `eraseOrder` runs first inside each phase):

1. `dependant` (default) — domain modules holding records linked to a subject (e.g., bookings, orders, customer priorities). Runs first while subject root IDs and FK links are still intact.
2. `root` — identity/root modules (`customers:person`, `auth:user`, `customer_accounts:user`). Runs only after all dependant handlers succeed so links are not orphaned prematurely.
3. `post_erase` — cleanup-only `PrivacyPostEraseHandler` drivers (`capabilities: ['post_erase']`, no `exportSubject`) that scrub derived copies (custom-field values, attachments, search/query indexes, audit snapshots) using the exact scoped `PrivacyRecordRef[]` reported in `touched`.

See the [bookings implementation example](privacy-bookings-example.md) for a declaration, scoped DI registration, and handler behavior.

## Verification

- Run `yarn generate` after adding or changing `privacy.ts` or `data-exit.ts` so generated module registries pick up the declaration.
- Run `yarn test`: `src/__tests__/privacy-coverage.test.ts` runs `checkPrivacyCoverage({ moduleRoots: [APP_MODULES_ROOT], maxBaseline: 0 })` and fails immediately on any local snapshot table missing a `dataClasses` claim or reasoned `exemptTables` entry, stale table claims, or schema errors.

## Enterprise Caller Boundary

Module `privacy.ts` declarations and `PrivacyHandler` / `PrivacyPostEraseHandler` drivers depend solely on the public `@open-mercato/shared/modules/privacy` contract and live inside the owning module. Ordinary CRUD routes must never invoke subject-erasure workflows. When commercial Enterprise compliance orchestration is not installed or is disabled, these declarations and handlers remain completely inert and public OSS apps build and test without Enterprise packages or private registry credentials.
