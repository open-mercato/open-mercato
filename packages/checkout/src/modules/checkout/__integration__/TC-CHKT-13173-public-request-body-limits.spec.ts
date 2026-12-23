import { expect, test } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api'
import {
  createCheckoutClientHeaders,
  createCustomerData,
  createFixedTemplateInput,
  createLinkFixture,
  deleteCheckoutEntityIfExists,
  listCheckoutTransactions,
  submitPayLink,
} from './helpers/fixtures'

const BASE_URL = process.env.BASE_URL || 'http://localhost:3000'
const OVER_LIMIT_BYTES = 1024 * 1024 + 256

test.describe('TC-CHKT-13173: Public checkout request body limits and localized 413 UX', () => {
  test('POST /api/checkout/pay/[slug]/submit rejects >1 MiB bodies with 413 without creating a transaction and accepts in-limit submissions', async ({ request }) => {
    let token: string | null = null
    let linkId: string | null = null

    try {
      token = await getAuthToken(request)
      const created = await createLinkFixture(request, token, createFixedTemplateInput({
        status: 'active',
        collectCustomerDetails: true,
      }))
      linkId = created.id

      const oversizedPayload = JSON.stringify({
        customerData: createCustomerData({
          address: 'x'.repeat(OVER_LIMIT_BYTES),
        }),
        acceptedLegalConsents: {},
      })

      const rejected = await request.fetch(
        `${BASE_URL}/api/checkout/pay/${encodeURIComponent(created.slug)}/submit`,
        {
          method: 'POST',
          headers: createCheckoutClientHeaders({
            'Content-Type': 'application/json',
            'Idempotency-Key': `idem-oversized-${Date.now()}`,
          }),
          data: oversizedPayload,
        },
      )

      expect(rejected.status()).toBe(413)
      expect(await rejected.json()).toEqual({ error: 'payload_too_large' })

      const transactionsAfterReject = await listCheckoutTransactions(
        request,
        token,
        `linkId=${encodeURIComponent(created.id)}`,
      )
      expect(transactionsAfterReject.total).toBe(0)

      const accepted = await submitPayLink(request, created.slug, {
        customerData: createCustomerData(),
        acceptedLegalConsents: {},
      })

      expect(accepted.status()).toBe(201)
      const acceptedBody = await accepted.json() as { transactionId?: string }
      expect(typeof acceptedBody.transactionId).toBe('string')
      expect((acceptedBody.transactionId ?? '').length).toBeGreaterThan(0)
    } finally {
      await deleteCheckoutEntityIfExists(request, token, 'links', linkId)
    }
  })

  test('PayPage shows a localized message when submission exceeds 1 MiB instead of raw payload_too_large', async ({ page, request }) => {
    let token: string | null = null
    let linkId: string | null = null

    try {
      token = await getAuthToken(request)
      const created = await createLinkFixture(request, token, createFixedTemplateInput({
        status: 'active',
        collectCustomerDetails: true,
      }))
      linkId = created.id

      await page.goto(`${BASE_URL}/pay/${encodeURIComponent(created.slug)}`)
      await expect(page.getByRole('button', { name: /pay now/i })).toBeVisible()

      await page.getByLabel(/first name/i).fill('Quinn')
      await page.getByLabel(/last name/i).fill('Checkout')
      await page.getByLabel(/email/i).fill('quinn.checkout@example.test')
      await page.getByLabel(/address/i).fill('A'.repeat(OVER_LIMIT_BYTES))

      const submitResponsePromise = page.waitForResponse(
        (response) => response.url().includes(`/api/checkout/pay/${encodeURIComponent(created.slug)}/submit`)
          && response.request().method() === 'POST',
      )

      await page.getByRole('button', { name: /pay now/i }).click()

      const submitResponse = await submitResponsePromise
      expect(submitResponse.status()).toBe(413)
      expect(await submitResponse.json()).toEqual({ error: 'payload_too_large' })

      await expect(
        page.getByText('Your submission is too large to send. Shorten the text in the form fields and try again.'),
      ).toBeVisible()
      await expect(page.getByText('payload_too_large')).toHaveCount(0)
    } finally {
      await deleteCheckoutEntityIfExists(request, token, 'links', linkId)
    }
  })
})
