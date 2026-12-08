import { expect, test, type APIRequestContext } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { computeAutopayHash } from '../lib/hash'
import en from '../i18n/en.json' with { type: 'json' }
import {
  AUTOPAY_FIXTURE_SERVICE_ID,
  AUTOPAY_FIXTURE_SHARED_KEY,
  AUTOPAY_INTEGRATION_TEST_TIMEOUT_MS,
  configureAutopayIntegration,
  createAutopayScopeFixture,
  createAutopaySession,
  type AutopayScope,
} from './helpers/fixtures'
import { drainEventsQueue } from './helpers/runtime'

const SUCCESS_URL = 'https://shop.example.invalid/checkout/success'
const CANCEL_URL = 'https://shop.example.invalid/checkout/cancel'

/**
 * A host outside the two documented Autopay hosts: the status client rejects it
 * before any network I/O, so the return route falls back to the stored status.
 * This is the same mechanism the vault-return spec relies on.
 */
const UNREACHABLE_GATEWAY_URL = 'https://autopay.example.invalid/payment'

function signedReturnPath(orderId: string): string {
  const hash = computeAutopayHash([AUTOPAY_FIXTURE_SERVICE_ID, orderId], AUTOPAY_FIXTURE_SHARED_KEY, 'sha256')
  const query = new URLSearchParams({ ServiceID: AUTOPAY_FIXTURE_SERVICE_ID, OrderID: orderId, Hash: hash })
  return `/api/gateway_autopay/return?${query.toString()}`
}

function payerReturn(request: APIRequestContext, path: string) {
  return request.get(path, { maxRedirects: 0, headers: { 'Accept-Language': 'en' } })
}

async function setStoredStatus(scope: AutopayScope, transactionId: string, unifiedStatus: string): Promise<void> {
  await withClient(async (client) => {
    await client.query(
      'UPDATE gateway_transactions SET unified_status = $1 WHERE id = $2 AND tenant_id = $3 AND organization_id = $4',
      [unifiedStatus, transactionId, scope.tenantId, scope.organizationId],
    )
  })
}

async function deleteScopeTransactions(scope: AutopayScope): Promise<void> {
  await withClient(async (client) => {
    await client.query('DELETE FROM gateway_transactions WHERE tenant_id = $1 AND organization_id = $2', [
      scope.tenantId,
      scope.organizationId,
    ])
  })
}

/**
 * TC-AUTOPAY-005: payer-return outcomes per unified status
 *
 * Autopay redirects the payer right after authorization and the signed return
 * carries no status, so the return route decides from the canonical status it
 * reads itself. A still-pending payer is sent to the shop success page, which
 * reads the final status through the API; a status the adapter could not
 * recognize is never redirected to a success page but gets a neutral page with
 * a link back to the shop; a failed payment goes to the cancel page.
 */
test.describe('TC-AUTOPAY-005: payer-return outcomes', () => {
  test('routes pending, unknown and failed payments honestly', async ({ request }) => {
    test.setTimeout(AUTOPAY_INTEGRATION_TEST_TIMEOUT_MS)

    const token = await getAuthToken(request, 'superadmin')
    const fixture = await createAutopayScopeFixture(request, token, 'tc-autopay-005', drainEventsQueue)

    try {
      const { scope } = fixture
      await configureAutopayIntegration(request, token, scope, { gatewayUrl: UNREACHABLE_GATEWAY_URL })

      const payment = await createAutopaySession(request, token, scope, 12.5, {
        successUrl: SUCCESS_URL,
        cancelUrl: CANCEL_URL,
      })
      expect(payment.status).toBe('pending')
      const returnPath = signedReturnPath(payment.sessionId)

      const pendingReturn = await payerReturn(request, returnPath)
      expect(pendingReturn.status(), 'a still-pending payer is sent to the success page').toBe(302)
      expect(pendingReturn.headers()['location']).toBe(SUCCESS_URL)
      expect(pendingReturn.headers()['cache-control']).toContain('no-store')

      await setStoredStatus(scope, payment.transactionId, 'unknown')
      const unknownReturn = await payerReturn(request, returnPath)
      expect(unknownReturn.status(), 'an unrecognized status is never redirected').toBe(200)
      expect(unknownReturn.headers()['location']).toBeUndefined()
      const unknownHtml = await unknownReturn.text()
      expect(unknownHtml).toContain(en['gateway_autopay.return.unconfirmedTitle'])
      expect(unknownHtml).toContain(`<a href="${SUCCESS_URL}">${en['gateway_autopay.return.backToShop']}</a>`)

      await setStoredStatus(scope, payment.transactionId, 'failed')
      const failedReturn = await payerReturn(request, returnPath)
      expect(failedReturn.status(), 'a failed payment is sent to the cancel page').toBe(302)
      expect(failedReturn.headers()['location']).toBe(CANCEL_URL)

      const unsignedReturn = await payerReturn(
        request,
        `/api/gateway_autopay/return?${new URLSearchParams({
          ServiceID: AUTOPAY_FIXTURE_SERVICE_ID,
          OrderID: payment.sessionId,
          Hash: 'not-the-signature',
        })}`,
      )
      expect(unsignedReturn.status(), 'the stored status is only read behind a valid signature').toBe(400)
    } finally {
      await deleteScopeTransactions(fixture.scope).catch(() => undefined)
      await fixture.cleanup()
    }
  })
})
