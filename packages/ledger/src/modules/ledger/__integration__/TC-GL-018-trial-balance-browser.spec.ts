import { expect, test } from '@playwright/test'
import { apiRequest } from '@open-mercato/core/helpers/integration/api'
import {
  createCurrencyFixture, deleteCurrenciesEntityIfExists, generateUniqueCurrencyCode,
} from '@open-mercato/core/helpers/integration/currenciesFixtures'
import {
  createAccountFixture, createAccountTypeFixture, createFiscalPeriodFixture, seedJournalEntryInDb, setLedgerScopeStateInDb,
} from '@open-mercato/core/helpers/integration/ledgerFixtures'
import { createLedgerBrowserFixture } from './ledgerBrowserFixture'

const YEAR = 2025

test('reads the trial balance and handles its refusals', async ({ page, browser, request, baseURL }) => {
  test.setTimeout(180_000)
  const fixture = await createLedgerBrowserFixture(request, baseURL)
  const { scope, token, headers } = fixture
  let currencyId: string | null = null
  try {
    const currencyCode = generateUniqueCurrencyCode()
    currencyId = await createCurrencyFixture(request, token, { ...scope, headers, code: currencyCode, name: 'QA TC-GL-018 base' })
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
    const cash1 = await account('101-1', cashType, 'QA cash 1')
    const cash2 = await account('101-2', cashType, 'QA cash 2')
    const payable = await account('201-1', payablesType, 'QA supplier')
    const capital = await account('801-1', capitalType, 'QA share capital')

    let sequence = 0
    const post = (operationDate: string, lines: Array<{ accountId: string; debit: string; credit: string }>) =>
      seedJournalEntryInDb({ ...scope, currencyId: currencyId as string, operationDate, sequenceNumber: (sequence += 1), lines })
    await post(`${YEAR}-01-02`, [
      { accountId: cash1, debit: '1000.0000', credit: '0' },
      { accountId: capital, debit: '0', credit: '1000.0000' },
    ])
    await post(`${YEAR}-03-05`, [
      { accountId: cash2, debit: '250.5000', credit: '0' },
      { accountId: payable, debit: '0', credit: '250.5000' },
    ])

    await fixture.login(page, ['ledger.reports.view', 'ledger.periods.view', 'currencies.view'])
    const main = page.getByRole('main')

    await page.goto('/backend/ledger/reports/trial-balance')
    await expect(main.getByRole('heading', { name: 'Trial balance' })).toBeVisible()
    await expect(main.getByTestId('trial-balance-problem-reporting_not_activated')).toBeVisible()
    await expect(main.getByText('The trial balance is not active yet')).toBeVisible()

    await setLedgerScopeStateInDb({ ...scope, idempotencyKeyRequired: true, attestBaseCurrency: true })

    await page.reload()
    const periodSelect = main.getByRole('combobox', { name: 'Period' })
    await expect(periodSelect).toHaveText(`March ${YEAR}`)
    const cashGroup = main.getByRole('row', { name: /101 QA cash/ }).first()
    await expect(cashGroup).toContainText('2 accounts')
    await expect(main.getByRole('row', { name: /101-2 QA cash 2/ })).toContainText('250.50')
    await expect(main.getByRole('row', { name: /101-1 QA cash 1/ })).toContainText('1,000.00')
    await expect(main.getByTestId('trial-balance-total-period-debit')).toHaveText('250.50')
    await expect(main.getByTestId('trial-balance-total-period-credit')).toHaveText('250.50')
    await expect(main.getByTestId('trial-balance-totals').getByText('Balanced', { exact: true })).toBeVisible()
    await expect(main.getByText(`Amounts in ${currencyCode}`)).toBeVisible()

    await periodSelect.click()
    await page.getByRole('option', { name: `January ${YEAR}` }).click()
    await expect(main.getByTestId('trial-balance-problem-go_live_reporting_unsupported')).toBeVisible()

    let forcedSecondPage = false
    await page.route('**/api/ledger/reports/trial-balance?**', async (route) => {
      const url = new URL(route.request().url())
      if (url.searchParams.get('page') === '1' && !forcedSecondPage) {
        forcedSecondPage = true
        const response = await route.fetch()
        const body = await response.json() as { totalPages: number }
        await route.fulfill({ response, json: { ...body, totalPages: 2 } })
        return
      }
      if (url.searchParams.get('page') === '2') {
        await post(`${YEAR}-03-20`, [
          { accountId: cash2, debit: '10.0000', credit: '0' },
          { accountId: payable, debit: '0', credit: '10.0000' },
        ])
      }
      await route.continue()
    })
    const secondPage = page.waitForResponse((response) =>
      response.url().includes('/api/ledger/reports/trial-balance') && new URL(response.url()).searchParams.get('page') === '2')
    await periodSelect.click()
    await page.getByRole('option', { name: `March ${YEAR}` }).click()
    const stale = await secondPage
    expect(stale.status()).toBe(409)
    expect((await stale.json() as { error: string }).error).toBe('report_changed')
    await expect(main.getByTestId('trial-balance-problem-report_changed')).toBeVisible()
    await main.getByRole('button', { name: 'Refresh report' }).click()
    await expect(main.getByTestId('trial-balance-total-period-debit')).toHaveText('260.50')
    await expect(main.getByTestId('trial-balance-totals').getByText('Balanced', { exact: true })).toBeVisible()
    await page.unroute('**/api/ledger/reports/trial-balance?**')

    const outsider = await browser.newPage({ baseURL })
    try {
      await fixture.login(outsider, ['ledger.periods.view', 'ledger.accounts.view'])
      const reportCalls: string[] = []
      outsider.on('request', (req) => {
        if (req.url().includes('/api/ledger/reports/trial-balance')) reportCalls.push(req.url())
      })
      await outsider.goto('/backend/ledger/accounts')
      await expect(outsider.getByRole('link', { name: 'Trial Balance' })).toHaveCount(0)
      await outsider.goto('/backend/ledger/reports/trial-balance')
      await expect(outsider.getByRole('heading', { name: 'Trial balance' })).toHaveCount(0)
      await expect(outsider.getByText(/access denied|permission|not authorized|don't have access/i).first()).toBeVisible()
      expect(reportCalls).toEqual([])
    } finally {
      await outsider.close()
    }
  } finally {
    if (currencyId) await deleteCurrenciesEntityIfExists(request, token, '/api/currencies/currencies', currencyId, { headers })
    await fixture.cleanup()
  }
})
