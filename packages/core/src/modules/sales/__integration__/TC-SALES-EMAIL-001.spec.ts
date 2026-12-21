import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createPersonFixture,
  deleteEntityIfExists,
} from '@open-mercato/core/helpers/integration/crmFixtures'
import { deleteSalesEntityIfExists } from '@open-mercato/core/helpers/integration/salesFixtures'
import { getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  clearCapturedSystemEmails,
  isChannelSeedingAvailable,
  seedSystemEmailChannel,
  waitForCapturedSystemEmail,
} from '@open-mercato/core/helpers/integration/communicationChannelsFixtures'

function extractQuoteToken(body: unknown): string {
  const text = String(body ?? '')
  const match = /\/quote\/([0-9a-f-]{36})/i.exec(text)
  expect(match?.[1], 'quote acceptance token should be present in the email body').toBeTruthy()
  return match![1]
}

function appBaseUrl(): string {
  const baseUrl = new URL(process.env.BASE_URL || 'http://localhost:3000')
  if (baseUrl.hostname === '127.0.0.1') baseUrl.hostname = 'localhost'
  return baseUrl.origin
}

test.describe('TC-SALES-EMAIL-001: Sales emails use system channel', () => {
  test('a Polish quote email keeps the precision of the localized total', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const seedingAvailable = await isChannelSeedingAvailable(request, token)
    test.skip(!seedingAvailable, 'OM_ENABLE_TEST_CHANNEL_SEEDING is not enabled.')

    await seedSystemEmailChannel(request, token)
    const customerEmail = `qa-sales-8420-${crypto.randomUUID()}@example.test`
    let quoteId: string | null = null
    try {
      const create = await apiRequest(request, 'POST', '/api/sales/quotes', {
        token,
        data: {
          currencyCode: 'EUR',
          metadata: { customerEmail },
          lines: [{
            name: 'QA quote line',
            currencyCode: 'EUR',
            quantity: 1,
            unitPriceGross: '64.9994',
            priceMode: 'gross',
            taxRate: 0,
          }],
        },
      })
      expect(create.status()).toBe(201)
      quoteId = (await readJsonSafe<{ id: string }>(create))?.id ?? null
      expect(quoteId).toBeTruthy()

      const send = await apiRequest(request, 'POST', '/api/sales/quotes/send', {
        token,
        data: { quoteId, validForDays: 14 },
        headers: { Cookie: 'locale=pl', 'Accept-Language': 'pl-PL' },
      })
      expect(send.status()).toBe(200)

      const email = await waitForCapturedSystemEmail(
        request, token, (message) => message.metadata?.to === customerEmail,
        { description: 'Polish sales quote email' },
      )
      expect(email.metadata?.subject).toMatch(/^Oferta /)
      expect(email.content.bodyFormat).toBe('html')
      expect(email.content.text ?? email.content.html).toContain('Suma: 64,9994 EUR')
    } finally {
      await deleteSalesEntityIfExists(request, token, '/api/sales/quotes', quoteId)
    }
  })

  test('quote send and quote accept admin notification dispatch through Communications Hub', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const scope = getTokenScope(token)
    const adminEmail = process.env.ADMIN_EMAIL || 'ops@your-domain.com'
    const seedingAvailable = await isChannelSeedingAvailable(request, token)
    test.skip(!seedingAvailable, 'OM_ENABLE_TEST_CHANNEL_SEEDING is not enabled.')

    await seedSystemEmailChannel(request, token)
    await clearCapturedSystemEmails(request, token)

    const stamp = Date.now()
    const customerEmail = `qa-sales-email-${stamp}@example.test`
    let personId: string | null = null
    let quoteId: string | null = null
    let orderId: string | null = null

    try {
      personId = await createPersonFixture(request, token, {
        firstName: 'Quote',
        lastName: 'Recipient',
        displayName: `Quote Recipient ${stamp}`,
        primaryEmail: customerEmail,
      })

      const create = await apiRequest(request, 'POST', '/api/sales/quotes', {
        token,
        data: {
          currencyCode: 'USD',
          customerEntityId: personId,
        },
      })
      expect(create.status()).toBe(201)
      quoteId = (await readJsonSafe<{ id?: string }>(create))?.id ?? null
      expect(typeof quoteId).toBe('string')

      const update = await apiRequest(request, 'PUT', '/api/sales/quotes', {
        token,
        data: {
          id: quoteId,
          metadata: { customerEmail },
        },
      })
      const updateBody = await readJsonSafe<{ contactEmail?: string | null }>(update)
      expect(update.status(), `quote update response: ${JSON.stringify(updateBody)}`).toBe(200)
      expect(updateBody?.contactEmail).toBe(customerEmail)

      const send = await apiRequest(request, 'POST', '/api/sales/quotes/send', {
        token,
        data: { quoteId, validForDays: 14 },
      })
      expect(send.status(), `quote send response: ${JSON.stringify(await readJsonSafe(send))}`).toBe(200)

      const quoteEmail = await waitForCapturedSystemEmail(
        request,
        token,
        (email) => email.metadata?.to === customerEmail && String(email.metadata?.subject ?? '').startsWith('Quote '),
        { description: 'sales quote email' },
      )
      expect(String(quoteEmail.metadata?.from ?? '')).toContain('@')
      expect(quoteEmail.scope.tenantId).toBe(scope.tenantId)
      expect(quoteEmail.scope.organizationId).toBe(scope.organizationId)
      expect(quoteEmail.content.bodyFormat).toBe('html')

      const acceptanceToken = extractQuoteToken(quoteEmail.content.text ?? quoteEmail.content.html)
      await clearCapturedSystemEmails(request, token)

      const origin = appBaseUrl()
      const accept = await request.post(`${origin}/api/sales/quotes/accept`, {
        data: { token: acceptanceToken },
        headers: { 'Content-Type': 'application/json', Origin: origin },
      })
      expect(accept.status()).toBe(200)
      const acceptBody = await readJsonSafe<{ orderId?: string }>(accept)
      orderId = acceptBody?.orderId ?? null

      const acceptedEmail = await waitForCapturedSystemEmail(
        request,
        token,
        (email) => email.metadata?.to === adminEmail && String(email.metadata?.subject ?? '').includes('accepted'),
        { description: 'sales quote accepted admin email' },
      )
      expect(acceptedEmail.scope.tenantId).toBe(scope.tenantId)
      expect(acceptedEmail.scope.organizationId).toBe(scope.organizationId)
      expect(acceptedEmail.content.bodyFormat).toBe('html')
    } finally {
      await deleteSalesEntityIfExists(request, token, '/api/sales/orders', orderId)
      await deleteSalesEntityIfExists(request, token, '/api/sales/quotes', quoteId)
      await deleteEntityIfExists(request, token, '/api/customers/people', personId)
    }
  })
})
