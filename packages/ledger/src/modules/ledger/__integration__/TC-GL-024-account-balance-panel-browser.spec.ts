import { expect, test } from '@playwright/test'
import { apiRequest } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import {
  createCurrencyFixture,
  deleteCurrenciesEntityIfExists,
  generateUniqueCurrencyCode,
} from '@open-mercato/core/helpers/integration/currenciesFixtures'
import {
  createAccountFixture,
  createAccountTypeFixture,
  seedJournalEntryInDb,
  setLedgerScopeStateInDb,
} from '@open-mercato/core/helpers/integration/ledgerFixtures'
import { createLedgerBrowserFixture } from './ledgerBrowserFixture'

test('the account card shows the account balance', async ({ page, request, baseURL }) => {
  test.setTimeout(150_000)
  const fixture = await createLedgerBrowserFixture(request, baseURL)
  const { scope, token, headers } = fixture
  const { tenantId, organizationId } = scope
  let currencyId: string | null = null
  try {
    const currencyCode = generateUniqueCurrencyCode()
    currencyId = await createCurrencyFixture(request, token, {
      code: currencyCode, name: 'QA TC-GL-024 Base Currency', organizationId, tenantId, headers,
    })
    const promote = await apiRequest(request, 'PUT', '/api/currencies/currencies', { token, headers, data: { id: currencyId, isBase: true } })
    expect(promote.status()).toBe(200)
    const typeId = await createAccountTypeFixture(request, token, { ...scope, number: '101', name: 'QA assets', normalBalance: 'DEBIT' }, { headers })
    const cashId = await createAccountFixture(request, token, { ...scope, number: '101-1', accountTypeId: typeId, description: 'QA cash' }, { headers })
    const equityTypeId = await createAccountTypeFixture(request, token, { ...scope, number: '801', name: 'QA equity', normalBalance: 'CREDIT' }, { headers })
    const equityId = await createAccountFixture(request, token, { ...scope, number: '801-1', accountTypeId: equityTypeId, description: 'QA capital' }, { headers })
    await seedJournalEntryInDb({
      ...scope, currencyId, operationDate: '2026-01-15',
      lines: [
        { accountId: cashId, debit: '1234.5000', credit: '0' },
        { accountId: equityId, debit: '0', credit: '1234.5000' },
      ],
    })
    await setLedgerScopeStateInDb({ tenantId, organizationId, idempotencyKeyRequired: true, attestBaseCurrency: true })

    await fixture.login(page, ['ledger.accounts.view', 'ledger.accounts.manage', 'ledger.reports.view', 'currencies.view'])
    await page.goto(`/backend/ledger/accounts/${cashId}`)
    const panel = page.getByTestId('account-balance-panel')
    await expect(panel).toBeVisible()
    const value = page.getByTestId('account-balance-value')
    await expect(value).toContainText('Balance as of')
    await expect(value).toContainText('1,234.50')
    await expect(value).toContainText(currencyCode)

    await page.goto('about:blank')
    await page.context().clearCookies()
    await fixture.login(page, ['ledger.accounts.view', 'ledger.accounts.manage'])
    await page.goto(`/backend/ledger/accounts/${cashId}`)
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible()
    await expect(page.getByTestId('account-balance-panel')).toHaveCount(0)

    await page.goto('about:blank')
    await page.context().clearCookies()
    await login(page, 'superadmin')
    const cookieUrl = new URL('/', baseURL).href
    await page.context().addCookies([
      { name: 'om_selected_tenant', value: tenantId, url: cookieUrl },
      { name: 'om_selected_org', value: '__all__', url: cookieUrl },
    ])
    await page.goto(`/backend/ledger/accounts/${cashId}`)
    await expect(page.getByTestId('account-balance-organization-required')).toBeVisible()
    await expect(page.getByTestId('account-balance-value')).toHaveCount(0)
  } finally {
    await deleteCurrenciesEntityIfExists(request, token, '/api/currencies/currencies', currencyId, { headers }).catch(() => undefined)
    await fixture.cleanup()
  }
})
