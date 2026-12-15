# Privacy Declarations (`privacy.ts`)

Every app module that defines database tables MUST ship `src/modules/<id>/privacy.ts` claiming every snapshot table in `dataClasses` (with a scoped DI handler registered in `di.ts`) or exempting it in `exemptTables` with an explicit non-empty `reason`.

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

## Worked Example (`bookings` Module)

Suppose `src/modules/bookings` owns two tables: `bookings` (`customer_entity_id`, `guest_name`, `guest_email`, `guest_email_hash`, `notes`, `room_id`, `total_amount`, `anonymized_at`) and `resources` (rooms).

### 1. Declaration (`src/modules/bookings/privacy.ts`)

```ts
import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [
    {
      id: 'bookings.bookings',
      subjectKinds: ['customers:person'],
      tables: ['bookings'],
      handler: 'bookingsPrivacyHandler',
      eraseMode: 'anonymize',
      erasePhase: 'dependant',
      eraseOrder: 100,
      supportedEraseModes: ['anonymize', 'hard_delete'],
      capabilities: ['export', 'erase'],
      identifierKinds: ['person_id', 'email'],
    },
  ],
  exemptTables: {
    resources: { reason: 'Rooms and equipment catalog; no personal data.' },
  },
}

export default privacy
```

Add `guest_email` with a `hashField: 'guest_email_hash'` in `src/modules/bookings/encryption.ts` so guest bookings without a CRM `customer_entity_id` can be located via `lookupHashCandidates(email)` without scanning plaintext.

### 2. DI Registration (`src/modules/bookings/di.ts`)

```ts
import { asFunction } from 'awilix'
import { createBookingsPrivacyHandler } from './lib/privacy'

// Inside register(container):
container.register({
  bookingsPrivacyHandler: asFunction(({ em }) => createBookingsPrivacyHandler(em)).scoped(),
})
```

### 3. Scoped, Dry-Run Safe, Idempotent Handler (`src/modules/bookings/lib/privacy.ts`)

- **Scope & decryption:** Always filter every query by `request.scope.tenantId` (and `request.scope.organizationId` when set) and read encrypted rows with `findWithDecryption(em, Booking, where, opts, decryptScope)`. Never import peer-module ORM entities; cross-module identity resolution comes from `request.subject` / `request.lookup`.
- **Dry-run parity:** When `opts.dryRun` is `true`, compute exact `deleted` / `anonymized` / `retained` counts, `tableBreakdown`, and any `blockers` without writing to the database.
- **Idempotence & durable retry:** Make `eraseSubject` safe to re-run after a partial failure (skip already-anonymized rows cleanly; return accurate `touched` `PrivacyRecordRef[]` with `{ entityType, recordId, organizationId }`). For `post_erase` drivers, return any refs whose external store failed under `pending` so retries re-run only the unfinished refs.
- **Shipped reference:** Inspect `src/modules/example/privacy.ts`, `src/modules/example/lib/privacy.ts`, and `src/modules/example/di.ts` for a complete runnable reference handler in this app.

## Verification

- Run `yarn generate` after adding or changing `privacy.ts` so generated module registries pick up the declaration.
- Run `yarn test`: `src/__tests__/privacy-coverage.test.ts` runs `checkPrivacyCoverage({ moduleRoots: [APP_MODULES_ROOT], maxBaseline: 0 })` and fails immediately on any local snapshot table missing a `dataClasses` claim or reasoned `exemptTables` entry, stale table claims, or schema errors.

## Enterprise Caller Boundary

Module `privacy.ts` declarations and `PrivacyHandler` / `PrivacyPostEraseHandler` drivers depend solely on the public `@open-mercato/shared/modules/privacy` contract and live inside the owning module. Ordinary CRUD routes must never invoke subject-erasure workflows. When commercial Enterprise compliance orchestration is not installed or is disabled, these declarations and handlers remain completely inert and public OSS apps build and test without Enterprise packages or private registry credentials.
