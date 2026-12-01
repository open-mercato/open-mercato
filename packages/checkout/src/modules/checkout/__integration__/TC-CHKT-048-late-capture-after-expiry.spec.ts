import { expect, test } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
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

const gatewayProviderKey = 'mock_processing'

test.describe('TC-CHKT-048: late gateway capture after checkout expiry', () => {
  test('refunds a captured payment when its checkout transaction is already expired', async ({ request }) => {
    let token: string | null = null
    let linkId: string | null = null

    try {
      token = await getAuthToken(request)
      const link = await createLinkFixture(request, token, {
        ...createFixedTemplateInput({ status: 'active', collectCustomerDetails: false }),
        gatewayProviderKey,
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

      const { organizationId, tenantId } = getTokenContext(token)
      await withClient(async (client) => {
        const expired = await client.query(
          "UPDATE checkout_transactions SET status = 'expired', payment_status = 'expired' WHERE id = $1 AND link_id = $2 AND organization_id = $3 AND tenant_id = $4 RETURNING id",
          [transactionId, linkId, organizationId, tenantId],
        )
        expect(expired.rows).toEqual([{ id: transactionId }])

        const released = await client.query(
          'UPDATE checkout_links SET active_reservation_count = 0, is_locked = false WHERE id = $1 AND organization_id = $2 AND tenant_id = $3 RETURNING id',
          [linkId, organizationId, tenantId],
        )
        expect(released.rows).toEqual([{ id: linkId }])
      })

      const webhook = await sendMockGatewayWebhook(
        request,
        token,
        gatewayTransaction.providerSessionId!,
        'captured',
        49.99,
        { providerKey: gatewayProviderKey },
      )
      expect(webhook.ok(), `Captured webhook failed: ${webhook.status()} ${await webhook.text()}`).toBeTruthy()

      let updatedGatewayTransaction = gatewayTransaction
      for (let attempt = 0; attempt < 30 && updatedGatewayTransaction.unifiedStatus !== 'refunded'; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 200))
        updatedGatewayTransaction = await readGatewayTransaction(request, token, gatewayTransactionId)
      }

      expect(updatedGatewayTransaction.unifiedStatus).toBe('refunded')
      const checkoutTransaction = await readCheckoutTransaction(request, token, transactionId)
      expect(checkoutTransaction.status).toBe('expired')
      expect(checkoutTransaction.paymentStatus).toBe('refunded')
    } finally {
      await deleteCheckoutEntityIfExists(request, token, 'links', linkId)
    }
  })
})
