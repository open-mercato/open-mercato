import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { getTokenScope } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createMinimalRoleUser } from '@open-mercato/core/helpers/integration/scopedActorFixtures'

async function deleteTransactions(ids: string[]) {
  if (ids.length === 0) return
  await withClient(async (client) => {
    await client.query(
      "delete from integration_logs where scope_entity_type = 'payment_transaction' and scope_entity_id = any($1)",
      [ids],
    )
    await client.query('delete from gateway_payment_operations where transaction_id = any($1::uuid[])', [ids])
    await client.query('delete from gateway_transactions where id = any($1::uuid[])', [ids])
  })
}

/**
 * TC-PGWY-13911: Transaction detail hides raw provider buyer PII and client secrets
 * from callers without checkout.viewPii (and never exposes secrets to any caller),
 * while preserving legitimate non-PII operational metadata.
 */
test.describe('TC-PGWY-13911: payment_gateways transaction detail metadata sanitization', () => {
  test('omits buyer PII and client secrets from transaction detail while preserving safe operational metadata', async ({
    request,
  }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const { organizationId, tenantId } = getTokenScope(adminToken)
    expect(organizationId, 'admin token must carry organizationId').toBeTruthy()
    expect(tenantId, 'admin token must carry tenantId').toBeTruthy()

    const viewer = await createMinimalRoleUser(request, {
      label: 'pgwy-no-pii',
      features: ['payment_gateways.view'],
    })

    const transactionId = randomUUID()
    const paymentId = randomUUID()
    const stamp = randomUUID().slice(0, 8)
    const buyerEmail = `buyer-${stamp}@example.com`
    const buyerName = `Alice Buyer ${stamp}`
    const buyerPhone = `+155501${stamp.slice(0, 4)}`
    const buyerAddressLine = `123 Private Lane ${stamp}`
    const leakedSecret = `pi_${stamp}_secret_leaked_webhook`
    const sessionSecret = `pi_${stamp}_secret_embedded_session`

    const rawLegacyMetadata = {
      id: `ch_${stamp}`,
      object: 'charge',
      payment_intent: `pi_${stamp}`,
      paymentIntentId: `pi_${stamp}`,
      publishableKey: `pk_test_${stamp}`,
      status: 'succeeded',
      currency: 'usd',
      amount: 4200,
      amount_captured: 4200,
      captured: true,
      refunded: false,
      client_secret: leakedSecret,
      clientSession: {
        type: 'embedded',
        rendererKey: 'stripe',
        payload: {
          clientSecret: sessionSecret,
          publishableKey: `pk_test_${stamp}`,
        },
      },
      billing_details: {
        name: buyerName,
        email: buyerEmail,
        phone: buyerPhone,
        address: {
          line1: buyerAddressLine,
          city: 'Warsaw',
          postal_code: '00-001',
          country: 'PL',
        },
      },
      receipt_email: buyerEmail,
      shipping: {
        name: buyerName,
        phone: buyerPhone,
        address: { line1: buyerAddressLine },
      },
      customer_details: {
        email: buyerEmail,
        name: buyerName,
      },
      captureResult: {
        chargeId: `ch_${stamp}`,
        billing_details: { email: buyerEmail },
      },
    }

    try {
      await withClient(async (client) => {
        await client.query(
          `insert into gateway_transactions
            (id, payment_id, provider_key, provider_session_id, unified_status, gateway_status,
             client_secret, amount, captured_amount, currency_code, gateway_metadata, webhook_log,
             organization_id, tenant_id, created_at, updated_at)
           values ($1, $2, 'stripe', $3, 'captured', 'charge.succeeded',
                   $4, '42.00', '42.00', 'USD', $5::jsonb, '[]'::jsonb,
                   $6, $7, now(), now())`,
          [
            transactionId,
            paymentId,
            `pi_${stamp}`,
            `pi_${stamp}_secret_column`,
            JSON.stringify(rawLegacyMetadata),
            organizationId,
            tenantId,
          ],
        )
      })

      // 1. View-only user without checkout.viewPii gets 200 with safe operational fields only.
      const viewerDetailRes = await apiRequest(
        request,
        'GET',
        `/api/payment_gateways/transactions/${transactionId}`,
        { token: viewer.token },
      )
      expect(viewerDetailRes.status()).toBe(200)
      const viewerDetailText = await viewerDetailRes.text()
      const viewerDetailBody = JSON.parse(viewerDetailText) as {
        transaction: { id: string; gatewayMetadata: Record<string, unknown> | null }
      }

      expect(viewerDetailBody.transaction.id).toBe(transactionId)
      expect(viewerDetailBody.transaction.gatewayMetadata).toEqual({
        id: `ch_${stamp}`,
        object: 'charge',
        payment_intent: `pi_${stamp}`,
        paymentIntentId: `pi_${stamp}`,
        publishableKey: `pk_test_${stamp}`,
        status: 'succeeded',
        currency: 'usd',
        amount: 4200,
        amount_captured: 4200,
        captured: true,
        refunded: false,
        captureResult: { chargeId: `ch_${stamp}` },
      })

      for (const forbidden of [
        buyerEmail,
        buyerName,
        buyerPhone,
        buyerAddressLine,
        leakedSecret,
        sessionSecret,
        `pi_${stamp}_secret_column`,
        'billing_details',
        'receipt_email',
        'customer_details',
        'client_secret',
        'clientSession',
      ]) {
        expect(viewerDetailText, `viewer detail response must not contain ${forbidden}`).not.toContain(forbidden)
      }

      // 2. Control: list route for the same view-only user returns 200 without buyer email or secrets.
      const viewerListRes = await apiRequest(
        request,
        'GET',
        `/api/payment_gateways/transactions?search=${encodeURIComponent(transactionId)}`,
        { token: viewer.token },
      )
      expect(viewerListRes.status()).toBe(200)
      const viewerListText = await viewerListRes.text()
      expect(viewerListText).toContain(transactionId)
      expect(viewerListText).not.toContain(buyerEmail)
      expect(viewerListText).not.toContain(leakedSecret)
      expect(viewerListText).not.toContain(sessionSecret)

      // 3. Even an admin user receives sanitized operational metadata without client secrets or raw buyer PII.
      const adminDetailRes = await apiRequest(
        request,
        'GET',
        `/api/payment_gateways/transactions/${transactionId}`,
        { token: adminToken },
      )
      expect(adminDetailRes.status()).toBe(200)
      const adminDetailText = await adminDetailRes.text()
      const adminDetailBody = JSON.parse(adminDetailText) as {
        transaction: { gatewayMetadata: Record<string, unknown> | null }
      }
      expect(adminDetailBody.transaction.gatewayMetadata).toEqual(viewerDetailBody.transaction.gatewayMetadata)
      expect(adminDetailText).not.toContain(buyerEmail)
      expect(adminDetailText).not.toContain(leakedSecret)
      expect(adminDetailText).not.toContain(sessionSecret)
    } finally {
      try {
        await deleteTransactions([transactionId])
      } finally {
        await viewer.cleanup()
      }
    }
  })
})
