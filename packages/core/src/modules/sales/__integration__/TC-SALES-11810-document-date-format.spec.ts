import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { deleteSalesEntityIfExists } from '@open-mercato/core/helpers/integration/salesFixtures'

export const integrationMeta = { dependsOnModules: ['sales', 'auth', 'directory'] }

test('TC-SALES-11810: sales orders and quotes Date column renders one consistent date-only format', async ({
  request,
  page,
}) => {
  const token = await getAuthToken(request, 'admin')
  const prefix = `fmt-${randomUUID().slice(0, 8)}`
  const createdOrders: string[] = []
  const createdQuotes: string[] = []

  try {
    // Order with explicit placedAt
    const placedOrderRes = await apiRequest(request, 'POST', '/api/sales/orders', {
      token,
      retryTransport: false,
      data: {
        orderNumber: `${prefix}-ord-placed`,
        currencyCode: 'USD',
        placedAt: '2026-11-16',
        lines: [{ name: `${prefix}-line`, currencyCode: 'USD', quantity: 1, unitPriceNet: 10, unitPriceGross: 10 }],
      },
    })
    expect(placedOrderRes.status()).toBe(201)
    const placedOrder = await readJsonSafe<{ id?: string }>(placedOrderRes)
    if (placedOrder?.id) createdOrders.push(placedOrder.id)

    // Order without placedAt (falls back to createdAt)
    const fallbackOrderRes = await apiRequest(request, 'POST', '/api/sales/orders', {
      token,
      retryTransport: false,
      data: {
        orderNumber: `${prefix}-ord-created`,
        currencyCode: 'USD',
        lines: [{ name: `${prefix}-line-2`, currencyCode: 'USD', quantity: 1, unitPriceNet: 10, unitPriceGross: 10 }],
      },
    })
    expect(fallbackOrderRes.status()).toBe(201)
    const fallbackOrder = await readJsonSafe<{ id?: string }>(fallbackOrderRes)
    if (fallbackOrder?.id) createdOrders.push(fallbackOrder.id)

    // Quote (falls back to validUntil / createdAt)
    const quoteRes = await apiRequest(request, 'POST', '/api/sales/quotes', {
      token,
      retryTransport: false,
      data: {
        quoteNumber: `${prefix}-quote`,
        currencyCode: 'USD',
      },
    })
    expect(quoteRes.status()).toBe(201)
    const quote = await readJsonSafe<{ id?: string }>(quoteRes)
    if (quote?.id) createdQuotes.push(quote.id)

    await page.setViewportSize({ width: 1680, height: 900 })
    await login(page, 'admin')
    await page.request.get('/api/auth/locale?locale=pl&redirect=/backend/sales/orders', { maxRedirects: 0 })

    // Verify orders list Date column has no time suffix on either placedAt or createdAt rows
    await page.goto('/backend/sales/orders')
    await page.getByRole('main').getByPlaceholder(/Szukaj|Search/i).first().fill(prefix)
    await expect(page.getByRole('table').getByText(prefix)).toHaveCount(2, { timeout: 20_000 })

    const orderDateCells = await page.locator('tbody tr').evaluateAll((rows) =>
      rows.map((row) => {
        const cells = Array.from(row.querySelectorAll('td'))
        // Date is the last non-actions data cell before row actions
        const texts = cells.map((cell) => cell.textContent?.trim() ?? '')
        return texts
      }),
    )
    const orderPlacedRow = orderDateCells.find((cells) => cells.some((text) => text.includes(`${prefix}-ord-placed`)))
    const orderCreatedRow = orderDateCells.find((cells) => cells.some((text) => text.includes(`${prefix}-ord-created`)))
    expect(orderPlacedRow).toBeDefined()
    expect(orderCreatedRow).toBeDefined()

    const datePatternPl = /^\d{1,2}\s+\p{L}+\.?\s+\d{4}$/u
    const timePattern = /\d{1,2}:\d{2}/

    const placedDateText = orderPlacedRow!.find((text) => datePatternPl.test(text))
    const createdDateText = orderCreatedRow!.find((text) => datePatternPl.test(text))
    expect(placedDateText, `placedAt order row cells: ${JSON.stringify(orderPlacedRow)}`).toBe('16 lis 2026')
    expect(createdDateText, `createdAt order row cells: ${JSON.stringify(orderCreatedRow)}`).toBeTruthy()
    expect(orderCreatedRow!.some((text) => timePattern.test(text))).toBe(false)

    // Verify quotes list Date column uses the exact same date-only format
    await page.goto('/backend/sales/quotes')
    await page.getByRole('main').getByPlaceholder(/Szukaj|Search/i).first().fill(prefix)
    await expect(page.getByRole('table').getByText(prefix)).toHaveCount(1, { timeout: 20_000 })

    const quoteRows = await page.locator('tbody tr').evaluateAll((rows) =>
      rows.map((row) => Array.from(row.querySelectorAll('td')).map((cell) => cell.textContent?.trim() ?? '')),
    )
    const quoteRow = quoteRows.find((cells) => cells.some((text) => text.includes(`${prefix}-quote`)))
    expect(quoteRow).toBeDefined()
    const quoteDateText = quoteRow!.find((text) => datePatternPl.test(text))
    expect(quoteDateText, `quote row cells: ${JSON.stringify(quoteRow)}`).toBeTruthy()
    expect(quoteRow!.some((text) => timePattern.test(text))).toBe(false)
  } finally {
    for (const id of createdOrders) await deleteSalesEntityIfExists(request, token, '/api/sales/orders', id)
    for (const id of createdQuotes) await deleteSalesEntityIfExists(request, token, '/api/sales/quotes', id)
  }
})
