# Bookings Privacy Implementation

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
      retentionPolicy: { mode: 'controller_managed', reason: 'Tenant operators manage booking records through the booking lifecycle.' },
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
