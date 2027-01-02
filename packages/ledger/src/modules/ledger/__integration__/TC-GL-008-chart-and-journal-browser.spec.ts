import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import {
  createCurrencyFixture, deleteCurrenciesEntityIfExists, generateUniqueCurrencyCode,
} from '@open-mercato/core/helpers/integration/currenciesFixtures'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { acknowledgeGlobalNotices, login } from '@open-mercato/core/helpers/integration/auth'
import {
  createOrganizationFixture, createUserFixture, deleteOrganizationIfExists, deleteUserIfExists,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { expectId } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createAccountFixture, createAccountTypeFixture, seedJournalEntryInDb } from '@open-mercato/core/helpers/integration/ledgerFixtures'
import { createLedgerBrowserFixture } from './ledgerBrowserFixture'

test('manages the chart of accounts', async ({ page, request, baseURL }) => {
  test.slow()
  const fixture = await createLedgerBrowserFixture(request, baseURL)
  try {
    await fixture.login(page, ['ledger.accounts.view', 'ledger.accounts.manage'])
    const main = page.getByRole('main')
    await page.goto('/backend/ledger/account-types')
    await main.getByRole('link', { name: 'New account type', exact: true }).first().click()
    await main.getByRole('group', { name: 'Number *' }).getByRole('textbox').fill('456')
    await main.getByRole('textbox', { name: 'Name *' }).fill('QA Materials')
    await main.getByRole('combobox', { name: 'Normal balance *' }).click()
    await page.getByRole('option', { name: 'Debit', exact: true }).click()
    const [createdType] = await Promise.all([
      page.waitForResponse((response) => response.url().endsWith('/api/ledger/account-types') && response.request().method() === 'POST'),
      main.getByRole('button', { name: 'Create', exact: true }).first().click(),
    ])
    expect(createdType.status()).toBe(201)
    expectId((await createdType.json() as { id?: string }).id, 'Account type ID')
    const typeRow = main.getByRole('row', { name: /QA Materials/ })
    await typeRow.getByRole('button', { name: 'Open actions' }).click()
    await page.getByRole('menuitem', { name: 'Edit', exact: true }).click()
    await expect(main.getByRole('textbox', { name: 'Name *' })).toHaveValue('QA Materials')
    await main.getByRole('textbox', { name: 'Name *' }).fill('QA Renamed Materials')
    await main.getByRole('button', { name: 'Save changes' }).first().click()
    await expect(main.getByRole('row', { name: /QA Renamed Materials/ })).toBeVisible()

    await page.goto('/backend/ledger/accounts')
    await main.getByRole('link', { name: 'New account', exact: true }).first().click()
    const accountTypeOption = 'QA Renamed Materials (456)'
    await expect(main.locator('select option').filter({ hasText: accountTypeOption })).toHaveCount(1)
    await main.getByRole('combobox', { name: /Account type/ }).click()
    await page.getByRole('option', { name: accountTypeOption, exact: true }).click()
    await main.getByRole('group', { name: 'Number *' }).getByRole('textbox').fill('456-01')
    await main.getByRole('textbox', { name: 'Description' }).fill('QA Materials debit')
    const [createdAccount] = await Promise.all([
      page.waitForResponse((response) => response.url().endsWith('/api/ledger/accounts') && response.request().method() === 'POST'),
      main.getByRole('button', { name: 'Create', exact: true }).first().click(),
    ])
    expect(createdAccount.status()).toBe(201)
    expect(createdAccount.request().headers()['idempotency-key']).toMatch(/^\d+\.\d{4}-\d{2}-\d{2}\.[A-Za-z0-9_-]{22,}$/)
    expectId((await createdAccount.json() as { id?: string }).id, 'Debit account ID')
    const accountRow = main.getByRole('row', { name: /QA Materials debit/ })
    await accountRow.getByRole('link', { name: 'Edit', exact: true }).click()
    await expect(main.getByRole('textbox', { name: 'Description' })).toHaveValue('QA Materials debit')
    await main.getByRole('textbox', { name: 'Description' }).fill('QA Stored debit account')
    await main.getByRole('button', { name: 'Save changes' }).first().click()
    await expect(main.getByRole('row', { name: /QA Stored debit account/ })).toBeVisible()
  } finally {
    await fixture.cleanup()
  }
})

test('views the chart and follows a posted journal entry to its reversal', async ({ page: viewer, request, baseURL }) => {
  const fixture = await createLedgerBrowserFixture(request, baseURL)
  let baseCurrencyId: string | null = null
  let foreignCurrencyId: string | null = null
  try {
    const { scope, token, headers } = fixture
    const accountTypeId = await createAccountTypeFixture(request, token, {
      ...scope, number: '456', name: 'QA Renamed Materials', normalBalance: 'DEBIT',
    }, { headers })
    const debitAccountId = await createAccountFixture(request, token, {
      ...scope, accountTypeId, number: '456-01', description: 'QA Stored debit account',
    }, { headers })
    const creditAccountId = await createAccountFixture(request, token, {
      ...scope, accountTypeId, number: '456-02', description: 'QA Stored credit account',
    }, { headers })
    const baseCurrencyCode = generateUniqueCurrencyCode()
    const foreignCurrencyCode = generateUniqueCurrencyCode()
    baseCurrencyId = await createCurrencyFixture(request, token, {
      ...scope, headers, code: baseCurrencyCode, name: 'QA Journal base currency',
    })
    foreignCurrencyId = await createCurrencyFixture(request, token, {
      ...scope, headers, code: foreignCurrencyCode, name: 'QA Journal foreign currency',
    })
    const sequenceNumber = 1
    const foreignLine = { currencyId: foreignCurrencyId, exchangeRate: '4.30001234', amountCurrency: '100.0001' }
    const baseLine = { currencyId: baseCurrencyId, exchangeRate: '1.00000000', amountCurrency: '430.0017' }
    const balance = '430.0017'
    const entryId = await seedJournalEntryInDb({
      ...scope, currencyId: foreignCurrencyId, operationDate: '2034-01-15', sequenceNumber, description: 'QA Browser journal entry',
      lines: [
        { accountId: debitAccountId, debit: balance, credit: '0', originalCurrency: baseLine },
        { accountId: creditAccountId, debit: '0', credit: balance, originalCurrency: foreignLine },
      ],
    })
    const reversalId = await seedJournalEntryInDb({
      ...scope, currencyId: foreignCurrencyId, operationDate: '2034-01-16', sequenceNumber: sequenceNumber + 1,
      description: 'QA Browser reversal', type: 'REVERSAL', referenceType: 'journal_entry', referenceId: entryId,
      lines: [
        { accountId: debitAccountId, debit: '0', credit: balance, originalCurrency: baseLine },
        { accountId: creditAccountId, debit: balance, credit: '0', originalCurrency: foreignLine },
      ],
    })
    const unresolvedCurrencyId = randomUUID()
    const unresolvedLine = { currencyId: unresolvedCurrencyId, exchangeRate: '4.30001234', amountCurrency: '100.0001' }
    const unresolvedEntryId = await seedJournalEntryInDb({
      ...scope, currencyId: unresolvedCurrencyId, operationDate: '2034-01-17', sequenceNumber: sequenceNumber + 2,
      description: 'QA Browser unresolved currency',
      lines: [
        { accountId: debitAccountId, debit: balance, credit: '0', originalCurrency: baseLine },
        { accountId: creditAccountId, debit: '0', credit: balance, originalCurrency: unresolvedLine },
      ],
    })

    await fixture.login(viewer, ['ledger.accounts.view', 'ledger.entries.view'])
    const content = viewer.getByRole('main')
    await viewer.goto('/backend/ledger/account-types')
    await expect(content.getByRole('row', { name: /QA Renamed Materials/ })).toBeVisible()
    await expect(content.getByRole('link', { name: 'New account type' })).toHaveCount(0)
    await expect(content.getByRole('button', { name: 'Open actions' })).toHaveCount(0)

    await viewer.goto('/backend/ledger/accounts')
    await expect(content.getByRole('row', { name: /QA Stored debit account/ })).toBeVisible()
    await expect(content.getByRole('link', { name: 'New account' })).toHaveCount(0)
    await expect(content.getByRole('button', { name: 'Open actions' })).toHaveCount(0)

    await viewer.goto('/backend/ledger/journal-entries')
    const journal = content.getByRole('row', { name: /QA Browser journal entry/ })
    await journal.getByRole('link', { name: String(sequenceNumber), exact: true }).click()
    await expect(content.getByRole('heading', { name: `Journal entry #${sequenceNumber}` })).toBeVisible()
    const table = content.getByRole('table')
    await expect(table.getByRole('columnheader')).toHaveText([
      '#', 'Account', 'Line description', 'Debit', 'Credit', 'Currency', 'Exchange rate', 'Original amount',
    ])
    const debitCells = table.getByRole('row', { name: /QA Stored debit account/ }).getByRole('cell')
    const creditCells = table.getByRole('row', { name: /QA Stored credit account/ }).getByRole('cell')
    const debitAccount = '456-01 QA Stored debit account'
    const creditAccount = '456-02 QA Stored credit account'
    const debitOriginal = [baseCurrencyCode, '1.00000000', '430.0017']
    const creditOriginal = [foreignCurrencyCode, '4.30001234', '100.0001']
    await expect(debitCells).toHaveText(['1', debitAccount, '—', balance, '', ...debitOriginal])
    await expect(creditCells).toHaveText(['2', creditAccount, '—', '', balance, ...creditOriginal])
    await expect(content.getByTestId('journal-entry-total-debit')).toHaveText(balance)
    await expect(content.getByTestId('journal-entry-total-credit')).toHaveText(balance)
    await expect(content.getByTestId('journal-entry-totals').getByText('Balanced', { exact: true })).toBeVisible()
    await expect(content.getByRole('link', { name: 'Open chart of accounts' })).toHaveAttribute('href', '/backend/ledger/accounts')
    await viewer.screenshot({ path: test.info().outputPath('ledger-journal-detail.png') })

    const [detail] = await Promise.all([
      viewer.waitForResponse((response) => {
        const url = new URL(response.url())
        return response.request().method() === 'GET'
          && url.pathname === '/api/ledger/journal-entries'
          && url.searchParams.get('id') === reversalId
      }),
      content.getByRole('link', { name: '#2', exact: true }).click(),
    ])
    await expect(viewer).toHaveURL(new RegExp(reversalId + '$'))
    await expect(content.getByRole('heading', { name: 'Journal entry #2' })).toBeVisible()
    await expect(creditCells).toHaveText(['1', creditAccount, '—', balance, '', ...creditOriginal])
    await expect(debitCells).toHaveText(['2', debitAccount, '—', '', balance, ...debitOriginal])
    await expect(content.getByRole('link', { name: '#1', exact: true })).toHaveAttribute(
      'href', `/backend/ledger/journal-entries/${entryId}`,
    )
    await viewer.screenshot({ path: test.info().outputPath('ledger-journal-reversal.png') })

    expect(detail.status()).toBe(200)
    const detailLines = ((await detail.json()) as { items: Array<{ lines?: Array<{ currencyId: string; currencyCode: string }> }> }).items[0].lines ?? []
    expect(detailLines.map(({ currencyId, currencyCode }) => [currencyId, currencyCode]).sort()).toEqual([
      [baseCurrencyId, baseCurrencyCode],
      [foreignCurrencyId, foreignCurrencyCode],
    ].sort())

    await viewer.goto(`/backend/ledger/journal-entries/${unresolvedEntryId}`)
    await expect(content.getByRole('heading', { name: `Journal entry #${sequenceNumber + 2}` })).toBeVisible()
    await expect(debitCells).toHaveText(['1', debitAccount, '—', balance, '', ...debitOriginal])
    await expect(creditCells).toHaveText(['2', creditAccount, '—', '', balance, unresolvedCurrencyId, '4.30001234', '100.0001'])
  } finally {
    for (const currencyId of [foreignCurrencyId, baseCurrencyId]) {
      await deleteCurrenciesEntityIfExists(request, fixture.token, '/api/currencies/currencies', currencyId, { headers: fixture.headers })
    }
    await fixture.cleanup()
  }
})

test('the chart of accounts lists the selected organization only, and every organization without balances', async ({ page, browser, request, baseURL }) => {
  test.setTimeout(120_000)
  const fixture = await createLedgerBrowserFixture(request, baseURL)
  const { scope, token } = fixture
  const tenantId = scope.tenantId
  const organizationA = scope.organizationId
  let organizationB: string | null = null
  let userId: string | null = null
  try {
    organizationB = await createOrganizationFixture(request, token, { tenantId, parentId: organizationA, name: `Ledger child organization ${randomUUID()}` })
    const headersFor = (organizationId: string) => ({ Cookie: `om_selected_tenant=${tenantId}; om_selected_org=${organizationId}` })
    const typeA = await createAccountTypeFixture(request, token, { tenantId, organizationId: organizationA, number: '457', name: 'QA Scope A', normalBalance: 'DEBIT' }, { headers: headersFor(organizationA) })
    const typeB = await createAccountTypeFixture(request, token, { tenantId, organizationId: organizationB, number: '458', name: 'QA Scope B', normalBalance: 'DEBIT' }, { headers: headersFor(organizationB) })
    const accountA1 = await createAccountFixture(request, token, { tenantId, organizationId: organizationA, accountTypeId: typeA, number: '457-01', description: 'QA Scope A first' }, { headers: headersFor(organizationA) })
    const accountA2 = await createAccountFixture(request, token, { tenantId, organizationId: organizationA, accountTypeId: typeA, number: '457-02', description: 'QA Scope A second' }, { headers: headersFor(organizationA) })
    const accountB = await createAccountFixture(request, token, { tenantId, organizationId: organizationB, accountTypeId: typeB, number: '458-01', description: 'QA Scope B child' }, { headers: headersFor(organizationB) })

    const cookieUrl = new URL('/', baseURL).href
    const select = async (target: typeof page, organization: string) => {
      await target.context().addCookies([
        { name: 'om_selected_tenant', value: tenantId, url: cookieUrl },
        { name: 'om_selected_org', value: organization, url: cookieUrl },
      ])
    }
    const features = ['ledger.accounts.view', 'ledger.accounts.manage', 'ledger.reports.view']

    const stamp = randomUUID()
    const email = `ledger-chart-two-orgs-${stamp}@example.com`
    const password = `Test-${stamp}!`
    userId = await createUserFixture(request, token, { email, password, organizationId: organizationA, roles: [] })
    const acl = await apiRequest(request, 'PUT', '/api/auth/users/acl', {
      token, data: { userId, tenantId, organizations: [organizationA, organizationB], features },
    })
    expect(acl.status()).toBe(200)
    await getAuthToken(page.request, email, password)
    await acknowledgeGlobalNotices(page)
    const balanceCalls: string[] = []
    page.on('request', (req) => {
      if (/\/api\/ledger\/accounts\/[^/]+\/balance/.test(req.url())) balanceCalls.push(req.url())
    })
    const main = page.getByRole('main')

    const accountsListed = page.waitForResponse((response) => /\/api\/ledger\/accounts\?/.test(response.url()) && response.request().method() === 'GET')
    await select(page, organizationA)
    await page.goto('/backend/ledger/accounts')
    const listed = (await (await accountsListed).json() as { items: Array<{ organizationId: string }> }).items
    expect(new Set(listed.map((account) => account.organizationId))).toEqual(new Set([organizationA, organizationB]))
    await expect(main.getByRole('row', { name: /QA Scope A first/ })).toBeVisible()
    await expect(main.getByRole('row', { name: /QA Scope A second/ })).toBeVisible()
    await expect(main.getByRole('row', { name: /QA Scope B child/ })).toHaveCount(0)
    await expect(main.getByText('Showing 2 accounts')).toBeVisible()
    await expect.poll(() => balanceCalls.length).toBeGreaterThanOrEqual(2)
    await page.waitForTimeout(1_000)
    expect(balanceCalls.some((url) => url.includes(accountB))).toBe(false)
    expect(balanceCalls.every((url) => url.includes(accountA1) || url.includes(accountA2))).toBe(true)

    await main.getByRole('button', { name: /^Filters/ }).first().click()
    const typeFilter = page.locator('div.space-y-2').filter({ has: page.locator('div.text-sm.font-medium', { hasText: /^Account type$/ }) }).last()
    await typeFilter.getByRole('combobox').click()
    await expect(page.getByRole('option', { name: '457 QA Scope A', exact: true })).toBeVisible()
    await expect(page.getByRole('option', { name: '458 QA Scope B', exact: true })).toHaveCount(0)
    await page.keyboard.press('Escape')

    await page.goto('/backend/ledger/account-types')
    await expect(main.getByRole('row', { name: /QA Scope A/ })).toBeVisible()
    await expect(main.getByRole('row', { name: /QA Scope B/ })).toHaveCount(0)

    await page.goto('/backend/ledger/accounts/create')
    await expect(main.locator('select option').filter({ hasText: 'QA Scope A (457)' })).toHaveCount(1)
    await expect(main.locator('select option').filter({ hasText: 'QA Scope B (458)' })).toHaveCount(0)

    const unrestricted = await browser.newPage({ baseURL })
    try {
      await login(unrestricted, 'superadmin')
      await select(unrestricted, '__all__')
      const unrestrictedBalanceCalls: string[] = []
      unrestricted.on('request', (req) => {
        if (/\/api\/ledger\/accounts\/[^/]+\/balance/.test(req.url())) unrestrictedBalanceCalls.push(req.url())
      })
      await unrestricted.goto('/backend/ledger/accounts')
      const unrestrictedMain = unrestricted.getByRole('main')
      await expect(unrestrictedMain.getByRole('row', { name: /QA Scope A first/ })).toBeVisible()
      await expect(unrestrictedMain.getByRole('row', { name: /QA Scope B child/ })).toBeVisible()
      await expect(unrestrictedMain.getByRole('columnheader', { name: 'Balance side', exact: true })).toBeVisible()
      await expect(unrestrictedMain.getByRole('columnheader', { name: /^Balance( [A-Z]{3})?$/ })).toHaveCount(0)
      await unrestricted.waitForTimeout(1_500)
      expect(unrestrictedBalanceCalls).toEqual([])

      await unrestricted.goto('/backend/ledger/account-types')
      await unrestrictedMain.getByPlaceholder('Search account types…').fill('QA Scope')
      await expect(unrestrictedMain.getByRole('row', { name: /QA Scope A/ })).toBeVisible()
      await expect(unrestrictedMain.getByRole('row', { name: /QA Scope B/ })).toBeVisible()
      await unrestricted.goto('/backend/ledger/accounts/create')
      await expect(unrestrictedMain.getByTestId('ledger-account-create-organization-required')).toBeVisible()
    } finally {
      await unrestricted.close()
    }
  } finally {
    if (userId) await deleteUserIfExists(request, token, userId)
    if (organizationB) await deleteOrganizationIfExists(request, token, organizationB)
    await fixture.cleanup()
  }
})

