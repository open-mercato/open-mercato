import { createHmac, randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  apiRequestWithSelectedOrg,
  createOrganizationFixture,
  deleteOrganizationIfExists,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { deleteIntegrationCredentialsInDb, withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = { dependsOnModules: ['integrations', 'payment_gateways', 'gateway_stripe'] }

const CREDENTIALS_PATH = '/api/integrations/gateway_stripe/credentials'
const HEALTH_PATH = '/api/integrations/gateway_stripe/health'
const WEBHOOK_PATH = '/api/payment_gateways/webhook/stripe'
const MASKED_SECRET_VALUE = '__om_secret_unchanged__'
const API_VERSION = '2025-02-24.acacia'

const stamp = `${Date.now()}_${randomUUID().slice(0, 8)}`
let eventSequence = 0

function nextEventId(): string {
  eventSequence += 1
  return `evt_tcstripe003_${stamp}_${eventSequence}`
}

function signatureHeader(body: string, secret: string): string {
  const timestamp = Math.floor(Date.now() / 1000)
  const signature = createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')
  return `t=${timestamp},v1=${signature}`
}

async function postPaymentSucceededWebhook(
  request: APIRequestContext,
  paymentIntentId: string,
  signingSecret: string,
): Promise<number> {
  const body = JSON.stringify({
    id: nextEventId(),
    object: 'event',
    api_version: API_VERSION,
    type: 'payment_intent.succeeded',
    created: Math.floor(Date.now() / 1000),
    livemode: false,
    data: {
      object: {
        id: paymentIntentId,
        object: 'payment_intent',
        status: 'succeeded',
        currency: 'usd',
        amount: 1000,
        amount_received: 1000,
      },
    },
  })
  const response = await request.post(WEBHOOK_PATH, {
    headers: {
      'content-type': 'application/json',
      'stripe-signature': signatureHeader(body, signingSecret),
    },
    data: body,
  })
  return response.status()
}

async function seedPendingTransaction(scope: { organizationId: string; tenantId: string }, paymentIntentId: string): Promise<string> {
  return withClient(async (client) => {
    const result = await client.query<{ id: string }>(
      `insert into gateway_transactions
         (id, payment_id, provider_key, provider_session_id, unified_status, amount, captured_amount, currency_code,
          gateway_metadata, organization_id, tenant_id, created_at, updated_at)
       values (gen_random_uuid(), gen_random_uuid(), 'stripe', $1, 'pending', 10, 0, 'USD',
               $2::jsonb, $3, $4, now(), now())
       returning id`,
      [paymentIntentId, JSON.stringify({ paymentIntentId }), scope.organizationId, scope.tenantId],
    )
    return result.rows[0].id
  })
}

async function readTransactionStatus(id: string): Promise<string> {
  return withClient(async (client) => {
    const result = await client.query<{ unified_status: string }>(
      'select unified_status from gateway_transactions where id = $1',
      [id],
    )
    return result.rows[0]?.unified_status ?? ''
  })
}

async function seedLegacyCredentialsRow(
  scope: { organizationId: string; tenantId: string },
  credentials: Record<string, unknown>,
): Promise<void> {
  await withClient(async (client) => {
    await client.query(
      `delete from integration_credentials
        where integration_id = 'gateway_stripe' and organization_id = $1 and tenant_id = $2 and user_id is null`,
      [scope.organizationId, scope.tenantId],
    )
    await client.query(
      `insert into integration_credentials
         (id, integration_id, credentials, organization_id, tenant_id, user_id, created_at, updated_at)
       values ($1, 'gateway_stripe', $2::jsonb, $3, $4, null, now(), now())`,
      [randomUUID(), JSON.stringify(credentials), scope.organizationId, scope.tenantId],
    )
  })
}

/**
 * TC-STRIPE-003: Stripe rejects empty webhook secrets on save, health check, and webhook verification (#13941).
 *
 * Uses a dedicated isolated organization so Stripe credentials never collide with TC-STRIPE-001 or TC-STRIPE-002.
 */
test.describe('TC-STRIPE-003: Stripe empty webhook secret protection (#13941)', () => {
  test('refuses blank webhookSecret on save, rejects forged webhooks for legacy blank rows, and preserves valid masked controls', async ({
    request,
  }) => {
    const token = await getAuthToken(request, 'superadmin')
    const probe = await apiRequest(request, 'GET', CREDENTIALS_PATH, { token })
    test.skip(probe.status() === 404, 'gateway_stripe is not enabled in this build')
    test.skip(probe.status() === 503, 'Integration credentials encryption is unavailable in this environment')
    expect(probe.status()).toBe(200)

    const { tenantId } = getTokenContext(token)
    expect(tenantId).toBeTruthy()

    let organizationId: string | null = null
    const transactionIds: string[] = []
    const realWebhookSecret = `whsec_tcstripe003_${stamp}`
    const paymentIntentId = `pi_tcstripe003_${stamp}`

    try {
      organizationId = await createOrganizationFixture(request, token, {
        name: `issue-13941-stripe-${stamp}`,
        tenantId,
      })
      const selectedOrgId = organizationId
      const scope = { organizationId: selectedOrgId, tenantId }

      const putCreds = (credentials: Record<string, unknown>, unchangedSecretFields?: string[]) =>
        apiRequestWithSelectedOrg(request, 'PUT', CREDENTIALS_PATH, {
          token,
          selectedOrgId,
          data: { credentials, unchangedSecretFields },
        })
      const getCreds = () =>
        apiRequestWithSelectedOrg(request, 'GET', CREDENTIALS_PATH, { token, selectedOrgId })

      // 1. Saving empty, whitespace, null, or omitted webhookSecret is refused with 422.
      for (const invalidPayload of [
        { publishableKey: 'pk_test_13941', secretKey: 'sk_test_13941', webhookSecret: '' },
        { publishableKey: 'pk_test_13941', secretKey: 'sk_test_13941', webhookSecret: '   ' },
        { publishableKey: 'pk_test_13941', secretKey: 'sk_test_13941', webhookSecret: null },
        { publishableKey: 'pk_test_13941', secretKey: 'sk_test_13941' },
      ]) {
        const res = await putCreds(invalidPayload)
        expect(res.status(), `payload ${JSON.stringify(invalidPayload)} must be refused`).toBe(422)
      }

      const afterRefused = await readJsonSafe<{ credentials?: Record<string, unknown> }>(await getCreds())
      expect(afterRefused?.credentials).toEqual({})

      // 2. Pre-saved legacy settings with blank/whitespace/missing webhookSecret:
      //    forged webhook signed with empty/blank key gets 401, transaction stays pending, health is unhealthy.
      const transactionId = await seedPendingTransaction(scope, paymentIntentId)
      transactionIds.push(transactionId)

      for (const legacyCase of [
        { creds: { publishableKey: 'pk_test_legacy', secretKey: 'sk_test_legacy', webhookSecret: '' }, signingKey: '' },
        { creds: { publishableKey: 'pk_test_legacy', secretKey: 'sk_test_legacy', webhookSecret: '   ' }, signingKey: '   ' },
        { creds: { publishableKey: 'pk_test_legacy', secretKey: 'sk_test_legacy' }, signingKey: '' },
      ]) {
        await seedLegacyCredentialsRow(scope, legacyCase.creds)

        const webhookStatus = await postPaymentSucceededWebhook(request, paymentIntentId, legacyCase.signingKey)
        expect(webhookStatus).toBe(401)
        expect(await readTransactionStatus(transactionId)).toBe('pending')

        const healthRes = await apiRequestWithSelectedOrg(request, 'POST', HEALTH_PATH, { token, selectedOrgId })
        expect(healthRes.status()).toBe(200)
        const healthBody = await readJsonSafe<{ status?: string; details?: Record<string, unknown> }>(healthRes)
        expect(healthBody?.status).toBe('unhealthy')
        expect(healthBody?.details?.missingCredential).toBe('webhookSecret')

        const maskedSave = await putCreds({
          publishableKey: 'pk_test_legacy',
          secretKey: MASKED_SECRET_VALUE,
          webhookSecret: MASKED_SECRET_VALUE,
        })
        expect(maskedSave.status()).toBe(422)

        const unchangedSave = await putCreds(
          { publishableKey: 'pk_test_legacy' },
          ['secretKey', 'webhookSecret'],
        )
        expect(unchangedSave.status()).toBe(422)
      }

      // 3. Controls: save a real webhookSecret, preserve it across partial masked/unchanged updates,
      //    verify empty/wrong key still get 401, and real key gets 202 + captures the pending payment.
      const validSave = await putCreds({
        publishableKey: 'pk_test_valid_13941',
        secretKey: 'sk_test_valid_13941',
        webhookSecret: realWebhookSecret,
      })
      expect(validSave.status(), await validSave.text()).toBe(200)

      const partialUnchanged = await putCreds(
        { publishableKey: 'pk_test_valid_13941_v2' },
        ['secretKey', 'webhookSecret'],
      )
      expect(partialUnchanged.status(), await partialUnchanged.text()).toBe(200)

      const partialMasked = await putCreds({
        publishableKey: 'pk_test_valid_13941_v3',
        secretKey: MASKED_SECRET_VALUE,
        webhookSecret: MASKED_SECRET_VALUE,
      })
      expect(partialMasked.status(), await partialMasked.text()).toBe(200)

      const readAfterPartial = await readJsonSafe<{
        credentials?: Record<string, unknown>
        secretFieldsConfigured?: Record<string, boolean>
      }>(await getCreds())
      expect(readAfterPartial?.credentials?.publishableKey).toBe('pk_test_valid_13941_v3')
      expect(readAfterPartial?.credentials?.webhookSecret).toBe(MASKED_SECRET_VALUE)
      expect(readAfterPartial?.secretFieldsConfigured).toEqual({ secretKey: true, webhookSecret: true })

      expect(await postPaymentSucceededWebhook(request, paymentIntentId, '')).toBe(401)
      expect(await readTransactionStatus(transactionId)).toBe('pending')

      expect(await postPaymentSucceededWebhook(request, paymentIntentId, `whsec_wrong_${stamp}`)).toBe(401)
      expect(await readTransactionStatus(transactionId)).toBe('pending')

      expect(await postPaymentSucceededWebhook(request, paymentIntentId, realWebhookSecret)).toBe(202)
      await expect.poll(() => readTransactionStatus(transactionId)).toBe('captured')
    } finally {
      await withClient(async (client) => {
        if (transactionIds.length > 0) {
          await client.query(
            "delete from integration_logs where scope_entity_type = 'payment_transaction' and scope_entity_id = any($1)",
            [transactionIds],
          )
          await client.query('delete from gateway_transactions where id = any($1::uuid[])', [transactionIds])
        }
        await client.query("delete from gateway_webhook_events where provider_key = 'stripe' and idempotency_key like $1", [
          `evt_tcstripe003_${stamp}_%`,
        ])
        if (organizationId) {
          await client.query(
            "delete from integration_logs where integration_id = 'gateway_stripe' and organization_id = $1",
            [organizationId],
          )
          await client.query(
            "delete from integration_states where integration_id = 'gateway_stripe' and organization_id = $1",
            [organizationId],
          )
        }
      }).catch(() => undefined)
      await deleteIntegrationCredentialsInDb(organizationId).catch(() => undefined)
      await deleteOrganizationIfExists(request, token, organizationId)
    }
  })
})
