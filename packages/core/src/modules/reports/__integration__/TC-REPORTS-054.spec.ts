import { test, expect, type Page } from '@playwright/test'
import { login } from '@open-mercato/core/modules/core/__integration__/helpers/auth'
import { apiRequest, getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api'
import { deleteEntityByBody } from '@open-mercato/core/modules/core/__integration__/helpers/crmFixtures'
import { deleteSalesEntityIfExists } from '@open-mercato/core/modules/core/__integration__/helpers/salesFixtures'

/**
 * TC-REPORTS-054: Run returns fresh data (spec `2026-12-12-reports-review-feedback-round-3.md` #2, D-1).
 *
 * The data-change invalidation is debounced 30 s per tenant and dataset set (leading + trailing),
 * so a second order event inside an open window only drops cached results at the window's end.
 * The sequence below relies on that on purpose:
 *  1. Creating the order opens the window (leading invalidation runs at once).
 *  2. Run caches a result with the first status.
 *  3. Changing the status inside the window defers its invalidation to the window's end.
 *  4. Run again, well inside the window: only `refresh: true` can return the new status.
 * Without the fix step 4 serves the cached first status.
 *
 * Self-contained: two order statuses, one order with a unique external reference, one report;
 * all deleted in teardown.
 */

type FolderItem = { id: string; kind: string; ownedByViewer?: boolean; parentFolderId?: string | null }

test.describe('TC-REPORTS-054: Run returns fresh data', () => {
  test.describe.configure({ timeout: 180_000, retries: 0, mode: 'serial' })
  const stamp = Date.now().toString(36)
  const source = `qa-054-${stamp}`
  const statuses = [
    { value: `qa054_pending_${stamp}`, label: `QA054 Pending ${stamp}` },
    { value: `qa054_approved_${stamp}`, label: `QA054 Approved ${stamp}` },
  ]
  let token = ''
  let folderId = ''
  let reportId = ''
  let orderId = ''
  const statusIds: string[] = []
  const errors: string[] = []

  test.beforeAll(async ({ request }) => {
    token = await getAuthToken(request)
    const folders = ((await (await apiRequest(request, 'GET', '/api/reports/folders?pageSize=100', { token })).json()) as { items: FolderItem[] }).items
    folderId = folders.find((folder) => folder.kind === 'private' && folder.ownedByViewer && !folder.parentFolderId)!.id
    for (const status of statuses) {
      const response = await apiRequest(request, 'POST', '/api/sales/order-statuses', { token, data: status })
      expect(response.status(), await response.text()).toBe(201)
      statusIds.push(((await response.json()) as { id: string }).id)
    }
    const created = await apiRequest(request, 'POST', '/api/reports/reports', {
      token,
      data: {
        folderId,
        name: `TC054 orders by status ${source}`,
        type: 'grouped',
        datasetId: 'sales.orders',
        definition: {
          type: 'grouped',
          fields: [],
          groupBy: ['status'],
          measures: [{ field: 'id', aggregation: 'count', alias: 'n' }],
          filters: [{ kind: 'literal', field: 'external_reference', op: 'eq', value: source }],
          sort: [],
        },
      },
    })
    expect(created.status(), await created.text()).toBe(201)
    reportId = ((await created.json()) as { id: string }).id
  })

  test.afterAll(async ({ request }) => {
    await deleteEntityByBody(request, token, '/api/reports/reports', reportId || null)
    if (orderId) await deleteSalesEntityIfExists(request, token, '/api/sales/orders', orderId)
    for (const id of statusIds) await deleteSalesEntityIfExists(request, token, '/api/sales/order-statuses', id)
  })

  test.beforeEach(({ page }) => {
    errors.length = 0
    page.on('pageerror', (error) => errors.push(error.message))
  })

  test.afterEach(() => {
    expect(errors, 'no uncaught page errors').toEqual([])
  })

  const clickRun = async (page: Page) => {
    const ran = page.waitForResponse(
      (res) => res.request().method() === 'POST' && new URL(res.url()).pathname === `/api/reports/reports/${reportId}/run`,
      { timeout: 30_000 },
    )
    await page.getByRole('button', { name: 'Run', exact: true }).click()
    const response = await ran
    expect(response.status(), await response.text()).toBe(200)
    expect(response.request().postDataJSON()).toMatchObject({ refresh: true })
  }

  test('Run shows a status changed inside the invalidation window', async ({ page, request }) => {
    await login(page, 'admin')
    await page.goto(`/backend/reports/${reportId}`)
    await expect(page.getByRole('button', { name: 'Run', exact: true })).toBeVisible({ timeout: 30_000 })

    const order = await apiRequest(request, 'POST', '/api/sales/orders', {
      token,
      data: {
        currencyCode: 'USD',
        externalReference: source,
        placedAt: new Date().toISOString(),
        statusEntryId: statusIds[0],
        lines: [{ currencyCode: 'USD', quantity: 1, name: `TC054 line ${source}`, unitPriceNet: 10, unitPriceGross: 10 }],
      },
    })
    expect(order.ok(), await order.text()).toBe(true)
    const body = (await order.json()) as { id?: string; orderId?: string }
    orderId = (body.id ?? body.orderId) as string
    const windowOpenedAt = Date.now()

    await clickRun(page)
    await expect(page.getByText(statuses[0].label, { exact: true })).toBeVisible({ timeout: 30_000 })

    const update = await apiRequest(request, 'PUT', '/api/sales/orders', { token, data: { id: orderId, statusEntryId: statusIds[1] } })
    expect(update.ok(), await update.text()).toBe(true)

    await clickRun(page)
    expect(Date.now() - windowOpenedAt, 'the second Run must land inside the 30 s invalidation window').toBeLessThan(30_000)
    await expect(page.getByText(statuses[1].label, { exact: true })).toBeVisible({ timeout: 30_000 })
    await expect(page.getByText(statuses[0].label, { exact: true })).toHaveCount(0)
  })
})
