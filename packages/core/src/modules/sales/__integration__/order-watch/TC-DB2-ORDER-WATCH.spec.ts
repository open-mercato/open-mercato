import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { deleteSalesEntityIfExists } from '@open-mercato/core/helpers/integration/salesFixtures'

const ordersUrl = '/api/sales/orders'
const paymentsUrl = '/api/sales/payments'
const watchUrl = '/api/sales/dashboard/order-watch'

test('a saved order watch exposes changed records even when the total stays five', async ({ request }) => {
  const token = await getAuthToken(request, 'admin')
  const orderIds: string[] = []
  const payments = new Map<string, string>()
  const placedAt = new Date(Date.now() - 72 * 3600000).toISOString()

  const addPayment = async (orderId: string) => {
    const response = await apiRequest(request, 'POST', paymentsUrl, {
      token, data: { orderId, currencyCode: 'USD', amount: 10, capturedAmount: 10 },
    })
    expect(response.status()).toBe(201)
    const body = await readJsonSafe<{ id: string }>(response)
    expect(body?.id).toBeTruthy()
    payments.set(orderId, body!.id)
  }
  const readMatches = async (hours: number) => {
    const response = await apiRequest(request, 'GET', watchUrl + '?hours=' + hours, { token })
    expect(response.status()).toBe(200)
    const result = await readJsonSafe<{ records: Array<{ id: string }> }>(response)
    return result!.records.map((record) => record.id).filter((id) => orderIds.includes(id)).sort()
  }

  try {
    for (let index = 0; index < 8; index++) {
      const response = await apiRequest(request, 'POST', ordersUrl, { token, data: {
        currencyCode: 'USD', placedAt,
        lines: [{ currencyCode: 'USD', name: 'Watch test', quantity: 1, unitPriceNet: 10, unitPriceGross: 10 }],
      } })
      expect(response.status()).toBe(201)
      const order = await readJsonSafe<{ id: string }>(response)
      orderIds.push(order!.id)
    }
    for (const id of orderIds.slice(0, 5)) await addPayment(id)
    const previous = await readMatches(48)
    expect(previous).toEqual(orderIds.slice(0, 5).sort())
    expect(await readMatches(96)).toEqual([])
    for (const id of orderIds.slice(2, 5)) {
      const removed = await apiRequest(request, 'DELETE', paymentsUrl + '?id=' + payments.get(id), { token })
      expect(removed.ok()).toBeTruthy()
      payments.delete(id)
    }
    for (const id of orderIds.slice(5)) await addPayment(id)
    const current = await readMatches(48)
    expect(current).toHaveLength(5)
    expect(current.filter((id) => previous.includes(id))).toEqual(orderIds.slice(0, 2).sort())
    expect(current.filter((id) => !previous.includes(id))).toEqual(orderIds.slice(5).sort())
    const response = await apiRequest(request, 'GET', watchUrl + '?ids=' + orderIds.slice(2, 5).join(','), { token })
    expect(response.status()).toBe(200)
    const exited = await readJsonSafe<{ records: Array<{ id: string }> }>(response)
    expect(exited!.records.map((record) => record.id).sort()).toEqual(orderIds.slice(2, 5).sort())
  } finally {
    for (const id of payments.values()) await deleteSalesEntityIfExists(request, token, paymentsUrl, id)
    for (const id of orderIds) await deleteSalesEntityIfExists(request, token, ordersUrl, id)
  }
})

test('Ask saves a personal watch and Brief restores it on the next visit', async ({ page, request, baseURL }) => {
  test.setTimeout(90_000)
  const token = await getAuthToken(request, 'admin')
  const scopeKey = randomUUID()
  const endpoint = '/api/perspectives/dashboards.order-watch.' + scopeKey
  const url = baseURL ?? 'http://localhost:3000'
  await page.context().addCookies([
    { name: 'auth_token', value: token, url },
    { name: 'om_demo_notice_ack', value: 'ack', url },
    { name: 'om_cookie_notice_ack', value: 'ack', url },
  ])
  await page.route('**/api/sales/dashboard/order-watch?**', route => route.fulfill({ json: { scopeKey, records: [] } }))
  try {
    const brief = page.locator('[data-slot="dashboard-brief"]')
    const switcher = page.locator('[data-slot="view-switcher"]')
    const openBrief = async () => {
      await expect(brief.or(switcher).first()).toBeVisible()
      if (!await brief.isVisible()) {
        await switcher.click()
        await page.getByRole('option', { name: /^Brief/i }).click()
      }
      await expect(brief).toBeVisible()
    }
    const watchReady = page.waitForResponse(response => new URL(response.url()).pathname === endpoint && response.request().method() === 'GET')
    await page.goto('/backend')
    await openBrief()
    await watchReady
    const ask = brief.getByRole('textbox')
    const watch = brief.getByRole('region', { name: /orders awaiting shipment|zamówienia oczekujące na wysyłkę/i })
    await expect(async () => {
      if (await ask.isVisible()) {
        await ask.fill('Which paid orders are awaiting shipment for over 72 hours?')
        await brief.getByRole('button', { name: /show me|pokaż/i }).click({ timeout: 3000 })
      }
      await expect(watch).toContainText('72', { timeout: 3000 })
    }).toPass({ timeout: 15000 })
    await watch.getByRole('button', { name: /watch these orders|obserwuj/i }).click()
    await expect(watch.getByRole('button', { name: /mark as reviewed|oznacz jako przejrzane/i })).toBeVisible()
    await page.reload()
    await openBrief()
    await expect(watch).toContainText('72')
    await expect(watch.getByRole('button', { name: /mark as reviewed|oznacz jako przejrzane/i })).toBeVisible()
  } finally {
    const response = await apiRequest(request, 'GET', endpoint, { token })
    const result = await readJsonSafe<{ perspectives: Array<{ id: string }> }>(response)
    for (const perspective of result?.perspectives ?? []) {
      const removed = await apiRequest(request, 'DELETE', endpoint + '/' + perspective.id, { token })
      expect(removed.ok()).toBeTruthy()
    }
  }
})
