import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { deleteSalesEntityIfExists } from '@open-mercato/core/helpers/integration/salesFixtures'

/** The list behind an order metric, as the insights API attaches it from the owning module's declaration. */
const ORDER_RECORDS = { href: '/backend/sales/orders', dateFromParam: 'placedAtFrom', dateToParam: 'placedAtTo' }

test('order drill-down filters on placement, independently of when the record was created', async ({ request }) => {
  const token = await getAuthToken(request, 'admin')
  const path = '/api/sales/orders'
  let id: string | null = null
  try {
    const response = await apiRequest(request, 'POST', path, { token, data: {
      placedAt: '2003-02-01', currencyCode: 'USD',
      lines: [{ name: 'Investigation test', quantity: 1, currencyCode: 'USD', unitPriceGross: 100, unitPriceNet: 100 }],
    } })
    expect(response.ok()).toBeTruthy()
    const created = await readJsonSafe<{ id?: string; orderId?: string }>(response)
    id = expectId(created?.id ?? created?.orderId, 'Order ID')
    for (const [date, expected] of [['2003-02-01', true], ['2003-02-02', false]] as const) {
      const result = await apiRequest(request, 'GET', path + '?' + new URLSearchParams({ id, placedAtFrom: date, placedAtTo: date }), { token })
      expect(result.ok()).toBeTruthy()
      const body = await readJsonSafe<{items: { id: string }[]}>(result)
      expect(body?.items.some((item) => item.id === id)).toBe(expected)
    }
  } finally {
    await deleteSalesEntityIfExists(request, token, path, id)
  }
})

test('Brief resolves an ambiguous drop, preserves its facts, and opens the orders for the same period', async ({ page, request, baseURL }) => {
  test.setTimeout(90_000)
  const token = await getAuthToken(request, 'admin')
  await page.context().addCookies([{ name: 'auth_token', value: token, url: baseURL ?? 'http://localhost:3000' }])
  const metrics = [
    { key: 'revenue', value: 500, previousValue: 1000, deltaPct: -0.5, currency: 'USD' },
    { key: 'orders', value: 5, previousValue: 10, deltaPct: -0.5, currency: null },
    { key: 'aov', value: 100, previousValue: 100, deltaPct: 0, currency: 'USD' },
  ].map((fact) => ({ ...fact, label: 'dashboards.widgets.aiInsights.metrics.' + fact.key, records: ORDER_RECORDS }))
  await page.route('**/api/dashboards/insights?**', (route) => route.fulfill({ json: {
    metrics, findings: [], digest: null, aiAvailable: false, cached: false,
  } }))
  const layout = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/dashboards/layout')
  await page.goto('/backend')
  await layout
  const brief = page.locator('[data-slot="dashboard-brief"]')
  if (!await brief.isVisible()) {
    await page.locator('[data-slot="view-switcher"]').click()
    await page.getByRole('option', { name: /^Brief/i }).click()
  }
  const question = brief.getByRole('textbox')
  await question.fill('Skąd ten spadek?')
  await question.press('Enter')
  const choice = brief.getByRole('group').filter({ has: page.getByRole('button', { name: /Revenue|Przychód/i }) })
  await expect(choice).toBeVisible()
  const generation = page.waitForRequest((req) => new URL(req.url()).pathname === '/api/dashboards/generate')
  await choice.getByRole('button', { name: /Revenue|Przychód/i }).click()
  const { investigation } = (await generation).postDataJSON() as { investigation: { focus: string; from: string; to: string; facts: { key: string; value: number }[] } }
  expect(investigation.focus).toBe('revenue')
  expect(investigation.facts.find((fact) => fact.key === 'orders')?.value).toBe(5)
  const session = brief.locator('[data-slot="ask-session"]')
  const records = session.locator('a[href*="placedAtFrom="]')
  await expect(records).toHaveAttribute('href', '/backend/sales/orders?' + new URLSearchParams({ placedAtFrom: investigation.from, placedAtTo: investigation.to }))
  await records.click()
  await expect(page).toHaveURL(/\/backend\/sales\/orders\?placedAtFrom=/)
})

test('generator rejects an investigation without its selected metric', async ({ request }) => {
  const token = await getAuthToken(request, 'admin')
  const result = await apiRequest(request, 'POST', '/api/dashboards/generate', { token, data: {
    goal: 'Investigate this change', investigation: {
      focus: 'revenue', from: '2026-11-01', to: '2026-11-07', compare: 'previous_period',
      facts: [{ key: 'orders', value: 4, previousValue: 8, currency: null }],
    },
  } })
  expect(result.status()).toBe(400)
})
