import { expect, test } from '@playwright/test'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api'
import { readJsonSafe } from '@open-mercato/core/modules/core/__integration__/helpers/generalFixtures'
import {
  createFixedTemplateInput,
  createLinkFixture,
  deleteCheckoutEntityIfExists,
  findGatewayTransactionIdForCheckout,
  readCheckoutTransaction,
  readGatewayTransaction,
  sendMockGatewayWebhook,
  submitPayLink,
} from './helpers/fixtures'

test.describe('TC-CHKT-048: late gateway capture after checkout expiry', () => {
  test('refunds a captured payment when its checkout transaction is already expired', async ({ request }) => {
    test.setTimeout(60_000)
    let token: string | null = null
    let linkId: string | null = null
    const providerKey = 'mock_processing'

    try {
      token = await getAuthToken(request)
      const link = await createLinkFixture(request, token, {
        ...createFixedTemplateInput({ status: 'active', collectCustomerDetails: false, gatewayProviderKey: providerKey }),
        maxCompletions: 1,
      })
      linkId = link.id

      const submit = await submitPayLink(request, link.slug, {
        customerData: {},
        acceptedLegalConsents: {},
        amount: 49.99,
      })
      expect(submit.status()).toBe(201)
      const { transactionId } = await readJsonSafe<{ transactionId: string }>(submit) ?? { transactionId: '' }
      expect(transactionId).toBeTruthy()

      const gatewayTransactionId = await findGatewayTransactionIdForCheckout(request, token, transactionId)
      const gatewayTransaction = await readGatewayTransaction(request, token, gatewayTransactionId)
      expect(gatewayTransaction.providerSessionId).toBeTruthy()
      expect(gatewayTransaction.unifiedStatus).toBe('pending')

      await withClient(async (client) => {
        const { rows: [checkout] } = await client.query<{ organization_id: string; tenant_id: string; link_id: string }>(
          'SELECT organization_id, tenant_id, link_id FROM checkout_transactions WHERE id = $1 AND link_id = $2',
          [transactionId, link.id],
        )
        if (!checkout) throw new Error('[internal] Expected the checkout transaction for the test link')
        const { rows: expiredRows } = await client.query<{ id: string }>(
          'UPDATE checkout_transactions SET status = $1, payment_status = $2 WHERE id = $3 AND organization_id = $4 AND tenant_id = $5 RETURNING id',
          ['expired', 'expired', transactionId, checkout.organization_id, checkout.tenant_id],
        )
        expect(expiredRows).toEqual([{ id: transactionId }])
        await client.query(
          'UPDATE checkout_links SET active_reservation_count = $1, is_locked = $2 WHERE id = $3 AND organization_id = $4 AND tenant_id = $5',
          [0, false, checkout.link_id, checkout.organization_id, checkout.tenant_id],
        )
      })

      const webhook = await sendMockGatewayWebhook(
        request,
        token,
        gatewayTransaction.providerSessionId!,
        'captured',
        49.99,
        { providerKey },
      )
      expect(webhook.ok(), `Captured webhook failed: ${webhook.status()} ${await webhook.text()}`).toBeTruthy()

      const sessionToken = token
      await expect.poll(async () => {
        const updatedGatewayTransaction = await readGatewayTransaction(request, sessionToken, gatewayTransactionId)
        return updatedGatewayTransaction.unifiedStatus
      }, { timeout: 30_000 }).toBe('refunded')
      await expect.poll(async () => {
        const checkoutTransaction = await readCheckoutTransaction(request, sessionToken, transactionId)
        return { status: checkoutTransaction.status, paymentStatus: checkoutTransaction.paymentStatus }
      }, { timeout: 15_000 }).toEqual({ status: 'expired', paymentStatus: 'refunded' })
    } finally {
      await deleteCheckoutEntityIfExists(request, token, 'links', linkId)
    }
  })
})
