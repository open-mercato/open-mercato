import {
  addMoney,
  allocateMoney,
  convertMoney,
  createMoney,
  isPositiveMoney,
  isZeroMoney,
  moneyEquals,
  multiplyMoney,
  restoreMoney,
  roundMoney,
  subtractMoney,
  sumMoney,
  zeroMoney,
  type Currency,
  type Money,
} from '@open-mercato/shared/lib/money'
import {
  createRng,
  createSeedNamespace,
  seedRecordId,
  type Rng,
  type SeedScope,
  type SqlRow,
} from '@open-mercato/shared/lib/perfSeed'
import type { JournalEntryType } from '@open-mercato/ledger/modules/ledger/data/entities'
import { canonicalRequestDigest, hashIdempotencyKey, type IdempotentOperation } from '@open-mercato/ledger/modules/ledger/lib/idempotency'
import {
  CONTRACTOR_PREFIXES,
  CONTRACTOR_SUFFIXES,
  EXPENSE_DESCRIPTIONS,
  FX_RATE_TABLE,
  JOURNAL_ENTRY_CYCLE_LENGTH,
  JOURNAL_ENTRY_SCENARIO_BY_SLOT,
  LEDGER_DIMENSION_TYPES,
  LEDGER_DIMENSION_WRITERS,
  REVENUE_DESCRIPTIONS,
  type JournalEntryScenario,
  type LedgerDimensionWriter,
} from './profile'
import {
  LEDGER_SUITE,
  type AccountRef,
  type CurrencyRef,
  type GeneratedJournalBatch,
  type GeneratedReceiptBatch,
  type LedgerGeneratorContext,
  type LedgerPerfProfile,
  type LinkedSalesInvoiceRef,
} from './types'

const DAY_MS = 24 * 60 * 60 * 1000
const HOUR_MS = 60 * 60 * 1000
const MINUTE_MS = 60 * 1000
const LEDGER_MONEY_PLACES = 4
const DECIMAL_INPUT_PATTERN = /^\d+(\.\d+)?$/

export function toMoneyCurrency(ref: Pick<CurrencyRef, 'code' | 'decimalPlaces'>): Currency {
  return restoreMoney({
    amount: '0',
    currencyCode: ref.code,
    currencyDecimalPlaces: ref.decimalPlaces,
  }).currency
}

export function formatLedgerMoney(money: Money): string {
  return money.amount.toFixed(LEDGER_MONEY_PLACES)
}

export function moneyFromMinorUnits(minorUnits: number, currency: Currency): Money {
  const safeUnits = Math.max(0, Math.trunc(minorUnits))
  const scale = 10 ** currency.decimalPlaces
  const whole = Math.floor(safeUnits / scale)
  const fraction = safeUnits % scale
  const literal =
    currency.decimalPlaces > 0
      ? `${whole}.${String(fraction).padStart(currency.decimalPlaces, '0')}`
      : String(whole)
  return createMoney(literal, currency)
}

export function ledgerNamespace(input: {
  profile: Pick<LedgerPerfProfile, 'id'>
  seed: number
  scope: SeedScope
}): string {
  return createSeedNamespace({
    suite: LEDGER_SUITE,
    profile: input.profile.id,
    seed: input.seed,
    scope: input.scope,
  })
}

export function deriveScopeTag(namespace: string): string {
  return seedRecordId(namespace, 'scope-tag').replace(/-/g, '').slice(0, 8).toUpperCase()
}

export function journalEntryIdForIndex(namespace: string, entryIndex: number): string {
  return seedRecordId(namespace, 'journal-entry', entryIndex)
}

export function idempotencyReceiptIdForIndex(namespace: string, receiptIndex: number): string {
  return seedRecordId(namespace, 'idempotency-receipt', receiptIndex)
}

export function documentNumberForIndex(
  scopeTag: string,
  documentType: string,
  sequenceNumber: number,
): string {
  return `${documentType}-${scopeTag}-${String(sequenceNumber).padStart(7, '0')}`
}

export function scenarioForIndex(entryIndex: number): JournalEntryScenario {
  return JOURNAL_ENTRY_SCENARIO_BY_SLOT[entryIndex % JOURNAL_ENTRY_CYCLE_LENGTH]
}

export function entryTypeForScenario(scenario: JournalEntryScenario): JournalEntryType {
  switch (scenario) {
    case 'opening_balance':
      return 'OPENING'
    case 'period_closing':
      return 'CLOSING'
    case 'reversal_of_supplier':
      return 'REVERSAL'
    default:
      return 'NORMAL'
  }
}

export function assertBalancedEntryLines(
  lines: readonly SqlRow[],
  baseCurrency: Currency,
): { totalDebit: Money; totalCredit: Money } {
  if (lines.length < 2) {
    throw new Error(`[internal] ledger perfSeed: journal entry requires at least 2 lines (got ${lines.length})`)
  }
  const debits: Money[] = []
  const credits: Money[] = []
  for (const line of lines) {
    const debit = createMoney(String(line.debit ?? '0'), baseCurrency)
    const credit = createMoney(String(line.credit ?? '0'), baseCurrency)
    const hasDebit = isPositiveMoney(debit)
    const hasCredit = isPositiveMoney(credit)
    if (hasDebit === hasCredit) {
      throw new Error(
        `[internal] ledger perfSeed: line ${String(line.id)} must have strictly one positive side (debit=${String(line.debit)}, credit=${String(line.credit)})`,
      )
    }
    debits.push(debit)
    credits.push(credit)
  }
  const totalDebit = sumMoney(baseCurrency, debits)
  const totalCredit = sumMoney(baseCurrency, credits)
  if (!moneyEquals(totalDebit, totalCredit)) {
    throw new Error(
      `[internal] ledger perfSeed: unbalanced journal entry (debit=${formatLedgerMoney(totalDebit)} credit=${formatLedgerMoney(totalCredit)})`,
    )
  }
  return { totalDebit, totalCredit }
}

export type AccountIndex = {
  byNumber: Map<string, AccountRef>
  byTypeNumber: Map<string, AccountRef[]>
}

export function buildAccountIndex(accounts: readonly AccountRef[]): AccountIndex {
  const byNumber = new Map<string, AccountRef>()
  const byTypeNumber = new Map<string, AccountRef[]>()
  for (const account of accounts) {
    byNumber.set(account.number, account)
    const list = byTypeNumber.get(account.typeNumber) ?? []
    list.push(account)
    byTypeNumber.set(account.typeNumber, list)
  }
  return { byNumber, byTypeNumber }
}

function requireAccount(index: AccountIndex, number: string, fallbackTypeNumber?: string): AccountRef {
  const exact = index.byNumber.get(number)
  if (exact) return exact
  if (fallbackTypeNumber) {
    const typed = index.byTypeNumber.get(fallbackTypeNumber)?.[0]
    if (typed) return typed
  }
  const first = index.byNumber.values().next().value
  if (!first) {
    throw new Error('[internal] ledger perfSeed: no ledger accounts available in context')
  }
  return first
}

function pickTypeAccount(index: AccountIndex, typeNumber: string, rng: Rng, fallbackNumber: string): AccountRef {
  const list = index.byTypeNumber.get(typeNumber)
  if (list && list.length > 0) {
    return rng.pick(list)
  }
  return requireAccount(index, fallbackNumber, typeNumber)
}

function toIsoDay(date: Date): string {
  return date.toISOString().slice(0, 10)
}

function parseUtcDay(iso: string): Date {
  return new Date(`${iso}T00:00:00.000Z`)
}

function clampIsoDay(day: string, minDay: string, maxDay: string): string {
  if (day < minDay) return minDay
  if (day > maxDay) return maxDay
  return day
}

function addDaysToIso(iso: string, days: number): string {
  const parsed = parseUtcDay(iso)
  parsed.setUTCDate(parsed.getUTCDate() + days)
  return toIsoDay(parsed)
}

function resolveOperationDate(
  ctx: LedgerGeneratorContext,
  entryIndex: number,
  scenario: JournalEntryScenario,
  rng: Rng,
): string {
  const periods = ctx.refs.periods
  const firstStart = periods[0]?.startDate ?? ctx.anchorIso
  const lastEnd = periods[periods.length - 1]?.endDate ?? ctx.anchorIso
  const maxAllowed = ctx.anchorIso < lastEnd ? ctx.anchorIso : lastEnd

  if (entryIndex === 0) {
    return firstStart
  }

  if (scenario === 'opening_balance') {
    const startCandidates = periods
      .filter((period) => period.startDate <= maxAllowed && period.startDate.endsWith('-01-01'))
      .map((period) => period.startDate)
    if (startCandidates.length > 0) {
      return startCandidates[entryIndex % startCandidates.length]
    }
    return firstStart
  }

  if (scenario === 'period_closing') {
    const closedCandidates = periods
      .filter((period) => period.endDate <= maxAllowed && period.endDate > firstStart)
      .map((period) => period.endDate)
    if (closedCandidates.length > 0) {
      return closedCandidates[entryIndex % closedCandidates.length]
    }
  }

  const firstAfterGoLive = addDaysToIso(firstStart, 1)
  const minMs = parseUtcDay(firstAfterGoLive <= maxAllowed ? firstAfterGoLive : firstStart).getTime()
  const maxMs = parseUtcDay(maxAllowed).getTime()
  if (maxMs <= minMs) return firstStart

  const totalDays = Math.max(1, Math.floor((maxMs - minMs) / DAY_MS))
  const isRecent = entryIndex % 5 === 2
  if (isRecent) {
    const recentSpan = Math.min(ctx.profile.recentWindowDays, totalDays)
    const offset = rng.int(0, recentSpan)
    return toIsoDay(new Date(maxMs - offset * DAY_MS))
  }
  const dayOffset = rng.int(0, totalDays)
  return toIsoDay(new Date(minMs + dayOffset * DAY_MS))
}

function buildPostedAt(operationDate: string, rng: Rng): Date {
  const base = parseUtcDay(operationDate).getTime()
  const hourOffset = rng.int(8, 18) * HOUR_MS
  const minuteOffset = rng.int(0, 59) * MINUTE_MS
  return new Date(base + hourOffset + minuteOffset)
}

function buildContractorSnapshot(
  ctx: LedgerGeneratorContext,
  rng: Rng,
  operationDate: string,
  ordinal: number,
  contractorIdOverride?: string | null,
): string {
  const prefix = CONTRACTOR_PREFIXES[ordinal % CONTRACTOR_PREFIXES.length]
  const suffix = CONTRACTOR_SUFFIXES[Math.floor(ordinal / CONTRACTOR_PREFIXES.length) % CONTRACTOR_SUFFIXES.length]
  const nipTail = String(100_000_000 + rng.int(0, 899_999_999))
  const last4 = String(1000 + rng.int(0, 8999))
  const source = ordinal % 2 === 0 ? 'vendor_invoice' : 'payment'
  const contractorId = contractorIdOverride !== undefined
    ? contractorIdOverride
    : seedRecordId(ctx.namespace, 'contractor', ordinal)
  const requestId = `req-perf-${ctx.scopeTag.toLowerCase()}-${String(ordinal + 1).padStart(6, '0')}`
  return JSON.stringify({
    source,
    contractorId,
    name: `${prefix} ${suffix} #${ordinal + 1}`,
    taxId: `PL5${nipTail}`,
    bankAccountMasked: `****${last4}`,
    whitelistCheck: {
      status: 'WHITELISTED',
      checkedAt: `${operationDate}T09:00:00.000Z`,
      requestId,
    },
  })
}

function pickActor(ctx: LedgerGeneratorContext, entryIndex: number): string {
  if (ctx.refs.owners.length > 0) {
    return ctx.refs.owners[entryIndex % ctx.refs.owners.length]
  }
  return seedRecordId(ctx.namespace, 'actor', entryIndex % 4)
}

export function isSalesInvoiceScenario(scenario: JournalEntryScenario): boolean {
  return (
    scenario === 'sales_invoice_vat'
    || scenario === 'sales_invoice_zero_vat'
    || scenario === 'sales_invoice_multiline'
  )
}

export function invoiceSlotOrdinal(entryIndex: number): number {
  const cycle = Math.floor(entryIndex / JOURNAL_ENTRY_CYCLE_LENGTH)
  const slot = entryIndex % JOURNAL_ENTRY_CYCLE_LENGTH
  const slotOffset = slot === 1 ? 0 : slot === 4 ? 1 : 2
  return cycle * 3 + slotOffset
}

export function resolveDocumentNumberForIndex(
  ctx: LedgerGeneratorContext,
  entryIndex: number,
  scenario: JournalEntryScenario = scenarioForIndex(entryIndex),
): { documentNumber: string; isGuaranteedUnique: boolean } {
  const sequenceNumber = ctx.refs.startingSequenceNumber + entryIndex
  if (isSalesInvoiceScenario(scenario) && ctx.refs.linked.mode === 'linked') {
    const invSlot = invoiceSlotOrdinal(entryIndex)
    if (invSlot < ctx.refs.linked.invoices.length) {
      return {
        documentNumber: ctx.refs.linked.invoices[invSlot].invoiceNumber,
        isGuaranteedUnique: false,
      }
    }
    const linkedOrder = ctx.refs.linked.orders[invSlot % ctx.refs.linked.orders.length]
    return {
      documentNumber: linkedOrder.orderNumber,
      isGuaranteedUnique: false,
    }
  }
  const docType =
    scenario === 'opening_balance'
      ? 'BO'
      : scenario === 'period_closing'
        ? 'BZ'
        : scenario === 'reversal_of_supplier'
          ? 'ST'
          : scenario === 'supplier_expense_vat'
            ? 'FZ'
            : scenario === 'fx_bank_settlement'
              ? 'WB'
              : scenario === 'payroll_accrual'
                ? 'LP'
                : scenario === 'cost_reclassification'
                  ? 'PK'
                  : 'FV'
  return {
    documentNumber: documentNumberForIndex(ctx.scopeTag, docType, sequenceNumber),
    isGuaranteedUnique: true,
  }
}

function parsePositiveMoneyOrNull(raw: string, currency: Currency): Money | null {
  const trimmed = raw.trim()
  if (!DECIMAL_INPUT_PATTERN.test(trimmed)) return null
  const money = createMoney(trimmed, currency)
  return isPositiveMoney(money) ? money : null
}

function resolveLinkedInvoiceAmounts(
  invoice: LinkedSalesInvoiceRef,
  baseCurrency: Currency,
  foreignCurrency: Currency,
  rateStr: string,
  fallbackNet: Money,
  fallbackTaxRate: string,
): { net: Money; vat: Money; gross: Money } {
  const invoiceCurrency: Currency =
    invoice.currencyCode === baseCurrency.code
      ? baseCurrency
      : toMoneyCurrency({ code: invoice.currencyCode, decimalPlaces: baseCurrency.decimalPlaces })

  const rawGross = parsePositiveMoneyOrNull(invoice.grandTotalGrossAmount, invoiceCurrency)
  if (!rawGross) {
    const vat =
      fallbackTaxRate === '0'
        ? zeroMoney(baseCurrency)
        : roundMoney(multiplyMoney(fallbackNet, fallbackTaxRate), {
            decimalPlaces: baseCurrency.decimalPlaces,
            mode: 'halfUp',
          })
    return { net: fallbackNet, vat, gross: addMoney(fallbackNet, vat) }
  }

  const convertToBase = (amount: Money): Money => {
    if (amount.currency.code === baseCurrency.code) {
      return roundMoney(amount, { decimalPlaces: baseCurrency.decimalPlaces, mode: 'halfUp' })
    }
    const effectiveRate = amount.currency.code === foreignCurrency.code ? rateStr : '4.25000000'
    return convertMoney(amount, effectiveRate, baseCurrency, {
      decimalPlaces: baseCurrency.decimalPlaces,
      mode: 'halfUp',
    })
  }

  const gross = convertToBase(rawGross)
  if (!isPositiveMoney(gross)) {
    const vat =
      fallbackTaxRate === '0'
        ? zeroMoney(baseCurrency)
        : roundMoney(multiplyMoney(fallbackNet, fallbackTaxRate), {
            decimalPlaces: baseCurrency.decimalPlaces,
            mode: 'halfUp',
          })
    return { net: fallbackNet, vat, gross: addMoney(fallbackNet, vat) }
  }

  const rawTax = parsePositiveMoneyOrNull(invoice.taxTotalAmount, invoiceCurrency)
  const vatCandidate = rawTax ? convertToBase(rawTax) : zeroMoney(baseCurrency)
  const vat = isPositiveMoney(vatCandidate) && vatCandidate.amount.lt(gross.amount)
    ? vatCandidate
    : zeroMoney(baseCurrency)
  const net = subtractMoney(gross, vat)
  return { net, vat, gross }
}

type BuiltEntryArtifact = {
  entry: SqlRow
  lines: SqlRow[]
  dimensions: SqlRow[]
  invoicePostings: SqlRow[]
  invoiceLineRevenueAccounts: SqlRow[]
}

function buildLineRow(input: {
  id: string
  scope: SeedScope
  journalEntryId: string
  accountId: string
  debit: Money
  credit: Money
  currencyId: string
  exchangeRate: string
  amountCurrency: Money
  contractorSnapshot: string | null
}): SqlRow {
  return {
    id: input.id,
    organization_id: input.scope.organizationId,
    tenant_id: input.scope.tenantId,
    journal_entry_id: input.journalEntryId,
    account_id: input.accountId,
    debit: formatLedgerMoney(input.debit),
    credit: formatLedgerMoney(input.credit),
    currency_id: input.currencyId,
    exchange_rate: input.exchangeRate,
    amount_currency: formatLedgerMoney(input.amountCurrency),
    contractor_snapshot: input.contractorSnapshot,
  }
}

function buildDimensionRows(input: {
  ctx: LedgerGeneratorContext
  lineId: string
  writer: LedgerDimensionWriter
  rng: Rng
  createdAt: Date
  tagCount: number
}): SqlRow[] {
  if (!input.ctx.refs.optionalTables.lineDimensions || input.ctx.refs.costCenterIds.length === 0) {
    return []
  }
  const indices = input.rng.distinctIndices(
    input.ctx.refs.costCenterIds.length,
    Math.min(input.tagCount, input.ctx.refs.costCenterIds.length),
    () => input.rng.int(0, input.ctx.refs.costCenterIds.length - 1),
  )
  return indices.map((ccIndex, ordinal) => ({
    id: seedRecordId(input.ctx.namespace, 'line-dimension', input.lineId, LEDGER_DIMENSION_TYPES[0], ordinal),
    journal_entry_line_id: input.lineId,
    dimension_type: LEDGER_DIMENSION_TYPES[0],
    dimension_id: input.ctx.refs.costCenterIds[ccIndex],
    writer: input.writer,
    tenant_id: input.ctx.scope.tenantId,
    organization_id: input.ctx.scope.organizationId,
    created_at: input.createdAt,
  }))
}

export function buildJournalEntryForIndex(
  ctx: LedgerGeneratorContext,
  entryIndex: number,
  accountIndex?: AccountIndex,
): BuiltEntryArtifact {
  const accounts = accountIndex ?? buildAccountIndex(ctx.refs.accounts)
  const rng = createRng(`${ctx.namespace}|entry|${entryIndex}`)
  const baseCurrency = toMoneyCurrency(ctx.refs.baseCurrency)
  const foreignCurrency = toMoneyCurrency(ctx.refs.foreignCurrency)
  const zeroBase = zeroMoney(baseCurrency)
  const scenario = scenarioForIndex(entryIndex)
  const entryType = entryTypeForScenario(scenario)
  const entryId = journalEntryIdForIndex(ctx.namespace, entryIndex)
  const sequenceNumber = ctx.refs.startingSequenceNumber + entryIndex
  const postedBy = pickActor(ctx, entryIndex)

  const lines: SqlRow[] = []
  const dimensions: SqlRow[] = []
  const invoicePostings: SqlRow[] = []
  const invoiceLineRevenueAccounts: SqlRow[] = []

  const addLine = (
    lineOrdinal: number,
    spec: {
      accountId: string
      debit: Money
      credit: Money
      currencyId?: string
      exchangeRate?: string
      amountCurrency?: Money
      contractorSnapshot?: string | null
    },
  ): string => {
    const lineId = seedRecordId(ctx.namespace, 'journal-entry-line', entryIndex, lineOrdinal)
    const primaryAmount = isPositiveMoney(spec.debit) ? spec.debit : spec.credit
    lines.push(
      buildLineRow({
        id: lineId,
        scope: ctx.scope,
        journalEntryId: entryId,
        accountId: spec.accountId,
        debit: spec.debit,
        credit: spec.credit,
        currencyId: spec.currencyId ?? ctx.refs.baseCurrency.id,
        exchangeRate: spec.exchangeRate ?? '1.00000000',
        amountCurrency: spec.amountCurrency ?? primaryAmount,
        contractorSnapshot: spec.contractorSnapshot ?? null,
      }),
    )
    return lineId
  }

  if (scenario === 'reversal_of_supplier' && entryIndex >= 3) {
    const originalIndex = entryIndex - 3
    const original = buildJournalEntryForIndex(ctx, originalIndex, accounts)
    const originalOpDate = String(original.entry.operation_date)
    const periods = ctx.refs.periods
    const firstStart = periods[0]?.startDate ?? ctx.anchorIso
    const lastEnd = periods[periods.length - 1]?.endDate ?? ctx.anchorIso
    const maxAllowed = ctx.anchorIso < lastEnd ? ctx.anchorIso : lastEnd
    const reversalOpDate = clampIsoDay(addDaysToIso(originalOpDate, rng.int(1, 3)), firstStart, maxAllowed)
    const originalPostedAt = original.entry.posted_at instanceof Date ? original.entry.posted_at : parseUtcDay(reversalOpDate)
    const candidatePostedAt = buildPostedAt(reversalOpDate, rng)
    const postedAt =
      candidatePostedAt.getTime() >= originalPostedAt.getTime()
        ? candidatePostedAt
        : new Date(originalPostedAt.getTime() + HOUR_MS)

    original.lines.forEach((origLine, lineOrdinal) => {
      const origDebit = createMoney(String(origLine.debit), baseCurrency)
      const origCredit = createMoney(String(origLine.credit), baseCurrency)
      const origAmountCurrency = createMoney(
        String(origLine.amount_currency),
        String(origLine.currency_id) === ctx.refs.foreignCurrency.id ? foreignCurrency : baseCurrency,
      )
      addLine(lineOrdinal, {
        accountId: String(origLine.account_id),
        debit: origCredit,
        credit: origDebit,
        currencyId: String(origLine.currency_id),
        exchangeRate: String(origLine.exchange_rate),
        amountCurrency: origAmountCurrency,
        contractorSnapshot: typeof origLine.contractor_snapshot === 'string' ? origLine.contractor_snapshot : null,
      })
    })

    assertBalancedEntryLines(lines, baseCurrency)
    return {
      entry: {
        id: entryId,
        organization_id: ctx.scope.organizationId,
        tenant_id: ctx.scope.tenantId,
        sequence_number: sequenceNumber,
        posted_at: postedAt,
        operation_date: reversalOpDate,
        document_type: 'ST',
        document_number: documentNumberForIndex(ctx.scopeTag, 'ST', sequenceNumber),
        document_date: null,
        posted_by: postedBy,
        description: `Reversal of ${String(original.entry.document_number)} (${ctx.scopeTag})`,
        type: 'REVERSAL',
        currency_id: String(original.entry.currency_id),
        exchange_rate: original.entry.exchange_rate ?? null,
        reference_type: 'journal_entry',
        reference_id: String(original.entry.id),
      },
      lines,
      dimensions,
      invoicePostings,
      invoiceLineRevenueAccounts,
    }
  }

  let operationDate = resolveOperationDate(ctx, entryIndex, scenario, rng)
  let documentType = 'PK'
  let documentNumber = documentNumberForIndex(ctx.scopeTag, 'PK', sequenceNumber)
  let documentDate: string | null = null
  let description = `Journal entry ${sequenceNumber}`
  let headerCurrencyId = ctx.refs.baseCurrency.id
  let headerExchangeRate: string | null = null
  let referenceType: string | null = null
  let referenceId: string | null = null
  let entryPostedAt: Date | null = null

  if (scenario === 'opening_balance') {
    documentType = 'BO'
    documentNumber = documentNumberForIndex(ctx.scopeTag, 'BO', sequenceNumber)
    description = `Opening balance transfer ${operationDate.slice(0, 4)} (${ctx.scopeTag})`

    const cashAmount = moneyFromMinorUnits(rng.int(250_000_00, 950_000_00), baseCurrency)
    const bankAmount = moneyFromMinorUnits(rng.int(500_000_00, 2_500_000_00), baseCurrency)
    const fixedAssetAmount = moneyFromMinorUnits(rng.int(1_000_000_00, 4_000_000_00), baseCurrency)
    const totalEquity = sumMoney(baseCurrency, [cashAmount, bankAmount, fixedAssetAmount])

    addLine(0, { accountId: requireAccount(accounts, '100-1', '100').id, debit: cashAmount, credit: zeroBase })
    addLine(1, { accountId: requireAccount(accounts, '130-1', '130').id, debit: bankAmount, credit: zeroBase })
    addLine(2, { accountId: requireAccount(accounts, '010-1', '010').id, debit: fixedAssetAmount, credit: zeroBase })
    addLine(3, { accountId: requireAccount(accounts, '800-1', '800').id, debit: zeroBase, credit: totalEquity })
  } else if (
    scenario === 'sales_invoice_vat'
    || scenario === 'sales_invoice_zero_vat'
    || scenario === 'sales_invoice_multiline'
  ) {
    documentType = 'FV'
    const invSlot = invoiceSlotOrdinal(entryIndex)
    const rateStr = FX_RATE_TABLE[entryIndex % FX_RATE_TABLE.length]
    const fallbackNet = moneyFromMinorUnits(rng.int(25_00, 48_000_00), baseCurrency)
    const fallbackTaxRate =
      scenario === 'sales_invoice_zero_vat'
        ? '0'
        : scenario === 'sales_invoice_multiline'
          ? '0.08'
          : '0.23'

    let netMoney: Money
    let vatMoney: Money
    let grossMoney: Money
    let postedInvoiceId: string | null = null
    let postedContractorId: string | null = null
    let linkedInvoiceLineIds: string[] = []

    if (ctx.refs.linked.mode === 'linked') {
      if (invSlot < ctx.refs.linked.invoices.length) {
        const linkedInvoice = ctx.refs.linked.invoices[invSlot]
        postedInvoiceId = linkedInvoice.id
        postedContractorId = linkedInvoice.contractorId
        linkedInvoiceLineIds = linkedInvoice.lineIds
        documentNumber = linkedInvoice.invoiceNumber
        referenceType = 'sales_invoice'
        referenceId = linkedInvoice.id
        if (linkedInvoice.issueDate) {
          const firstStart = ctx.refs.periods[0]?.startDate ?? ctx.anchorIso
          const lastEnd = ctx.refs.periods[ctx.refs.periods.length - 1]?.endDate ?? ctx.anchorIso
          const maxAllowed = ctx.anchorIso < lastEnd ? ctx.anchorIso : lastEnd
          if (linkedInvoice.issueDate > firstStart && linkedInvoice.issueDate <= maxAllowed) {
            operationDate = linkedInvoice.issueDate
          }
        }
        const resolved = resolveLinkedInvoiceAmounts(
          linkedInvoice,
          baseCurrency,
          foreignCurrency,
          rateStr,
          fallbackNet,
          fallbackTaxRate,
        )
        netMoney = resolved.net
        vatMoney = resolved.vat
        grossMoney = resolved.gross
      } else {
        const linkedOrder = ctx.refs.linked.orders[invSlot % ctx.refs.linked.orders.length]
        documentNumber = linkedOrder.orderNumber
        referenceType = 'sales_order'
        referenceId = linkedOrder.id
        netMoney = fallbackNet
        vatMoney =
          fallbackTaxRate === '0'
            ? zeroBase
            : roundMoney(multiplyMoney(netMoney, fallbackTaxRate), {
                decimalPlaces: baseCurrency.decimalPlaces,
                mode: 'halfUp',
              })
        grossMoney = addMoney(netMoney, vatMoney)
      }
    } else {
      postedInvoiceId = seedRecordId(ctx.namespace, 'sales-invoice', invSlot)
      postedContractorId = seedRecordId(ctx.namespace, 'contractor', invSlot % 64)
      documentNumber = documentNumberForIndex(ctx.scopeTag, 'FV', sequenceNumber)
      referenceType = 'sales_invoice'
      referenceId = postedInvoiceId
      netMoney = fallbackNet
      vatMoney =
        fallbackTaxRate === '0'
          ? zeroBase
          : roundMoney(multiplyMoney(netMoney, fallbackTaxRate), {
              decimalPlaces: baseCurrency.decimalPlaces,
              mode: 'halfUp',
            })
      grossMoney = addMoney(netMoney, vatMoney)
    }

    description = `${REVENUE_DESCRIPTIONS[entryIndex % REVENUE_DESCRIPTIONS.length]} ${documentNumber}`
    const arAccount = pickTypeAccount(accounts, '200', rng, '200-1')
    const vatOutputAccount = requireAccount(accounts, '221-1', '221')
    const snapshot = buildContractorSnapshot(ctx, rng, operationDate, invSlot, postedContractorId)

    addLine(0, {
      accountId: arAccount.id,
      debit: grossMoney,
      credit: zeroBase,
      contractorSnapshot: snapshot,
    })

    const revenueAccountIds: string[] = []
    if (scenario === 'sales_invoice_multiline') {
      const rev1 = pickTypeAccount(accounts, '700', rng, '700-1')
      const rev2 = pickTypeAccount(accounts, '730', rng, '730-1')
      const parts = allocateMoney(netMoney, [60, 40], { decimalPlaces: baseCurrency.decimalPlaces })
      let nextOrdinal = 1
      for (const [idx, part] of parts.entries()) {
        if (!isPositiveMoney(part)) continue
        const targetAcc = idx === 0 ? rev1 : rev2
        addLine(nextOrdinal, { accountId: targetAcc.id, debit: zeroBase, credit: part })
        revenueAccountIds.push(targetAcc.id)
        nextOrdinal += 1
      }
      if (isPositiveMoney(vatMoney)) {
        addLine(nextOrdinal, { accountId: vatOutputAccount.id, debit: zeroBase, credit: vatMoney })
      }
    } else {
      const revAccount = pickTypeAccount(
        accounts,
        scenario === 'sales_invoice_zero_vat' ? '730' : '700',
        rng,
        scenario === 'sales_invoice_zero_vat' ? '730-1' : '700-1',
      )
      addLine(1, { accountId: revAccount.id, debit: zeroBase, credit: netMoney })
      revenueAccountIds.push(revAccount.id)
      if (isPositiveMoney(vatMoney)) {
        addLine(2, { accountId: vatOutputAccount.id, debit: zeroBase, credit: vatMoney })
      }
    }

    entryPostedAt = buildPostedAt(operationDate, rng)
    if (postedInvoiceId && ctx.refs.optionalTables.invoiceGlPostings) {
      invoicePostings.push({
        id: seedRecordId(ctx.namespace, 'sales-invoice-gl-posting', postedInvoiceId),
        organization_id: ctx.scope.organizationId,
        tenant_id: ctx.scope.tenantId,
        sales_invoice_id: postedInvoiceId,
        journal_entry_id: entryId,
        contractor_id: postedContractorId,
        posted_at: entryPostedAt,
        created_at: entryPostedAt,
      })
    }

    if (postedInvoiceId && ctx.refs.optionalTables.invoiceLineRevenueAccounts && revenueAccountIds.length > 0) {
      const targetLineIds =
        ctx.refs.linked.mode === 'linked'
          ? linkedInvoiceLineIds
          : revenueAccountIds.map((_, revIdx) =>
              seedRecordId(ctx.namespace, 'sales-invoice-line', invSlot, revIdx),
            )
      for (const [lineIdx, salesInvoiceLineId] of targetLineIds.entries()) {
        const accountId = revenueAccountIds[lineIdx % revenueAccountIds.length]
        invoiceLineRevenueAccounts.push({
          id: seedRecordId(ctx.namespace, 'sales-invoice-line-rev', salesInvoiceLineId),
          organization_id: ctx.scope.organizationId,
          tenant_id: ctx.scope.tenantId,
          sales_invoice_line_id: salesInvoiceLineId,
          account_id: accountId,
          created_at: entryPostedAt,
        })
      }
    }
  } else if (scenario === 'supplier_expense_vat') {
    documentType = 'FZ'
    documentNumber = documentNumberForIndex(ctx.scopeTag, 'FZ', sequenceNumber)
    const docDateCandidate = addDaysToIso(operationDate, -1)
    if (docDateCandidate >= (ctx.refs.periods[0]?.startDate ?? operationDate)) {
      documentDate = docDateCandidate
    }
    description = `${EXPENSE_DESCRIPTIONS[entryIndex % EXPENSE_DESCRIPTIONS.length]} ${documentNumber}`

    const netMoney = moneyFromMinorUnits(rng.int(40_00, 32_000_00), baseCurrency)
    const vatMoney = roundMoney(multiplyMoney(netMoney, '0.23'), {
      decimalPlaces: baseCurrency.decimalPlaces,
      mode: 'halfUp',
    })
    const grossMoney = addMoney(netMoney, vatMoney)
    const expenseAccount = pickTypeAccount(accounts, entryIndex % 4 === 2 ? '402' : '401', rng, '402-1')
    const vatInputAccount = requireAccount(accounts, '220-1', '220')
    const apAccount = pickTypeAccount(accounts, '210', rng, '210-1')
    const snapshot = buildContractorSnapshot(ctx, rng, operationDate, entryIndex)

    const expenseLineId = addLine(0, { accountId: expenseAccount.id, debit: netMoney, credit: zeroBase })
    if (isPositiveMoney(vatMoney)) {
      addLine(1, { accountId: vatInputAccount.id, debit: vatMoney, credit: zeroBase })
    }
    addLine(isPositiveMoney(vatMoney) ? 2 : 1, {
      accountId: apAccount.id,
      debit: zeroBase,
      credit: grossMoney,
      contractorSnapshot: snapshot,
    })

    entryPostedAt = buildPostedAt(operationDate, rng)
    dimensions.push(
      ...buildDimensionRows({
        ctx,
        lineId: expenseLineId,
        writer: LEDGER_DIMENSION_WRITERS[0],
        rng,
        createdAt: entryPostedAt,
        tagCount: 1 + (entryIndex % 2),
      }),
    )
  } else if (scenario === 'fx_bank_settlement') {
    documentType = 'WB'
    documentNumber = documentNumberForIndex(ctx.scopeTag, 'WB', sequenceNumber)
    const rateStr = FX_RATE_TABLE[entryIndex % FX_RATE_TABLE.length]
    headerCurrencyId = ctx.refs.foreignCurrency.id
    headerExchangeRate = rateStr
    description = `Multi-currency ${ctx.refs.foreignCurrency.code} bank settlement ${documentNumber}`

    const foreignAmount = moneyFromMinorUnits(rng.int(100_00, 15_000_00), foreignCurrency)
    const baseAmount = convertMoney(foreignAmount, rateStr, baseCurrency, {
      decimalPlaces: baseCurrency.decimalPlaces,
      mode: 'halfUp',
    })
    const fxBankAccount = requireAccount(accounts, '130-2', '130')
    const arAccount = pickTypeAccount(accounts, '200', rng, '200-1')

    addLine(0, {
      accountId: fxBankAccount.id,
      debit: baseAmount,
      credit: zeroBase,
      currencyId: ctx.refs.foreignCurrency.id,
      exchangeRate: rateStr,
      amountCurrency: foreignAmount,
    })
    addLine(1, {
      accountId: arAccount.id,
      debit: zeroBase,
      credit: baseAmount,
      currencyId: ctx.refs.foreignCurrency.id,
      exchangeRate: rateStr,
      amountCurrency: foreignAmount,
    })
  } else if (scenario === 'cost_reclassification') {
    documentType = 'PK'
    documentNumber = documentNumberForIndex(ctx.scopeTag, 'PK', sequenceNumber)
    description = `Cost reclassification 4->5 settlement ${documentNumber}`

    const totalCost = moneyFromMinorUnits(rng.int(80_00, 22_000_00), baseCurrency)
    const [opsCost, adminCost] = allocateMoney(totalCost, [70, 30], {
      decimalPlaces: baseCurrency.decimalPlaces,
    })
    const opsAccount = requireAccount(accounts, '500-1', '500')
    const adminAccount = requireAccount(accounts, '550-1', '550')
    const clearingAccount = requireAccount(accounts, '490-1', '490')
    entryPostedAt = buildPostedAt(operationDate, rng)

    let nextOrd = 0
    if (isPositiveMoney(opsCost)) {
      const opsLineId = addLine(nextOrd, { accountId: opsAccount.id, debit: opsCost, credit: zeroBase })
      dimensions.push(
        ...buildDimensionRows({
          ctx,
          lineId: opsLineId,
          writer: LEDGER_DIMENSION_WRITERS[0],
          rng,
          createdAt: entryPostedAt,
          tagCount: 1,
        }),
      )
      nextOrd += 1
    }
    if (isPositiveMoney(adminCost)) {
      const adminLineId = addLine(nextOrd, { accountId: adminAccount.id, debit: adminCost, credit: zeroBase })
      dimensions.push(
        ...buildDimensionRows({
          ctx,
          lineId: adminLineId,
          writer: LEDGER_DIMENSION_WRITERS[0],
          rng,
          createdAt: entryPostedAt,
          tagCount: 1,
        }),
      )
      nextOrd += 1
    }
    addLine(nextOrd, { accountId: clearingAccount.id, debit: zeroBase, credit: totalCost })
  } else if (scenario === 'period_closing') {
    documentType = 'BZ'
    documentNumber = documentNumberForIndex(ctx.scopeTag, 'BZ', sequenceNumber)
    description = `Period closing depreciation & result transfer ${operationDate.slice(0, 7)} (${documentNumber})`

    const depAmount = moneyFromMinorUnits(rng.int(150_00, 12_500_00), baseCurrency)
    const depExpenseAccount = requireAccount(accounts, '400-1', '400')
    const accDepAccount = requireAccount(accounts, '070-1', '070')
    entryPostedAt = buildPostedAt(operationDate, rng)

    const depLineId = addLine(0, { accountId: depExpenseAccount.id, debit: depAmount, credit: zeroBase })
    addLine(1, { accountId: accDepAccount.id, debit: zeroBase, credit: depAmount })

    dimensions.push(
      ...buildDimensionRows({
        ctx,
        lineId: depLineId,
        writer: LEDGER_DIMENSION_WRITERS[1],
        rng,
        createdAt: entryPostedAt,
        tagCount: 1,
      }),
    )
  } else {
    documentType = 'LP'
    documentNumber = documentNumberForIndex(ctx.scopeTag, 'LP', sequenceNumber)
    description = `Monthly payroll and ZUS accrual ${operationDate.slice(0, 7)} (${documentNumber})`

    const grossWages = moneyFromMinorUnits(rng.int(5_000_00, 85_000_00), baseCurrency)
    const socialContrib = roundMoney(multiplyMoney(grossWages, '0.20'), {
      decimalPlaces: baseCurrency.decimalPlaces,
      mode: 'halfUp',
    })
    const totalPayroll = addMoney(grossWages, socialContrib)
    const [netSalaries, zusPayable] = allocateMoney(totalPayroll, [72, 28], {
      decimalPlaces: baseCurrency.decimalPlaces,
    })

    const wagesAccount = requireAccount(accounts, '404-1', '404')
    const socialAccount = requireAccount(accounts, '405-1', '405')
    const salaryPayableAccount = requireAccount(accounts, '230-1', '230')
    const zusAccount = requireAccount(accounts, '225-1', '225')
    entryPostedAt = buildPostedAt(operationDate, rng)

    const wageLineId = addLine(0, { accountId: wagesAccount.id, debit: grossWages, credit: zeroBase })
    addLine(1, { accountId: socialAccount.id, debit: socialContrib, credit: zeroBase })
    addLine(2, { accountId: salaryPayableAccount.id, debit: zeroBase, credit: netSalaries })
    addLine(3, { accountId: zusAccount.id, debit: zeroBase, credit: zusPayable })

    dimensions.push(
      ...buildDimensionRows({
        ctx,
        lineId: wageLineId,
        writer: LEDGER_DIMENSION_WRITERS[0],
        rng,
        createdAt: entryPostedAt,
        tagCount: 1,
      }),
    )
  }

  assertBalancedEntryLines(lines, baseCurrency)
  const postedAt = entryPostedAt ?? buildPostedAt(operationDate, rng)

  return {
    entry: {
      id: entryId,
      organization_id: ctx.scope.organizationId,
      tenant_id: ctx.scope.tenantId,
      sequence_number: sequenceNumber,
      posted_at: postedAt,
      operation_date: operationDate,
      document_type: documentType,
      document_number: documentNumber,
      document_date: documentDate,
      posted_by: postedBy,
      description,
      type: entryType,
      currency_id: headerCurrencyId,
      exchange_rate: headerExchangeRate,
      reference_type: referenceType,
      reference_id: referenceId,
    },
    lines,
    dimensions,
    invoicePostings,
    invoiceLineRevenueAccounts,
  }
}

export function buildJournalEntryBatch(
  ctx: LedgerGeneratorContext,
  startIndex: number,
  endIndex: number,
): GeneratedJournalBatch {
  const safeEnd = Math.min(ctx.journalEntryCount, endIndex)
  const accountIndex = buildAccountIndex(ctx.refs.accounts)
  const batch: GeneratedJournalBatch = {
    rows: {
      journal_entries: [],
      journal_entry_lines: [],
      journal_entry_line_dimensions: [],
      sales_invoice_gl_postings: [],
      sales_invoice_line_revenue_accounts: [],
    },
  }

  for (let index = Math.max(0, startIndex); index < safeEnd; index += 1) {
    const built = buildJournalEntryForIndex(ctx, index, accountIndex)
    batch.rows.journal_entries.push(built.entry)
    batch.rows.journal_entry_lines.push(...built.lines)
    batch.rows.journal_entry_line_dimensions.push(...built.dimensions)
    batch.rows.sales_invoice_gl_postings.push(...built.invoicePostings)
    batch.rows.sales_invoice_line_revenue_accounts.push(...built.invoiceLineRevenueAccounts)
  }

  return batch
}

export function buildIdempotencyReceiptBatch(
  ctx: LedgerGeneratorContext,
  startIndex: number,
  endIndex: number,
): GeneratedReceiptBatch {
  const safeEnd = Math.min(ctx.idempotencyReceiptCount, endIndex)
  const rows: SqlRow[] = []
  const anchorMs = ctx.anchor.getTime()

  for (let index = Math.max(0, startIndex); index < safeEnd; index += 1) {
    const mode = index % 4
    const operation: IdempotentOperation =
      mode === 2 ? 'ledger.accounts.import_default_chart' : 'ledger.accounts.create'
    const actorId = pickActor(ctx, index)
    const account = ctx.refs.accounts[index % ctx.refs.accounts.length]
    const receiptId = idempotencyReceiptIdForIndex(ctx.namespace, index)
    const attemptId = seedRecordId(ctx.namespace, 'idempotency-attempt', index)
    const randomPart = seedRecordId(ctx.namespace, 'idempotency-key', index).replace(/-/g, '')

    const daysBack = mode === 1 ? 3 + (index % 20) : 0
    const reservedAt = new Date(anchorMs - daysBack * DAY_MS - (index % 12) * HOUR_MS)
    const issueDate = toIsoDay(reservedAt)
    const rawKey = `${ctx.refs.idempotencyEpoch}.${issueDate}.${randomPart}`
    const keyHash = hashIdempotencyKey(rawKey)
    const requestPayload =
      operation === 'ledger.accounts.import_default_chart'
        ? { jurisdiction: 'PL' }
        : { number: account.number, accountTypeId: account.accountTypeId }
    const requestDigest = canonicalRequestDigest(operation, requestPayload)

    const isPending = mode === 3
    const isPurged = mode === 1
    const completedAt = isPending ? null : new Date(reservedAt.getTime() + 1500)
    const responseStatus = isPending ? null : operation === 'ledger.accounts.create' ? 201 : 200
    const responseBody =
      isPending || isPurged
        ? null
        : JSON.stringify(
            operation === 'ledger.accounts.create'
              ? { id: account.id, number: account.number }
              : { imported: true, accounts: ctx.refs.accounts.length },
          )
    const responsePurgedAt = isPurged ? new Date(reservedAt.getTime() + 25 * HOUR_MS) : null

    rows.push({
      id: receiptId,
      tenant_id: ctx.scope.tenantId,
      organization_id: ctx.scope.organizationId,
      actor_id: actorId,
      operation,
      key_hash: keyHash,
      key_epoch: ctx.refs.idempotencyEpoch,
      key_issue_date: issueDate,
      request_digest: requestDigest,
      status: isPending ? 'pending' : 'completed',
      attempt_id: attemptId,
      attempt_started_at: reservedAt,
      response_status: responseStatus,
      response_body: responseBody,
      outcome_ref: isPending ? null : account.id,
      reserved_at: reservedAt,
      completed_at: completedAt,
      response_purged_at: responsePurgedAt,
    })
  }

  return { rows }
}
