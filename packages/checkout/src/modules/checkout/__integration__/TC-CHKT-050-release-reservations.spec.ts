import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api'
import { readJsonSafe } from '@open-mercato/core/modules/core/__integration__/helpers/generalFixtures'
import { drainIntegrationQueue } from '@open-mercato/core/helpers/integration/queue'
import {
  createFixedTemplateInput,
  createLinkFixture,
  deleteCheckoutEntityIfExists,
  findGatewayTransactionIdForCheckout,
  readCheckoutTransaction,
  readGatewayTransaction,
  sendMockGatewayWebhook,
  submitPayLink,
  waitForCheckoutStatus,
} from './helpers/fixtures'

export const integrationMeta = {
  description: 'Staff release-reservations route cancels unpaid reservations, protects captured payments, enforces auth/scope, and is idempotent',
  dependsOnModules: ['checkout', 'payment_gateways'],
}

type ReleaseReservationsResponse = {
  ok?: boolean
  releasedCount?: number
  activeReservationCount?: number
  isLocked?: boolean
  error?: string
}

type LinkDetailResponse = {
  id?: string
  activeReservationCount?: number
  completionCount?: number
  isLocked?: boolean
}

test.describe('TC-CHKT-050: Staff checkout link reservation release route', () => {
  test('releases unpaid reservations, cancels gateway sessions, unlocks link, and is idempotent on repeat', async ({ request }) => {
    test.slow()
    let token: string | null = null
    let linkId: string | null = null

    try {
      token = await getAuthToken(request)
      const link = await createLinkFixture(request, token, {
        ...createFixedTemplateInput({
          status: 'active',
          collectCustomerDetails: false,
          gatewayProviderKey: 'mock_processing',
        }),
        maxCompletions: 2,
      })
      linkId = link.id

      // Submit two unpaid checkouts to fill maxCompletions=2 and lock the link.
      const submit1 = await submitPayLink(request, link.slug, {
        customerData: {},
        acceptedLegalConsents: {},
        amount: 49.99,
      })
      expect(submit1.status()).toBe(201)
      const tx1Id = (await readJsonSafe<{ transactionId: string }>(submit1))?.transactionId ?? ''
      expect(tx1Id).toBeTruthy()

      const submit2 = await submitPayLink(request, link.slug, {
        customerData: {},
        acceptedLegalConsents: {},
        amount: 49.99,
      })
      expect(submit2.status()).toBe(201)
      const tx2Id = (await readJsonSafe<{ transactionId: string }>(submit2))?.transactionId ?? ''
      expect(tx2Id).toBeTruthy()

      const gw1Id = await findGatewayTransactionIdForCheckout(request, token, tx1Id)
      const gw2Id = await findGatewayTransactionIdForCheckout(request, token, tx2Id)

      // Unauthenticated call is denied with 401.
      const baseUrl = process.env.BASE_URL?.trim() || 'http://localhost:3000'
      const unauthRes = await request.post(
        `${baseUrl}/api/checkout/links/${encodeURIComponent(link.id)}/release-reservations`,
      )
      expect(unauthRes.status()).toBe(401)

      // Unknown link id returns 404.
      const notFoundRes = await apiRequest(
        request,
        'POST',
        `/api/checkout/links/${encodeURIComponent(randomUUID())}/release-reservations`,
        { token },
      )
      expect(notFoundRes.status()).toBe(404)

      // Release unpaid reservations as authorized staff.
      const releaseRes = await apiRequest(
        request,
        'POST',
        `/api/checkout/links/${encodeURIComponent(link.id)}/release-reservations`,
        { token },
      )
      expect(releaseRes.status(), `Release failed: ${await releaseRes.text()}`).toBe(200)
      const releaseBody = await readJsonSafe<ReleaseReservationsResponse>(releaseRes)
      expect(releaseBody).toEqual({
        ok: true,
        releasedCount: 2,
        activeReservationCount: 0,
        isLocked: false,
      })

      // Both checkout transactions are expired and gateway sessions are cancelled.
      const [storedTx1, storedTx2, storedGw1, storedGw2] = await Promise.all([
        readCheckoutTransaction(request, token, tx1Id),
        readCheckoutTransaction(request, token, tx2Id),
        readGatewayTransaction(request, token, gw1Id),
        readGatewayTransaction(request, token, gw2Id),
      ])
      expect(storedTx1.status).toBe('expired')
      expect(storedTx2.status).toBe('expired')
      expect(storedGw1.unifiedStatus).toBe('cancelled')
      expect(storedGw2.unifiedStatus).toBe('cancelled')

      // Repeat call is idempotent and makes no further changes.
      const repeatRes = await apiRequest(
        request,
        'POST',
        `/api/checkout/links/${encodeURIComponent(link.id)}/release-reservations`,
        { token },
      )
      expect(repeatRes.status()).toBe(200)
      expect(await readJsonSafe<ReleaseReservationsResponse>(repeatRes)).toEqual({
        ok: true,
        releasedCount: 0,
        activeReservationCount: 0,
        isLocked: false,
      })

      // Link detail reflects zero active reservations and unlocked state.
      const linkDetailRes = await apiRequest(request, 'GET', `/api/checkout/links/${encodeURIComponent(link.id)}`, { token })
      expect(linkDetailRes.status()).toBe(200)
      const linkDetail = await readJsonSafe<LinkDetailResponse>(linkDetailRes)
      expect(linkDetail?.activeReservationCount).toBe(0)
      expect(linkDetail?.isLocked).toBe(false)
    } finally {
      await deleteCheckoutEntityIfExists(request, token, 'links', linkId)
    }
  })

  test('never expires a captured payment while releasing sibling unpaid reservations', async ({ request }) => {
    test.slow()
    let token: string | null = null
    let linkId: string | null = null

    try {
      token = await getAuthToken(request)
      const link = await createLinkFixture(request, token, {
        ...createFixedTemplateInput({
          status: 'active',
          collectCustomerDetails: false,
          gatewayProviderKey: 'mock_processing',
        }),
        maxCompletions: 2,
      })
      linkId = link.id

      const paidSubmit = await submitPayLink(request, link.slug, {
        customerData: {},
        acceptedLegalConsents: {},
        amount: 49.99,
      })
      expect(paidSubmit.status()).toBe(201)
      const paidTxId = (await readJsonSafe<{ transactionId: string }>(paidSubmit))?.transactionId ?? ''
      expect(paidTxId).toBeTruthy()

      const unpaidSubmit = await submitPayLink(request, link.slug, {
        customerData: {},
        acceptedLegalConsents: {},
        amount: 49.99,
      })
      expect(unpaidSubmit.status()).toBe(201)
      const unpaidTxId = (await readJsonSafe<{ transactionId: string }>(unpaidSubmit))?.transactionId ?? ''
      expect(unpaidTxId).toBeTruthy()

      // Capture the first transaction via mock gateway webhook.
      const paidGwId = await findGatewayTransactionIdForCheckout(request, token, paidTxId)
      const paidGw = await readGatewayTransaction(request, token, paidGwId)
      expect(paidGw.providerSessionId).toBeTruthy()
      const webhookRes = await sendMockGatewayWebhook(
        request,
        token,
        paidGw.providerSessionId!,
        'captured',
        49.99,
        { providerKey: 'mock_processing' },
      )
      expect(webhookRes.ok()).toBeTruthy()
      await drainIntegrationQueue('events')
      await waitForCheckoutStatus(request, token, paidTxId, 'completed', { attempts: 30, intervalMs: 200 })

      // Release unpaid reservations: only the unpaid one is expired; captured stays completed.
      const releaseRes = await apiRequest(
        request,
        'POST',
        `/api/checkout/links/${encodeURIComponent(link.id)}/release-reservations`,
        { token },
      )
      expect(releaseRes.status()).toBe(200)
      expect(await readJsonSafe<ReleaseReservationsResponse>(releaseRes)).toEqual({
        ok: true,
        releasedCount: 1,
        activeReservationCount: 0,
        isLocked: false,
      })

      const [paidTx, unpaidTx, linkDetailRes] = await Promise.all([
        readCheckoutTransaction(request, token, paidTxId),
        readCheckoutTransaction(request, token, unpaidTxId),
        apiRequest(request, 'GET', `/api/checkout/links/${encodeURIComponent(link.id)}`, { token }),
      ])
      expect(paidTx.status).toBe('completed')
      expect(unpaidTx.status).toBe('expired')
      const linkDetail = await readJsonSafe<LinkDetailResponse>(linkDetailRes)
      expect(linkDetail?.completionCount).toBe(1)
      expect(linkDetail?.activeReservationCount).toBe(0)
      expect(linkDetail?.isLocked).toBe(false)
    } finally {
      await deleteCheckoutEntityIfExists(request, token, 'links', linkId)
    }
  })
})
