import { createHmac, randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { getTokenScope } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createMinimalRoleUser } from '@open-mercato/core/helpers/integration/scopedActorFixtures'

const WEBHOOK_PATH = '/api/payment_gateways/webhook/stripe'
const API_VERSION = '2025-02-24.acacia'

type Scope = { organizationId: string; tenantId: string }
type CredentialsSnapshot = { id: string; credentials: unknown } | null

const stamp = `${Date.now()}_${randomUUID().slice(0, 8)}`
const webhookSecret = `whsec_tcstripe002_${stamp}`
let eventSequence = 0

function nextEventId(): string {
  eventSequence += 1
  return `evt_tcstripe002_${stamp}_${eventSequence}`
}

function signatureHeader(body: string, secret: string): string {
  const timestamp = Math.floor(Date.now() / 1000)
  const signature = createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')
  return `t=${timestamp},v1=${signature}`
}

async function deliverWebhook(
  request: APIRequestContext,
  type: string,
  object: Record<string, unknown>,
): Promise<{ eventId: string; status: number }> {
  const eventId = nextEventId()
  const body = JSON.stringify({
    id: eventId,
    object: 'event',
    api_version: API_VERSION,
    type,
    created: Math.floor(Date.now() / 1000),
    livemode: false,
    data: { object },
  })
  const response = await request.post(WEBHOOK_PATH, {
    headers: { 'content-type': 'application/json', 'stripe-signature': signatureHeader(body, webhookSecret) },
    data: body,
  })
  return { eventId, status: response.status() }
}

async function lastWebhookAt(id: string): Promise<number> {
  return withClient(async (client) => {
    const result = await client.query<{ last_webhook_at: Date | null }>(
      'select last_webhook_at from gateway_transactions where id = $1',
      [id],
    )
    return result.rows[0]?.last_webhook_at?.getTime() ?? 0
  })
}

async function snapshotCredentials(scope: Scope): Promise<CredentialsSnapshot> {
  return withClient(async (client) => {
    const result = await client.query<{ id: string; credentials: unknown }>(
      `select id, credentials from integration_credentials
        where integration_id = 'gateway_stripe' and organization_id = $1 and tenant_id = $2
          and user_id is null and deleted_at is null
        limit 1`,
      [scope.organizationId, scope.tenantId],
    )
    return result.rows[0] ?? null
  })
}

async function restoreCredentials(scope: Scope, snapshot: CredentialsSnapshot): Promise<void> {
  await withClient(async (client) => {
    if (snapshot) {
      await client.query('update integration_credentials set credentials = $2::json where id = $1', [
        snapshot.id,
        JSON.stringify(snapshot.credentials),
      ])
      return
    }
    await client.query(
      `delete from integration_credentials
        where integration_id = 'gateway_stripe' and organization_id = $1 and tenant_id = $2 and user_id is null`,
      [scope.organizationId, scope.tenantId],
    )
  })
}

/**
 * TC-STRIPE-002: Signed Stripe webhooks carrying buyer PII and client_secret
 * strip sensitive fields before persisting gateway_metadata and before returning
 * transaction details to callers without checkout.viewPii (#13911).
 */
test.describe('TC-STRIPE-002: Stripe webhook PII and secret redaction', () => {
  let scope: Scope
  let credentialsSnapshot: CredentialsSnapshot = null
  const transactionIds: string[] = []

  test.beforeAll(async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const tokenScope = getTokenScope(token)
    scope = { organizationId: tokenScope.organizationId, tenantId: tokenScope.tenantId }
    credentialsSnapshot = await snapshotCredentials(scope)

    const response = await apiRequest(request, 'PUT', '/api/integrations/gateway_stripe/credentials', {
      token,
      data: {
        credentials: {
          publishableKey: 'pk_test_tcstripe002',
          secretKey: 'sk_test_tcstripe002',
          webhookSecret,
        },
      },
    })
    expect(response.status(), await response.text()).toBe(200)
  })

  test.afterAll(async () => {
    await withClient(async (client) => {
      if (transactionIds.length > 0) {
        await client.query(
          "delete from integration_logs where scope_entity_type = 'payment_transaction' and scope_entity_id = any($1)",
          [transactionIds],
        )
        await client.query('delete from gateway_transactions where id = any($1::uuid[])', [transactionIds])
      }
      await client.query("delete from gateway_webhook_events where provider_key = 'stripe' and idempotency_key like $1", [
        `evt_tcstripe002_${stamp}_%`,
      ])
    })
    if (scope) await restoreCredentials(scope, credentialsSnapshot)
  })

  test('strips buyer PII and client_secret during Stripe webhook sync and retains safe operational metadata', async ({
    request,
  }) => {
    const viewer = await createMinimalRoleUser(request, {
      label: 'stripe-webhook-pii',
      features: ['payment_gateways.view'],
    })

    const paymentIntentId = `pi_tcstripe002_${stamp}`
    const chargeId = `ch_tcstripe002_${stamp}`
    const buyerEmail = `stripe-buyer-${stamp}@example.com`
    const buyerName = `Stripe Buyer ${stamp}`
    const buyerPhone = '+1555014242'
    const buyerAddress = `77 Private Ave ${stamp}`
    const leakedSecret = `${paymentIntentId}_secret_webhook_raw`

    try {
      const transactionId = await withClient(async (client) => {
        const result = await client.query<{ id: string }>(
          `insert into gateway_transactions
             (id, payment_id, provider_key, provider_session_id, unified_status, amount, captured_amount, currency_code,
              gateway_metadata, organization_id, tenant_id, created_at, updated_at)
           values (gen_random_uuid(), gen_random_uuid(), 'stripe', $1, 'pending', 10, 0, 'USD',
                   $2::jsonb, $3, $4, now(), now())
           returning id`,
          [
            paymentIntentId,
            JSON.stringify({
              paymentIntentId,
              publishableKey: 'pk_test_tcstripe002',
              clientSession: {
                type: 'embedded',
                rendererKey: 'stripe',
                payload: { clientSecret: `${paymentIntentId}_secret_session`, publishableKey: 'pk_test_tcstripe002' },
              },
            }),
            scope.organizationId,
            scope.tenantId,
          ],
        )
        return result.rows[0].id
      })
      transactionIds.push(transactionId)

      const beforeFirst = await lastWebhookAt(transactionId)
      const piDelivery = await deliverWebhook(request, 'payment_intent.succeeded', {
        id: paymentIntentId,
        object: 'payment_intent',
        status: 'succeeded',
        currency: 'usd',
        amount: 1000,
        amount_received: 1000,
        client_secret: leakedSecret,
        receipt_email: buyerEmail,
        shipping: { name: buyerName, phone: buyerPhone, address: { line1: buyerAddress } },
        billing_details: { name: buyerName, email: buyerEmail, phone: buyerPhone },
      })
      expect(piDelivery.status).toBe(202)
      await expect.poll(() => lastWebhookAt(transactionId)).toBeGreaterThan(beforeFirst)

      const beforeSecond = await lastWebhookAt(transactionId)
      const chargeDelivery = await deliverWebhook(request, 'charge.refunded', {
        id: chargeId,
        object: 'charge',
        payment_intent: paymentIntentId,
        status: 'succeeded',
        currency: 'usd',
        amount: 1000,
        amount_captured: 1000,
        amount_refunded: 400,
        captured: true,
        refunded: false,
        billing_details: {
          name: buyerName,
          email: buyerEmail,
          phone: buyerPhone,
          address: { line1: buyerAddress, city: 'Warsaw', country: 'PL' },
        },
        receipt_email: buyerEmail,
        customer_details: { email: buyerEmail, name: buyerName },
        payment_method_details: { card: { last4: '4242', fingerprint: 'fp_secret' } },
      })
      expect(chargeDelivery.status).toBe(202)
      await expect.poll(() => lastWebhookAt(transactionId)).toBeGreaterThan(beforeSecond)

      // 1. Check API transaction detail as view-only user (without checkout.viewPii).
      const detailRes = await apiRequest(request, 'GET', `/api/payment_gateways/transactions/${transactionId}`, {
        token: viewer.token,
      })
      expect(detailRes.status()).toBe(200)
      const detailText = await detailRes.text()
      const detailBody = JSON.parse(detailText) as {
        transaction: { unifiedStatus: string; gatewayMetadata: Record<string, unknown> | null }
      }

      expect(detailBody.transaction.unifiedStatus).toBe('partially_refunded')
      expect(detailBody.transaction.gatewayMetadata).toEqual({
        paymentIntentId,
        publishableKey: 'pk_test_tcstripe002',
        id: chargeId,
        object: 'charge',
        payment_intent: paymentIntentId,
        status: 'succeeded',
        currency: 'usd',
        amount: 1000,
        amount_received: 1000,
        amount_captured: 1000,
        amount_refunded: 400,
        captured: true,
        refunded: false,
      })

      for (const forbidden of [
        buyerEmail,
        buyerName,
        buyerPhone,
        buyerAddress,
        leakedSecret,
        `${paymentIntentId}_secret_session`,
        'billing_details',
        'receipt_email',
        'customer_details',
        'payment_method_details',
        'client_secret',
        'clientSession',
      ]) {
        expect(detailText, `detail response must not expose ${forbidden}`).not.toContain(forbidden)
      }

      // 2. Check persisted gateway_metadata raw column does not store buyer PII or webhook client_secret.
      const storedRaw = await withClient(async (client) => {
        const result = await client.query<{ gateway_metadata: unknown }>(
          'select gateway_metadata from gateway_transactions where id = $1',
          [transactionId],
        )
        return JSON.stringify(result.rows[0]?.gateway_metadata ?? null)
      })
      for (const forbidden of [buyerEmail, buyerName, buyerPhone, buyerAddress, leakedSecret, 'billing_details', 'receipt_email']) {
        expect(storedRaw, `persisted gateway_metadata must not contain ${forbidden}`).not.toContain(forbidden)
      }
    } finally {
      await viewer.cleanup()
    }
  })
})
