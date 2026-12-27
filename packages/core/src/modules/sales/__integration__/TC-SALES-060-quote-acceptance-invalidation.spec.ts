import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { deleteSalesEntityIfExists } from '@open-mercato/core/helpers/integration/salesFixtures'
import { hashAuthToken } from '@open-mercato/core/modules/auth/lib/tokenHash'

export const integrationMeta = { dependsOnModules: ['sales'] }

type QuoteDbState = {
  status: string | null
  acceptance_token: string | null
  sent_at: string | null
  grand_total_gross_amount: string
  updated_at: string
}

function appBaseUrl(): string {
  const baseUrl = new URL(process.env.BASE_URL || 'http://localhost:3000')
  if (baseUrl.hostname === '127.0.0.1') baseUrl.hostname = 'localhost'
  return baseUrl.origin
}

async function createQuote(
  request: APIRequestContext,
  token: string,
  marker: string,
): Promise<{ quoteId: string; lineId: string }> {
  const createRes = await apiRequest(request, 'POST', '/api/sales/quotes', {
    token,
    data: {
      currencyCode: 'USD',
      metadata: { qaMarker: marker },
      lines: [
        {
          name: `${marker}-line-1`,
          currencyCode: 'USD',
          quantity: 1,
          unitPriceNet: 100,
          unitPriceGross: 100,
        },
      ],
    },
  })
  expect(createRes.status(), 'quote fixture should be created').toBe(201)
  const quoteId = expectId((await readJsonSafe<{ id?: string }>(createRes))?.id, 'quote id should be returned')

  const linesRes = await apiRequest(request, 'GET', `/api/sales/quote-lines?quoteId=${encodeURIComponent(quoteId)}`, {
    token,
  })
  expect(linesRes.status(), 'quote lines should be listed').toBe(200)
  const linesBody = await readJsonSafe<{ items?: Array<{ id?: string }> }>(linesRes)
  const lineId = expectId(linesBody?.items?.[0]?.id, 'initial quote line id should be returned')
  return { quoteId, lineId }
}

async function markSent(quoteId: string, publicToken: string): Promise<void> {
  await withClient(async (client) => {
    const result = await client.query(
      `update sales_quotes
         set acceptance_token = $2,
             status = 'sent',
             sent_at = now(),
             valid_until = now() + interval '7 days',
             updated_at = now()
       where id = $1`,
      [quoteId, hashAuthToken(publicToken)],
    )
    expect(result.rowCount, 'quote should be marked sent with a public token').toBe(1)
  })
}

async function readQuoteState(quoteId: string): Promise<QuoteDbState | null> {
  return withClient(async (client) => {
    const result = await client.query<QuoteDbState>(
      `select status, acceptance_token, sent_at::text, grand_total_gross_amount::text, updated_at::text
         from sales_quotes
        where id = $1 and deleted_at is null`,
      [quoteId],
    )
    return result.rows[0] ?? null
  })
}

async function getPublicQuote(request: APIRequestContext, publicToken: string) {
  return request.fetch(`${appBaseUrl()}/api/sales/quotes/public/${publicToken}`, {
    method: 'GET',
  })
}

async function acceptPublicQuote(
  request: APIRequestContext,
  publicToken: string,
  expectedUpdatedAt?: string,
) {
  return request.fetch(`${appBaseUrl()}/api/sales/quotes/accept`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: appBaseUrl() },
    data: expectedUpdatedAt === undefined
      ? { token: publicToken }
      : { token: publicToken, expectedUpdatedAt },
  })
}

async function assertInvalidated(
  request: APIRequestContext,
  quoteId: string,
  publicToken: string,
  reason: string,
): Promise<void> {
  const state = await readQuoteState(quoteId)
  expect(state?.status, `${reason}: status should revert to draft`).toBe('draft')
  expect(state?.acceptance_token, `${reason}: acceptance_token should be cleared`).toBeNull()
  expect(state?.sent_at, `${reason}: sent_at should be cleared`).toBeNull()

  const publicRes = await getPublicQuote(request, publicToken)
  expect(publicRes.status(), `${reason}: public GET with old token should return 404`).toBe(404)

  const acceptRes = await acceptPublicQuote(request, publicToken)
  expect(acceptRes.status(), `${reason}: public accept with old token should return 404`).toBe(404)
}

/**
 * TC-SALES-060: Security regression coverage for #13942 —
 * Mutating a sent quote (header, line upsert, line delete, adjustment create/update/delete)
 * invalidates its acceptance link and reverts it to draft; accepting with a stale
 * expectedUpdatedAt returns 409 quote_changed; unmodified quotes remain acceptable.
 */
test.describe('TC-SALES-060: Sent quote acceptance link invalidation & version guard (#13942)', () => {
  test('header, line upsert/delete, and adjustment create/update/delete invalidate the old acceptance link', async ({ request }) => {
    const token = await getAuthToken(request, 'employee')
    const marker = `TC-SALES-060-INV-${Date.now()}`
    const createdQuoteIds: string[] = []

    try {
      const { quoteId, lineId } = await createQuote(request, token, marker)
      createdQuoteIds.push(quoteId)

      // 1. Line update raises total from 100 -> 900: old acceptance link must be invalidated.
      const tokenAfterLineUpdate = randomUUID()
      await markSent(quoteId, tokenAfterLineUpdate)
      const lineUpdateRes = await apiRequest(request, 'PUT', '/api/sales/quote-lines', {
        token,
        data: {
          id: lineId,
          quoteId,
          currencyCode: 'USD',
          kind: 'product',
          name: `${marker}-line-1`,
          quantity: 1,
          unitPriceNet: 900,
          unitPriceGross: 900,
          taxRate: 0,
        },
      })
      expect(lineUpdateRes.status(), 'line update should succeed').toBe(200)
      await assertInvalidated(request, quoteId, tokenAfterLineUpdate, 'line update')

      // 2. Line create (POST /api/sales/quote-lines): old link must be invalidated.
      const tokenAfterLineCreate = randomUUID()
      await markSent(quoteId, tokenAfterLineCreate)
      const lineCreateRes = await apiRequest(request, 'POST', '/api/sales/quote-lines', {
        token,
        data: {
          quoteId,
          currencyCode: 'USD',
          kind: 'product',
          name: `${marker}-line-2`,
          quantity: 1,
          unitPriceNet: 50,
          unitPriceGross: 50,
          taxRate: 0,
        },
      })
      expect(lineCreateRes.status(), 'line create should succeed').toBe(201)
      const secondLineId = expectId(
        (await readJsonSafe<{ id?: string }>(lineCreateRes))?.id,
        'second line id should be returned',
      )
      await assertInvalidated(request, quoteId, tokenAfterLineCreate, 'line create')

      // 3. Line delete (DELETE /api/sales/quote-lines): old link must be invalidated.
      const tokenAfterLineDelete = randomUUID()
      await markSent(quoteId, tokenAfterLineDelete)
      const lineDeleteRes = await apiRequest(
        request,
        'DELETE',
        `/api/sales/quote-lines?id=${encodeURIComponent(secondLineId)}&quoteId=${encodeURIComponent(quoteId)}`,
        { token },
      )
      expect(lineDeleteRes.status(), 'line delete should succeed').toBe(200)
      await assertInvalidated(request, quoteId, tokenAfterLineDelete, 'line delete')

      // 4. Adjustment create (POST /api/sales/quote-adjustments): old link must be invalidated.
      const tokenAfterAdjCreate = randomUUID()
      await markSent(quoteId, tokenAfterAdjCreate)
      const adjCreateRes = await apiRequest(request, 'POST', '/api/sales/quote-adjustments', {
        token,
        data: {
          quoteId,
          scope: 'order',
          kind: 'surcharge',
          label: `${marker}-surcharge`,
          amountNet: 25,
          amountGross: 25,
          currencyCode: 'USD',
        },
      })
      expect(adjCreateRes.status(), 'adjustment create should succeed').toBe(201)
      const adjustmentId = expectId(
        (await readJsonSafe<{ id?: string }>(adjCreateRes))?.id,
        'adjustment id should be returned',
      )
      await assertInvalidated(request, quoteId, tokenAfterAdjCreate, 'adjustment create')

      // 5. Adjustment update (PUT /api/sales/quote-adjustments): old link must be invalidated.
      const tokenAfterAdjUpdate = randomUUID()
      await markSent(quoteId, tokenAfterAdjUpdate)
      const adjUpdateRes = await apiRequest(request, 'PUT', '/api/sales/quote-adjustments', {
        token,
        data: {
          id: adjustmentId,
          quoteId,
          scope: 'order',
          kind: 'surcharge',
          label: `${marker}-surcharge-updated`,
          amountNet: 75,
          amountGross: 75,
          currencyCode: 'USD',
        },
      })
      expect(adjUpdateRes.status(), 'adjustment update should succeed').toBe(200)
      await assertInvalidated(request, quoteId, tokenAfterAdjUpdate, 'adjustment update')

      // 6. Adjustment delete (DELETE /api/sales/quote-adjustments): old link must be invalidated.
      const tokenAfterAdjDelete = randomUUID()
      await markSent(quoteId, tokenAfterAdjDelete)
      const adjDeleteRes = await apiRequest(
        request,
        'DELETE',
        `/api/sales/quote-adjustments?id=${encodeURIComponent(adjustmentId)}&quoteId=${encodeURIComponent(quoteId)}`,
        { token },
      )
      expect(adjDeleteRes.status(), 'adjustment delete should succeed').toBe(200)
      await assertInvalidated(request, quoteId, tokenAfterAdjDelete, 'adjustment delete')

      // 7. Control: header edit (PUT /api/sales/quotes) still invalidates the old link.
      const tokenAfterHeaderEdit = randomUUID()
      await markSent(quoteId, tokenAfterHeaderEdit)
      const headerUpdateRes = await apiRequest(request, 'PUT', '/api/sales/quotes', {
        token,
        data: {
          id: quoteId,
          comments: `${marker}-updated-header`,
        },
      })
      expect(headerUpdateRes.status(), 'header update should succeed').toBe(200)
      await assertInvalidated(request, quoteId, tokenAfterHeaderEdit, 'header update')
    } finally {
      for (const quoteId of createdQuoteIds) {
        await deleteSalesEntityIfExists(request, token, '/api/sales/quotes', quoteId)
      }
    }
  })

  test('version mismatch returns 409 quote_changed in API and UI, and normal acceptance still succeeds', async ({ page, request }) => {
    const token = await getAuthToken(request, 'employee')
    const marker = `TC-SALES-060-VER-${Date.now()}`
    const createdQuoteIds: string[] = []
    const createdOrderIds: string[] = []

    try {
      // A. Version mismatch -> 409 quote_changed in API and browser UI, then Reload + normal acceptance succeeds.
      const { quoteId } = await createQuote(request, token, `${marker}-ui`)
      createdQuoteIds.push(quoteId)
      const publicToken = randomUUID()
      await markSent(quoteId, publicToken)

      // Public GET exposes quote.updatedAt.
      const publicRes = await getPublicQuote(request, publicToken)
      expect(publicRes.status()).toBe(200)
      const publicBody = await readJsonSafe<{ quote?: { updatedAt?: string | null } }>(publicRes)
      const viewedUpdatedAt = publicBody?.quote?.updatedAt
      expect(typeof viewedUpdatedAt).toBe('string')

      // Open the public quote page in the browser while updatedAt is viewedUpdatedAt.
      await page.goto(`${appBaseUrl()}/quote/${publicToken}`, { waitUntil: 'networkidle' })
      await expect(page.getByRole('button', { name: /accept quote/i })).toBeVisible()

      // Simulate a concurrent timestamp bump without clearing the token (defense-in-depth scenario).
      await withClient(async (client) => {
        const res = await client.query(
          `update sales_quotes set updated_at = updated_at + interval '10 seconds' where id = $1`,
          [quoteId],
        )
        expect(res.rowCount).toBe(1)
      })

      // Direct API accept with the stale expectedUpdatedAt returns 409 quote_changed.
      const staleApiAccept = await acceptPublicQuote(request, publicToken, viewedUpdatedAt!)
      expect(staleApiAccept.status()).toBe(409)
      const staleApiBody = await readJsonSafe<{ code?: string; error?: string }>(staleApiAccept)
      expect(staleApiBody?.code).toBe('quote_changed')

      // Browser UI sends expectedUpdatedAt, gets 409 quote_changed, displays error & Reload quote button.
      const acceptResponsePromise = page.waitForResponse((res) =>
        res.url().includes('/api/sales/quotes/accept') && res.request().method() === 'POST',
      )
      await page.getByRole('button', { name: /accept quote/i }).click()
      const acceptResponse = await acceptResponsePromise
      expect(acceptResponse.status()).toBe(409)

      await expect(page.getByText(/updated since you opened it/i)).toBeVisible()
      await expect(page.getByRole('button', { name: /reload quote/i })).toBeVisible()
      await expect(page.getByRole('button', { name: /accept quote/i })).toHaveCount(0)

      // Clicking "Reload quote" refreshes updatedAt and re-enables normal acceptance.
      await page.getByRole('button', { name: /reload quote/i }).click()
      await expect(page.getByRole('button', { name: /accept quote/i })).toBeVisible()

      const freshAcceptPromise = page.waitForResponse((res) =>
        res.url().includes('/api/sales/quotes/accept') && res.request().method() === 'POST',
      )
      await page.getByRole('button', { name: /accept quote/i }).click()
      const freshAcceptRes = await freshAcceptPromise
      expect(freshAcceptRes.status()).toBe(200)
      const acceptedBody = (await freshAcceptRes.json().catch(() => null)) as { orderId?: string; orderNumber?: string } | null
      if (acceptedBody?.orderId) createdOrderIds.push(acceptedBody.orderId)
      await expect(page.getByText(/quote accepted/i)).toBeVisible()

      // B. Backward compatibility: omitting expectedUpdatedAt still accepts an unmodified sent quote.
      const { quoteId: compatQuoteId } = await createQuote(request, token, `${marker}-compat`)
      createdQuoteIds.push(compatQuoteId)
      const compatToken = randomUUID()
      await markSent(compatQuoteId, compatToken)

      const compatAcceptRes = await acceptPublicQuote(request, compatToken)
      expect(compatAcceptRes.status()).toBe(200)
      const compatBody = await readJsonSafe<{ orderId?: string }>(compatAcceptRes)
      if (compatBody?.orderId) createdOrderIds.push(compatBody.orderId)
    } finally {
      for (const orderId of createdOrderIds) {
        await deleteSalesEntityIfExists(request, token, '/api/sales/orders', orderId)
      }
      for (const quoteId of createdQuoteIds) {
        await deleteSalesEntityIfExists(request, token, '/api/sales/quotes', quoteId)
      }
    }
  })
})
