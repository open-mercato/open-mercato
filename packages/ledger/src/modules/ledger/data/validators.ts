import { z } from 'zod'
import { ACCOUNT_NUMBER_MAX_LENGTH } from '../lib/accountNumbering'
import { isIsoDate } from '../lib/accountBalances'

// Numeric columns backing `debit`/`credit`/`amount_currency` are
// `numeric(19,4)` — matches `JournalEntryLine`'s own column precision
// (see data/entities.ts).
// This was `.regex(pattern, 'message')` — zod's built-in format checks
// (regex/uuid/min/max/...) don't carry a `params` bag onto their issue the
// way `.refine()`'s custom issues do (confirmed by direct testing:
// `params` passed to `.regex()`'s object-form message config is silently
// dropped from the resulting issue), so there was no hook for
// `translateZodIssues` (see crud/factory.ts) to translate through.
// Rewritten as an equivalent `.refine()` — same regex, same pass/fail
// behavior — specifically to gain that hook.
const MONEY_PATTERN = /^\d+(\.\d{1,4})?$/
const moneyStringSchema = z.string().refine((value) => MONEY_PATTERN.test(value), {
  abort: true,
  message: 'Amount must be a non-negative decimal with at most 4 decimal places.',
  params: {
    i18nKey: 'ledger.errors.amountInvalidFormat',
    i18nFallback: 'Amount must be a non-negative decimal with at most 4 decimal places.',
  },
})

const accountingDateSchema = z.union([
  z.date(),
  z.iso.date(),
  z.iso.datetime({ local: true, offset: true }),
]).pipe(z.coerce.date())

// Converts a `moneyStringSchema`-shaped decimal string (non-negative, at
// most 4 fractional digits) to an exact integer count of ten-thousandths,
// for balance comparisons. `Number(...)` loses precision once a sum
// approaches 1e13 (0.0001 falls below double precision there), so an
// unbalanced entry could otherwise pass this check and only be caught by
// the DB trigger — BigInt arithmetic has no such ceiling.
function toMinorUnits(amount: string | undefined): bigint {
  if (!amount) return 0n
  const [whole, fraction = ''] = amount.split('.')
  const paddedFraction = `${fraction}0000`.slice(0, 4)
  return BigInt(whole) * 10000n + BigInt(paddedFraction)
}

// Exchange rate: non-negative decimal, at most 8 decimal places (matches the
// `numeric(18,8)` columns). Shared by the header and by each line.
const exchangeRateSchema = z.string().refine((value) => /^\d+(\.\d{1,8})?$/.test(value), {
  message: 'Exchange rate must be a non-negative decimal with at most 8 decimal places.',
  params: {
    i18nKey: 'ledger.errors.exchangeRateInvalidFormat',
    i18nFallback: 'Exchange rate must be a non-negative decimal with at most 8 decimal places.',
  },
})

// One line of a journal entry. Mirrors the DB's
// `journal_entry_line_one_sided_chk` check constraint at the application
// layer (see migrations) — exactly one of `debit`/`credit` may be
// positive, never both, never neither.
export const journalEntryLineInputSchema = z
  .object({
    accountId: z.uuid(),
    debit: moneyStringSchema.optional(),
    credit: moneyStringSchema.optional(),
    // Optional on input: `postJournalEntry` takes the header's currency and
    // rate for a line that omits them (resolved at write time, so a stored
    // line is never null).
    currencyId: z.uuid().optional(),
    exchangeRate: exchangeRateSchema.optional(),
    amountCurrency: moneyStringSchema.optional(),
    contractorSnapshot: z.record(z.string(), z.unknown()).nullable().optional(),
  })
  .refine(
    (line) => {
      const debit = toMinorUnits(line.debit)
      const credit = toMinorUnits(line.credit)
      return (debit === 0n || credit === 0n) && (debit > 0n || credit > 0n)
    },
    {
      message: 'Each journal entry line must have exactly one side (debit or credit) greater than zero.',
      // `params.i18nKey`/`i18nFallback` is the opt-in convention (see
      // `translateZodIssues` in packages/shared/src/lib/crud/factory.ts,
      // and "Zod .refine()/superRefine messages" in
      // packages/shared/AGENTS.md) for routing a `.refine()` message
      // through `translate()` before it reaches the client — this
      // schema's business-rule messages are the first real usage.
      params: { i18nKey: 'ledger.errors.journalEntryLineNotOneSided', i18nFallback: 'Each journal entry line must have exactly one side (debit or credit) greater than zero.' },
    },
  )

// `postJournalEntry` input. `type` excludes `REVERSAL` — that value is
// reserved for `reverseJournalEntry`'s own internal construction and is
// never accepted from a caller of `postJournalEntry` (see
// reverseJournalEntrySchema / commands/reverseJournalEntry.ts).
export const postJournalEntrySchema = z
  .object({
    organizationId: z.uuid(),
    tenantId: z.uuid(),
    // Art. 23 ust. 2 Ustawy o rachunkowości — required on every entry (see
    // Design decisions). Server-sets `postedAt`; the caller never supplies it.
    operationDate: accountingDateSchema,
    documentType: z.string().max(100).nullable().optional(),
    documentNumber: z.string().max(200).nullable().optional(),
    documentDate: accountingDateSchema.nullable().optional(),
    description: z.string().min(1).max(1000),
    type: z.enum(['NORMAL', 'OPENING', 'CLOSING']).optional(),
    currencyId: z.uuid(),
    exchangeRate: exchangeRateSchema.nullable().optional(),
    // `'journal_entry'` is the internal marker value
    // `reverseJournalEntry.ts`'s `buildReversalCore` writes into a REVERSAL
    // entry's own `referenceType` to point back at the entry it reverses,
    // and it's what the double-reversal guard (the
    // `journal_entries_single_reversal_idx` partial unique index, plus the
    // `existingReversal` lookup in `loadOriginalEntry`) matches on. Without
    // this restriction, an external `postJournalEntry` caller could set
    // `referenceType: 'journal_entry', referenceId: <someEntryId>` on an
    // ordinary NORMAL/OPENING/CLOSING entry, poisoning that guard and making
    // `<someEntryId>` look "already reversed" — blocking its real reversal.
    // Rejected here, at the only schema external callers go through
    // (`reverseJournalEntry`'s own construction calls `runPostJournalEntry`
    // directly with a `JournalEntryPostCore`, bypassing this schema
    // entirely, so it's unaffected). The DB-level predicate and the
    // `existingReversal` lookup are additionally tightened to require
    // `type = 'REVERSAL'`, closing the same loophole in depth rather than
    // relying on this check alone.
    referenceType: z.string().max(100).nullable().optional(),
    referenceId: z.uuid().nullable().optional(),
    // `.min(n, 'message')` is a built-in length check with no `params` hook for
    // `translateZodIssues`, so the rule is a `.refine()` — same as `moneyStringSchema`.
    lines: z.array(journalEntryLineInputSchema).refine((lines) => lines.length >= 2, {
      message: 'A journal entry requires at least two lines.',
      params: {
        i18nKey: 'ledger.errors.journalEntryTooFewLines',
        i18nFallback: 'A journal entry requires at least two lines.',
      },
    }),
  })
  .refine(
    (data) => {
      const totalDebit = data.lines.reduce((sum, line) => sum + toMinorUnits(line.debit), 0n)
      const totalCredit = data.lines.reduce((sum, line) => sum + toMinorUnits(line.credit), 0n)
      return totalDebit === totalCredit
    },
    {
      message: 'Journal entry is not balanced: total debits must equal total credits.',
      path: ['lines'],
      params: { i18nKey: 'ledger.errors.journalEntryNotBalanced', i18nFallback: 'Journal entry is not balanced: total debits must equal total credits.' },
    },
  )
  .refine((data) => data.referenceType !== 'journal_entry', {
    message: "referenceType 'journal_entry' is reserved for reversal entries and cannot be set directly.",
    path: ['referenceType'],
    params: {
      i18nKey: 'ledger.errors.referenceTypeReserved',
      i18nFallback: "referenceType 'journal_entry' is reserved for reversal entries and cannot be set directly.",
    },
  })

export type JournalEntryLineInput = z.infer<typeof journalEntryLineInputSchema>
export type PostJournalEntryInput = z.infer<typeof postJournalEntrySchema>

const MANUAL_ENTRY_MAX_WHOLE_DIGITS = 15

function minorUnitsIfValid(amount: string | undefined): bigint | null {
  if (amount === undefined) return 0n
  return MONEY_PATTERN.test(amount) ? toMinorUnits(amount) : null
}

const manualEntryDateSchema = z.string().refine((value) => isIsoDate(value), {
  message: 'Use a calendar date in the form YYYY-MM-DD.',
  params: { i18nKey: 'ledger.errors.manualEntryDateInvalid', i18nFallback: 'Use a calendar date in the form YYYY-MM-DD.' },
})

const manualEntryAmountSchema = moneyStringSchema.refine(
  (value) => value.split('.')[0].replace(/^0+(?=\d)/, '').length <= MANUAL_ENTRY_MAX_WHOLE_DIGITS,
  {
    message: 'The amount is too large.',
    params: { i18nKey: 'ledger.errors.manualEntryAmountTooLarge', i18nFallback: 'The amount is too large.' },
  },
)

export const manualJournalEntryLineSchema = z
  .strictObject({
    accountId: z.string().refine((value) => UUID_PATTERN.test(value), {
      message: 'Choose an account.',
      params: { i18nKey: 'ledger.errors.manualEntryAccountRequired', i18nFallback: 'Choose an account.' },
    }),
    debit: manualEntryAmountSchema.optional(),
    credit: manualEntryAmountSchema.optional(),
  })
  .refine(
    (line) => {
      const debit = minorUnitsIfValid(line.debit)
      const credit = minorUnitsIfValid(line.credit)
      if (debit === null || credit === null) return true
      return (debit === 0n || credit === 0n) && (debit > 0n || credit > 0n)
    },
    {
      message: 'Each journal entry line must have exactly one side (debit or credit) greater than zero.',
      params: {
        i18nKey: 'ledger.errors.journalEntryLineNotOneSided',
        i18nFallback: 'Each journal entry line must have exactly one side (debit or credit) greater than zero.',
      },
    },
  )

export const manualJournalEntryRequestSchema = z
  .strictObject({
    operationDate: manualEntryDateSchema,
    documentDate: manualEntryDateSchema.nullable().optional(),
    documentType: z
      .string()
      .refine((value) => value.length <= 100, {
        message: 'The document type can have at most 100 characters.',
        params: { i18nKey: 'ledger.errors.manualEntryDocumentTypeTooLong', i18nFallback: 'The document type can have at most 100 characters.' },
      })
      .nullable()
      .optional(),
    documentNumber: z
      .string()
      .refine((value) => value.length <= 200, {
        message: 'The document number can have at most 200 characters.',
        params: { i18nKey: 'ledger.errors.manualEntryDocumentNumberTooLong', i18nFallback: 'The document number can have at most 200 characters.' },
      })
      .nullable()
      .optional(),
    description: z
      .string()
      .refine((value) => value.trim().length > 0, {
        message: 'Enter a description.',
        params: { i18nKey: 'ledger.errors.manualEntryDescriptionRequired', i18nFallback: 'Enter a description.' },
      })
      .refine((value) => value.length <= 1000, {
        message: 'The description can have at most 1000 characters.',
        params: { i18nKey: 'ledger.errors.manualEntryDescriptionTooLong', i18nFallback: 'The description can have at most 1000 characters.' },
      }),
    lines: z.array(manualJournalEntryLineSchema).refine((lines) => lines.length >= 2, {
      message: 'A journal entry requires at least two lines.',
      params: {
        i18nKey: 'ledger.errors.journalEntryTooFewLines',
        i18nFallback: 'A journal entry requires at least two lines.',
      },
    }),
  })
  .refine(
    (data) => {
      const debits = data.lines.map((line) => minorUnitsIfValid(line.debit))
      const credits = data.lines.map((line) => minorUnitsIfValid(line.credit))
      if (debits.includes(null) || credits.includes(null)) return true
      const sum = (values: Array<bigint | null>) => values.reduce<bigint>((total, value) => total + (value ?? 0n), 0n)
      return sum(debits) === sum(credits)
    },
    {
      message: 'Journal entry is not balanced: total debits must equal total credits.',
      path: ['lines'],
      params: {
        i18nKey: 'ledger.errors.journalEntryNotBalanced',
        i18nFallback: 'Journal entry is not balanced: total debits must equal total credits.',
      },
    },
  )

export type ManualJournalEntryRequest = z.infer<typeof manualJournalEntryRequestSchema>

// `reverseJournalEntry` input. The reversal's own `operationDate` is
// caller-supplied and deliberately independent of the original entry's —
// tying it to the original's (possibly closed) `operationDate` would defeat
// the mechanism a reversal exists for: moving a correction into an open
// period (see Design decisions, "corrected 2026-09-18").
export const reverseJournalEntrySchema = z.object({
  organizationId: z.uuid(),
  tenantId: z.uuid(),
  journalEntryId: z.uuid(),
  operationDate: accountingDateSchema,
  description: z.string().min(1).max(1000).optional(),
  documentType: z.string().max(100).nullable().optional(),
  documentNumber: z.string().max(200).nullable().optional(),
  documentDate: accountingDateSchema.nullable().optional(),
})

export type ReverseJournalEntryInput = z.infer<typeof reverseJournalEntrySchema>

// `POST /api/ledger/journal-entries/:id/reverse` body. The reversal date is
// not a field: the route posts it on the database's current UTC day.
export const reverseJournalEntryRequestSchema = z.strictObject({
  description: z
    .string()
    .refine((value) => value.trim().length > 0 && value.length <= 1000, {
      message: '[internal] description must be 1 to 1000 characters.',
      params: {
        i18nKey: 'ledger.journal_entries.reverse.errors.descriptionLength',
        i18nFallback: 'The reversal description must have 1 to 1000 characters.',
      },
    })
    .optional(),
})

export type ReverseJournalEntryRequest = z.infer<typeof reverseJournalEntryRequestSchema>


// `createFiscalPeriod` input. `isLocked` is never settable on create — it
// always starts `false` (see API Contracts).
export const createFiscalPeriodSchema = z
  .object({
    organizationId: z.uuid(),
    tenantId: z.uuid(),
    startDate: accountingDateSchema,
    endDate: accountingDateSchema,
  })
  .refine((data) => data.endDate.getTime() >= data.startDate.getTime(), {
    message: 'endDate must not be before startDate.',
    path: ['endDate'],
    params: { i18nKey: 'ledger.errors.fiscalPeriodEndBeforeStart', i18nFallback: 'endDate must not be before startDate.' },
  })

export type CreateFiscalPeriodInput = z.infer<typeof createFiscalPeriodSchema>

// `generateFiscalPeriods` input: twelve consecutive calendar months starting
// on `startDate`, which must be the first day of a month. The ranges
// themselves are built in `lib/fiscalPeriodRanges.ts`.
export const generateFiscalPeriodsSchema = z
  .object({
    organizationId: z.uuid(),
    tenantId: z.uuid(),
    startDate: accountingDateSchema,
  })
  .refine((data) => data.startDate.getUTCDate() === 1, {
    message: 'startDate must be the first day of a month.',
    path: ['startDate'],
    params: { i18nKey: 'ledger.errors.fiscalPeriodStartNotFirstOfMonth', i18nFallback: 'startDate must be the first day of a month.' },
  })

export type GenerateFiscalPeriodsInput = z.infer<typeof generateFiscalPeriodsSchema>

// `lockFiscalPeriod` / `unlockFiscalPeriod` input. The expected `updatedAt`
// version is not a schema field — per the spec it travels as the
// `x-om-ext-optimistic-lock-expected-updated-at` request header, read by
// `enforceCommandOptimisticLockWithGuards` (see commands/fiscalPeriods.ts).
export const lockFiscalPeriodSchema = z.object({
  id: z.uuid(),
  organizationId: z.uuid(),
  tenantId: z.uuid(),
})

export type LockFiscalPeriodInput = z.infer<typeof lockFiscalPeriodSchema>

export const unlockFiscalPeriodSchema = lockFiscalPeriodSchema
export type UnlockFiscalPeriodInput = z.infer<typeof unlockFiscalPeriodSchema>


// `createLedgerAccount` / `updateLedgerAccount` input.
export const ledgerAccountCreateSchema = z.object({
  organizationId: z.uuid(),
  tenantId: z.uuid(),
  number: z.string().min(1).max(ACCOUNT_NUMBER_MAX_LENGTH),
  accountTypeId: z.uuid(),
  // Set only on single-currency accounts (bank accounts).
  currencyId: z.uuid().nullable().optional(),
  description: z.string().max(1000).nullable().optional(),
})

export type LedgerAccountCreateInput = z.infer<typeof ledgerAccountCreateSchema>

export const ledgerAccountUpdateSchema = z.object({
  id: z.uuid(),
  organizationId: z.uuid().optional(),
  tenantId: z.uuid().optional(),
  number: z.string().min(1).max(ACCOUNT_NUMBER_MAX_LENGTH).optional(),
  // Immutable once the account has posted entries — enforced at the
  // command layer (commands/ledgerAccounts.ts), not by this schema.
  accountTypeId: z.uuid().optional(),
  // Immutable once the account has posted lines — enforced at the command
  // layer (commands/ledgerAccounts.ts), not by this schema.
  currencyId: z.uuid().nullable().optional(),
  description: z.string().max(1000).nullable().optional(),
})

export type LedgerAccountUpdateInput = z.infer<typeof ledgerAccountUpdateSchema>

// `deleteLedgerAccount` input. Soft-delete only (`deletedAt`); blocked at
// the command layer when the account has posted entries (see
// commands/ledgerAccounts.ts).
export const ledgerAccountDeleteSchema = z.object({
  id: z.uuid(),
  organizationId: z.uuid().optional(),
  tenantId: z.uuid().optional(),
})

export type LedgerAccountDeleteInput = z.infer<typeof ledgerAccountDeleteSchema>

// `createLedgerAccountType` / `updateLedgerAccountType` input.
export const ledgerAccountTypeCreateSchema = z.object({
  organizationId: z.uuid(),
  tenantId: z.uuid(),
  number: z.string().min(1).max(ACCOUNT_NUMBER_MAX_LENGTH),
  name: z.string().min(1).max(200),
  normalBalance: z.enum(['DEBIT', 'CREDIT']),
  accountGroupId: z.uuid().nullable().optional(),
})

export type LedgerAccountTypeCreateInput = z.infer<typeof ledgerAccountTypeCreateSchema>

export const ledgerAccountTypeUpdateSchema = z.object({
  id: z.uuid(),
  organizationId: z.uuid().optional(),
  tenantId: z.uuid().optional(),
  number: z.string().min(1).max(ACCOUNT_NUMBER_MAX_LENGTH).optional(),
  name: z.string().min(1).max(200).optional(),
  // Immutable (together with accountGroupId) once any account of this type
  // has posted entries — enforced at the command layer
  // (commands/ledgerAccountTypes.ts), not by this schema.
  normalBalance: z.enum(['DEBIT', 'CREDIT']).optional(),
  accountGroupId: z.uuid().nullable().optional(),
})

export type LedgerAccountTypeUpdateInput = z.infer<typeof ledgerAccountTypeUpdateSchema>

// `deleteLedgerAccountType` input. Soft-delete only; blocked at the
// command layer when any account of this type has posted entries or an
// account still uses it (see commands/ledgerAccountTypes.ts).
export const ledgerAccountTypeDeleteSchema = z.object({
  id: z.uuid(),
  organizationId: z.uuid().optional(),
  tenantId: z.uuid().optional(),
})

export type LedgerAccountTypeDeleteInput = z.infer<typeof ledgerAccountTypeDeleteSchema>

// `GET /api/ledger/accounts/:id/balance` path and query input. Each check is a
// `.refine()` so its issue carries `params.i18nKey` (see the note on
// `moneyStringSchema` above); the route translates it before responding. The
// raw `message` is never shown to a user, hence the `[internal]` prefix.
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

export const accountBalanceParamsSchema = z.object({
  id: z.string().refine((value) => UUID_PATTERN.test(value), {
    message: '[internal] Account id must be a UUID.',
    params: {
      i18nKey: 'ledger.reports.errors.invalidAccountId',
      i18nFallback: 'The account id is not valid.',
    },
  }),
})

export const accountBalanceQuerySchema = z.object({
  asOf: z
    .string()
    .refine(isIsoDate, {
      message: '[internal] asOf must be a calendar date in YYYY-MM-DD form.',
      params: {
        i18nKey: 'ledger.reports.errors.invalidAsOf',
        i18nFallback: 'The balance date must be a valid date (YYYY-MM-DD).',
      },
    })
    .optional(),
})

export type AccountBalanceQuery = z.infer<typeof accountBalanceQuerySchema>

// `GET /api/ledger/reports/trial-balance` query. Same `.refine()` + i18nKey
// convention as `accountBalanceQuerySchema`. `page`/`pageSize` arrive as
// strings and are refined before the transform so their issues stay
// translatable.
const POSITIVE_INTEGER_PATTERN = /^[1-9]\d{0,8}$/
export const TRIAL_BALANCE_MAX_PAGE_SIZE = 100
export const TRIAL_BALANCE_REPORT_VERSION_MAX_LENGTH = 2048

export const trialBalanceQuerySchema = z
  .object({
    periodId: z.string().refine((value) => UUID_PATTERN.test(value), {
      message: '[internal] periodId must be a UUID.',
      params: {
        i18nKey: 'ledger.reports.errors.invalidPeriodId',
        i18nFallback: 'The fiscal period id is not valid.',
      },
    }),
    page: z
      .string()
      .optional()
      .refine((value) => value === undefined || POSITIVE_INTEGER_PATTERN.test(value), {
        message: '[internal] page must be a positive integer.',
        params: {
          i18nKey: 'ledger.reports.errors.invalidPage',
          i18nFallback: 'The page number must be a positive whole number.',
        },
      })
      .transform((value) => (value === undefined ? 1 : Number(value))),
    pageSize: z
      .string()
      .optional()
      .refine(
        (value) => value === undefined || (POSITIVE_INTEGER_PATTERN.test(value) && Number(value) <= TRIAL_BALANCE_MAX_PAGE_SIZE),
        {
          message: '[internal] pageSize must be an integer between 1 and 100.',
          params: {
            i18nKey: 'ledger.reports.errors.invalidPageSize',
            i18nFallback: 'The page size must be a whole number from 1 to 100.',
          },
        },
      )
      .transform((value) => (value === undefined ? TRIAL_BALANCE_MAX_PAGE_SIZE : Number(value))),
    reportVersion: z
      .string()
      .optional()
      .refine((value) => value === undefined || (value.length > 0 && value.length <= TRIAL_BALANCE_REPORT_VERSION_MAX_LENGTH), {
        message: '[internal] reportVersion must be 1 to 2048 characters.',
        params: {
          i18nKey: 'ledger.reports.errors.invalidReportVersion',
          i18nFallback: 'The report version is not valid. Restart the report from the first page.',
        },
      }),
  })
  .refine((value) => value.page === 1 || value.reportVersion !== undefined, {
    path: ['reportVersion'],
    message: '[internal] reportVersion is required after the first page.',
    params: {
      i18nKey: 'ledger.reports.errors.reportVersionRequired',
      i18nFallback: 'Pages after the first one need the report version returned with the first page.',
    },
  })

export type TrialBalanceQuery = z.infer<typeof trialBalanceQuerySchema>
