import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api'
import {
  createOrganizationFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteUserIfExists,
  setUserAclVisibility,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { withClient, type IntegrationDbClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { getTokenScope, readJsonSafe } from '@open-mercato/core/modules/core/__integration__/helpers/generalFixtures'
import { drainIntegrationQueue } from '@open-mercato/core/helpers/integration/queue'
import {
  createFixedTemplateInput,
  createLinkFixture,
  deleteCheckoutEntityIfExists,
  findGatewayTransactionIdForCheckout,
  readCheckoutTransaction,
  readGatewayTransaction,
  readLink,
  sendMockGatewayWebhook,
  submitPayLink,
  waitForCheckoutStatus,
} from './helpers/fixtures'

export const integrationMeta = {
  description: 'Staff release-reservations route releases unpaid reservations, protects authorized/captured payments, enforces auth/scope, and is idempotent',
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

async function seedUnpaidReservation(params: {
  linkId: string
  tenantId: string
  organizationId: string
  amount: number
  status?: 'pending' | 'processing'
  transactionId?: string
  connection?: IntegrationDbClient
}): Promise<string> {
  const txId = params.transactionId ?? randomUUID()
  const idempotencyKey = `tc-chkt-050-${txId}`
  const insert = async (client: IntegrationDbClient) => {
    await client.query(
      `INSERT INTO checkout_transactions
         (id, link_id, amount, currency_code, status, payment_status, gateway_transaction_id,
          idempotency_key, organization_id, tenant_id, created_at, updated_at)
       VALUES ($1, $2, $3, 'USD', $7, 'pending', NULL, $4, $5, $6, now(), now())`,
      [txId, params.linkId, params.amount, idempotencyKey, params.organizationId, params.tenantId, params.status ?? 'pending'],
    )
    await client.query(
      `UPDATE checkout_links
       SET active_reservation_count = active_reservation_count + 1,
           is_locked = true,
           updated_at = now()
       WHERE id = $1 AND organization_id = $2 AND tenant_id = $3`,
      [params.linkId, params.organizationId, params.tenantId],
    )
  }
  if (params.connection) await insert(params.connection)
  else await withClient(insert)
  return txId
}

test.describe('TC-CHKT-050: Staff checkout link reservation release route', () => {
  test('releases unpaid reservations, unlocks link, enforces auth/scope, and is idempotent on repeat', async ({ request }) => {
    test.slow()
    let token: string | null = null
    let linkId: string | null = null

    try {
      token = await getAuthToken(request)
      const { tenantId, organizationId } = getTokenScope(token)
      const link = await createLinkFixture(request, token, {
        ...createFixedTemplateInput({
          status: 'active',
          collectCustomerDetails: false,
          gatewayProviderKey: 'mock_processing',
        }),
        maxCompletions: 2,
      })
      linkId = link.id

      const tx1Id = await seedUnpaidReservation({ linkId: link.id, tenantId, organizationId, amount: 49.99 })
      const tx2Id = await seedUnpaidReservation({ linkId: link.id, tenantId, organizationId, amount: 49.99 })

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

      const admin = await getAuthToken(request, 'superadmin')
      let foreignOrg: string | null = null
      let editor: string | null = null
      try {
        const email = `checkout-${randomUUID()}@example.test`
        const password = `Test-${randomUUID()}!`
        foreignOrg = await createOrganizationFixture(request, admin, { tenantId, name: `checkout-${randomUUID()}` })
        editor = await createUserFixture(request, admin, { email, password, organizationId: foreignOrg, roles: [] })
        await setUserAclVisibility(request, admin, { userId: editor, organizations: [foreignOrg], features: ['checkout.edit'] })
        const foreignToken = await getAuthToken(request, email, password)
        expect(getTokenScope(foreignToken)).toMatchObject({ tenantId, organizationId: foreignOrg })
        const denied = await apiRequest(request, 'POST', `/api/checkout/links/${link.id}/release-reservations`, { token: foreignToken })
        expect(denied.status()).toBe(404)
        expect(await readLink(request, token, link.id)).toMatchObject({ activeReservationCount: 2, completionCount: 0, isLocked: true })
      } finally {
        await deleteUserIfExists(request, admin, editor)
        await deleteOrganizationIfExists(request, admin, foreignOrg)
      }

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

      const [storedTx1, storedTx2] = await Promise.all([
        readCheckoutTransaction(request, token, tx1Id),
        readCheckoutTransaction(request, token, tx2Id),
      ])
      expect(storedTx1.status).toBe('expired')
      expect(storedTx2.status).toBe('expired')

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

      const linkDetailRes = await apiRequest(request, 'GET', `/api/checkout/links/${encodeURIComponent(link.id)}`, { token })
      expect(linkDetailRes.status()).toBe(200)
      const linkDetail = await readJsonSafe<LinkDetailResponse>(linkDetailRes)
      expect(linkDetail?.activeReservationCount).toBe(0)
      expect(linkDetail?.isLocked).toBe(false)
    } finally {
      await deleteCheckoutEntityIfExists(request, token, 'links', linkId)
    }
  })

  test('preserves a reservation committed while reconciliation waits on the link', async ({ request }) => {
    const token = await getAuthToken(request)
    const { tenantId, organizationId } = getTokenScope(token)
    const link = await createLinkFixture(request, token, createFixedTemplateInput({
      status: 'active', collectCustomerDetails: false, maxCompletions: 1,
    }))
    const transactionId = randomUUID()
    try {
      await withClient(async (creator) => {
        await creator.query('BEGIN')
        try {
          await seedUnpaidReservation({
            linkId: link.id, tenantId, organizationId, amount: 49.99, connection: creator, transactionId, status: 'processing',
          })
          const release = apiRequest(request, 'POST', `/api/checkout/links/${link.id}/release-reservations`, {
            token, retryTransport: false,
          })
          const [response] = await Promise.all([
            release,
            expect.poll(async () => {
              const result = await creator.query<{ waiting: boolean }>(
                `SELECT EXISTS (
                   SELECT 1 FROM pg_locks
                   WHERE relation = 'checkout_links'::regclass
                     AND mode = 'RowShareLock'
                     AND pg_backend_pid() = ANY(pg_blocking_pids(pid))
                 ) AS waiting`,
              )
              return result.rows[0].waiting
            }, { timeout: 15000 }).toBe(true).then(() => creator.query('COMMIT')),
          ])
          expect(response.status()).toBe(200)
          expect(await readJsonSafe(response)).toMatchObject({
            releasedCount: 0, activeReservationCount: 1, isLocked: true,
          })
        } catch (error) {
          await creator.query('ROLLBACK')
          throw error
        }
      })
      expect((await readCheckoutTransaction(request, token, transactionId)).status).toBe('processing')
      expect(await readLink(request, token, link.id)).toMatchObject({ activeReservationCount: 1, isLocked: true })
      const extra = await submitPayLink(request, link.slug, {
        customerData: {}, acceptedLegalConsents: {}, amount: 49.99,
      })
      expect(extra.status()).toBe(422)
    } finally {
      await withClient(async (client) => {
        await client.query(
          'DELETE FROM checkout_transactions WHERE id = $1 AND link_id = $2 AND tenant_id = $3 AND organization_id = $4',
          [transactionId, link.id, tenantId, organizationId],
        )
        await client.query(
          'UPDATE checkout_links SET active_reservation_count = 0, is_locked = false WHERE id = $1 AND tenant_id = $2 AND organization_id = $3',
          [link.id, tenantId, organizationId],
        )
      })
      await deleteCheckoutEntityIfExists(request, token, 'links', link.id)
    }
  })

  test('reconciles a cancelled session when the checkout missed its notification', async ({ request }) => {
    const token = await getAuthToken(request)
    const { tenantId, organizationId } = getTokenScope(token)
    const link = await createLinkFixture(request, token, createFixedTemplateInput({
      status: 'active', collectCustomerDetails: false, gatewayProviderKey: 'mock_processing', maxCompletions: 1,
    }))
    try {
      const submitted = await submitPayLink(request, link.slug, {
        customerData: {}, acceptedLegalConsents: {}, amount: 49.99,
      })
      expect(submitted.status()).toBe(201)
      const transactionId = (await readJsonSafe<{ transactionId: string }>(submitted))?.transactionId
      if (!transactionId) throw new Error('Missing checkout transaction')
      const gatewayId = await findGatewayTransactionIdForCheckout(request, token, transactionId)
      const gateway = await readGatewayTransaction(request, token, gatewayId)
      if (!gateway.providerSessionId) throw new Error('Missing mock session')
      const webhook = await sendMockGatewayWebhook(request, token, gateway.providerSessionId, 'cancelled', 49.99, {
        providerKey: 'mock_processing',
      })
      expect(webhook.ok()).toBe(true)
      await drainIntegrationQueue('events')
      expect((await waitForCheckoutStatus(request, token, transactionId, 'cancelled')).status).toBe('cancelled')
      await withClient(async (client) => {
        const updated = await client.query(
          `UPDATE checkout_transactions SET status = 'processing', payment_status = 'pending'
           WHERE id = $1 AND link_id = $2 AND tenant_id = $3 AND organization_id = $4 AND status = 'cancelled'`,
          [transactionId, link.id, tenantId, organizationId],
        )
        expect(updated.rowCount).toBe(1)
        await client.query(
          'UPDATE checkout_links SET active_reservation_count = 1, is_locked = true WHERE id = $1 AND tenant_id = $2 AND organization_id = $3',
          [link.id, tenantId, organizationId],
        )
      })
      for (const releasedCount of [1, 0]) {
        const response = await apiRequest(request, 'POST', `/api/checkout/links/${link.id}/release-reservations`, { token })
        expect(response.status()).toBe(200)
        expect(await readJsonSafe(response)).toMatchObject({ releasedCount, activeReservationCount: 0, isLocked: false })
      }
      expect((await readCheckoutTransaction(request, token, transactionId)).status).toBe('expired')
      expect((await readGatewayTransaction(request, token, gatewayId)).unifiedStatus).toBe('cancelled')
      expect(await readLink(request, token, link.id)).toMatchObject({ activeReservationCount: 0, completionCount: 0, isLocked: false })
    } finally {
      await deleteCheckoutEntityIfExists(request, token, 'links', link.id)
    }
  })

  test('protects captured and authorized gateway payments while releasing sibling unpaid reservations', async ({ request }) => {
    test.slow()
    let token: string | null = null
    let linkId: string | null = null

    try {
      token = await getAuthToken(request)
      const { tenantId, organizationId } = getTokenScope(token)
      const link = await createLinkFixture(request, token, {
        ...createFixedTemplateInput({
          status: 'active',
          collectCustomerDetails: false,
          gatewayProviderKey: 'mock_processing',
        }),
        maxCompletions: 3,
      })
      linkId = link.id

      // 1) Captured payment
      const paidSubmit = await submitPayLink(request, link.slug, {
        customerData: {},
        acceptedLegalConsents: {},
        amount: 49.99,
      })
      expect(paidSubmit.status()).toBe(201)
      const paidTxId = (await readJsonSafe<{ transactionId: string }>(paidSubmit))?.transactionId ?? ''
      expect(paidTxId).toBeTruthy()
      const paidGwId = await findGatewayTransactionIdForCheckout(request, token, paidTxId)
      const paidGw = await readGatewayTransaction(request, token, paidGwId)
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

      // 2) Authorized gateway session (mock_processing polls as authorized — must NOT be voided/cancelled!)
      const authSubmit = await submitPayLink(request, link.slug, {
        customerData: {},
        acceptedLegalConsents: {},
        amount: 49.99,
      })
      expect(authSubmit.status()).toBe(201)
      const authTxId = (await readJsonSafe<{ transactionId: string }>(authSubmit))?.transactionId ?? ''
      expect(authTxId).toBeTruthy()
      const authGwId = await findGatewayTransactionIdForCheckout(request, token, authTxId)

      // 3) Unpaid pending reservation (no gateway session)
      const unpaidTxId = await seedUnpaidReservation({ linkId: link.id, tenantId, organizationId, amount: 49.99 })

      // Release reservations: only the unpaid pending row is expired; captured and authorized stay intact.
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

      const [paidTx, authTx, authGw, unpaidTx, linkDetailRes] = await Promise.all([
        readCheckoutTransaction(request, token, paidTxId),
        readCheckoutTransaction(request, token, authTxId),
        readGatewayTransaction(request, token, authGwId),
        readCheckoutTransaction(request, token, unpaidTxId),
        apiRequest(request, 'GET', `/api/checkout/links/${encodeURIComponent(link.id)}`, { token }),
      ])
      expect(paidTx.status).toBe('completed')
      expect(authTx.status).toBe('completed')
      expect(authGw.unifiedStatus).toBe('authorized')
      expect(unpaidTx.status).toBe('expired')
      const linkDetail = await readJsonSafe<LinkDetailResponse>(linkDetailRes)
      expect(linkDetail?.completionCount).toBe(2)
      expect(linkDetail?.activeReservationCount).toBe(0)
      expect(linkDetail?.isLocked).toBe(false)
    } finally {
      await deleteCheckoutEntityIfExists(request, token, 'links', linkId)
    }
  })
})
