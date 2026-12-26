import { readFile } from 'node:fs/promises'
import { expect, test } from '@playwright/test'
import { apiRequest } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import {
  createCurrencyFixture, deleteCurrenciesEntityIfExists, generateUniqueCurrencyCode,
} from '@open-mercato/core/helpers/integration/currenciesFixtures'
import {
  createAccountFixture, createAccountTypeFixture, createFiscalPeriodFixture, seedJournalEntryInDb, setLedgerScopeStateInDb,
} from '@open-mercato/core/helpers/integration/ledgerFixtures'
import { parseAmountUnits } from '../lib/decimalAmount'
import { createLedgerBrowserFixture } from './ledgerBrowserFixture'

const YEAR = 2025

type ReportMoney = { amount: string; currencyCode: string }
type ReportTotals = { periodDebit: ReportMoney; periodCredit: ReportMoney; ytdDebit: ReportMoney; ytdCredit: ReportMoney }
type ReportRow = {
  rowKind: 'type' | 'account'
  accountNumber: string | null
  openingBalance: ReportMoney
  periodDebit: ReportMoney
  periodCredit: ReportMoney
  ytdDebit: ReportMoney
  ytdCredit: ReportMoney
  closingBalance: ReportMoney
}

const AMOUNT_FIELDS = ['openingBalance', 'periodDebit', 'periodCredit', 'ytdDebit', 'ytdCredit', 'closingBalance'] as const

const csvUnits = (cell: string) => parseAmountUnits(cell.replace(',', '.'))

function splitCsvLine(line: string): string[] {
  const cells: string[] = []
  let cell = ''
  let quoted = false
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index]
    if (quoted && char === '"' && line[index + 1] === '"') {
      cell += '"'
      index += 1
    } else if (char === '"') {
      quoted = !quoted
    } else if (char === ';' && !quoted) {
      cells.push(cell)
      cell = ''
    } else {
      cell += char
    }
  }
  cells.push(cell)
  return cells
}

test('exports the trial balance on screen to CSV', async ({ page, request, baseURL }) => {
  test.setTimeout(180_000)
  const fixture = await createLedgerBrowserFixture(request, baseURL)
  const { scope, token, headers } = fixture
  let currencyId: string | null = null
  try {
    const currencyCode = generateUniqueCurrencyCode()
    currencyId = await createCurrencyFixture(request, token, { ...scope, headers, code: currencyCode, name: 'QA TC-GL-025 base' })
    const promote = await apiRequest(request, 'PUT', '/api/currencies/currencies', { token, headers, data: { id: currencyId, isBase: true } })
    expect(promote.status()).toBe(200)

    for (let month = 1; month <= 3; month += 1) {
      const startDate = new Date(Date.UTC(YEAR, month - 1, 1)).toISOString().slice(0, 10)
      const endDate = new Date(Date.UTC(YEAR, month, 0)).toISOString().slice(0, 10)
      await createFiscalPeriodFixture(request, token, { ...scope, startDate, endDate }, { headers })
    }
    const type = (number: string, name: string, normalBalance: 'DEBIT' | 'CREDIT') =>
      createAccountTypeFixture(request, token, { ...scope, number, name, normalBalance }, { headers })
    const account = (number: string, accountTypeId: string, description: string) =>
      createAccountFixture(request, token, { ...scope, number, accountTypeId, description }, { headers })
    const cashType = await type('101', 'QA cash', 'DEBIT')
    const payablesType = await type('201', 'QA payables', 'CREDIT')
    const capitalType = await type('801', 'QA capital', 'CREDIT')
    const cash = await account('101-1', cashType, 'QA cash; main')
    const payable = await account('201-1', payablesType, 'QA supplier')
    const capital = await account('801-1', capitalType, 'QA share capital')

    let sequence = 0
    const post = (operationDate: string, lines: Array<{ accountId: string; debit: string; credit: string }>) =>
      seedJournalEntryInDb({ ...scope, currencyId: currencyId as string, operationDate, sequenceNumber: (sequence += 1), lines })
    await post(`${YEAR}-01-02`, [
      { accountId: cash, debit: '1000.0000', credit: '0' },
      { accountId: capital, debit: '0', credit: '1000.0000' },
    ])
    await post(`${YEAR}-03-05`, [
      { accountId: cash, debit: '250.1234', credit: '0' },
      { accountId: payable, debit: '0', credit: '250.1234' },
    ])
    await setLedgerScopeStateInDb({ ...scope, idempotencyKeyRequired: true, attestBaseCurrency: true })

    await fixture.login(page, ['ledger.reports.view', 'ledger.periods.view', 'currencies.view'])
    const main = page.getByRole('main')
    const reportResponse = page.waitForResponse((response) =>
      response.url().includes('/api/ledger/reports/trial-balance') && response.status() === 200)
    await page.goto('/backend/ledger/reports/trial-balance')
    const report = await (await reportResponse).json() as { totals: ReportTotals; rows: ReportRow[]; totalPages: number }
    expect(report.totalPages).toBe(1)
    expect(report.totals.periodDebit).toEqual({ amount: '250.1234', currencyCode })
    await expect(main.getByRole('combobox', { name: 'Period' })).toHaveText(`March ${YEAR}`)
    await expect(main.getByText(`Amounts in ${currencyCode}`)).toBeVisible()

    const exportButton = main.getByTestId('trial-balance-export-csv')
    await expect(exportButton).toBeEnabled()
    const downloadEvent = page.waitForEvent('download')
    await exportButton.click()
    const download = await downloadEvent
    expect(download.suggestedFilename()).toMatch(new RegExp(`^trial-balance-.+-${YEAR}-03\\.csv$`))
    const bytes = await readFile(await download.path())
    expect([...bytes.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf])
    const lines = bytes.subarray(3).toString('utf8').split('\r\n')
    expect(lines).toContain(`Currency;${currencyCode}`)
    expect(lines.some((line) => line.includes(';"QA cash; main";'))).toBe(true)

    const accounts = lines.filter((line) => line.startsWith('Account;')).map(splitCsvLine)
    const reportAccounts = report.rows.filter((row) => row.rowKind === 'account')
    expect(accounts).toHaveLength(reportAccounts.length)
    for (const source of reportAccounts) {
      const cells = accounts.find((row) => row[1] === source.accountNumber)
      expect(cells, `CSV row for ${source.accountNumber}`).toBeTruthy()
      AMOUNT_FIELDS.forEach((field, offset) => {
        expect((cells as string[])[3 + offset]).toMatch(/^-?\d+,\d{4}$/)
        expect(csvUnits((cells as string[])[3 + offset])).toBe(parseAmountUnits(source[field].amount))
      })
    }

    const total = splitCsvLine(lines.find((line) => line.startsWith('Total;')) ?? '')
    expect(csvUnits(total[4])).toBe(parseAmountUnits(report.totals.periodDebit.amount))
    expect(csvUnits(total[5])).toBe(parseAmountUnits(report.totals.periodCredit.amount))
    expect(csvUnits(total[6])).toBe(parseAmountUnits(report.totals.ytdDebit.amount))
    expect(csvUnits(total[7])).toBe(parseAmountUnits(report.totals.ytdCredit.amount))
    for (const column of [4, 5, 6, 7]) {
      const sum = accounts.reduce((acc, cells) => acc + csvUnits(cells[column] ?? ''), BigInt(0))
      expect(sum).toBe(csvUnits(total[column]))
    }

    await page.context().clearCookies()
    await login(page, 'superadmin')
    const cookieUrl = new URL('/', baseURL).href
    await page.context().addCookies([
      { name: 'om_selected_tenant', value: scope.tenantId, url: cookieUrl },
      { name: 'om_selected_org', value: '__all__', url: cookieUrl },
    ])
    await page.goto('/backend/ledger/reports/trial-balance')
    await expect(main.getByTestId('trial-balance-problem-organization_required')).toBeVisible()
    await expect(main.getByTestId('trial-balance-export-csv')).toHaveCount(0)
  } finally {
    if (currencyId) await deleteCurrenciesEntityIfExists(request, token, '/api/currencies/currencies', currencyId, { headers })
    await fixture.cleanup()
  }
})
