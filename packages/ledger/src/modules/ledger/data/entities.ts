import { Check, Entity, Index, ManyToOne, PrimaryKey, Property, Unique } from '@mikro-orm/decorators/legacy'

export type LedgerNormalBalance = 'DEBIT' | 'CREDIT'
export type JournalEntryType = 'NORMAL' | 'OPENING' | 'CLOSING' | 'REVERSAL'

/**
 * One row per accounting period. `isLocked` gates `postJournalEntry`: no
 * entry may post with an `operationDate` inside a locked period. User
 * editable (participates in the default-ON optimistic lock), hence
 * `updatedAt`. `deletedAt` exists for column-contract consistency only —
 * no delete route is exposed for `FiscalPeriod` in Phase 1.
 * See `.ai/specs/2026-08-18-general-ledger-core-engine.md` § Data Models
 * → FiscalPeriod.
 */
@Entity({ tableName: 'fiscal_periods' })
@Index({
  name: 'fiscal_periods_scope_idx',
  properties: ['organizationId', 'tenantId'],
})
export class FiscalPeriod {
  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'start_date', type: 'date' })
  startDate!: Date

  @Property({ name: 'end_date', type: 'date' })
  endDate!: Date

  @Property({ name: 'is_locked', type: 'boolean', default: false })
  isLocked: boolean = false

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onUpdate: () => new Date() })
  updatedAt: Date = new Date()

  @Property({ name: 'deleted_at', type: Date, nullable: true })
  deletedAt?: Date | null
}

/**
 * Jurisdiction-specific chart-of-accounts classification dictionary
 * (Poland's "zespoły" 0-8 in Phase 1). Tenant/org scoped like every other
 * entity in this module — not a global reference table (see Design
 * decisions: "not a global table, not a hardcoded enum"). Seeded only by
 * `setup.ts`'s `seedDefaults`; never created/edited by a tenant through
 * any command, hence no `updatedAt`.
 */
@Entity({ tableName: 'ledger_account_groups' })
@Index({
  name: 'ledger_account_groups_scope_idx',
  properties: ['organizationId', 'tenantId'],
})
@Unique({
  name: 'ledger_account_groups_scope_code_unique',
  properties: ['organizationId', 'tenantId', 'jurisdiction', 'code'],
})
export class LedgerAccountGroup {
  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ type: 'text' })
  jurisdiction!: string

  @Property({ type: 'text' })
  code!: string

  @Property({ type: 'text' })
  name!: string

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()
}

/**
 * Flat chart-of-accounts type, e.g. "Fixed Asset" or "Current Liability"
 * (no parent type: nothing reads one). `number`,
 * `normalBalance` and `accountGroupId` are immutable once any account of
 * this type has posted entries, and `number` follows the PL numbering rule
 * for the type's group — both enforced at the command layer
 * (`updateLedgerAccountType`), not by a DB constraint. All cross-entity references in this module are
 * plain FK-id columns with no ORM relation (see Design decisions:
 * "Currency is reused... plain FK-id... no cross-module ORM relation" —
 * applied here to every reference, including same-module ones, for the
 * same reason).
 */
@Entity({ tableName: 'ledger_account_types' })
@Index({
  name: 'ledger_account_types_scope_idx',
  properties: ['organizationId', 'tenantId'],
})
// Partial (`where deleted_at is null`) so a soft-deleted account type's
// number can be reused — see the migration's own comment on this index for
// why a plain `@Unique` (a table constraint, no `where` support in
// Postgres) couldn't express this and had to become a partial unique
// index instead.
@Unique({
  name: 'ledger_account_types_scope_number_unique',
  properties: ['organizationId', 'tenantId', 'number'],
  where: `"deleted_at" is null`,
})
export class LedgerAccountType {
  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ type: 'text' })
  number!: string

  @Property({ type: 'text' })
  name!: string

  @Property({ name: 'normal_balance', type: 'text' })
  normalBalance!: LedgerNormalBalance

  /** FK-id to `LedgerAccountGroup`, no ORM relation. Immutable once any
   * account of this type has posted entries. */
  @Property({ name: 'account_group_id', type: 'uuid', nullable: true })
  accountGroupId?: string | null

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onUpdate: () => new Date() })
  updatedAt: Date = new Date()

  @Property({ name: 'deleted_at', type: Date, nullable: true })
  deletedAt?: Date | null
}

/**
 * One row per chart-of-accounts account, flat in Phase 1 (the parent
 * column returns with the balances rollup that reads it). `number` and
 * `accountTypeId` are immutable once the account has posted entries, and
 * `number` follows the PL prefix rule for its type — enforced by
 * `updateLedgerAccount`.
 */
@Entity({ tableName: 'ledger_accounts' })
@Index({
  name: 'ledger_accounts_scope_idx',
  properties: ['organizationId', 'tenantId'],
})
// Partial (`where deleted_at is null`) — same reasoning as
// `ledger_account_types_scope_number_unique` above.
@Unique({
  name: 'ledger_accounts_scope_number_unique',
  properties: ['organizationId', 'tenantId', 'number'],
  where: `"deleted_at" is null`,
})
export class LedgerAccount {
  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ type: 'text' })
  number!: string

  /** FK-id to `LedgerAccountType`, no ORM relation. Immutable once this
   * account has posted entries. */
  @Property({ name: 'account_type_id', type: 'uuid' })
  accountTypeId!: string

  /** Plain FK-id to `currencies.Currency.id`. Set only on accounts kept in
   * one currency (bank accounts: the balance in the account's currency must
   * agree with the bank statement). Null for every other account — a line
   * then carries the document's currency. Immutable once the account has
   * posted lines (enforced by `updateLedgerAccount`). */
  @Property({ name: 'currency_id', type: 'uuid', nullable: true })
  currencyId?: string | null

  @Property({ type: 'text', nullable: true })
  description?: string | null

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onUpdate: () => new Date() })
  updatedAt: Date = new Date()

  @Property({ name: 'deleted_at', type: Date, nullable: true })
  deletedAt?: Date | null
}

/**
 * A posted double-entry journal entry header. Append-only and immutable
 * once posted — exempt from the default-ON optimistic lock (no
 * `updatedAt`/`deletedAt`; see Design decisions: "Corrections are
 * reversals, not undo"). `sequenceNumber` is allocated atomically from
 * `JournalEntrySequence` inside the same transaction as the insert (art.
 * 14 ust. 2 Ustawy o rachunkowości — consecutively numbered).
 * `operationDate`/`documentType`/`documentNumber`/`documentDate` are the
 * art. 23 ust. 2 statutory entry-content fields. `postedBy` is the person
 * responsible for the entry's content (art. 14 ust. 4: books kept by
 * computer must carry data that identifies them). `currencyId` is a plain
 * FK-id to `currencies.Currency.id` — no `Currency` entity ships with
 * this module (see Design decisions).
 */
@Entity({ tableName: 'journal_entries' })
@Index({
  name: 'journal_entries_scope_idx',
  properties: ['organizationId', 'tenantId'],
})
@Index({
  name: 'journal_entries_operation_date_idx',
  properties: ['organizationId', 'operationDate'],
})
@Index({
  name: 'journal_entries_posted_at_idx',
  properties: ['organizationId', 'postedAt'],
})
@Index({
  name: 'journal_entries_reference_idx',
  properties: ['organizationId', 'referenceType', 'referenceId'],
})
@Unique({
  name: 'journal_entries_sequence_unique',
  properties: ['tenantId', 'organizationId', 'sequenceNumber'],
})
// This partial unique index (the double-reversal guard) existed only in
// the raw migration SQL, not in ORM metadata — a schema rebuilt from
// entity metadata, or a later `yarn db:generate` diff, wouldn't know
// about it. `where` matches the migration's predicate exactly.
//
// The predicate also requires `type = 'REVERSAL'` (tightened from the
// original `reference_type = 'journal_entry' and reference_id is not
// null`, which any entry type could satisfy). Without this, an entry
// that isn't actually a reversal but happens to carry `referenceType:
// 'journal_entry'`/`referenceId: <id>` (rejected for external
// `postJournalEntry` callers by the schema, but the DB constraint
// shouldn't rely on that alone) would occupy `<id>`'s slot in this index,
// causing a genuine later reversal of `<id>` to fail with a raw unique
// violation instead of ever being insertable. Requiring
// `type = 'REVERSAL'` means only real reversals participate in the
// uniqueness check, while a concurrent double-reversal of the same entry
// (two real REVERSAL rows both pointing at it) is still caught here, not
// just by the application-layer `existingReversal` check in
// `reverseJournalEntry.ts`'s `loadOriginalEntry`.
@Unique({
  name: 'journal_entries_single_reversal_idx',
  properties: ['referenceType', 'referenceId'],
  where: `"type" = 'REVERSAL' and "reference_type" = 'journal_entry' and "reference_id" is not null`,
})
export class JournalEntry {
  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  /** Allocated atomically from `JournalEntrySequence`; never client-supplied. */
  @Property({ name: 'sequence_number', type: 'bigint' })
  sequenceNumber!: number

  /** Server-set to the current timestamp by `postJournalEntry` — the
   * caller never supplies it. Records *when the system recorded this*,
   * distinct from `operationDate` (the business event date). */
  @Property({ name: 'posted_at', type: 'timestamptz' })
  postedAt!: Date

  /** Art. 23 ust. 2 — required on every entry. Not nullable, and used
   * (not `postedAt`) for the fiscal-period lock check and the
   * `journal-entries` list's `periodId` filter. */
  @Property({ name: 'operation_date', type: 'date' })
  operationDate!: Date

  /** Dowód category (art. 20 ust. 2-3). Nullable in Phase 1 — no caller
   * produces a source document yet. */
  @Property({ name: 'document_type', type: 'text', nullable: true })
  documentType?: string | null

  /** Source document's own identifying number, legible business data —
   * not a surrogate key. Nullable in Phase 1. */
  @Property({ name: 'document_number', type: 'text', nullable: true })
  documentNumber?: string | null

  /** Populated only when it differs from `operationDate`, per the Act's
   * own "jeżeli różni się ona od daty dokonania operacji" qualifier. */
  @Property({ name: 'document_date', type: 'date', nullable: true })
  documentDate?: Date | null

  /** The authenticated subject (`auth.sub`) that posted the entry — the
   * person responsible for its content, which art. 14 ust. 4 UoR requires
   * books kept by computer to identify. Set by the command from the caller's
   * session, never from caller input. Null when the entry was posted
   * without an authenticated caller (system-posted entries). */
  @Property({ name: 'posted_by', type: 'text', nullable: true })
  postedBy?: string | null

  @Property({ type: 'text' })
  description!: string

  @Property({ type: 'text', default: 'NORMAL' })
  type: JournalEntryType = 'NORMAL'

  /** Plain FK-id to `currencies.Currency.id` — no ORM relation. */
  @Property({ name: 'currency_id', type: 'uuid' })
  currencyId!: string

  @Property({ name: 'exchange_rate', type: 'numeric', precision: 18, scale: 8, nullable: true })
  exchangeRate?: string | null

  /** Internal FK pointer ("which record in this system caused this
   * entry") — distinct from `documentType`/`documentNumber` above. Not
   * populated by anything in Phase 1. */
  @Property({ name: 'reference_type', type: 'text', nullable: true })
  referenceType?: string | null

  @Property({ name: 'reference_id', type: 'uuid', nullable: true })
  referenceId?: string | null
}

/**
 * A single debit/credit line of a `JournalEntry`. Carries its own
 * `organizationId`/`tenantId` — not just scope inherited through
 * `journalEntryId` — matching `sales.SalesInvoiceLine`'s precedent (see
 * Design decisions). Same append-only/immutable exemption as
 * `JournalEntry`. The deferred `journal_entry_line_balanced` constraint
 * trigger (added in this module's migration) enforces
 * `SUM(debit) = SUM(credit)` per `journalEntryId` at commit time; the
 * `@Check` below enforces the per-line "exactly one side populated"
 * invariant that a trigger isn't needed for.
 */
@Entity({ tableName: 'journal_entry_lines' })
@Index({
  name: 'journal_entry_lines_scope_idx',
  properties: ['organizationId', 'tenantId'],
})
@Index({
  name: 'journal_entry_lines_entry_idx',
  properties: ['organizationId', 'journalEntryId'],
})
@Index({
  name: 'journal_entry_lines_account_idx',
  properties: ['organizationId', 'accountId'],
})
// `assert_journal_entry_balanced()` (the deferred balance-check trigger)
// queries this table by `journal_entry_id` alone, with no
// `organization_id` predicate — the existing
// `journal_entry_lines_entry_idx` above leads with `organization_id` and
// so can't serve that lookup. This single-column index existed only in
// the raw migration SQL, not in ORM metadata.
@Index({
  name: 'journal_entry_lines_journal_entry_idx',
  properties: ['journalEntryId'],
})
@Check({
  name: 'journal_entry_lines_one_sided_chk',
  expression: `("debit" = 0 OR "credit" = 0) AND ("debit" > 0 OR "credit" > 0)`,
})
@Check({
  name: 'journal_entry_lines_rate_positive_chk',
  expression: `"exchange_rate" > 0`,
})
@Check({
  name: 'journal_entry_lines_amount_currency_nonneg_chk',
  expression: `"amount_currency" >= 0`,
})
export class JournalEntryLine {
  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  /** FK-id to `JournalEntry`, mapped to the PK value rather than a
   * hydrated relation (`mapToPk: true`) — this keeps `journalEntryId`
   * typed and behaving as a plain `string`, exactly like `accountId`
   * below and every other cross-entity FK-id in this module, so no
   * query/command code that reads or assigns `journalEntryId` needs to
   * change.
   *
   * The DB-level FK constraint
   * (`journal_entry_lines_journal_entry_fk`) previously
   * existed only in the raw migration SQL, not in ORM metadata, so the
   * snapshot and a schema built from metadata alone didn't know about
   * it. `@ManyToOne` with `mapToPk: true` registers the same FK in
   * metadata (verified against a real Postgres instance: the emitted
   * `alter table ... add constraint ... foreign key` DDL is identical to
   * the migration's, and the property still reads/writes as a plain
   * uuid string, not a `Ref`/entity) without the hydration/query-builder
   * behavior change a normal relation would bring. */
  @ManyToOne(() => JournalEntry, {
    mapToPk: true,
    fieldName: 'journal_entry_id',
    foreignKeyName: 'journal_entry_lines_journal_entry_fk',
  })
  journalEntryId!: string

  /** FK-id to `LedgerAccount`, no ORM relation. */
  @Property({ name: 'account_id', type: 'uuid' })
  accountId!: string

  @Property({ type: 'numeric', precision: 19, scale: 4, default: '0' })
  debit: string = '0'

  @Property({ type: 'numeric', precision: 19, scale: 4, default: '0' })
  credit: string = '0'

  /** The line's own currency — plain FK-id to `currencies.Currency.id`, no
   * ORM relation. Never null: `postJournalEntry` fills it from the entry
   * header at write time when the caller omits it (see Design decisions:
   * Multi-currency). */
  @Property({ name: 'currency_id', type: 'uuid' })
  currencyId!: string

  /** Base-currency units per one unit of `currencyId`. `1` on a
   * base-currency line. Stored as given (more than 8 decimal places is
   * rejected, not rounded). */
  @Property({ name: 'exchange_rate', type: 'numeric', precision: 18, scale: 8 })
  exchangeRate!: string

  /** Unsigned magnitude in the line's own currency (`currencyId`); the side
   * is the `debit`/`credit` column. On a base-currency line it equals
   * `debit`/`credit`. `debit`/`credit` stay in the base currency and are
   * the only columns the balance check reads. */
  @Property({ name: 'amount_currency', type: 'numeric', precision: 19, scale: 4, default: '0' })
  amountCurrency: string = '0'

  /** Point-in-time copy of the counterparty's name/NIP/bank
   * account/Biała Lista status at posting time. PII — declared in this
   * module's own `encryption.ts`. Not populated by anything in this
   * phase. */
  @Property({ name: 'contractor_snapshot', type: 'json', nullable: true })
  contractorSnapshot?: Record<string, unknown> | null
}

/**
 * Per-`(organization_id, tenant_id)` allocation counter backing
 * `JournalEntry.sequenceNumber`. Modeled as an ordinary MikroORM entity
 * and allocated via an atomic `INSERT ... ON CONFLICT DO UPDATE ...
 * RETURNING`, mirroring `sales.SalesDocumentSequence`'s shape and
 * allocation pattern exactly (see Design decisions, "corrected
 * 2026-09-18") — the same reason this entity keeps a synthetic `id`
 * primary key plus a `(organization_id, tenant_id)` unique constraint
 * (needed for the `ON CONFLICT` target) rather than a composite primary
 * key. A pure counter — never soft-deleted or optimistically locked.
 */
@Entity({ tableName: 'journal_entry_sequences' })
@Unique({
  name: 'journal_entry_sequences_scope_unique',
  properties: ['organizationId', 'tenantId'],
})
export class JournalEntrySequence {
  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'next_value', type: 'bigint', default: 1 })
  nextValue: number = 1

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()
}

/**
 * Durable per-scope (tenant + organization) state of the account-create
 * idempotency migration and of the reporting pilot. Spec:
 * .ai/specs/2026-09-09-general-ledger-account-balances.md, "Approved
 * account-create migration" and "Phase 1 reporting pilot".
 *
 * - `idempotencyEpoch` only ever increases (operator action after a restore
 *   or failover). Keys and report tokens minted under an older epoch are
 *   refused.
 * - `reportRevision` only ever increases; bumping it invalidates every
 *   outstanding report continuation token of the scope (for writers whose
 *   change leaves no other durable trace, e.g. a refused base-currency change).
 * - `idempotencyKeyRequired` is the per-scope cutover flag
 *   `ledger.accounts.create.idempotency_key_required` (default off). The
 *   reports stay disabled in the scope until it is on.
 *
 * - `postingBaseCurrencyId` is the base currency fence (see the property).
 *
 * A missing row means epoch 1, revision 0, flag off, no fenced base. Operator-managed state,
 * not user-editable: no optimistic lock.
 */
@Entity({ tableName: 'ledger_scope_states' })
@Unique({
  name: 'ledger_scope_states_scope_unique',
  properties: ['tenantId', 'organizationId'],
})
export class LedgerScopeState {
  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  @Property({ name: 'idempotency_epoch', type: 'bigint', default: 1 })
  idempotencyEpoch: string = '1'

  @Property({ name: 'report_revision', type: 'bigint', default: 0 })
  reportRevision: string = '0'

  @Property({ name: 'idempotency_key_required', type: 'boolean', default: false })
  idempotencyKeyRequired: boolean = false

  @Property({ name: 'key_required_since', type: 'timestamptz', nullable: true })
  keyRequiredSince?: Date | null

  /**
   * The base currency the scope's ledger postings are fenced to: recorded by
   * the first posting (or by `mercato ledger attest-base-currency` for history
   * that predates the fence). While set, the currencies module refuses any
   * base change (guard `ledger.postings`), every posting must use this base,
   * and the reports return figures only while the live base still equals it.
   */
  @Property({ name: 'posting_base_currency_id', type: 'uuid', nullable: true })
  postingBaseCurrencyId?: string | null

  @Property({ name: 'base_currency_attested_at', type: 'timestamptz', nullable: true })
  baseCurrencyAttestedAt?: Date | null

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onUpdate: () => new Date() })
  updatedAt: Date = new Date()
}

/**
 * One reserved `Idempotency-Key` of a scoped, actor-bound write operation
 * (`ledger.accounts.create`, `ledger.accounts.import_default_chart`). Only
 * the SHA-256 of the key is stored. `status` is `pending` from reservation
 * until the operation's own transaction (success) or the route (terminal
 * 4xx) records the outcome; `attemptId` fences a reclaimed reservation so at
 * most one attempt can complete it. The full response is kept for the 24-hour
 * replay window, then dropped by the sweep; the spent-key record (hash,
 * digest, outcome reference, reservation time) is deleted after 31 days.
 * Pending rows are never swept.
 */
@Entity({ tableName: 'ledger_idempotency_receipts' })
@Unique({
  name: 'ledger_idempotency_receipts_key_unique',
  properties: ['tenantId', 'organizationId', 'actorId', 'operation', 'keyHash'],
})
@Index({
  name: 'ledger_idempotency_receipts_sweep_idx',
  properties: ['status', 'reservedAt'],
})
@Check({
  name: 'ledger_idempotency_receipts_status_check',
  expression: `status in ('pending', 'completed')`,
})
export class LedgerIdempotencyReceipt {
  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  @Property({ name: 'actor_id', type: 'text' })
  actorId!: string

  @Property({ type: 'text' })
  operation!: string

  @Property({ name: 'key_hash', type: 'text' })
  keyHash!: string

  @Property({ name: 'key_epoch', type: 'bigint' })
  keyEpoch!: string

  @Property({ name: 'key_issue_date', type: 'date' })
  keyIssueDate!: string

  @Property({ name: 'request_digest', type: 'text' })
  requestDigest!: string

  @Property({ type: 'text' })
  status!: 'pending' | 'completed'

  @Property({ name: 'attempt_id', type: 'uuid' })
  attemptId!: string

  @Property({ name: 'attempt_started_at', type: 'timestamptz' })
  attemptStartedAt!: Date

  @Property({ name: 'response_status', type: 'int', nullable: true })
  responseStatus?: number | null

  @Property({ name: 'response_body', type: 'json', nullable: true })
  responseBody?: unknown

  @Property({ name: 'outcome_ref', type: 'text', nullable: true })
  outcomeRef?: string | null

  @Property({ name: 'reserved_at', type: 'timestamptz' })
  reservedAt!: Date

  @Property({ name: 'completed_at', type: 'timestamptz', nullable: true })
  completedAt?: Date | null

  @Property({ name: 'response_purged_at', type: 'timestamptz', nullable: true })
  responsePurgedAt?: Date | null
}
