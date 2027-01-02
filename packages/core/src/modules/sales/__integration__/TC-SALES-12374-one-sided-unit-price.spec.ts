import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { deleteSalesEntityIfExists } from '@open-mercato/core/helpers/integration/salesFixtures'

type LineAmounts = {
  id: string
  unit_price_net: string
  unit_price_gross: string
  total_net_amount: string
  total_gross_amount: string
}
type DocumentAmounts = { grandTotalNetAmount: number; grandTotalGrossAmount: number }

/**
 * TC-SALES-12374: a line write that sends only the gross unit price derives the
 * net one, and the rounding of that net is not multiplied by the quantity.
 */
test.describe('TC-SALES-12374: gross-only unit price', () => {
  for (const [documentKind, write] of [
    ['order', 'create'],
    ['order', 'update'],
    ['order', 'batch'],
    ['quote', 'create'],
    ['quote', 'update'],
  ] as const) {
    test(`${documentKind} line ${write} keeps the gross total at a large quantity`, async ({ request }) => {
      const token = await getAuthToken(request, 'admin')
      let documentId: string | null = null
      try {
        const createResponse = await apiRequest(request, 'POST', `/api/sales/${documentKind}s`, {
          token,
          data: {
            currencyCode: 'USD',
            lines: [{
              currencyCode: 'USD', name: 'Seed line', quantity: 1,
              unitPriceNet: 0, unitPriceGross: 0, taxRate: 23,
            }],
          },
        })
        expect(createResponse.status()).toBe(201)
        documentId = expectId(
          (await readJsonSafe<{ id: string }>(createResponse))?.id,
          'Created document must have an id',
        )

        const readLines = async () => {
          const response = await apiRequest(
            request, 'GET', `/api/sales/${documentKind}-lines?${documentKind}Id=${documentId}`, { token },
          )
          expect(response.status()).toBe(200)
          return (await readJsonSafe<{ items: LineAmounts[] }>(response))?.items ?? []
        }
        const seed = (await readLines())[0]
        const line = { currencyCode: 'USD', name: 'Gross-only line', quantity: 1000, unitPriceGross: 100, taxRate: 23 }
        const owner = { [`${documentKind}Id`]: documentId }

        const response = write === 'batch'
          ? await apiRequest(request, 'POST', '/api/sales/order-lines/batch', {
              token, data: { ...owner, lines: [{ ...line, id: seed.id }] },
            })
          : await apiRequest(request, write === 'create' ? 'POST' : 'PUT', `/api/sales/${documentKind}-lines`, {
              token, data: { ...owner, ...line, ...(write === 'update' ? { id: seed.id } : {}) },
            })
        expect(response.ok(), `${write} failed: ${response.status()}`).toBeTruthy()

        const stored = (await readLines()).find((item) =>
          write === 'create' ? item.id !== seed.id : item.id === seed.id,
        )
        expect(Number(stored?.unit_price_net)).toBe(81.3008)
        expect(Number(stored?.unit_price_gross)).toBe(100)
        expect(Number(stored?.total_net_amount)).toBeCloseTo(81300.813, 3)
        expect(Number(stored?.total_gross_amount)).toBe(100000)

        const documentResponse = await apiRequest(
          request, 'GET', `/api/sales/${documentKind}s?id=${documentId}`, { token },
        )
        expect(documentResponse.status()).toBe(200)
        const document = (await readJsonSafe<{ items: DocumentAmounts[] }>(documentResponse))?.items[0]
        expect(document?.grandTotalNetAmount).toBeCloseTo(81300.813, 3)
        expect(document?.grandTotalGrossAmount).toBe(100000)
      } finally {
        await deleteSalesEntityIfExists(request, token, `/api/sales/${documentKind}s`, documentId)
      }
    })
  }
})
