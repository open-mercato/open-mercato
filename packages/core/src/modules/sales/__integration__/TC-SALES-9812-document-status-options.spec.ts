import { randomUUID } from 'node:crypto'
import { expect, test, type Page } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { acknowledgeGlobalNotices } from '@open-mercato/core/helpers/integration/auth'
import { expectId, getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  createSalesOrderFixture,
  createSalesQuoteFixture,
  deleteSalesEntityIfExists,
} from '@open-mercato/core/helpers/integration/salesFixtures'

const statusesPath = '/api/sales/order-statuses'

async function documentStatusEditor(page: Page, token: string, url: string, additionalStatuses: { id: string; label: string; value: string }[] = []) {
  const { tenantId, organizationId } = getTokenScope(token)
  await page.context().addCookies([
    { name: 'auth_token', value: token, url },
    { name: 'om_selected_tenant', value: tenantId, url },
    { name: 'om_selected_org', value: organizationId, url },
  ])
  await acknowledgeGlobalNotices(page)
  const items = [{ id: randomUUID(), value: 'sent', label: 'Sent' }, ...additionalStatuses]
  await page.route((url) => url.pathname === statusesPath, (route) => route.fulfill({ json: { items } }))
  const main = page.getByRole('main')
  const statusCard = main.getByRole('button', { name: /^Status .+ Edit$/ })
  const menu = page.getByRole('listbox')
  const openPicker = async () => {
    await statusCard.click()
    await main.getByRole('link', { name: 'Manage statuses', exact: true }).locator('../..').getByRole('combobox').click()
  }
  return { main, statusCard, menu, openPicker }
}

test('TC-SALES-9812: orders exclude Sent and save an available status', async ({ page, request, baseURL }) => {
  const token = await getAuthToken(request, 'admin')
  const changedStatus = { value: `qa_${randomUUID().replaceAll('-', '')}`, label: 'QA order status' }
  let statusId: string | null = null
  let orderId: string | null = null

  try {
    const createdStatus = await apiRequest(request, 'POST', statusesPath, { token, data: changedStatus })
    expect(createdStatus.ok()).toBeTruthy()
    statusId = expectId((await readJsonSafe<{ id?: string }>(createdStatus))?.id, 'Expected a status fixture ID')
    orderId = await createSalesOrderFixture(request, token)
    const { main, statusCard, menu, openPicker } = await documentStatusEditor(page, token, baseURL!, [{ id: statusId, ...changedStatus }])
    await page.goto(`/backend/sales/orders/${orderId}`, { waitUntil: 'domcontentloaded' })
    await openPicker()
    const allowedStatus = menu.getByRole('option', { name: changedStatus.label, exact: true })
    await expect(allowedStatus).toBeVisible()
    await expect(menu.getByRole('option', { name: 'Sent', exact: true })).toHaveCount(0)
    await allowedStatus.click()
    const [saved] = await Promise.all([
      page.waitForResponse((response) =>
        response.request().method() === 'PUT' && new URL(response.url()).pathname === '/api/sales/orders'
      ),
      main.getByRole('button', { name: /^Save\b/ }).click(),
    ])
    expect(saved.ok()).toBeTruthy()
    await expect(statusCard).toContainText(changedStatus.label)
  } finally {
    await deleteSalesEntityIfExists(request, token, '/api/sales/orders', orderId)
    await deleteSalesEntityIfExists(request, token, statusesPath, statusId)
  }
})

test('TC-SALES-9812: quotes offer Sent and cancelling preserves the current status', async ({ page, request, baseURL }) => {
  const token = await getAuthToken(request, 'admin')
  const quoteId = await createSalesQuoteFixture(request, token)
  try {
    const { main, statusCard, menu, openPicker } = await documentStatusEditor(page, token, baseURL!)
    await page.goto(`/backend/sales/quotes/${quoteId}`, { waitUntil: 'domcontentloaded' })
    await openPicker()
    const sent = menu.getByRole('option', { name: 'Sent', exact: true })
    await expect(sent).toBeVisible()
    await sent.click()
    await main.getByRole('button', { name: 'Cancel', exact: true }).filter({ hasNotText: 'Cancel' }).click()
    await expect(statusCard).toBeVisible()
    await expect(statusCard).not.toContainText('Sent')
  } finally {
    await deleteSalesEntityIfExists(request, token, '/api/sales/quotes', quoteId)
  }
})
