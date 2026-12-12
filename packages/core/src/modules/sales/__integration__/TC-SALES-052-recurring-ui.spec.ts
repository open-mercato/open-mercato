import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext, type APIResponse, type Page } from '@playwright/test'
import { acknowledgeGlobalNotices, login } from '@open-mercato/core/modules/core/__integration__/helpers/auth'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createRoleFixture,
  createUserFixture,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { getTokenContext } from '@open-mercato/core/helpers/integration/generalFixtures'
import { deleteSalesEntityIfExists } from '@open-mercato/core/helpers/integration/salesFixtures'
import { hashAuthToken } from '@open-mercato/core/modules/auth/lib/tokenHash'

/**
 * TC-SALES-052 — recurring billing UI (spec 2026-10-21-sales-recurring-orders, phase 1 step 4).
 *
 * The create form previews the calculated dates and stores the submitted schedule (fixed-length and
 * open-ended), the order detail page shows the schedule
 * and edits it through the recurrence dialog, and the public quote page shows the schedule.
 */

type JsonRecord = Record<string, unknown>

async function readJson(response: APIResponse): Promise<JsonRecord> {
  const raw = await response.text()
  if (!raw) return {}
  try {
    return JSON.parse(raw) as JsonRecord
  } catch {
    return {}
  }
}

function appBaseUrl(): string {
  const baseUrl = new URL(process.env.BASE_URL || 'http://localhost:3000')
  if (baseUrl.hostname === '127.0.0.1') baseUrl.hostname = 'localhost'
  return baseUrl.origin
}

function isoDayFromToday(offsetDays: number): string {
  const date = new Date()
  date.setDate(date.getDate() + offsetDays)
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${date.getFullYear()}-${month}-${day}`
}

async function createDocument(
  request: APIRequestContext,
  token: string,
  resource: 'orders' | 'quotes',
  data: JsonRecord,
): Promise<string> {
  const response = await apiRequest(request, 'POST', `/api/sales/${resource}`, { token, data })
  expect(response.status(), `POST /api/sales/${resource}`).toBe(201)
  return (await readJson(response)).id as string
}

const line = { currencyCode: 'USD', name: 'QA TC-SALES-052 service', quantity: 1, unitPriceNet: 100, unitPriceGross: 123, taxRate: 23 }

async function openQuoteCreateFormWithSchedule(page: Page) {
  await login(page, 'admin')
  const numbered = page.waitForResponse((response) =>
    new URL(response.url()).pathname === '/api/sales/document-numbers' && response.request().method() === 'POST',
  )
  await page.goto('/backend/sales/documents/create?kind=quote', { waitUntil: 'domcontentloaded' })
  expect((await numbered).ok(), 'the create form should generate a document number').toBeTruthy()
  await expect(page.getByTestId('sales-recurrence-fields')).toBeVisible({ timeout: 60_000 })

  const toggle = page.getByTestId('sales-recurrence-toggle')
  await expect(async () => {
    if ((await toggle.getAttribute('data-state')) !== 'checked') await toggle.click()
    await expect(toggle).toHaveAttribute('data-state', 'checked', { timeout: 2_000 })
  }).toPass({ timeout: 30_000 })
  await expect(page.getByTestId('sales-recurrence-period-count')).toHaveValue('12')
}

async function submitQuoteCreateForm(page: Page): Promise<string> {
  const created = page.waitForResponse((response) =>
    new URL(response.url()).pathname === '/api/sales/quotes' && response.request().method() === 'POST',
  )
  await page.getByRole('button', { name: 'Create', exact: true }).last().click()
  const response = await created
  expect(response.status(), 'quote creation should return 201').toBe(201)
  const id = ((await response.json()) as JsonRecord).id
  expect(typeof id, 'quote creation should return an id').toBe('string')
  return id as string
}

async function readQuoteRecurrence(request: APIRequestContext, token: string, quoteId: string): Promise<unknown> {
  const response = await apiRequest(request, 'GET', `/api/sales/quotes?id=${encodeURIComponent(quoteId)}`, { token })
  expect(response.status()).toBe(200)
  const item = (((await readJson(response)).items ?? []) as JsonRecord[]).find((entry) => entry.id === quoteId)
  expect(item, 'the created quote should be readable').toBeTruthy()
  return item?.recurrence
}

test.describe('TC-SALES-052 recurring billing UI', () => {
  test('the create form submits a fixed-length schedule and stores it on the quote', async ({ page, request }) => {
    test.slow()
    const token = await getAuthToken(request, 'admin')
    let quoteId: string | null = null
    try {
      await openQuoteCreateFormWithSchedule(page)
      await page.getByTestId('sales-recurrence-frequency').click()
      await page.getByRole('option', { name: 'Quarterly', exact: true }).click()
      await page.getByTestId('sales-recurrence-period-count').fill('6')
      const preview = page.getByTestId('sales-recurrence-preview')
      await expect(preview).toContainText('First invoice on')
      await expect(preview).toContainText('Ends on')

      quoteId = await submitQuoteCreateForm(page)
      expect(await readQuoteRecurrence(request, token, quoteId)).toMatchObject({
        frequency: 'quarterly',
        periodCount: 6,
      })
    } finally {
      await deleteSalesEntityIfExists(request, token, '/api/sales/quotes', quoteId)
    }
  })

  test('the create form submits an open-ended schedule with no period count', async ({ page, request }) => {
    test.slow()
    const token = await getAuthToken(request, 'admin')
    let quoteId: string | null = null
    try {
      await openQuoteCreateFormWithSchedule(page)
      await page.getByTestId('sales-recurrence-open-ended').click()
      await expect(page.getByTestId('sales-recurrence-preview')).toContainText('No end date')
      await expect(page.getByTestId('sales-recurrence-period-count')).toBeDisabled()

      quoteId = await submitQuoteCreateForm(page)
      expect(await readQuoteRecurrence(request, token, quoteId)).toMatchObject({
        frequency: 'monthly',
        periodCount: null,
      })
    } finally {
      await deleteSalesEntityIfExists(request, token, '/api/sales/quotes', quoteId)
    }
  })

  test('the order detail page shows the schedule and saves an edited one', async ({ page, request }) => {
    test.slow()
    const token = await getAuthToken(request, 'admin')
    let orderId: string | null = null
    try {
      orderId = await createDocument(request, token, 'orders', {
        currencyCode: 'USD',
        lines: [line],
        recurrence: { frequency: 'monthly', startsOn: isoDayFromToday(20), periodCount: 12 },
      })
      await login(page, 'admin')
      await page.goto(`/backend/sales/documents/${orderId}?kind=order`, { waitUntil: 'domcontentloaded' })
      const section = page.getByTestId('sales-recurrence-section')
      await expect(section).toBeVisible({ timeout: 60_000 })
      await expect(page.getByTestId('sales-recurrence-schedule')).toContainText('12 payments')
      await expect(section).toContainText('Scheduled')
      await expect(page.getByText('Grand total (gross) (per month)', { exact: true })).toBeVisible()

      await page.getByTestId('sales-recurrence-edit').click()
      const dialog = page.getByRole('dialog')
      await expect(dialog.getByRole('heading', { name: 'Recurring schedule' })).toBeFocused()
      const toggle = dialog.getByTestId('sales-recurrence-toggle')
      await toggle.click()
      const confirmation = page.getByRole('alertdialog', { name: 'Remove the recurring schedule?' })
      await expect(confirmation.getByRole('button', { name: 'Cancel', exact: true })).toBeFocused()
      await page.keyboard.press('Escape')
      await expect(confirmation).toBeHidden()
      await expect(toggle).toHaveAttribute('aria-checked', 'true')

      const periodCount = dialog.getByTestId('sales-recurrence-period-count')
      await periodCount.fill('6')

      const frequency = dialog.getByTestId('sales-recurrence-frequency')
      await frequency.click()
      const options = page.getByRole('listbox')
      await expect(options).toBeVisible()
      await page.keyboard.press('Escape')
      await expect(options).toBeHidden()
      await expect(dialog).toBeVisible()
      await expect(periodCount).toHaveValue('6')

      await expect(dialog.getByTestId('sales-recurrence-preview')).toContainText('Ends on')
      await periodCount.press('ControlOrMeta+Enter')

      await expect(page.getByTestId('sales-recurrence-schedule')).toContainText('6 payments', { timeout: 30_000 })
      const stored = await apiRequest(request, 'GET', `/api/sales/orders?id=${orderId}`, { token })
      const item = (((await readJson(stored)).items ?? []) as JsonRecord[])[0]
      expect(item.recurrence).toMatchObject({ periodCount: 6, scheduleVersion: 2 })

      await page.getByTestId('sales-recurrence-edit').click()
      await toggle.click()
      await confirmation.getByRole('button', { name: 'Remove schedule' }).click()
      await expect(dialog).toBeVisible()
      await expect(toggle).toHaveAttribute('aria-checked', 'false')
      await dialog.getByRole('button', { name: 'Remove schedule' }).click()
      await expect(section).toContainText('This order is billed once.')
      await expect(page.getByText('Grand total (gross) (per month)', { exact: true })).toHaveCount(0)
    } finally {
      await deleteSalesEntityIfExists(request, token, '/api/sales/orders', orderId)
    }
  })

  test('the public quote page keeps the schedule visible when acceptance closes', async ({ page, request }) => {
    test.slow()
    const token = await getAuthToken(request, 'admin')
    const publicToken = randomUUID()
    let quoteId: string | null = null
    try {
      quoteId = await createDocument(request, token, 'quotes', {
        currencyCode: 'USD',
        recurrence: { frequency: 'quarterly', startsOn: isoDayFromToday(15), periodCount: 8 },
      })
      const lineResponse = await apiRequest(request, 'POST', '/api/sales/quote-lines', { token, data: { quoteId, ...line } })
      expect(lineResponse.status()).toBe(201)
      await withClient(async (client) => {
        const result = await client.query(
          `update sales_quotes set acceptance_token = $2, status = 'sent', updated_at = now() where id = $1`,
          [quoteId, hashAuthToken(publicToken)],
        )
        expect(result.rowCount).toBe(1)
      })

      await page.goto(`/quote/${publicToken}`, { waitUntil: 'domcontentloaded' })
      const schedule = page.getByTestId('public-quote-recurrence')
      await expect(schedule).toBeVisible({ timeout: 60_000 })
      await expect(schedule).toContainText('Quarterly from')
      await expect(schedule).toContainText('8 payments')
      await expect(page.getByText('Total (per quarter)', { exact: true })).toBeVisible()
      const accept = page.getByRole('button', { name: 'Accept quote' })
      await expect(accept).toBeVisible()

      await withClient(async (client) => {
        const result = await client.query(
          'update sales_quote_recurrences set starts_on = $2 where quote_id = $1',
          [quoteId, isoDayFromToday(-2)],
        )
        expect(result.rowCount).toBe(1)
      })

      await accept.click()
      const notice = page.getByText('The billing start date has passed, so this quote can no longer be accepted.')
      await expect(notice).toBeVisible()
      await expect(page.getByText('Please contact the seller to request an updated quote.')).toBeVisible()
      await expect(schedule).toBeVisible()
      await expect(accept).toHaveCount(0)

      await page.reload({ waitUntil: 'domcontentloaded' })
      await expect(notice).toBeVisible()
      await expect(schedule).toBeVisible()
      await expect(accept).toHaveCount(0)
    } finally {
      await deleteSalesEntityIfExists(request, token, '/api/sales/quotes', quoteId)
    }
  })

  test('a viewer can read quote and order schedules without opening the editor', async ({ page, request }) => {
    test.slow()
    const token = await getAuthToken(request, 'superadmin')
    const salesAdminToken = await getAuthToken(request, 'admin')
    const { organizationId, tenantId } = getTokenContext(salesAdminToken)
    const suffix = randomUUID()
    const email = `qa-sales-recurring-viewer-${suffix}@example.com`
    const password = `Qa-Viewer-${suffix}!`
    const recurrence = { frequency: 'monthly', startsOn: isoDayFromToday(20), periodCount: 12 }
    let roleId: string | null = null
    let userId: string | null = null
    let quoteId: string | null = null
    let orderId: string | null = null

    try {
      roleId = await createRoleFixture(request, token, { name: `qa-sales-viewer-${suffix}`, tenantId })
      await setRoleAclFeatures(request, token, {
        roleId,
        features: ['sales.orders.view', 'sales.quotes.view'],
        organizations: [organizationId],
      })
      userId = await createUserFixture(request, token, { email, password, organizationId, roles: [roleId] })
      quoteId = await createDocument(request, salesAdminToken, 'quotes', { currencyCode: 'USD', recurrence })
      orderId = await createDocument(request, salesAdminToken, 'orders', { currencyCode: 'USD', lines: [line], recurrence })

      const loginResponse = await page.request.post('/api/auth/login', { form: { email, password, tenantId } })
      expect(loginResponse.ok(), 'the fixture viewer should be able to sign in').toBeTruthy()
      await acknowledgeGlobalNotices(page)

      for (const { id, kind } of [{ id: quoteId, kind: 'quote' }, { id: orderId, kind: 'order' }]) {
        await page.goto(`/backend/sales/documents/${id}?kind=${kind}`, { waitUntil: 'domcontentloaded' })
        await expect(page.getByTestId('sales-recurrence-schedule')).toContainText('12 payments', { timeout: 60_000 })
        await expect(page.getByTestId('sales-recurrence-edit')).toHaveCount(0)
        await expect(page.getByRole('dialog', { name: 'Recurring schedule' })).toHaveCount(0)
      }
    } finally {
      await deleteSalesEntityIfExists(request, salesAdminToken, '/api/sales/orders', orderId)
      await deleteSalesEntityIfExists(request, salesAdminToken, '/api/sales/quotes', quoteId)
      await deleteUserIfExists(request, token, userId)
      await deleteRoleIfExists(request, token, roleId)
    }
  })

  test('reopening an accepted quote link shows the unavailable message instead of a generic load error', async ({ page, request }) => {
    test.slow()
    const token = await getAuthToken(request, 'admin')
    const publicToken = randomUUID()
    let quoteId: string | null = null
    let acceptedOrderId: string | null = null
    try {
      quoteId = await createDocument(request, token, 'quotes', {
        currencyCode: 'USD',
        recurrence: { frequency: 'monthly', startsOn: isoDayFromToday(15), periodCount: 3 },
      })
      const lineResponse = await apiRequest(request, 'POST', '/api/sales/quote-lines', { token, data: { quoteId, ...line } })
      expect(lineResponse.status()).toBe(201)
      await withClient(async (client) => {
        const result = await client.query(
          `update sales_quotes set acceptance_token = $2, status = 'sent', updated_at = now() where id = $1`,
          [quoteId, hashAuthToken(publicToken)],
        )
        expect(result.rowCount).toBe(1)
      })

      const acceptResponse = await request.post(`${appBaseUrl()}/api/sales/quotes/accept`, {
        headers: { 'Content-Type': 'application/json', Origin: appBaseUrl() },
        data: { token: publicToken },
      })
      expect(acceptResponse.status()).toBe(200)
      acceptedOrderId = ((await readJson(acceptResponse)).orderId as string | undefined) ?? null

      await page.goto(`/quote/${publicToken}`, { waitUntil: 'domcontentloaded' })
      await expect(page.getByText('This quote is no longer available.')).toBeVisible({ timeout: 60_000 })
      await expect(page.getByText('Failed to load quote.')).toHaveCount(0)
    } finally {
      await deleteSalesEntityIfExists(request, token, '/api/sales/orders', acceptedOrderId)
      await deleteSalesEntityIfExists(request, token, '/api/sales/quotes', quoteId)
    }
  })

  test('invoiced recurring order Returns tab shows credit-memo refusal and Status editor stays inside its card at 1200px', async ({ page, request }) => {
    test.slow()
    const token = await getAuthToken(request, 'admin')
    let orderId: string | null = null
    try {
      const startsOn = isoDayFromToday(10)
      orderId = await createDocument(request, token, 'orders', {
        currencyCode: 'USD',
        lines: [line],
        recurrence: { frequency: 'monthly', startsOn, periodCount: 3 },
      })
      await withClient(async (client) => {
        const result = await client.query(
          `insert into sales_recurring_periods
             (organization_id, tenant_id, order_id, period_index, period_start, period_end, created_at, updated_at)
           select organization_id, tenant_id, id, 0, $2::date, ($2::date + interval '1 month' - interval '1 day')::date, now(), now()
             from sales_orders where id = $1`,
          [orderId, startsOn],
        )
        expect(result.rowCount).toBe(1)
      })

      await page.setViewportSize({ width: 1200, height: 900 })
      await login(page, 'admin')
      await page.goto(`/backend/sales/documents/${orderId}?kind=order`, { waitUntil: 'domcontentloaded' })
      await expect(page.getByTestId('sales-recurrence-section')).toBeVisible({ timeout: 60_000 })

      // F-05 (#11723): Status card preserves accessible name ("Status <value> Edit") and buttons stay inside at 1200px
      const statusCard = page.getByRole('main').getByRole('button', { name: /^Status .+ Edit$/ })
      await expect(statusCard).toBeVisible()
      await statusCard.getByRole('button', { name: 'Edit' }).click()
      const statusCardContainer = page.locator('div.rounded-lg.border.bg-card').filter({
        has: page.locator('p', { hasText: /^Status$/i }),
      }).first()
      const saveButton = statusCardContainer.getByRole('button', { name: /Save/i })
      const cancelButton = statusCardContainer.locator('button', { hasText: /^Cancel$/ })
      await expect(saveButton).toBeVisible()
      await expect(cancelButton).toBeVisible()
      const cardBox = await statusCardContainer.boundingBox()
      const saveBox = await saveButton.boundingBox()
      const cancelBox = await cancelButton.boundingBox()
      expect(cardBox).not.toBeNull()
      expect(saveBox).not.toBeNull()
      expect(cancelBox).not.toBeNull()
      expect(saveBox!.x).toBeGreaterThanOrEqual(cardBox!.x - 1)
      expect(saveBox!.x + saveBox!.width).toBeLessThanOrEqual(cardBox!.x + cardBox!.width + 1)
      expect(cancelBox!.x).toBeGreaterThanOrEqual(cardBox!.x - 1)
      expect(cancelBox!.x + cancelBox!.width).toBeLessThanOrEqual(cardBox!.x + cardBox!.width + 1)
      const hitCancel = await cancelButton.evaluate((el) => {
        const rect = el.getBoundingClientRect()
        const target = document.elementFromPoint(rect.left + rect.width * 0.85, rect.top + rect.height * 0.5)
        return target === el || (target ? el.contains(target) : false)
      })
      expect(hitCancel, 'right edge of Cancel button should remain clickable inside the Status card').toBe(true)
      await cancelButton.click()

      // F-04 UI: Returns tab shows localized credit-memo refusal and hides Create return
      await page.locator('button[data-tab-id="returns"]').click()
      await expect(page.getByTestId('sales-returns-recurrence-locked')).toContainText('credit memo')
      await expect(page.getByRole('button', { name: 'Create return' })).toHaveCount(0)
    } finally {
      if (orderId) {
        await withClient(async (client) => {
          await client.query('delete from sales_recurring_periods where order_id = $1', [orderId])
        })
      }
      await deleteSalesEntityIfExists(request, token, '/api/sales/orders', orderId)
    }
  })
})
