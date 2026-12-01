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
    const token = await getAuthToken(request)
    const providerKey = 'mock_processing'
    let linkId: string | null = null

    try {
      const link = await createLinkFixture(request, token, createFixedTemplateInput({
        status: 'active',
        collectCustomerDetails: false,
        gatewayProviderKey: providerKey,
        maxCompletions: 1,
      }))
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
        const { rows } = await client.query<{ id: string }>(
          `WITH expired_checkout AS (
            UPDATE checkout_transactions
            SET status = 'expired', payment_status = 'expired'
            WHERE id = $1 AND link_id = $2 AND organization_id = $3 AND tenant_id = $4
            RETURNING link_id
          )
          UPDATE checkout_links
          SET active_reservation_count = 0, is_locked = false
          WHERE id IN (SELECT link_id FROM expired_checkout) AND organization_id = $3 AND tenant_id = $4
          RETURNING id`,
          [transactionId, linkId, organizationId, tenantId],
        )
        expect(rows).toEqual([{ id: linkId }])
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

      await expect.poll(async () => (await readGatewayTransaction(request, token, gatewayTransactionId)).unifiedStatus)
        .toBe('refunded')
      await expect.poll(() => readCheckoutTransaction(request, token, transactionId))
        .toMatchObject({ status: 'expired', paymentStatus: 'refunded' })
    } finally {
      await deleteCheckoutEntityIfExists(request, token, 'links', linkId)
    }
  })
})
