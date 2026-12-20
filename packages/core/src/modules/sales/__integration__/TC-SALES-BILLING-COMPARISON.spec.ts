import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { acknowledgeGlobalNotices, login } from '@open-mercato/core/helpers/integration/auth'
import { createSalesOrderFixture, deleteSalesEntityIfExists } from '@open-mercato/core/helpers/integration/salesFixtures'

const path = '/api/sales/billing-comparison'
const money = (amount: string) => ({ amount, currencyCode: 'USD' })
const signedTerms = (name: string) => ({
  currencyCode: 'USD',
  discountTotal: money('0'),
  recurrence: null,
  lines: [{ name, lineNumber: 1, quantity: '2', unitPrice: money('50.25'), discount: money('0') }],
})

test('TC-SALES-BILLING-COMPARISON compares converted quote, signed line, and current billing line without a write', async ({ page, request }) => {
  const token = await getAuthToken(request, 'admin')
  const name = 'Synthetic monthly support seats'
  let quoteId: string | null = null
  let orderId: string | null = null
  try {
    const quote = await apiRequest(request, 'POST', '/api/sales/quotes', {
      token, data: { currencyCode: 'USD' },
    })
    expect(quote.status()).toBe(201)
    quoteId = (await quote.json()).id
    const quoteLine = await apiRequest(request, 'POST', '/api/sales/quote-lines', {
      token,
      data: { quoteId, name, lineNumber: 1, quantity: 2, currencyCode: 'USD', unitPriceNet: 50.25, unitPriceGross: 50.25 },
    })
    expect(quoteLine.status()).toBe(201)
    const { id: lineId } = await quoteLine.json()

    const conversion = await apiRequest(request, 'POST', '/api/sales/quotes/convert', {
      token, data: { quoteId, orderId: randomUUID() },
    })
    expect(conversion.status()).toBe(200)
    orderId = (await conversion.json()).orderId

    const matching = await apiRequest(request, 'POST', path, { token, data: { orderId, signed: signedTerms(name) } })
    expect(matching.status()).toBe(200)
    expect(await matching.json()).toEqual({ status: 'compared', differences: [] })

    const edit = await apiRequest(request, 'PUT', '/api/sales/order-lines', {
      token, data: { id: lineId, orderId, quantity: 3, currencyCode: 'USD' },
    })
    expect(edit.status()).toBe(200)

    await login(page, 'admin')
    await acknowledgeGlobalNotices(page)
    await page.goto(`/backend/sales/orders/${orderId}`)
    await page.getByRole('button', { name: 'Compare billing terms' }).click()
    const dialog = page.getByRole('dialog', { name: 'Compare billing terms' })
    await expect(dialog.getByText(`Line 1 · ${name}`, { exact: true })).toHaveCount(2)
    await dialog.getByLabel('Currency code').fill('USD')
    await dialog.getByLabel('Total discount (whole order)').fill('0')
    await dialog.getByLabel('Line number').fill('1')
    await dialog.getByLabel('Item name').fill(name)
    await dialog.getByLabel('Quantity', { exact: true }).fill('2')
    await dialog.getByLabel('Net unit price').fill('50.25')
    await dialog.getByLabel('Line discount (whole line)').fill('0')
    const response = page.waitForResponse((candidate) =>
      new URL(candidate.url()).pathname === path && candidate.request().method() === 'POST',
    )
    await dialog.getByRole('button', { name: 'Compare', exact: true }).click()
    const comparison = await response
    expect(comparison.status()).toBe(200)
    expect(await comparison.json()).toEqual({
      status: 'compared',
      differences: [{ field: 'quantity', lineNumber: 1, quote: '2', signed: '2', billing: '3' }],
    })
    await expect(dialog.getByRole('row', { name: /Line 1.*Quantity/ }).getByRole('cell')).toHaveText([
      'Line 1 · Quantity', '2', '2', '3',
    ])

    const orderLines = await apiRequest(request, 'GET', `/api/sales/order-lines?orderId=${orderId}`, { token })
    expect(orderLines.status()).toBe(200)
    expect(Number((await orderLines.json()).items[0].quantity)).toBe(3)
  } finally {
    await deleteSalesEntityIfExists(request, token, '/api/sales/orders', orderId)
    await deleteSalesEntityIfExists(request, token, '/api/sales/quotes', quoteId)
  }
})

test('returns unavailable for an order with no converted quote and rejects anonymous requests', async ({ request }) => {
  const token = await getAuthToken(request, 'admin')
  const orderId = await createSalesOrderFixture(request, token)
  try {
    const data = { orderId, signed: signedTerms('Synthetic line') }
    const anonymous = await request.post(path, { data })
    expect(anonymous.status()).toBe(401)
    const response = await apiRequest(request, 'POST', path, { token, data })
    expect(response.status()).toBe(200)
    expect(await response.json()).toEqual({ status: 'quote_unavailable' })
  } finally {
    await deleteSalesEntityIfExists(request, token, '/api/sales/orders', orderId)
  }
})
