import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { deleteSalesEntityIfExists } from '@open-mercato/core/helpers/integration/salesFixtures'
import { hashAuthToken } from '@open-mercato/core/modules/auth/lib/tokenHash'

type AcceptResponse = { orderId?: string; orderNumber?: string; error?: string; code?: string }

function appBaseUrl(): string {
  const baseUrl = new URL(process.env.BASE_URL || 'http://localhost:3000')
  if (baseUrl.hostname === '127.0.0.1') baseUrl.hostname = 'localhost'
  return baseUrl.origin
}

async function createClaimedQuote(request: APIRequestContext, token: string, marker: string): Promise<string> {
  const response = await apiRequest(request, 'POST', '/api/sales/quotes', {
    token,
    data: {
      currencyCode: 'USD',
      metadata: { qaMarker: marker, pendingApproval: { required: true, approvalId: randomUUID() } },
      lines: [{ name: marker, currencyCode: 'USD', quantity: 1, unitPriceNet: 10, unitPriceGross: 10 }],
    },
  })
  expect(response.status(), 'staff quote fixture should be created').toBe(201)
  return expectId((await readJsonSafe<{ id?: string }>(response))?.id, 'quote create response should contain an id')
}

async function markSent(quoteId: string, publicToken: string): Promise<void> {
  await withClient(async (client) => {
    const result = await client.query(
      `update sales_quotes set acceptance_token = $2, status = 'sent', updated_at = now() where id = $1`,
      [quoteId, hashAuthToken(publicToken)],
    )
    expect(result.rowCount, 'quote fixture should receive a public token').toBe(1)
  })
}

async function acceptPublicly(request: APIRequestContext, publicToken: string) {
  return request.fetch(`${appBaseUrl()}/api/sales/quotes/accept`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: appBaseUrl() },
    data: { token: publicToken },
  })
}

/**
 * TC-SALES-R5-SA3: a quote's approval verdict is honoured only from a trusted system caller.
 *
 * Covers:
 * - POST /api/sales/quotes and GET /api/sales/quotes?id=: `metadata.pendingApproval` from staff is stripped and binds nothing
 * - POST /api/sales/quotes/accept: such a quote is not gated
 * - /quote/[token]: the page shows the server's refusal text, not the generic failure
 */
test.describe('TC-SALES-R5-SA3: quote approval claim', () => {
  test('a staff pendingApproval claim is stripped and never gates public acceptance', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const marker = `qa-sa3-${randomUUID()}`
    const publicToken = randomUUID()
    let quoteId: string | null = null
    let orderId: string | null = null
    try {
      quoteId = await createClaimedQuote(request, token, marker)

      const read = await apiRequest(request, 'GET', `/api/sales/quotes?id=${quoteId}`, { token })
      expect(read.status()).toBe(200)
      const body = await readJsonSafe<{ items: Array<Record<string, unknown>> }>(read)
      const quote = body?.items.find((item) => item.id === quoteId)
      expect(quote?.metadata).toEqual({ qaMarker: marker })
      await withClient(async (client) => {
        const result = await client.query('select approval_requirement from sales_quotes where id = $1', [quoteId])
        expect(result.rows).toEqual([{ approval_requirement: null }])
      })

      await markSent(quoteId, publicToken)
      const accepted = await acceptPublicly(request, publicToken)
      const acceptBody = await readJsonSafe<AcceptResponse>(accepted)
      orderId = acceptBody?.orderId ?? null
      expect(accepted.status(), JSON.stringify(acceptBody)).toBe(200)
      expect(orderId).toBeTruthy()
    } finally {
      await deleteSalesEntityIfExists(request, token, '/api/sales/orders', orderId)
      await deleteSalesEntityIfExists(request, token, '/api/sales/quotes', quoteId)
    }
  })

  test('the public quote page shows the server refusal when acceptance fails', async ({ page, request }) => {
    test.slow()
    const token = await getAuthToken(request, 'admin')
    const marker = `qa-sa3-${randomUUID()}`
    const publicToken = randomUUID()
    let quoteId: string | null = null
    let orderId: string | null = null
    try {
      quoteId = await createClaimedQuote(request, token, marker)
      await markSent(quoteId, publicToken)

      await page.goto(`/quote/${publicToken}`, { waitUntil: 'domcontentloaded' })
      const accept = page.getByRole('button', { name: 'Accept quote' })
      await expect(accept).toBeVisible({ timeout: 60_000 })

      const background = await acceptPublicly(request, publicToken)
      orderId = (await readJsonSafe<AcceptResponse>(background))?.orderId ?? null
      expect(background.status()).toBe(200)

      await accept.click()
      await expect(page.getByText('Quote not found.', { exact: true })).toBeVisible()
      await expect(page.getByText('Failed to accept quote.', { exact: true })).toHaveCount(0)
    } finally {
      await deleteSalesEntityIfExists(request, token, '/api/sales/orders', orderId)
      await deleteSalesEntityIfExists(request, token, '/api/sales/quotes', quoteId)
    }
  })
})
