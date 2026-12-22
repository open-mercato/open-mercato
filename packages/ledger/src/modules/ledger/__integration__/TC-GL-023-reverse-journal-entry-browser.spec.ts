import { randomUUID } from 'node:crypto'
import { expect, test, type Page } from '@playwright/test'
import { apiRequest } from '@open-mercato/core/helpers/integration/api'
import { ENTERPRISE_GDPR_NOTICE_ACK_COOKIE } from '@open-mercato/shared/lib/enterprise/gdpr-warning'
import {
  createCurrencyFixture,
  deleteCurrenciesEntityIfExists,
  generateUniqueCurrencyCode,
} from '@open-mercato/core/helpers/integration/currenciesFixtures'
import {
  createAccountFixture,
  createAccountTypeFixture,
  createFiscalPeriodFixture,
  seedJournalEntryInDb,
  setLedgerScopeStateInDb,
} from '@open-mercato/core/helpers/integration/ledgerFixtures'
import { createLedgerBrowserFixture } from './ledgerBrowserFixture'

export const integrationMeta = { dependsOnModules: ['audit_logs'] }

function periodAroundToday(): { startDate: string; endDate: string } {
  const now = new Date()
  const year = now.getUTCFullYear()
  const month = now.getUTCMonth()
  const iso = (date: Date) => date.toISOString().slice(0, 10)
  return {
    startDate: iso(new Date(Date.UTC(year, month - 1, 1))),
    endDate: iso(new Date(Date.UTC(year, month + 2, 0))),
  }
}

async function acknowledgeGdprNotice(page: Page, baseURL: string | undefined) {
  await page.context().addCookies([{
    name: ENTERPRISE_GDPR_NOTICE_ACK_COOKIE,
    value: 'ack',
    url: baseURL ?? process.env.BASE_URL ?? 'http://localhost:3000',
    sameSite: 'Lax',
  }])
}

async function openReverseDialog(page: Page) {
  await page.getByTestId('journal-entry-reverse-button').click()
  const dialog = page.getByRole('alertdialog')
  await expect(dialog).toBeVisible()
  return dialog
}

test('reverses a journal entry from its detail page', async ({ page, request, baseURL }) => {
  test.setTimeout(180_000)
  const fixture = await createLedgerBrowserFixture(request, baseURL)
  const { scope, token, headers } = fixture
  const { tenantId, organizationId } = scope
  let currencyId: string | null = null
  try {
    currencyId = await createCurrencyFixture(request, token, {
      code: generateUniqueCurrencyCode(), name: 'QA TC-GL-023 Base Currency', organizationId, tenantId, headers,
    })
    const promote = await apiRequest(request, 'PUT', '/api/currencies/currencies', { token, headers, data: { id: currencyId, isBase: true } })
    expect(promote.status()).toBe(200)

    const period = periodAroundToday()
    const periodId = await createFiscalPeriodFixture(request, token, { ...scope, ...period }, { headers })
    const typeId = await createAccountTypeFixture(request, token, { ...scope, number: '402', name: 'QA services', normalBalance: 'DEBIT' }, { headers })
    const debitId = await createAccountFixture(request, token, { ...scope, number: '402-1', accountTypeId: typeId, description: 'QA services' }, { headers })
    const creditId = await createAccountFixture(request, token, { ...scope, number: '402-2', accountTypeId: typeId, description: 'QA settlements' }, { headers })
    const seed = (sequenceNumber: number, description: string, reference: { referenceType: string; referenceId: string } | null) =>
      seedJournalEntryInDb({
        ...scope, currencyId: currencyId as string, operationDate: period.startDate, sequenceNumber, description,
        ...(reference ?? {}),
        lines: [
          { accountId: debitId, debit: '40.0000', credit: '0' },
          { accountId: creditId, debit: '0', credit: '40.0000' },
        ],
      })
    const manualId = await seed(101, 'QA manual entry', null)
    const invoiceId = await seed(102, 'QA invoice entry', { referenceType: 'sales_invoice', referenceId: randomUUID() })
    const lockedCaseId = await seed(103, 'QA entry for the locked period', null)
    await setLedgerScopeStateInDb({ tenantId, organizationId, attestBaseCurrency: true })

    await fixture.login(page, ['ledger.entries.view'])
    await acknowledgeGdprNotice(page, baseURL)
    await page.goto(`/backend/ledger/journal-entries/${manualId}`)
    const main = page.getByRole('main')
    await expect(main.getByRole('heading', { name: 'Journal entry #101' })).toBeVisible()
    await expect(page.getByTestId('journal-entry-reverse-button')).toHaveCount(0)

    await page.goto('about:blank')
    await page.context().clearCookies()
    await fixture.login(page, ['ledger.entries.view', 'ledger.entries.post', 'audit_logs.view_self'])
    await acknowledgeGdprNotice(page, baseURL)
    await page.goto(`/backend/ledger/journal-entries/${manualId}`)
    await expect(main.getByRole('heading', { name: 'Journal entry #101' })).toBeVisible()
    const manualDialog = await openReverseDialog(page)
    await expect(manualDialog).toContainText('Reverse entry #101?')
    await expect(manualDialog).not.toContainText('source document')
    const reversed = page.waitForResponse((response) => response.url().includes(`/api/ledger/journal-entries/${manualId}/reverse`))
    await manualDialog.getByRole('button', { name: 'Reverse' }).click()
    expect((await reversed).status()).toBe(201)
    await expect(page).not.toHaveURL(new RegExp(`/journal-entries/${manualId}$`))
    await expect(main.getByRole('heading', { name: 'Journal entry #1' })).toBeVisible()
    await expect(main.getByRole('link', { name: '#101' })).toBeVisible()
    await expect(page.getByTestId('journal-entry-reverse-button')).toBeDisabled()
    const reversalId = new URL(page.url()).pathname.split('/').pop() as string
    const [history] = await Promise.all([
      page.waitForResponse((response) => {
        const url = new URL(response.url())
        return response.request().method() === 'GET'
          && url.pathname === '/api/audit_logs/audit-logs/actions'
          && url.searchParams.get('resourceId') === reversalId
      }),
      main.getByRole('button', { name: 'Version History' }).click(),
    ])
    expect(history.status()).toBe(200)
    const historyItems = (await history.json() as { items: Array<{ resourceKind: string; resourceId: string; actionLabel: string }> }).items
    expect(historyItems.map((item) => [item.resourceKind, item.resourceId, item.actionLabel])).toEqual([['ledger.journal_entry', reversalId, 'Reverse journal entry']])
    await expect(page.getByRole('dialog').getByText('Reverse journal entry')).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(page.getByTestId('journal-entry-reverse-hint')).toHaveText('This is a reversal entry; it cannot be reversed.')

    await page.goto(`/backend/ledger/journal-entries/${manualId}`)
    await expect(page.getByTestId('journal-entry-reverse-button')).toBeDisabled()
    await expect(page.getByTestId('journal-entry-reverse-hint')).toHaveText('Already reversed by entry #1.')

    await page.goto(`/backend/ledger/journal-entries/${invoiceId}`)
    await expect(main.getByRole('heading', { name: 'Journal entry #102' })).toBeVisible()
    const invoiceDialog = await openReverseDialog(page)
    await expect(invoiceDialog).toContainText('The reversal does not change the status of the source document (e.g. the invoice stays posted).')
    await invoiceDialog.getByRole('button', { name: 'Cancel' }).click()
    await expect(invoiceDialog).toBeHidden()
    await expect(page.getByTestId('journal-entry-reverse-button')).toBeEnabled()

    const lock = await apiRequest(request, 'POST', `/api/ledger/fiscal-periods/${periodId}/lock`, { token, headers, data: {} })
    expect(lock.status()).toBe(200)
    await page.goto(`/backend/ledger/journal-entries/${lockedCaseId}`)
    await expect(main.getByRole('heading', { name: 'Journal entry #103' })).toBeVisible()
    const lockedDialog = await openReverseDialog(page)
    await lockedDialog.getByRole('button', { name: 'Reverse' }).click()
    await expect(page.getByText('The fiscal period that covers today is locked. Unlock it before reversing this entry.')).toBeVisible()
    await expect(page).toHaveURL(new RegExp(`/journal-entries/${lockedCaseId}$`))
    await expect(page.getByTestId('journal-entry-reverse-button')).toBeEnabled()
  } finally {
    await deleteCurrenciesEntityIfExists(request, token, '/api/currencies/currencies', currencyId, { headers }).catch(() => undefined)
    await fixture.cleanup()
  }
})
