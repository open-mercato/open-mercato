import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth'
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

const cases = [
  {
    name: 'Untaxed line discount',
    pricing: { unitPriceNet: 100, quantity: 1, discountAmount: 20, discountAmountBasis: 'line', totalGrossAmount: 80 },
    unitGross: 100,
    lineGross: 80,
    discount: 20,
  },
  {
    name: 'Taxed percentage discount',
    pricing: { unitPriceNet: 100, quantity: 1, taxRate: 23, discountPercent: 20 },
    unitGross: 123,
    lineGross: 98.4,
    discount: 20,
  },
  {
    name: 'Multi-unit discount',
    pricing: { unitPriceNet: 50, quantity: 2, taxRate: 23, discountAmount: 10, discountAmountBasis: 'unit' },
    unitGross: 61.5,
    lineGross: 98.4,
    discount: 20,
  },
  {
    name: 'Fractional quantity',
    pricing: { unitPriceNet: 200, quantity: 0.5, taxRate: 23, discountPercent: 20 },
    unitGross: 246,
    lineGross: 98.4,
    discount: 20,
  },
  {
    name: 'Explicit unit gross',
    pricing: { unitPriceNet: 100, unitPriceGross: 125, quantity: 1, taxRate: 23, discountPercent: 20 },
    unitGross: 125,
    lineGross: 98.4,
    discount: 20,
  },
  {
    name: 'Supplied tax amount',
    pricing: { unitPriceNet: 100, quantity: 1, taxAmount: 23 },
    unitGross: 123,
    lineGross: 123,
    discount: 0,
  },
  {
    name: 'Tax implied by supplied gross',
    pricing: { unitPriceNet: 100, quantity: 1, taxRate: 0, totalGrossAmount: 123 },
    unitGross: 123,
    lineGross: 123,
    discount: 0,
  },
  {
    name: 'Tax rate overridden by supplied tax',
    pricing: { unitPriceNet: 100, quantity: 1, taxRate: 23, taxAmount: 7 },
    unitGross: 107,
    lineGross: 107,
    discount: 0,
  },
  {
    name: 'Discounted low-value line with zero tax',
    pricing: { unitPriceNet: 0.02, quantity: 1, taxRate: 23, taxAmount: 0, discountAmount: 0.01 },
    unitGross: 0.01,
    lineGross: 0.01,
    discount: 0.01,
  },
]

const currency = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' })

for (const kind of ['order', 'quote'] as const) {
  test(`TC-SALES-7400: ${kind} displays gross unit prices before line discounts`, async ({ page, request }, testInfo) => {
    const token = await getAuthToken(request, 'admin')
    const documents = `/api/sales/${kind}s`
    let documentId: string | null = null
    try {
      const createResponse = await apiRequest(request, 'POST', documents, {
        token,
        retryTransport: false,
        data: {
          currencyCode: 'USD',
          lines: cases.map(({ name, pricing }) => ({ name, currencyCode: 'USD', ...pricing })),
        },
      })
      expect(createResponse.status(), `create ${kind}`).toBe(201)
      documentId = expectId((await readJsonSafe<{ id?: string }>(createResponse))?.id, `created ${kind} ID`)

      const linesResponse = await apiRequest(
        request, 'GET', `/api/sales/${kind}-lines?${kind}Id=${encodeURIComponent(documentId)}`, { token },
      )
      expect(linesResponse.ok(), `read ${kind} lines`).toBeTruthy()
      const lines = (await readJsonSafe<{ items?: Array<Record<string, unknown>> }>(linesResponse))?.items ?? []
      expect(lines).toHaveLength(cases.length)
      for (const { name, pricing, unitGross, lineGross, discount } of cases) {
        const line = lines.find((item) => item.name === name)
        expect(line, name).toBeDefined()
        expect(Number(line?.unit_price_net ?? line?.unitPriceNet), name).toBe(pricing.unitPriceNet)
        expect(Number(line?.unit_price_gross ?? line?.unitPriceGross), name).toBe(unitGross)
        expect(Number(line?.total_gross_amount ?? line?.totalGrossAmount), name).toBe(lineGross)
        expect(Number(line?.discount_amount ?? line?.discountAmount), name).toBe(discount)
      }

      await setAuthSessionCookies(page, token, { locale: 'en' })
      await page.goto(`/backend/sales/${kind}s/${documentId}`, { waitUntil: 'domcontentloaded' })
      await page.getByRole('button', { name: 'Items', exact: true }).click()
      const unitPriceHeader = page.getByRole('columnheader', { name: 'Unit price', exact: true })
      const table = page.getByRole('table').filter({ has: unitPriceHeader })
      const unitPriceIndex = await unitPriceHeader.evaluate((header) => (header as HTMLTableCellElement).cellIndex)
      for (const { name, pricing, unitGross } of cases) {
        const row = table.getByRole('row').filter({ has: page.getByText(name, { exact: true }) })
        const unitPrice = `${currency.format(unitGross)} gross ${currency.format(pricing.unitPriceNet)} net`
        await expect(row.getByRole('cell').nth(unitPriceIndex)).toHaveAccessibleName(unitPrice)
      }
      if (process.env.PW_CAPTURE_SCREENSHOTS === '1') {
        await testInfo.attach(`${kind}-discounted-unit-prices`, { body: await table.screenshot(), contentType: 'image/png' })
      }
    } finally {
      if (documentId) {
        const deleted = await apiRequest(request, 'DELETE', documents, { token, data: { id: documentId } })
        expect(deleted.ok(), `delete ${kind} fixture`).toBeTruthy()
      }
    }
  })
}
