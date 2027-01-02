import type { TranslateFn } from '@open-mercato/shared/lib/i18n/context'
import { parseAmountUnits } from '../../../lib/decimalAmount'
import {
  buildTrialBalanceCsv,
  csvAmountScale,
  csvTextCell,
  formatCsvAmount,
  orderTrialBalanceRows,
  trialBalanceCsvFilename,
  type TrialBalanceCsvInput,
} from '../trialBalanceCsv'
import type { TrialBalanceApiRow, TrialBalanceTotals } from '../trialBalanceView'

const t = ((_key: string, fallback?: string) => fallback ?? _key) as TranslateFn

type Figures = Pick<TrialBalanceApiRow, 'openingBalance' | 'periodDebit' | 'periodCredit' | 'ytdDebit' | 'ytdCredit' | 'closingBalance'>

function figures(opening: string, periodDebit: string, periodCredit: string, closing: string): Figures {
  return { openingBalance: opening, periodDebit, periodCredit, ytdDebit: periodDebit, ytdCredit: periodCredit, closingBalance: closing }
}

function typeRow(id: string, number: string, description: string, values: Figures): TrialBalanceApiRow {
  return { rowKind: 'type', accountTypeId: id, accountTypeNumber: number, accountId: null, accountNumber: null, description, normalBalance: 'DEBIT', ...values }
}

function accountRow(typeId: string, typeNumber: string, number: string, description: string, values: Figures): TrialBalanceApiRow {
  return { rowKind: 'account', accountTypeId: typeId, accountTypeNumber: typeNumber, accountId: `acc-${number}`, accountNumber: number, description, normalBalance: 'DEBIT', ...values }
}

function report(cashDebit: string, totalDebit: string): { rows: TrialBalanceApiRow[]; totals: TrialBalanceTotals } {
  const cash = figures('1000.0000', cashDebit, '200.0000', '2034.5000')
  const capital = figures('-1000.0000', '200.0000', '1234.5000', '-2034.5000')
  return {
    rows: [
      typeRow('t1', '101', 'Środki pieniężne', cash),
      accountRow('t1', '101', '101-1', 'Kasa; "główna"', cash),
      typeRow('t2', '801', 'Kapitał', capital),
      accountRow('t2', '801', '801-1', '=SUM(A1)', capital),
    ],
    totals: { periodDebit: totalDebit, periodCredit: '1434.5000', ytdDebit: totalDebit, ytdCredit: '1434.5000' },
  }
}

function input(data: { rows: TrialBalanceApiRow[]; totals: TrialBalanceTotals }): TrialBalanceCsvInput {
  return {
    ...data,
    zeroSumCheck: true,
    organizationName: 'Acme Sp. z o.o.',
    periodLabel: 'November 2026',
    periodStart: '2026-11-01',
    periodEnd: '2026-11-30',
    fiscalYearStart: '2026-01-01',
    fiscalYearEnd: '2026-12-31',
    currencyCode: 'PLN',
    generatedAt: new Date('2026-12-02T12:34:56Z'),
  }
}

function parseCsv(text: string): string[][] {
  const rows: string[][] = []
  let row: string[] = []
  let cell = ''
  let quoted = false
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]
    if (quoted) {
      if (char === '"' && text[index + 1] === '"') {
        cell += '"'
        index += 1
      } else if (char === '"') {
        quoted = false
      } else {
        cell += char
      }
    } else if (char === '"') {
      quoted = true
    } else if (char === ';') {
      row.push(cell)
      cell = ''
    } else if (char === '\r' && text[index + 1] === '\n') {
      row.push(cell)
      rows.push(row)
      row = []
      cell = ''
      index += 1
    } else {
      cell += char
    }
  }
  return rows
}

const csvUnits = (cell: string) => parseAmountUnits(cell.replace(',', '.'))

function dataRows(csv: string): { body: string[][]; total: string[] } {
  const rows = parseCsv(csv.slice(1))
  const headerIndex = rows.findIndex((row) => row[0] === 'Row')
  const body = rows.slice(headerIndex + 1, -1)
  return { body, total: rows[rows.length - 1] }
}

describe('trial balance CSV format', () => {
  it('starts with a UTF-8 BOM and separates cells with semicolons and lines with CRLF', () => {
    const csv = buildTrialBalanceCsv(input(report('1234.5000', '1434.5000')), t)
    expect(csv.charCodeAt(0)).toBe(0xfeff)
    expect(csv).toContain('Organization;Acme Sp. z o.o.\r\n')
    expect(csv).toContain('Period;November 2026 (2026-11-01 – 2026-11-30)\r\n')
    expect(csv).toContain('Generated;2026-12-02 12:34 UTC\r\n')
    expect(csv.endsWith('\r\n')).toBe(true)
  })

  it('writes amounts with a decimal comma, no grouping and two decimals', () => {
    expect(formatCsvAmount('1234567.5000', 2)).toBe('1234567,50')
    expect(formatCsvAmount('-2034.5000', 2)).toBe('-2034,50')
    expect(formatCsvAmount('0.0000', 2)).toBe('0,00')
    expect(formatCsvAmount('1234.5678', 4)).toBe('1234,5678')
  })

  it('keeps negative amounts as numbers, without a formula guard', () => {
    const csv = buildTrialBalanceCsv(input(report('1234.5000', '1434.5000')), t)
    expect(csv).toContain(';-1000,00;')
    expect(csv).not.toContain("'-")
  })

  it('quotes text with a semicolon or a quote and neutralizes formulas', () => {
    expect(csvTextCell('Kasa; "główna"')).toBe('"Kasa; ""główna"""')
    expect(csvTextCell('=SUM(A1)')).toBe("'=SUM(A1)")
    expect(csvTextCell('+48 123')).toBe("'+48 123")
    expect(csvTextCell('line\nbreak')).toBe('"line\nbreak"')
    expect(csvTextCell(null)).toBe('')
    expect(csvTextCell(' =SUM(A1)')).toBe("' =SUM(A1)")
    expect(csvTextCell('Kasa;=SUM(A1)')).toBe(`"Kasa;'=SUM(A1)"`)
  })

  it('switches the whole file to four decimals when one amount needs them', () => {
    const plain = report('1234.5000', '1434.5000')
    const precise = report('1234.5678', '1434.5678')
    expect(csvAmountScale(plain.rows, plain.totals)).toBe(2)
    expect(csvAmountScale(precise.rows, precise.totals)).toBe(4)
    const csv = buildTrialBalanceCsv(input(precise), t)
    expect(csv).toContain(';1000,0000;1234,5678;')
    expect(csv).toContain('Total;;;;1434,5678;1434,5000;1434,5678;1434,5000;')
  })

  it('lists each account type before its accounts, as on screen', () => {
    const { rows } = report('1234.5000', '1434.5000')
    const shuffled = [rows[1], rows[0], rows[3], rows[2]]
    expect(orderTrialBalanceRows(shuffled).map((row) => row.accountNumber ?? row.accountTypeNumber)).toEqual(['101', '101-1', '801', '801-1'])
  })

  it('names the file after the organization and the month', () => {
    expect(trialBalanceCsvFilename('bilans-obrotow', 'Łódź Sp. z o.o.', '2026-11-01', '2026-11-30')).toBe('bilans-obrotow-lodz-sp-z-o-o-2026-11.csv')
    expect(trialBalanceCsvFilename('trial-balance', null, '2026-11-01', '2026-11-15')).toBe('trial-balance-2026-11-01_2026-11-15.csv')
  })
})

describe('trial balance CSV file name', () => {
  const name = (organization: string | null) => trialBalanceCsvFilename('bilans-obrotow', organization, '2026-11-01', '2026-11-30')

  it.each([
    ['spaces', 'Acme  Polska   Sp. z o.o.', 'bilans-obrotow-acme-polska-sp-z-o-o-2026-11.csv'],
    ['Polish letters', 'Zakład Żółć Ęą Śń Ćź', 'bilans-obrotow-zaklad-zolc-ea-sn-cz-2026-11.csv'],
    ['characters forbidden in file names', 'A/B:C*D?E"F<G>H|I\\J', 'bilans-obrotow-a-b-c-d-e-f-g-h-i-j-2026-11.csv'],
    ['leading and trailing punctuation', '  "Firma" / ', 'bilans-obrotow-firma-2026-11.csv'],
    ['only forbidden characters', '/:*?"<>|', 'bilans-obrotow-2026-11.csv'],
    ['a non-Latin name', '주식회사', 'bilans-obrotow-2026-11.csv'],
  ])('cleans %s', (_case, organization, expected) => {
    expect(name(organization)).toBe(expected)
  })

  it('cuts a long organization name to 40 characters without a trailing dash', () => {
    const file = name('Przedsiębiorstwo Handlowo Usługowe Export Import Spółka Jawna')
    const organizationPart = file.slice('bilans-obrotow-'.length, -'-2026-11.csv'.length)
    expect(organizationPart.length).toBeLessThanOrEqual(40)
    expect(organizationPart).toBe('przedsiebiorstwo-handlowo-uslugowe-expor')
    expect(file).not.toMatch(/--/)
  })

  it('keeps every name within safe characters and a bounded length', () => {
    const names = ['Acme', 'Zakład Żółć', 'A/B:C*D?E"F<G>H|I', 'x'.repeat(500), '', '   ']
    for (const organization of names) {
      const file = name(organization)
      expect(file).toMatch(/^[a-z0-9-]+(_[0-9-]+)?\.csv$/)
      expect(file.length).toBeLessThanOrEqual(80)
    }
  })
})

describe('trial balance CSV matches the report data', () => {
  const cases: Array<[string, { rows: TrialBalanceApiRow[]; totals: TrialBalanceTotals }]> = [
    ['two-decimal amounts', report('1234.5000', '1434.5000')],
    ['one four-decimal amount', report('1234.5678', '1434.5678')],
  ]

  it.each(cases)('every amount equals the report value (%s)', (_name, data) => {
    const { body, total } = dataRows(buildTrialBalanceCsv(input(data), t))
    const ordered = orderTrialBalanceRows(data.rows)
    expect(body).toHaveLength(ordered.length)
    body.forEach((cells, index) => {
      const source = ordered[index]
      const fields = ['openingBalance', 'periodDebit', 'periodCredit', 'ytdDebit', 'ytdCredit', 'closingBalance'] as const
      fields.forEach((field, offset) => expect(csvUnits(cells[3 + offset])).toBe(parseAmountUnits(source[field])))
    })
    expect(csvUnits(total[4])).toBe(parseAmountUnits(data.totals.periodDebit))
    expect(csvUnits(total[5])).toBe(parseAmountUnits(data.totals.periodCredit))
    expect(csvUnits(total[6])).toBe(parseAmountUnits(data.totals.ytdDebit))
    expect(csvUnits(total[7])).toBe(parseAmountUnits(data.totals.ytdCredit))
  })

  it.each(cases)('the account rows add up to the total line (%s)', (_name, data) => {
    const { body, total } = dataRows(buildTrialBalanceCsv(input(data), t))
    const accounts = body.filter((cells) => cells[0] === 'Account')
    const sum = (column: number) => accounts.reduce((acc, cells) => acc + csvUnits(cells[column]), BigInt(0))
    for (const column of [4, 5, 6, 7]) {
      expect(sum(column)).toBe(csvUnits(total[column]))
    }
  })
})
