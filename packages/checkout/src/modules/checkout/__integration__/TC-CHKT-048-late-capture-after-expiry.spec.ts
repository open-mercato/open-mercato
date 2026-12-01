import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { config as loadEnv } from 'dotenv'
import { Client } from 'pg'
import { expect, test } from '@playwright/test'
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

const currentDir = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(currentDir, '..', '..', '..', '..', '..', '..')
const runtimeAppRoot = process.env.OM_TEST_APP_ROOT?.trim()
  ? path.resolve(process.env.OM_TEST_APP_ROOT.trim())
  : path.join(repoRoot, 'apps', 'mercato')

if (!process.env.OM_TEST_APP_ROOT?.trim()) {
  loadEnv({ path: path.resolve(runtimeAppRoot, '.env') })
}

type PgClient = InstanceType<typeof Client>

async function withDatabase<T>(run: (client: PgClient) => Promise<T>): Promise<T> {
  const connectionString = process.env.DATABASE_URL
  if (!connectionString) throw new Error('[internal] DATABASE_URL is required for TC-CHKT-048')
  const client = new Client({ connectionString })
  await client.connect()
  try {
    return await run(client)
  } finally {
    await client.end()
  }
}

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

      await withDatabase(async (client) => {
        const checkoutRecord = await client.query<{ organization_id: string; tenant_id: string; link_id: string }>(
          'SELECT organization_id, tenant_id, link_id FROM checkout_transactions WHERE id = $1 AND link_id = $2',
          [transactionId, linkId],
        )
        const checkout = checkoutRecord.rows[0]
        expect(checkout).toBeTruthy()
        const expiredRows = await client.query(
          'UPDATE checkout_transactions SET status = $1, payment_status = $2 WHERE id = $3 AND organization_id = $4 AND tenant_id = $5',
          ['expired', 'expired', transactionId, checkout.organization_id, checkout.tenant_id],
        )
        expect(expiredRows.rowCount).toBe(1)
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
        { providerKey: 'mock_processing' },
      )
      expect(webhook.ok(), `Captured webhook failed: ${webhook.status()} ${await webhook.text()}`).toBeTruthy()

      let updatedGatewayTransaction = gatewayTransaction
      for (let attempt = 0; attempt < 120 && updatedGatewayTransaction.unifiedStatus !== 'refunded'; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 250))
        updatedGatewayTransaction = await readGatewayTransaction(request, token, gatewayTransactionId)
      }

      expect(updatedGatewayTransaction.unifiedStatus).toBe('refunded')
      await expect.poll(async () => {
        const checkoutTransaction = await readCheckoutTransaction(request, token!, transactionId)
        return { status: checkoutTransaction.status, paymentStatus: checkoutTransaction.paymentStatus }
      }, { timeout: 15_000 }).toEqual({ status: 'expired', paymentStatus: 'refunded' })
    } finally {
      await deleteCheckoutEntityIfExists(request, token, 'links', linkId)
    }
  })
})
