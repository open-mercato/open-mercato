import { expect, test, type APIRequestContext } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { getAuthToken, apiRequest } from '@open-mercato/core/modules/core/__integration__/helpers/api'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { createPaymentSession, getTransactionStatus } from './helpers/fixtures'

/**
 * TC-PGWY-030: Refunds cannot add up past the captured amount (#13996)
 *
 * Captures already reserve against a captured-to-date ledger. Refunds used to pass the
 * requested amount straight to the provider, so sequential 60 + 61 and parallel refunds
 * could return more than was captured. The service now reserves each refund against the
 * remaining captured amount before the adapter is called.
 */
test.describe('TC-PGWY-030: Cumulative refund ceiling', () => {
  async function capture(
    request: APIRequestContext,
    token: string,
    transactionId: string,
    operationId: string,
    amount?: number,
  ) {
    return apiRequest(request, 'POST', '/api/payment_gateways/capture', {
      token,
      data: { transactionId, operationId, ...(amount !== undefined ? { amount } : {}) },
    })
  }

  async function deleteTransactions(ids: string[]) {
    if (!ids.length) return
    await withClient(async (client) => {
      await client.query("delete from integration_logs where scope_entity_type = 'payment_transaction' and scope_entity_id = any($1)", [ids])
      await client.query('delete from gateway_payment_operations where transaction_id = any($1::uuid[])', [ids])
      await client.query('delete from gateway_transactions where id = any($1::uuid[])', [ids])
    })
  }

  async function refund(
    request: APIRequestContext,
    token: string,
    transactionId: string,
    amount: number | undefined,
    operationId: string,
  ) {
    return apiRequest(request, 'POST', '/api/payment_gateways/refund', {
      token,
      data: { transactionId, amount, reason: 'QA refund ceiling', operationId },
    })
  }

  async function capturedSession(request: APIRequestContext, token: string, amount: number) {
    const session = await createPaymentSession(request, token, {
      providerKey: 'mock',
      amount,
      currencyCode: 'USD',
      captureMethod: 'manual',
    })
    const captured = await capture(request, token, session.transactionId, `cap-${randomUUID()}`)
    expect(captured.ok()).toBe(true)
    return session
  }

  test('rejects a second partial refund that would exceed the captured amount', async ({ request }) => {
    const token = await getAuthToken(request)
    const suffix = randomUUID()
    const session = await capturedSession(request, token, 100)

    const first = await refund(request, token, session.transactionId, 60, `ref-a-${suffix}`)
    expect(first.ok()).toBe(true)
    expect((await first.json()).refundedAmount).toBe(60)

    const second = await refund(request, token, session.transactionId, 61, `ref-b-${suffix}`)
    expect(second.status()).toBe(409)
    expect((await second.json()).code).toBe('payment_refund_ceiling_exceeded')

    const rest = await refund(request, token, session.transactionId, 40, `ref-c-${suffix}`)
    expect(rest.ok()).toBe(true)
    expect((await rest.json()).refundedAmount).toBe(40)

    const extra = await refund(request, token, session.transactionId, 1, `ref-d-${suffix}`)
    expect(extra.status()).toBe(409)
    expect((await extra.json()).code).toBe('payment_invalid_status')

    const status = await getTransactionStatus(request, token, session.transactionId)
    expect(status.status).toBe('refunded')
  })

  test('refunds only the remainder when a later request omits the amount', async ({ request }) => {
    const token = await getAuthToken(request)
    const suffix = randomUUID()
    const session = await capturedSession(request, token, 80)

    const first = await refund(request, token, session.transactionId, 30, `rest-a-${suffix}`)
    expect(first.ok()).toBe(true)

    const rest = await refund(request, token, session.transactionId, undefined, `rest-b-${suffix}`)
    expect(rest.ok()).toBe(true)
    expect((await rest.json()).refundedAmount).toBe(50)

    const extra = await refund(request, token, session.transactionId, 1, `rest-c-${suffix}`)
    expect(extra.status()).toBe(409)
  })

  test('replays a repeated operation id instead of refunding a second time', async ({ request }) => {
    const token = await getAuthToken(request)
    const suffix = randomUUID()
    const session = await capturedSession(request, token, 50)
    const operationId = `replay-${suffix}`

    const first = await refund(request, token, session.transactionId, 20, operationId)
    expect(first.ok()).toBe(true)
    const firstBody = await first.json()

    const replay = await refund(request, token, session.transactionId, 20, operationId)
    expect(replay.ok()).toBe(true)
    expect(await replay.json()).toEqual(firstBody)

    const remainder = await refund(request, token, session.transactionId, 30, `remainder-${suffix}`)
    expect(remainder.ok()).toBe(true)
    expect((await remainder.json()).refundedAmount).toBe(30)
  })

  test('keeps identical in-flight refunds as one operation and still allows a distinct equal partial', async ({ request }) => {
    const token = await getAuthToken(request)
    const suffix = randomUUID()
    const session = await capturedSession(request, token, 40)
    const payload = {
      transactionId: session.transactionId,
      amount: 10,
      reason: 'Partial return',
      operationId: `refund-a-${suffix}`,
    }

    const first = await apiRequest(request, 'POST', '/api/payment_gateways/refund', { token, data: payload })
    expect(first.ok()).toBe(true)
    const firstResult = await first.json()

    const replay = await apiRequest(request, 'POST', '/api/payment_gateways/refund', { token, data: payload })
    expect(replay.ok()).toBe(true)
    expect(await replay.json()).toEqual(firstResult)

    const distinct = await apiRequest(request, 'POST', '/api/payment_gateways/refund', {
      token,
      data: { ...payload, operationId: `refund-b-${suffix}` },
    })
    expect(distinct.ok()).toBe(true)
    expect((await distinct.json()).refundId).not.toBe(firstResult.refundId)
  })

  test('rejects concurrent refunds that would jointly exceed the captured amount', async ({ request }) => {
    const token = await getAuthToken(request)
    const suffix = randomUUID()
    const session = await capturedSession(request, token, 100)

    const amounts = [60, 61, 62, 63, 64, 65]
    const responses = await Promise.all(
      amounts.map((amount, index) => refund(request, token, session.transactionId, amount, `race-${index}-${suffix}`)),
    )

    const accepted = []
    for (const response of responses) {
      if (response.ok()) accepted.push(await response.json())
      else expect(response.status()).toBe(409)
    }

    const refundedTotal = accepted.reduce((sum, body) => sum + Number(body.refundedAmount), 0)
    expect(refundedTotal).toBeLessThanOrEqual(100)
    expect(accepted.length).toBeGreaterThan(0)
    expect(accepted.length).toBeLessThan(amounts.length)
  })

  test('enforces the cumulative refund ceiling against the partially captured amount rather than the authorized amount', async ({ request }) => {
    const token = await getAuthToken(request)
    const suffix = randomUUID()
    const createdIds: string[] = []

    try {
      const session = await createPaymentSession(request, token, {
        providerKey: 'mock',
        amount: 100,
        currencyCode: 'USD',
        captureMethod: 'manual',
      })
      createdIds.push(session.transactionId)

      const partialCapture = await capture(request, token, session.transactionId, `partial-cap-${suffix}`, 60)
      expect(partialCapture.ok()).toBe(true)

      const first = await refund(request, token, session.transactionId, 40, `partial-ref-a-${suffix}`)
      expect(first.ok()).toBe(true)
      expect((await first.json()).refundedAmount).toBe(40)

      const over = await refund(request, token, session.transactionId, 21, `partial-ref-over-${suffix}`)
      expect(over.status()).toBe(409)
      expect((await over.json()).code).toBe('payment_refund_ceiling_exceeded')

      const exactRest = await refund(request, token, session.transactionId, 20, `partial-ref-rest-${suffix}`)
      expect(exactRest.ok()).toBe(true)
      expect((await exactRest.json()).refundedAmount).toBe(20)
    } finally {
      await deleteTransactions(createdIds).catch(() => undefined)
    }
  })

  test('enforces the refund ceiling when a captured payment already holds an acknowledged pending refund reservation', async ({ request }) => {
    const token = await getAuthToken(request)
    const suffix = randomUUID()
    const createdIds: string[] = []

    try {
      const session = await capturedSession(request, token, 100)
      createdIds.push(session.transactionId)

      await withClient(async (client) => {
        await client.query(
          `update gateway_transactions
             set refunded_amount = '60.0000'
           where id = $1`,
          [session.transactionId],
        )
      })

      const over = await refund(request, token, session.transactionId, 61, `pending-over-${suffix}`)
      expect(over.status()).toBe(409)
      expect((await over.json()).code).toBe('payment_refund_ceiling_exceeded')

      const remainder = await refund(request, token, session.transactionId, undefined, `pending-rest-${suffix}`)
      expect(remainder.ok()).toBe(true)
      expect((await remainder.json()).refundedAmount).toBe(40)

      const extra = await refund(request, token, session.transactionId, 1, `pending-extra-${suffix}`)
      expect(extra.status()).toBe(409)
      expect((await extra.json()).code).toBe('payment_refund_ceiling_exceeded')
    } finally {
      await deleteTransactions(createdIds).catch(() => undefined)
    }
  })
})
