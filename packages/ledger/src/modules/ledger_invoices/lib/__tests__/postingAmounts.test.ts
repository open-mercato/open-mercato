import { readFileSync } from 'node:fs'
import path from 'node:path'
import {
  buildInvoiceJournalLines,
  exceedsLedgerScale,
  invoiceTotalsBalance,
  isPostableLineKind,
} from '../postingAmounts'

const RECEIVABLE = 'acc-receivable'
const VAT = 'acc-vat'
const REVENUE_A = 'acc-revenue-a'
const REVENUE_B = 'acc-revenue-b'
const accounts = { receivableAccountId: RECEIVABLE, vatOutputAccountId: VAT }

function line(id: string, totalNetAmount: string, taxAmount: string, kind = 'product') {
  return { id, kind, totalNetAmount, taxAmount }
}

describe('invoiceTotalsBalance', () => {
  it('compares exactly where a double would not: 0.1 + 0.2 = 0.3', () => {
    expect(0.1 + 0.2 === 0.3).toBe(false)
    expect(invoiceTotalsBalance({ grandTotalGrossAmount: '0.3' }, [line('l1', '0.1', '0.2')])).toBe(true)
  })

  it('treats trailing zeroes as equal and any difference as unbalanced', () => {
    expect(invoiceTotalsBalance({ grandTotalGrossAmount: '1.2000' }, [line('l1', '1', '0.2')])).toBe(true)
    expect(invoiceTotalsBalance({ grandTotalGrossAmount: '1.2001' }, [line('l1', '1', '0.2')])).toBe(false)
  })
})

describe('exceedsLedgerScale', () => {
  it('accepts four decimal places and trailing zeroes, rejects a fifth significant digit', () => {
    expect(exceedsLedgerScale('12345678901234.5678')).toBe(false)
    expect(exceedsLedgerScale('10.500000')).toBe(false)
    expect(exceedsLedgerScale('10.00001')).toBe(true)
  })
})

describe('buildInvoiceJournalLines', () => {
  it('passes an amount a double cannot hold to the ledger unchanged', () => {
    const big = '12345678901234.5678'
    expect(String(Number(big))).not.toBe(big)
    const result = buildInvoiceJournalLines(
      { grandTotalGrossAmount: big },
      [line('l1', big, '0')],
      new Map([['l1', REVENUE_A]]),
      accounts,
    )
    expect(result).toEqual({
      ok: true,
      lines: [
        { accountId: RECEIVABLE, debit: big },
        { accountId: REVENUE_A, credit: big },
      ],
    })
  })

  it('books 0.1 net and 0.2 tax as exact strings', () => {
    const result = buildInvoiceJournalLines(
      { grandTotalGrossAmount: '0.3' },
      [line('l1', '0.1', '0.2')],
      new Map([['l1', REVENUE_A]]),
      accounts,
    )
    expect(result).toEqual({
      ok: true,
      lines: [
        { accountId: RECEIVABLE, debit: '0.3' },
        { accountId: REVENUE_A, credit: '0.1' },
        { accountId: VAT, credit: '0.2' },
      ],
    })
  })

  it('credits each line on its account, aggregates VAT and omits zero lines', () => {
    const result = buildInvoiceJournalLines(
      { grandTotalGrossAmount: '246.0000' },
      [line('l1', '100.00', '23.00'), line('l2', '0', '0', 'shipping'), line('l3', '100', '23', 'service')],
      new Map([
        ['l1', REVENUE_A],
        ['l2', REVENUE_B],
        ['l3', REVENUE_B],
      ]),
      accounts,
    )
    expect(result).toEqual({
      ok: true,
      lines: [
        { accountId: RECEIVABLE, debit: '246' },
        { accountId: REVENUE_A, credit: '100' },
        { accountId: REVENUE_B, credit: '100' },
        { accountId: VAT, credit: '46' },
      ],
    })
  })

  it('refuses amounts the ledger cannot book', () => {
    const map = new Map([['l1', REVENUE_A]])
    expect(buildInvoiceJournalLines({ grandTotalGrossAmount: '10.00001' }, [line('l1', '10.00001', '0')], map, accounts))
      .toEqual({ ok: false, reason: 'amount_scale' })
    expect(buildInvoiceJournalLines({ grandTotalGrossAmount: '5' }, [line('l1', '-5', '10')], map, accounts))
      .toEqual({ ok: false, reason: 'negative_revenue' })
    expect(buildInvoiceJournalLines({ grandTotalGrossAmount: '5' }, [line('l1', '10', '-5')], map, accounts))
      .toEqual({ ok: false, reason: 'negative_tax' })
    expect(buildInvoiceJournalLines({ grandTotalGrossAmount: '0' }, [line('l1', '0', '0')], map, accounts))
      .toEqual({ ok: false, reason: 'nonpositive_receivable' })
  })

  it('needs at least two non-zero lines', () => {
    expect(buildInvoiceJournalLines({ grandTotalGrossAmount: '5' }, [line('l1', '0', '0')], new Map([['l1', REVENUE_A]]), accounts))
      .toEqual({ ok: false, reason: 'too_few_lines' })
  })
})

describe('line kinds', () => {
  it('posts product, service and shipping lines only', () => {
    expect(['product', 'service', 'shipping'].every(isPostableLineKind)).toBe(true)
    expect(isPostableLineKind('discount')).toBe(false)
    expect(isPostableLineKind('adjustment')).toBe(false)
  })
})

describe('no floating-point conversion', () => {
  it.each(['../postingAmounts.ts', '../../commands/postSalesInvoiceToLedger.ts'])('%s never converts amounts to a number', (file) => {
    const source = readFileSync(path.join(__dirname, file), 'utf8')
    expect(source).not.toMatch(/\bNumber\(|parseFloat\(|parseInt\(|decimalToNumber\(/)
  })
})
