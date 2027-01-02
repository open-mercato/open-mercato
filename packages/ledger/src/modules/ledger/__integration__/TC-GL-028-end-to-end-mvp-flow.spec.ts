import type { MoneyInput } from '@open-mercato/shared/lib/money'
import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { createOrganizationFixture, deleteOrganizationIfExists } from '@open-mercato/core/helpers/integration/authFixtures'
import { deleteCurrenciesEntityIfExists, generateUniqueCurrencyCode } from '@open-mercato/core/helpers/integration/currenciesFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { deleteGeneralEntityIfExists, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  createAccountFixture,
  createAccountTypeFixture,
  createFiscalPeriodFixture,
  seedJournalEntryInDb,
  setLedgerScopeStateInDb,
} from '@open-mercato/core/helpers/integration/ledgerFixtures'

export const integrationMeta = { dependsOnModules: ['ledger_invoices', 'sales'] }

type Scope = { tenantId: string; organizationId: string }

type TrialBalanceRow = {
  accountId: string | null
  periodDebit: MoneyInput
  periodCredit: MoneyInput
  closingBalance: MoneyInput
}

type TrialBalanceBody = {
  zeroSumCheck?: boolean
  totals?: { periodDebit: MoneyInput; periodCredit: MoneyInput }
  rows?: TrialBalanceRow[]
}

function scopedHeaders(scope: Scope): Record<string, string> {
  return {
    Cookie: [
      `om_selected_tenant=${encodeURIComponent(scope.tenantId)}`,
      `om_selected_org=${encodeURIComponent(scope.organizationId)}`,
    ].join('; '),
  }
}

function isoDay(date: Date): string {
  return date.toISOString().slice(0, 10)
}

function mvpPeriods(now: Date): { goLive: { startDate: string; endDate: string }; current: { startDate: string; endDate: string } } {
  const year = now.getUTCFullYear()
  const month = now.getUTCMonth()
  return {
    goLive: {
      startDate: isoDay(new Date(Date.UTC(year, month - 2, 1))),
      endDate: isoDay(new Date(Date.UTC(year, month, 0))),
    },
    current: {
      startDate: isoDay(new Date(Date.UTC(year, month, 1))),
      endDate: isoDay(now),
    },
  }
}

async function createTenant(request: APIRequestContext, token: string, name: string): Promise<string> {
  const response = await apiRequest(request, 'POST', '/api/directory/tenants', { token, data: { name } })
  const body = await readJsonSafe<{ id?: string }>(response)
  expect(response.status(), 'POST /api/directory/tenants should return 201').toBe(201)
  return body?.id as string
}

async function createBaseCurrency(
  request: APIRequestContext,
  token: string,
  scope: Scope,
  headers: Record<string, string>,
): Promise<{ id: string; code: string }> {
  const code = generateUniqueCurrencyCode()
  const response = await apiRequest(request, 'POST', '/api/currencies/currencies', {
    token,
    headers,
    data: { ...scope, code, name: `QA TC-GL-028 ${code}`, symbol: null, isBase: true },
  })
  const body = await readJsonSafe<{ id?: string }>(response)
  expect(response.ok(), `Failed to create currency ${code}: ${response.status()} ${JSON.stringify(body)}`).toBeTruthy()
  return { id: body?.id as string, code }
}

async function createInvoice(
  request: APIRequestContext,
  token: string,
  headers: Record<string, string>,
  input: { currencyCode: string; issueDate: string; invoiceNumber: string },
): Promise<{ id: string; lineIds: string[] }> {
  const line = (name: string) => ({
    name,
    kind: 'product',
    quantity: 1,
    currencyCode: input.currencyCode,
    unitPriceNet: 100,
    unitPriceNetExact: '100.00',
    taxRate: 23,
    taxAmount: 23,
    taxAmountExact: '23.00',
    totalNetAmount: 100,
    totalNetAmountExact: '100.00',
    totalGrossAmount: 123,
    totalGrossAmountExact: '123.00',
  })
  const response = await apiRequest(request, 'POST', '/api/sales/invoices', {
    token,
    headers,
    data: {
      invoiceNumber: input.invoiceNumber,
      issueDate: input.issueDate,
      currencyCode: input.currencyCode,
      lines: [line('QA product A'), line('QA product B')],
      subtotalNetAmountExact: '200.00',
      subtotalNetAmount: 200,
      taxTotalAmountExact: '46.00',
      taxTotalAmount: 46,
      grandTotalNetAmountExact: '200.00',
      grandTotalNetAmount: 200,
      grandTotalGrossAmountExact: '246.00',
      grandTotalGrossAmount: 246,
    },
  })
  const body = await readJsonSafe<{ invoiceId?: string }>(response)
  expect(response.status(), `Failed to create invoice: ${response.status()} ${JSON.stringify(body)}`).toBe(201)
  const id = body?.invoiceId as string
  const lineIds = await withClient(async (client) => {
    const result = await client.query<{ id: string }>(
      'select id from sales_invoice_lines where invoice_id = $1 order by line_number asc, id asc',
      [id],
    )
    return result.rows.map((row) => row.id)
  })
  return { id, lineIds }
}

test.describe('TC-GL-028: end-to-end MVP flow', () => {
  test('posts a sales invoice, reverses its entry and shows both in the account balance and the trial balance', async ({ request }) => {
    const token = await getAuthToken(request, 'superadmin')
    const stamp = randomUUID()
    const today = isoDay(new Date())
    const periods = mvpPeriods(new Date())
    let tenantId: string | null = null
    let organizationId: string | null = null
    let currencyId: string | null = null
    let headers: Record<string, string> = {}

    try {
      tenantId = await createTenant(request, token, `QA TC-GL-028 Tenant ${stamp}`)
      organizationId = await createOrganizationFixture(request, token, {
        name: `QA TC-GL-028 Organization ${stamp}`,
        tenantId,
      })
      const scope = { tenantId, organizationId }
      headers = scopedHeaders(scope)

      const base = await createBaseCurrency(request, token, scope, headers)
      currencyId = base.id
      const money = (amount: string): MoneyInput => ({ amount, currencyCode: base.code })

      await createFiscalPeriodFixture(request, token, { ...scope, ...periods.goLive }, { headers })
      const currentPeriodId = await createFiscalPeriodFixture(request, token, { ...scope, ...periods.current }, { headers })

      const assetTypeId = await createAccountTypeFixture(
        request, token, { ...scope, number: '200', name: 'QA settlements', normalBalance: 'DEBIT' }, { headers },
      )
      const liabilityTypeId = await createAccountTypeFixture(
        request, token, { ...scope, number: '220', name: 'QA tax settlements', normalBalance: 'CREDIT' }, { headers },
      )
      const revenueTypeId = await createAccountTypeFixture(
        request, token, { ...scope, number: '700', name: 'QA sales revenue', normalBalance: 'CREDIT' }, { headers },
      )
      const equityTypeId = await createAccountTypeFixture(
        request, token, { ...scope, number: '800', name: 'QA equity', normalBalance: 'CREDIT' }, { headers },
      )
      const receivableId = await createAccountFixture(
        request, token, { ...scope, number: '200-1', accountTypeId: assetTypeId, description: 'QA receivables' }, { headers },
      )
      const cashId = await createAccountFixture(
        request, token, { ...scope, number: '200-9', accountTypeId: assetTypeId, description: 'QA opening cash' }, { headers },
      )
      const vatId = await createAccountFixture(
        request, token, { ...scope, number: '221-1', accountTypeId: liabilityTypeId, description: 'QA output VAT' }, { headers },
      )
      const revenueId = await createAccountFixture(
        request, token, { ...scope, number: '700-1', accountTypeId: revenueTypeId, description: 'QA revenue' }, { headers },
      )
      const equityId = await createAccountFixture(
        request, token, { ...scope, number: '800-1', accountTypeId: equityTypeId, description: 'QA capital' }, { headers },
      )

      await seedJournalEntryInDb({
        organizationId,
        tenantId,
        currencyId: base.id,
        operationDate: periods.goLive.startDate,
        lines: [
          { accountId: cashId, debit: '1000.0000', credit: '0' },
          { accountId: equityId, debit: '0', credit: '1000.0000' },
        ],
      })
      await setLedgerScopeStateInDb({ tenantId, organizationId, idempotencyKeyRequired: true, attestBaseCurrency: true })

      const settings = await apiRequest(request, 'PUT', '/api/ledger_invoices/settings', {
        token,
        headers,
        data: { receivableAccountId: receivableId, vatOutputAccountId: vatId, roundingAccountId: null, postingEnabled: true, updatedAt: null },
      })
      expect(settings.status(), `PUT settings: ${JSON.stringify(await readJsonSafe(settings))}`).toBe(200)

      const invoiceNumber = `QA/GL/028/${stamp.slice(0, 8)}`
      const invoice = await createInvoice(request, token, headers, {
        currencyCode: base.code,
        issueDate: `${today}T00:00:00.000Z`,
        invoiceNumber,
      })
      const posted = await apiRequest(request, 'POST', `/api/ledger_invoices/postings/${invoice.id}/post`, {
        token,
        headers,
        data: { lineAccounts: invoice.lineIds.map((salesInvoiceLineId) => ({ salesInvoiceLineId, accountId: revenueId })) },
      })
      const postedBody = await readJsonSafe<{ journalEntryId?: string; operationDate?: string }>(posted)
      expect(posted.status(), `post invoice: ${JSON.stringify(postedBody)}`).toBe(200)
      expect(postedBody?.operationDate).toBe(today)
      const invoiceEntryId = postedBody?.journalEntryId as string
      expect(typeof invoiceEntryId).toBe('string')

      const balanceOf = async (accountId: string) => {
        const response = await apiRequest(request, 'GET', `/api/ledger/accounts/${accountId}/balance?asOf=${today}`, { token, headers })
        expect(response.status(), `GET balance of ${accountId}`).toBe(200)
        return readJsonSafe<{ balance?: MoneyInput; currencyId?: string }>(response)
      }
      expect(await balanceOf(receivableId)).toMatchObject({ balance: money('246.0000'), currencyId: base.id })
      expect(await balanceOf(revenueId)).toMatchObject({ balance: money('200.0000') })

      const reversed = await apiRequest(request, 'POST', `/api/ledger/journal-entries/${invoiceEntryId}/reverse`, {
        token,
        headers,
        data: { description: 'QA TC-GL-028 storno' },
      })
      const reversedBody = await readJsonSafe<{ journalEntryId?: string; reversedEntryId?: string; operationDate?: string }>(reversed)
      expect(reversed.status(), `reverse: ${JSON.stringify(reversedBody)}`).toBe(201)
      expect(reversedBody?.reversedEntryId).toBe(invoiceEntryId)
      expect(reversedBody?.operationDate).toBe(today)

      const reversalLines = await withClient(async (client) =>
        (
          await client.query<{ account_id: string; debit: string; credit: string }>(
            'select account_id, debit::text as debit, credit::text as credit from journal_entry_lines where journal_entry_id = $1',
            [reversedBody?.journalEntryId],
          )
        ).rows,
      )
      expect(reversalLines.find((line) => line.account_id === receivableId)).toMatchObject({ debit: '0.0000', credit: '246.0000' })

      expect(await balanceOf(receivableId)).toMatchObject({ balance: money('0.0000') })
      expect(await balanceOf(revenueId)).toMatchObject({ balance: money('0.0000') })

      const trial = await apiRequest(
        request,
        'GET',
        `/api/ledger/reports/trial-balance?periodId=${encodeURIComponent(currentPeriodId)}&page=1&pageSize=100`,
        { token, headers },
      )
      const trialBody = await readJsonSafe<TrialBalanceBody>(trial)
      expect(trial.status(), `trial balance: ${JSON.stringify(trialBody)}`).toBe(200)
      expect(trialBody?.zeroSumCheck).toBe(true)
      expect(trialBody?.totals).toMatchObject({ periodDebit: money('492.0000'), periodCredit: money('492.0000') })
      const rowOf = (accountId: string) => trialBody?.rows?.find((row) => row.accountId === accountId)
      expect(rowOf(receivableId)).toMatchObject({
        periodDebit: money('246.0000'),
        periodCredit: money('246.0000'),
        closingBalance: money('0.0000'),
      })
      expect(rowOf(vatId)).toMatchObject({ periodDebit: money('46.0000'), periodCredit: money('46.0000') })
      expect(rowOf(revenueId)).toMatchObject({ periodDebit: money('200.0000'), periodCredit: money('200.0000') })
    } finally {
      if (tenantId) {
        await withClient(async (client) => {
          await client.query('delete from sales_invoice_line_revenue_accounts where tenant_id = $1', [tenantId])
          await client.query('delete from sales_invoice_gl_postings where tenant_id = $1', [tenantId])
          await client.query('delete from sales_invoice_lines where tenant_id = $1', [tenantId])
          await client.query('delete from sales_invoices where tenant_id = $1', [tenantId])
          await client.query('delete from module_configs where module_id = $1 and tenant_id = $2', ['ledger_invoices', tenantId])
        })
      }
      await deleteCurrenciesEntityIfExists(request, token, '/api/currencies/currencies', currencyId, { headers }).catch(() => undefined)
      await deleteOrganizationIfExists(request, token, organizationId)
      await deleteGeneralEntityIfExists(request, token, '/api/directory/tenants', tenantId)
    }
  })
})
