/** @jest-environment node */
import { createMoney, moneyEquals, sumMoney } from '@open-mercato/shared/lib/money'
import { projectGdprReturnRecord } from '@open-mercato/shared/modules/data-exit'
import { parseAnchorDate } from '@open-mercato/shared/lib/perfSeed'
import ledgerDataExit from '@open-mercato/ledger/modules/ledger/data-exit'
import type { JournalEntryType } from '@open-mercato/ledger/modules/ledger/data/entities'
import { postJournalEntrySchema } from '@open-mercato/ledger/modules/ledger/data/validators'
import { DIMENSION_TYPES, DIMENSION_WRITERS } from '@open-mercato/ledger/modules/ledger_dimensions/data/validators'
import { EMPTY_TURNOVER, type AccountTurnoverUnits } from '@open-mercato/ledger/modules/ledger/lib/accountBalances'
import { accountNumberFitsType, checkTypeNumber } from '@open-mercato/ledger/modules/ledger/lib/accountNumbering'
import { parseAmountUnits, sumAmountUnits } from '@open-mercato/ledger/modules/ledger/lib/decimalAmount'
import { isLineConsistent, resolveLineCurrency } from '@open-mercato/ledger/modules/ledger/lib/lineCurrency'
import {
  assembleTrialBalanceRows,
  isChartConsistent,
  isZeroSum,
  resolveFiscalYear,
} from '@open-mercato/ledger/modules/ledger/lib/trialBalanceRules'
import { buildLedgerCatalog } from '../catalog'
import {
  assertBalancedEntryLines,
  buildIdempotencyReceiptBatch,
  buildJournalEntryBatch,
  deriveScopeTag,
  ledgerNamespace,
  toMoneyCurrency,
} from '../generator'
import {
  LEDGER_PERF_PROFILES,
  resolveCostCenterCount,
  resolveExtraAccountCount,
  resolveIdempotencyReceiptCount,
  resolveJournalEntryCount,
} from '../profile'
import { buildPlaceholderRefs } from '../setup'
import type { LedgerGeneratorContext, LinkedSalesInvoiceRef, LinkedSalesOrderRef } from '../types'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const OTHER_TENANT_ID = '33333333-3333-4333-8333-333333333333'
const OTHER_ORG_ID = '44444444-4444-4444-8444-444444444444'
const ANCHOR_ISO = '2026-11-26'

function makeContext(overrides: {
  tier?: 'XS' | 'S' | 'M' | 'L'
  scale?: number
  seed?: number
  tenantId?: string
  organizationId?: string
  linkedInvoices?: LinkedSalesInvoiceRef[]
  linkedOrders?: LinkedSalesOrderRef[]
} = {}): LedgerGeneratorContext {
  const profile = LEDGER_PERF_PROFILES['perf-v1']
  const tier = overrides.tier ?? 'XS'
  const scale = overrides.scale ?? 0.1
  const seed = overrides.seed ?? 42
  const scope = {
    tenantId: overrides.tenantId ?? TENANT_ID,
    organizationId: overrides.organizationId ?? ORG_ID,
  }
  const anchor = parseAnchorDate(ANCHOR_ISO)
  const namespace = ledgerNamespace({ profile, seed, scope })
  const extraAccountCount = resolveExtraAccountCount(profile, tier, scale)
  const costCenterCount = resolveCostCenterCount(profile, tier, scale)
  const linked =
    overrides.linkedInvoices && overrides.linkedOrders
      ? {
          mode: 'linked' as const,
          invoices: overrides.linkedInvoices,
          orders: overrides.linkedOrders,
          pools: [],
        }
      : undefined
  const refs = buildPlaceholderRefs({
    namespace,
    profile,
    anchor,
    owners: [],
    extraAccountCount,
    costCenterCount,
    linked,
  })
  return {
    profile,
    tier,
    seed,
    anchor,
    anchorIso: ANCHOR_ISO,
    scale,
    scope,
    namespace,
    scopeTag: deriveScopeTag(namespace),
    journalEntryCount: resolveJournalEntryCount(profile, tier, scale),
    idempotencyReceiptCount: resolveIdempotencyReceiptCount(profile, tier, scale),
    refs,
  }
}

describe('ledger perfSeed generator', () => {
  it('is byte-for-byte deterministic and isolates keys across seeds and scopes', () => {
    const ctxA = makeContext({ scale: 0.1, seed: 42 })
    const ctxA2 = makeContext({ scale: 0.1, seed: 42 })
    const ctxB = makeContext({ scale: 0.1, seed: 99 })
    const ctxOtherTenant = makeContext({
      scale: 0.1,
      seed: 42,
      tenantId: OTHER_TENANT_ID,
      organizationId: OTHER_ORG_ID,
    })

    const batchA1 = buildJournalEntryBatch(ctxA, 0, ctxA.journalEntryCount)
    const batchA2 = buildJournalEntryBatch(ctxA2, 0, ctxA2.journalEntryCount)
    const batchB = buildJournalEntryBatch(ctxB, 0, ctxB.journalEntryCount)
    const batchOther = buildJournalEntryBatch(ctxOtherTenant, 0, ctxOtherTenant.journalEntryCount)

    expect(batchA1).toEqual(batchA2)
    expect(batchA1.rows.journal_entries[0].id).not.toBe(batchB.rows.journal_entries[0].id)
    expect(batchA1.rows.journal_entries[0].id).not.toBe(batchOther.rows.journal_entries[0].id)
    expect(batchA1.rows.journal_entries[0].document_number).not.toBe(
      batchOther.rows.journal_entries[0].document_number,
    )

    const receiptsA1 = buildIdempotencyReceiptBatch(ctxA, 0, ctxA.idempotencyReceiptCount)
    const receiptsA2 = buildIdempotencyReceiptBatch(ctxA2, 0, ctxA2.idempotencyReceiptCount)
    const receiptsOther = buildIdempotencyReceiptBatch(ctxOtherTenant, 0, ctxOtherTenant.idempotencyReceiptCount)
    expect(receiptsA1).toEqual(receiptsA2)
    expect(receiptsA1.rows[0].key_hash).not.toBe(receiptsOther.rows[0].key_hash)
  })

  it('interleaves every required state at --tier XS --scale 0.1', () => {
    const ctx = makeContext({ tier: 'XS', scale: 0.1 })
    expect(ctx.journalEntryCount).toBe(20)

    const batch = buildJournalEntryBatch(ctx, 0, ctx.journalEntryCount)
    const entryTypes = new Set(batch.rows.journal_entries.map((row) => String(row.type)))
    expect(entryTypes).toEqual(new Set<JournalEntryType>(['OPENING', 'NORMAL', 'CLOSING', 'REVERSAL']))

    // Foreign-currency FX entries exist
    const fxEntries = batch.rows.journal_entries.filter(
      (row) => row.currency_id === ctx.refs.foreignCurrency.id,
    )
    expect(fxEntries.length).toBeGreaterThanOrEqual(2)

    // Encrypted contractor snapshots exist on counterparty lines
    const snapshotLines = batch.rows.journal_entry_lines.filter(
      (row) => typeof row.contractor_snapshot === 'string' && row.contractor_snapshot.length > 0,
    )
    expect(snapshotLines.length).toBeGreaterThanOrEqual(4)

    // CostCenter dimensions cover both writers ('posting_rules' and 'fixed_assets')
    const dimTypes = new Set(batch.rows.journal_entry_line_dimensions.map((row) => String(row.dimension_type)))
    const dimWriters = new Set(batch.rows.journal_entry_line_dimensions.map((row) => String(row.writer)))
    expect(dimTypes).toEqual(new Set<string>(DIMENSION_TYPES))
    expect(dimWriters).toEqual(new Set<string>(DIMENSION_WRITERS))

    // Invoice GL postings & line revenue accounts populated
    expect(batch.rows.sales_invoice_gl_postings.length).toBeGreaterThanOrEqual(6)
    expect(batch.rows.sales_invoice_line_revenue_accounts.length).toBeGreaterThanOrEqual(6)

    // Idempotency receipts cover pending, completed-live, completed-purged, and both operations
    const receipts = buildIdempotencyReceiptBatch(ctx, 0, ctx.idempotencyReceiptCount)
    expect(receipts.rows.length).toBe(4)
    expect(new Set(receipts.rows.map((r) => r.status))).toEqual(new Set(['pending', 'completed']))
    expect(new Set(receipts.rows.map((r) => r.operation))).toEqual(
      new Set(['ledger.accounts.create', 'ledger.accounts.import_default_chart']),
    )
    expect(receipts.rows.some((r) => r.response_body !== null)).toBe(true)
    expect(receipts.rows.some((r) => r.status === 'completed' && r.response_purged_at !== null)).toBe(true)
  })

  it('enforces strict double-entry Money parity, line currency consistency, schema compliance, and trial balance zero-sum', () => {
    const ctx = makeContext({ tier: 'XS', scale: 0.15 })
    const batch = buildJournalEntryBatch(ctx, 0, ctx.journalEntryCount)
    const baseCurrency = toMoneyCurrency(ctx.refs.baseCurrency)

    // PL numbering rules for every generated account type and account
    const groupById = new Map(ctx.refs.groups.map((g) => [g.id, g]))
    const typeById = new Map(ctx.refs.accountTypes.map((t) => [t.id, t]))
    for (const type of ctx.refs.accountTypes) {
      const group = type.accountGroupId ? groupById.get(type.accountGroupId) : null
      expect(checkTypeNumber(type.number, group)).toBeNull()
    }
    for (const account of ctx.refs.accounts) {
      const type = typeById.get(account.accountTypeId)!
      const group = type.accountGroupId ? groupById.get(type.accountGroupId) : null
      expect(accountNumberFitsType(account.number, type.number, group)).toBe(true)
    }

    // Fiscal periods form valid contiguous 12-month fiscal years
    for (const period of ctx.refs.periods) {
      const fy = resolveFiscalYear(
        ctx.refs.periods.map((p) => ({ id: p.id, startDate: p.startDate, endDate: p.endDate })),
        period.id,
      )
      expect(fy).not.toBeNull()
    }

    const linesByEntryId = new Map<string, typeof batch.rows.journal_entry_lines>()
    for (const line of batch.rows.journal_entry_lines) {
      const key = String(line.journal_entry_id)
      const list = linesByEntryId.get(key) ?? []
      list.push(line)
      linesByEntryId.set(key, list)
    }

    const allDebits = []
    const allCredits = []
    const reversedTargets = new Set<string>()
    const entryById = new Map(batch.rows.journal_entries.map((entry) => [String(entry.id), entry]))

    for (const entry of batch.rows.journal_entries) {
      const entryId = String(entry.id)
      const entryLines = linesByEntryId.get(entryId) ?? []
      const { totalDebit, totalCredit } = assertBalancedEntryLines(entryLines, baseCurrency)
      expect(moneyEquals(totalDebit, totalCredit)).toBe(true)
      allDebits.push(totalDebit)
      allCredits.push(totalCredit)

      // Ledger decimalAmount BigInt parity
      expect(sumAmountUnits(entryLines.map((l) => String(l.debit)))).toBe(
        sumAmountUnits(entryLines.map((l) => String(l.credit))),
      )

      // Line currency resolution and FX consistency check
      for (const line of entryLines) {
        const resolved = resolveLineCurrency(
          {
            currencyId: String(line.currency_id),
            exchangeRate: String(line.exchange_rate),
            amountCurrency: String(line.amount_currency),
            debit: String(line.debit),
            credit: String(line.credit),
          },
          {
            currencyId: String(entry.currency_id),
            exchangeRate: entry.exchange_rate ? String(entry.exchange_rate) : null,
          },
          ctx.refs.baseCurrency.id,
        )
        expect(resolved.ok).toBe(true)
        if (resolved.ok) {
          expect(
            isLineConsistent(
              resolved.value,
              { debit: String(line.debit), credit: String(line.credit) },
              ctx.refs.baseCurrency.decimalPlaces,
            ),
          ).toBe(true)
        }
      }

      if (entry.type === 'REVERSAL') {
        expect(entry.reference_type).toBe('journal_entry')
        const targetId = String(entry.reference_id)
        expect(reversedTargets.has(targetId)).toBe(false)
        reversedTargets.add(targetId)
        const original = entryById.get(targetId)
        expect(original).toBeDefined()
        expect(original?.type).toBe('NORMAL')

        // Original + reversal net to 0 on every account
        const origLines = linesByEntryId.get(targetId) ?? []
        const netByAccount = new Map<string, bigint>()
        for (const l of [...origLines, ...entryLines]) {
          const acc = String(l.account_id)
          const delta = parseAmountUnits(String(l.debit)) - parseAmountUnits(String(l.credit))
          netByAccount.set(acc, (netByAccount.get(acc) ?? 0n) + delta)
        }
        for (const net of netByAccount.values()) {
          expect(net).toBe(0n)
        }
      } else {
        // Non-reversal entries pass postJournalEntrySchema validation verbatim
        const parsed = postJournalEntrySchema.safeParse({
          organizationId: entry.organization_id,
          tenantId: entry.tenant_id,
          operationDate: entry.operation_date,
          documentType: entry.document_type,
          documentNumber: entry.document_number,
          documentDate: entry.document_date,
          description: entry.description,
          type: entry.type,
          currencyId: entry.currency_id,
          exchangeRate: entry.exchange_rate,
          referenceType: entry.reference_type,
          referenceId: entry.reference_id,
          lines: entryLines.map((l) => ({
            accountId: l.account_id,
            debit: l.debit,
            credit: l.credit,
            currencyId: l.currency_id,
            exchangeRate: l.exchange_rate,
            amountCurrency: l.amount_currency,
          })),
        })
        expect(parsed.success).toBe(true)
      }
    }

    // Aggregate scope Money parity
    expect(moneyEquals(sumMoney(baseCurrency, allDebits), sumMoney(baseCurrency, allCredits))).toBe(true)

    // Real ledger trial balance rules parity (assembleTrialBalanceRows + isChartConsistent + isZeroSum)
    const turnovers = new Map<string, AccountTurnoverUnits>()
    let journalTotals: AccountTurnoverUnits = { ...EMPTY_TURNOVER }
    for (const line of batch.rows.journal_entry_lines) {
      const accountId = String(line.account_id)
      const debit = parseAmountUnits(String(line.debit))
      const credit = parseAmountUnits(String(line.credit))
      const prev = turnovers.get(accountId) ?? { ...EMPTY_TURNOVER }
      turnovers.set(accountId, {
        ...prev,
        periodDebit: prev.periodDebit + debit,
        periodCredit: prev.periodCredit + credit,
        ytdDebit: prev.ytdDebit + debit,
        ytdCredit: prev.ytdCredit + credit,
      })
      journalTotals = {
        ...journalTotals,
        periodDebit: journalTotals.periodDebit + debit,
        periodCredit: journalTotals.periodCredit + credit,
        ytdDebit: journalTotals.ytdDebit + debit,
        ytdCredit: journalTotals.ytdCredit + credit,
      }
    }
    expect(isZeroSum(journalTotals)).toBe(true)
    const chartTypes = ctx.refs.accountTypes.map((t) => ({
      id: t.id,
      number: t.number,
      name: t.name,
      normalBalance: t.normalBalance,
    }))
    const chartAccounts = ctx.refs.accounts.map((a) => ({
      id: a.id,
      number: a.number,
      description: a.description,
      accountTypeId: a.accountTypeId,
    }))
    expect(isChartConsistent(chartTypes, chartAccounts, turnovers, journalTotals)).toBe(true)
    const tbRows = assembleTrialBalanceRows(chartTypes, chartAccounts, turnovers, baseCurrency)
    const accountRows = tbRows.filter((row) => row.rowKind === 'account')
    expect(
      moneyEquals(
        sumMoney(baseCurrency, accountRows.map((row) => row.periodDebit)),
        sumMoney(baseCurrency, accountRows.map((row) => row.periodCredit)),
      ),
    ).toBe(true)
  })

  it('handles 0% VAT invoices and zero-amount linked invoices without emitting invalid zero-sided lines', () => {
    const zeroInvoiceId = '55555555-5555-4555-8555-555555555555'
    const zeroVatInvoiceId = '66666666-6666-4666-8666-666666666666'
    const orderId = '77777777-7777-4777-8777-777777777777'
    const lineId1 = '88888888-8888-4888-8888-888888888888'
    const ctx = makeContext({
      tier: 'XS',
      scale: 0.05,
      linkedInvoices: [
        {
          id: zeroInvoiceId,
          invoiceNumber: 'INV-ZERO-001',
          orderId,
          currencyCode: 'PLN',
          subtotalNetAmount: '0.0000',
          taxTotalAmount: '0.0000',
          grandTotalGrossAmount: '0.0000',
          issueDate: '2026-06-15',
          contractorId: null,
          lineIds: [lineId1],
        },
        {
          id: zeroVatInvoiceId,
          invoiceNumber: 'INV-EXPORT-002',
          orderId,
          currencyCode: 'EUR',
          subtotalNetAmount: '1000.00',
          taxTotalAmount: '0.00',
          grandTotalGrossAmount: '1000.00',
          issueDate: '2026-06-16',
          contractorId: null,
          lineIds: [],
        },
      ],
      linkedOrders: [
        { id: orderId, orderNumber: 'ORD-001', customerEntityId: null },
      ],
    })

    const batch = buildJournalEntryBatch(ctx, 0, ctx.journalEntryCount)
    const baseCurrency = toMoneyCurrency(ctx.refs.baseCurrency)

    // Slot 1 uses zeroInvoiceId (falls back cleanly to positive balanced amounts)
    // Slot 4 uses zeroVatInvoiceId (0% VAT -> exactly 2 lines: AR debit + Revenue credit, no 0-VAT line)
    // Slot 7 exceeds linkedInvoices.length (2) -> links to orderId without duplicating sales_invoice_gl_postings!
    expect(batch.rows.sales_invoice_gl_postings.map((p) => p.sales_invoice_id)).toEqual([
      zeroInvoiceId,
      zeroVatInvoiceId,
    ])
    expect(batch.rows.sales_invoice_line_revenue_accounts.map((r) => r.sales_invoice_line_id)).toEqual([
      lineId1,
    ])

    const zeroVatEntry = batch.rows.journal_entries[4]
    expect(zeroVatEntry.document_number).toBe('INV-EXPORT-002')
    const zeroVatLines = batch.rows.journal_entry_lines.filter(
      (line) => line.journal_entry_id === zeroVatEntry.id,
    )
    expect(zeroVatLines).toHaveLength(2)
    assertBalancedEntryLines(zeroVatLines, baseCurrency)

    const fallbackOrderEntry = batch.rows.journal_entries[7]
    expect(fallbackOrderEntry.reference_type).toBe('sales_order')
    expect(fallbackOrderEntry.reference_id).toBe(orderId)

    // Every line across the entire batch satisfies strict balance and one-sided positivity
    const byEntry = new Map<string, typeof batch.rows.journal_entry_lines>()
    for (const l of batch.rows.journal_entry_lines) {
      const list = byEntry.get(String(l.journal_entry_id)) ?? []
      list.push(l)
      byEntry.set(String(l.journal_entry_id), list)
    }
    for (const lines of byEntry.values()) {
      assertBalancedEntryLines(lines, baseCurrency)
    }
  })

  it('keeps posting contractor IDs aligned with journal-line snapshots', () => {
    const ctx = makeContext({ tier: 'XS', scale: 2 })
    const batch = buildJournalEntryBatch(ctx, 0, ctx.journalEntryCount)
    expect(batch.rows.sales_invoice_gl_postings.length).toBeGreaterThan(64)
    for (const posting of batch.rows.sales_invoice_gl_postings) {
      const snapshots = batch.rows.journal_entry_lines.filter((line) =>
        line.journal_entry_id === posting.journal_entry_id && line.contractor_snapshot,
      )
      expect(snapshots.length).toBeGreaterThan(0)
      for (const line of snapshots) {
        expect(JSON.parse(String(line.contractor_snapshot)).contractorId).toBe(posting.contractor_id)
      }
    }
  })

  it('assertBalancedEntryLines throws on unbalanced or zero-sided lines', () => {
    const baseCurrency = toMoneyCurrency({ code: 'PLN', decimalPlaces: 2 })
    expect(() =>
      assertBalancedEntryLines(
        [
          { id: 'a', debit: '100.0000', credit: '0.0000' },
          { id: 'b', debit: '0.0000', credit: '99.9900' },
        ],
        baseCurrency,
      ),
    ).toThrow(/unbalanced journal entry/i)

    expect(() =>
      assertBalancedEntryLines(
        [
          { id: 'a', debit: '0.0000', credit: '0.0000' },
          { id: 'b', debit: '0.0000', credit: '0.0000' },
        ],
        baseCurrency,
      ),
    ).toThrow(/strictly one positive side/i)
  })

  it('guarantees non-empty recent entries at --tier XS --scale 0.1 across seeds', () => {
    for (const seed of [1, 7, 42, 99, 1234]) {
      const ctx = makeContext({ tier: 'XS', scale: 0.1, seed })
      const catalog = buildLedgerCatalog(ctx)
      expect(catalog.journalEntries.recent.length).toBeGreaterThan(0)
    }
  })

  it('emits accurate documentNumbers beyond index 300 and avoids duplicate linked order numbers in searchTerms.unique', () => {
    const inv1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1'
    const ord1 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1'
    const ctx = makeContext({
      tier: 'S',
      scale: 0.2,
      seed: 42,
      linkedInvoices: [
        {
          id: inv1,
          invoiceNumber: 'INV-REAL-001',
          orderId: ord1,
          currencyCode: 'PLN',
          subtotalNetAmount: '1000.00',
          taxTotalAmount: '230.00',
          grandTotalGrossAmount: '1230.00',
          issueDate: '2026-06-15',
          contractorId: null,
          lineIds: [],
        },
      ],
      linkedOrders: [
        { id: ord1, orderNumber: 'ORD-REUSED-001', customerEntityId: null },
      ],
    })
    expect(ctx.journalEntryCount).toBeGreaterThan(300)

    const catalog = buildLedgerCatalog(ctx)
    // No fabricated FV-<scopeTag>-... numbers exist in linked mode
    expect(catalog.journalEntries.documentNumbers.some((doc) => doc.startsWith(`FV-${ctx.scopeTag}-`))).toBe(false)
    expect(catalog.journalEntries.documentNumbers).toContain('INV-REAL-001')
    expect(catalog.journalEntries.documentNumbers).toContain('ORD-REUSED-001')

    // Reused linked order numbers must NOT be listed in searchTerms.unique with expected: 1
    expect(catalog.searchTerms.unique.length).toBeGreaterThan(0)
    expect(catalog.searchTerms.unique.some((item) => item.term === 'ORD-REUSED-001')).toBe(false)
    const uniqueTermsSet = new Set(catalog.searchTerms.unique.map((item) => item.term))
    expect(uniqueTermsSet.size).toBe(catalog.searchTerms.unique.length)
  })

  it('emits contractor_snapshot payloads aligned with data-exit LEDGER_CONTRACTOR_SNAPSHOT_ALLOWED_PATHS', () => {
    const ctx = makeContext({ tier: 'XS', scale: 0.1 })
    const batch = buildJournalEntryBatch(ctx, 0, ctx.journalEntryCount)
    const snapshotLines = batch.rows.journal_entry_lines.filter(
      (row) => typeof row.contractor_snapshot === 'string' && row.contractor_snapshot.length > 0,
    )
    expect(snapshotLines.length).toBeGreaterThan(0)

    const linePolicy = ledgerDataExit.gdprReturn!.entities!['ledger:journal_entry_line']
    for (const line of snapshotLines) {
      const parsed = JSON.parse(String(line.contractor_snapshot)) as Record<string, unknown>
      expect(parsed.bankAccount).toBeUndefined()
      expect(parsed.whiteListStatus).toBeUndefined()
      expect(String(parsed.bankAccountMasked)).toMatch(/^\*{4}\d{4}$/)

      const projection = projectGdprReturnRecord(
        { ...line, contractor_snapshot: parsed },
        linePolicy,
      )
      expect(projection.omittedNestedPaths).toEqual([])
      expect(projection.projected.contractor_snapshot).toEqual(parsed)
    }
  })
})
