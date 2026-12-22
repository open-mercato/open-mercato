import { expect, test, type APIRequestContext } from '@playwright/test'
import { login, setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { expectId, getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createSalesOrderFixture, deleteSalesEntityIfExists } from '@open-mercato/core/helpers/integration/salesFixtures'
import {
  createRoleFixture,
  createUserFixture,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'

export const integrationMeta = { dependsOnModules: ['sales', 'auth'] }

/**
 * TC-SALES-066 — the order's *Invoices* tab (spec 2026-12-21-sales-invoices-credit-memos-backend-ui).
 *
 * The tab lists the order's invoices and credit memos, rows open the document pages, and the tab
 * is hidden for a user without the invoice view feature.
 */

const INVOICES = '/api/sales/invoices'
const CREDIT_MEMOS = '/api/sales/credit-memos'

async function createDocument(request: APIRequestContext, token: string, path: string, data: Record<string, unknown>) {
  const response = await apiRequest(request, 'POST', path, { token, data })
  expect(response.status(), await response.text()).toBe(201)
  const body = await readJsonSafe<Record<string, unknown>>(response)
  return expectId(body?.invoiceId ?? body?.creditMemoId ?? body?.id, `created ${path}`)
}

async function documentNumber(request: APIRequestContext, token: string, path: string, key: 'invoice' | 'creditMemo') {
  const response = await apiRequest(request, 'GET', path, { token })
  expect(response.status()).toBe(200)
  const body = await readJsonSafe<Record<string, Record<string, string>>>(response)
  return key === 'invoice' ? body?.invoice?.invoiceNumber ?? '' : body?.creditMemo?.creditMemoNumber ?? ''
}

test.describe('TC-SALES-066: order invoices tab', () => {
  test('lists the order billing documents and hides the tab without the view feature', async ({ page, request }) => {
    test.slow()
    const adminToken = await getAuthToken(request, 'admin')
    const scope = getTokenScope(adminToken)
    const stamp = Date.now()
    let orderId: string | null = null
    let invoiceId: string | null = null
    let creditMemoId: string | null = null
    let roleId: string | null = null
    let userId: string | null = null
    try {
      orderId = await createSalesOrderFixture(request, adminToken)
      invoiceId = await createDocument(request, adminToken, INVOICES, {
        orderId,
        currencyCode: 'USD',
        grandTotalGrossAmount: 12.3,
        outstandingAmount: 12.3,
      })
      creditMemoId = await createDocument(request, adminToken, CREDIT_MEMOS, {
        orderId,
        invoiceId,
        currencyCode: 'USD',
        grandTotalGrossAmount: 2.46,
      })
      const invoiceNumber = await documentNumber(request, adminToken, `${INVOICES}/${invoiceId}`, 'invoice')
      const creditMemoNumber = await documentNumber(request, adminToken, `${CREDIT_MEMOS}/${creditMemoId}`, 'creditMemo')

      await login(page, 'admin')
      await page.goto(`/backend/sales/documents/${orderId}?kind=order`, { waitUntil: 'domcontentloaded' })
      const tab = page.getByRole('button', { name: 'Invoices', exact: true })
      await expect(tab).toBeVisible({ timeout: 60_000 })
      await tab.click()
      const section = page.getByTestId('sales-order-billing-documents')
      await expect(section).toBeVisible()
      const invoiceRow = section.getByRole('row').filter({ hasText: invoiceNumber }).filter({ hasNotText: creditMemoNumber })
      await expect(invoiceRow).toBeVisible({ timeout: 60_000 })
      await expect(section.getByRole('row').filter({ hasText: creditMemoNumber })).toBeVisible()
      await section.getByRole('link', { name: creditMemoNumber }).click()
      await expect(page).toHaveURL(new RegExp(`/backend/sales/credit-memos/${creditMemoId}$`))
      await expect(page.getByRole('heading', { name: creditMemoNumber })).toBeVisible({ timeout: 60_000 })

      await page.goto(`/backend/sales/documents/${orderId}?kind=order`, { waitUntil: 'domcontentloaded' })
      await page.getByRole('button', { name: 'Invoices', exact: true }).click()
      await invoiceRow.getByRole('link', { name: invoiceNumber }).click()
      await expect(page).toHaveURL(new RegExp(`/backend/sales/invoices/${invoiceId}$`))

      const email = `qa-sales-invoices-tab-${stamp}@acme.com`
      const password = `QaInvoicesTab1!${stamp}`
      roleId = await createRoleFixture(request, adminToken, { name: `QA Invoices Tab ${stamp}`, tenantId: scope.tenantId ?? undefined })
      await setRoleAclFeatures(request, adminToken, { roleId, features: ['sales.orders.view'] })
      userId = await createUserFixture(request, adminToken, {
        email,
        password,
        organizationId: scope.organizationId!,
        roles: [roleId],
        name: `QA Invoices Tab ${stamp}`,
      })
      await page.context().clearCookies()
      await setAuthSessionCookies(page, await getAuthToken(request, email, password))
      await page.goto(`/backend/sales/orders/${orderId}`, { waitUntil: 'domcontentloaded' })
      await expect(page.getByRole('button', { name: 'Items', exact: true })).toBeVisible({ timeout: 60_000 })
      await expect(page.getByRole('button', { name: 'Invoices', exact: true })).toHaveCount(0)
    } finally {
      await deleteUserIfExists(request, adminToken, userId)
      await deleteRoleIfExists(request, adminToken, roleId)
      await deleteSalesEntityIfExists(request, adminToken, CREDIT_MEMOS, creditMemoId)
      await deleteSalesEntityIfExists(request, adminToken, INVOICES, invoiceId)
      await deleteSalesEntityIfExists(request, adminToken, '/api/sales/orders', orderId)
    }
  })
})
