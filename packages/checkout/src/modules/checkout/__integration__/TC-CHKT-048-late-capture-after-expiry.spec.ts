import { expect, test } from '@playwright/test'
import type { EntityManager } from '@mikro-orm/postgresql'
import { getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api'
import { readJsonSafe } from '@open-mercato/core/modules/core/__integration__/helpers/generalFixtures'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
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
    let token: string | null = null
    let linkId: string | null = null

    try {
      token = await getAuthToken(request)
      const link = await createLinkFixture(request, token, {
        ...createFixedTemplateInput({ status: 'active', collectCustomerDetails: false }),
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

      const container = await createRequestContainer()
      const em = (container.resolve('em') as EntityManager).fork()
      const checkoutRecord = await em.getConnection().execute(
        'SELECT organization_id, tenant_id, link_id FROM checkout_transactions WHERE id = ? AND link_id = ?',
        [transactionId, linkId],
      )
      const checkout = checkoutRecord[0] as { organization_id: string; tenant_id: string; link_id: string } | undefined
      expect(checkout).toBeTruthy()
      const expiredRows = await em.getConnection().execute(
        'UPDATE checkout_transactions SET status = ?, payment_status = ? WHERE id = ? AND organization_id = ? AND tenant_id = ? RETURNING id',
        ['expired', 'expired', transactionId, checkout!.organization_id, checkout!.tenant_id],
      )
      expect(expiredRows).toEqual([{ id: transactionId }])
      await em.getConnection().execute(
        'UPDATE checkout_links SET active_reservation_count = ?, is_locked = ? WHERE id = ? AND organization_id = ? AND tenant_id = ?',
        [0, false, checkout!.link_id, checkout!.organization_id, checkout!.tenant_id],
      )

      const webhook = await sendMockGatewayWebhook(
        request,
        token,
        gatewayTransaction.providerSessionId!,
        'captured',
        49.99,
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
