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

test.describe('TC-CHKT-048: late gateway capture after checkout expiry', () => {
  test('refunds a captured payment when its checkout transaction is already expired', async ({ request }) => {
    test.setTimeout(60_000)
    let token: string | null = null
    let linkId: string | null = null

    try {
      token = await getAuthToken(request)
      const link = await createLinkFixture(request, token, {
        ...createFixedTemplateInput({ status: 'active', collectCustomerDetails: false, gatewayProviderKey: 'mock_processing' }),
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
        const expiredRows = await client.query(
          "UPDATE checkout_transactions SET status = 'expired', payment_status = 'expired' WHERE id = $1 AND link_id = $2 AND organization_id = $3 AND tenant_id = $4",
          [transactionId, link.id, organizationId, tenantId],
        )
        expect(expiredRows.rowCount).toBe(1)
        const unlockedRows = await client.query(
          'UPDATE checkout_links SET active_reservation_count = 0, is_locked = false WHERE id = $1 AND organization_id = $2 AND tenant_id = $3',
          [link.id, organizationId, tenantId],
        )
        expect(unlockedRows.rowCount).toBe(1)
      })

      const webhook = await sendMockGatewayWebhook(
        request,
        token,
        gatewayTransaction.providerSessionId!,
        'captured',
        49.99,
        { providerKey: 'mock_processing' },
      )
      expect(webhook.ok(), `Captured webhook failed: ${webhook.status()} ${await webhook.text()}`).toBeTruthy()

      await expect.poll(async () => {
        const gateway = await readGatewayTransaction(request, token!, gatewayTransactionId)
        const checkout = await readCheckoutTransaction(request, token!, transactionId)
        return { gatewayStatus: gateway.unifiedStatus, status: checkout.status, paymentStatus: checkout.paymentStatus }
      }, { timeout: 30_000 }).toEqual({ gatewayStatus: 'refunded', status: 'expired', paymentStatus: 'refunded' })
    } finally {
      await deleteCheckoutEntityIfExists(request, token, 'links', linkId)
    }
  })
})
