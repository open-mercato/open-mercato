import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
  setUserAclVisibility,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { drainIntegrationQueue } from '@open-mercato/core/helpers/integration/queue'
import {
  createCustomerData,
  createFixedTemplateInput,
  createLinkFixture,
  deleteCheckoutEntityIfExists,
  findGatewayTransactionIdForCheckout,
  readGatewayTransaction,
  sendMockGatewayWebhook,
  submitPayLink,
  waitForCheckoutStatus,
} from './helpers/fixtures'

export const integrationMeta = {
  description:
    'Checkout browser SSE events omit payment amount, currency, gateway details, status, and pay-link slug for staff without checkout.view (#14954)',
  dependsOnModules: ['checkout', 'payment_gateways', 'events'],
}

const BASE_URL = process.env.BASE_URL?.trim() || 'http://localhost:3000'
const EVENTS_STREAM_PATH = '/api/events/stream'

type SseEventFrame = {
  raw: string
  id?: string
  payload?: Record<string, unknown>
  timestamp?: number
  organizationId?: string
}

type StaffEventStream = {
  events: SseEventFrame[]
  close: () => Promise<void>
}

async function openStaffEventStream(token: string): Promise<StaffEventStream> {
  const controller = new AbortController()
  const response = await fetch(new URL(EVENTS_STREAM_PATH, BASE_URL).toString(), {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'text/event-stream',
    },
    signal: controller.signal,
  })
  const reader = response.body?.getReader() ?? null
  let pump: Promise<void> = Promise.resolve()

  const close = async () => {
    controller.abort()
    await reader?.cancel().catch(() => undefined)
    await pump
  }

  try {
    expect(response.status, 'authenticated staff user can open /api/events/stream').toBe(200)
    expect(response.headers.get('content-type') ?? '').toContain('text/event-stream')
    expect(reader, 'SSE stream provides a readable body').toBeTruthy()

    const events: SseEventFrame[] = []
    let connected = false
    const decoder = new TextDecoder()

    pump = (async () => {
      let buffer = ''
      for (;;) {
        const { value, done } = await reader!.read()
        if (done) return
        buffer += decoder.decode(value, { stream: true })
        const frames = buffer.split('\n\n')
        buffer = frames.pop() ?? ''
        for (const frame of frames) {
          if (frame.split('\n').some((line) => line.startsWith(': connected'))) connected = true
          const data = frame
            .split('\n')
            .filter((line) => line.startsWith('data: '))
            .map((line) => line.slice(6))
            .join('\n')
          if (!data || data === ':heartbeat') continue
          try {
            const parsed = JSON.parse(data) as Omit<SseEventFrame, 'raw'>
            events.push({ ...parsed, raw: data })
          } catch {
            continue
          }
        }
      }
    })().catch(() => undefined)

    await expect
      .poll(() => connected, { timeout: 15_000, message: 'staff SSE stream flushes its connected comment' })
      .toBe(true)

    return { events, close }
  } catch (error) {
    await close()
    throw error
  }
}

test.describe('TC-CHKT-14954: checkout browser SSE payload projection', () => {
  test('omits amount, currency, gateway details, paymentStatus, and link slug on staff SSE stream', async ({
    request,
  }) => {
    const superadminToken = await getAuthToken(request, 'superadmin')
    const adminToken = await getAuthToken(request, 'admin')
    const { organizationId, tenantId } = getTokenContext(adminToken)

    const suffix = randomUUID().replaceAll('-', '').slice(0, 10)
    const payerEmail = `payer-sse-${suffix}@example.test`
    const amount = 73.45

    let roleId: string | null = null
    let observerUserId: string | null = null
    let foreignOrgId: string | null = null
    let foreignUserId: string | null = null
    let completedLinkId: string | null = null
    let failedLinkId: string | null = null
    let observerStream: StaffEventStream | null = null
    let foreignStream: StaffEventStream | null = null

    try {
      // Narrow role with no checkout permissions.
      roleId = await createRoleFixture(request, superadminToken, { name: `chkt-sse-observer-${suffix}` })
      await setRoleAclFeatures(request, superadminToken, {
        roleId,
        features: ['customers.people.view'],
      })

      const observerEmail = `chkt-sse-observer-${suffix}@example.test`
      const observerPassword = `Test-${randomUUID()}!`
      observerUserId = await createUserFixture(request, superadminToken, {
        email: observerEmail,
        password: observerPassword,
        organizationId,
        roles: [roleId],
      })
      await setUserAclVisibility(request, superadminToken, {
        userId: observerUserId,
        organizations: [organizationId],
        features: ['customers.people.view'],
      })
      const observerToken = await getAuthToken(request, observerEmail, observerPassword)

      foreignOrgId = await createOrganizationFixture(request, superadminToken, {
        tenantId,
        name: `Checkout SSE Foreign Org ${suffix}`,
      })
      const foreignEmail = `chkt-sse-foreign-${suffix}@example.test`
      const foreignPassword = `Test-${randomUUID()}!`
      foreignUserId = await createUserFixture(request, superadminToken, {
        email: foreignEmail,
        password: foreignPassword,
        organizationId: foreignOrgId,
        roles: [roleId],
      })
      await setUserAclVisibility(request, superadminToken, {
        userId: foreignUserId,
        organizations: [foreignOrgId],
        features: ['customers.people.view'],
      })
      const foreignToken = await getAuthToken(request, foreignEmail, foreignPassword)

      // Controls: narrow-role staff gets 403 on checkout transactions and links APIs.
      const forbiddenTxRes = await apiRequest(request, 'GET', '/api/checkout/transactions?pageSize=5', {
        token: observerToken,
      })
      expect(forbiddenTxRes.status(), 'staff without checkout.view gets 403 on /api/checkout/transactions').toBe(403)

      const forbiddenLinksRes = await apiRequest(request, 'GET', '/api/checkout/links?pageSize=5', {
        token: observerToken,
      })
      expect(forbiddenLinksRes.status(), 'staff without checkout.view gets 403 on /api/checkout/links').toBe(403)

      observerStream = await openStaffEventStream(observerToken)
      foreignStream = await openStaffEventStream(foreignToken)

      // 1. Create active pay link (maxCompletions: 1) -> emits checkout.link.published.
      const completedLink = await createLinkFixture(request, adminToken, {
        ...createFixedTemplateInput({
          status: 'active',
          fixedPriceAmount: amount,
          fixedPriceOriginalAmount: 99.99,
          fixedPriceCurrencyCode: 'USD',
          gatewayProviderKey: 'mock_processing',
          maxCompletions: 1,
        }),
      })
      completedLinkId = completedLink.id

      let publishedFrame: SseEventFrame | undefined
      await expect
        .poll(
          () => {
            publishedFrame = observerStream?.events.find(
              (event) => event.id === 'checkout.link.published' && event.payload?.id === completedLink.id,
            )
            return Boolean(publishedFrame)
          },
          { timeout: 15_000, message: 'observer SSE stream receives projected checkout.link.published' },
        )
        .toBe(true)

      expect(publishedFrame!.payload).toEqual({
        id: completedLink.id,
        organizationId,
        tenantId,
      })
      expect(publishedFrame!.raw).not.toContain(completedLink.slug)

      // 2. Submit payment -> emits checkout.link.locked; capture via mock webhook -> emits checkout.transaction.completed + checkout.link.usageLimitReached.
      const submitCompletedRes = await submitPayLink(request, completedLink.slug, {
        customerData: createCustomerData({ email: payerEmail }),
        acceptedLegalConsents: {},
        amount,
      })
      expect(submitCompletedRes.status()).toBe(201)
      const completedTxId = (await readJsonSafe<{ transactionId?: string }>(submitCompletedRes))?.transactionId ?? ''
      expect(completedTxId).toBeTruthy()

      const completedGatewayTxId = await findGatewayTransactionIdForCheckout(request, adminToken, completedTxId)
      const completedGatewayTx = await readGatewayTransaction(request, adminToken, completedGatewayTxId)
      expect(completedGatewayTx.providerSessionId).toBeTruthy()

      const captureWebhook = await sendMockGatewayWebhook(
        request,
        adminToken,
        completedGatewayTx.providerSessionId!,
        'captured',
        amount,
        { providerKey: 'mock_processing' },
      )
      expect(captureWebhook.ok(), `Captured webhook failed: ${captureWebhook.status()}`).toBeTruthy()
      await drainIntegrationQueue('events')
      await waitForCheckoutStatus(request, adminToken, completedTxId, 'completed')

      let completedFrame: SseEventFrame | undefined
      await expect
        .poll(
          () => {
            completedFrame = observerStream?.events.find(
              (event) =>
                event.id === 'checkout.transaction.completed'
                && event.payload?.transactionId === completedTxId,
            )
            return Boolean(completedFrame)
          },
          { timeout: 15_000, message: 'observer SSE stream receives projected checkout.transaction.completed' },
        )
        .toBe(true)

      expect(completedFrame!.payload).toEqual({
        transactionId: completedTxId,
        linkId: completedLink.id,
        organizationId,
        tenantId,
      })
      expect(completedFrame!.raw).not.toContain(String(amount))
      expect(completedFrame!.raw).not.toContain('USD')
      expect(completedFrame!.raw).not.toContain('mock_processing')
      expect(completedFrame!.raw).not.toContain(completedGatewayTxId)
      expect(completedFrame!.raw).not.toContain(completedLink.slug)
      expect(completedFrame!.raw).not.toContain(payerEmail)

      let lockedFrame: SseEventFrame | undefined
      let limitFrame: SseEventFrame | undefined
      await expect
        .poll(
          () => {
            lockedFrame = observerStream?.events.find(
              (event) => event.id === 'checkout.link.locked' && event.payload?.id === completedLink.id,
            )
            limitFrame = observerStream?.events.find(
              (event) => event.id === 'checkout.link.usageLimitReached' && event.payload?.id === completedLink.id,
            )
            return Boolean(lockedFrame && limitFrame)
          },
          { timeout: 15_000, message: 'observer SSE stream receives projected checkout.link.locked and usageLimitReached' },
        )
        .toBe(true)

      expect(lockedFrame!.payload).toEqual({ id: completedLink.id, organizationId, tenantId })
      expect(lockedFrame!.raw).not.toContain(completedLink.slug)
      expect(limitFrame!.payload).toEqual({ id: completedLink.id, organizationId, tenantId })
      expect(limitFrame!.raw).not.toContain(completedLink.slug)

      // 3. Second link with failed payment -> emits checkout.transaction.failed.
      const failedLink = await createLinkFixture(request, adminToken, {
        ...createFixedTemplateInput({
          status: 'active',
          fixedPriceAmount: amount,
          fixedPriceOriginalAmount: 99.99,
          fixedPriceCurrencyCode: 'USD',
          gatewayProviderKey: 'mock_processing',
        }),
      })
      failedLinkId = failedLink.id

      const submitFailedRes = await submitPayLink(request, failedLink.slug, {
        customerData: createCustomerData({ email: payerEmail }),
        acceptedLegalConsents: {},
        amount,
      })
      expect(submitFailedRes.status()).toBe(201)
      const failedTxId = (await readJsonSafe<{ transactionId?: string }>(submitFailedRes))?.transactionId ?? ''
      expect(failedTxId).toBeTruthy()

      const failedGatewayTxId = await findGatewayTransactionIdForCheckout(request, adminToken, failedTxId)
      const failedGatewayTx = await readGatewayTransaction(request, adminToken, failedGatewayTxId)
      expect(failedGatewayTx.providerSessionId).toBeTruthy()

      const failWebhook = await sendMockGatewayWebhook(
        request,
        adminToken,
        failedGatewayTx.providerSessionId!,
        'failed',
        amount,
        { providerKey: 'mock_processing' },
      )
      expect(failWebhook.ok(), `Failed webhook failed: ${failWebhook.status()}`).toBeTruthy()
      await drainIntegrationQueue('events')
      await waitForCheckoutStatus(request, adminToken, failedTxId, 'failed')

      let failedFrame: SseEventFrame | undefined
      await expect
        .poll(
          () => {
            failedFrame = observerStream?.events.find(
              (event) =>
                event.id === 'checkout.transaction.failed'
                && event.payload?.transactionId === failedTxId,
            )
            return Boolean(failedFrame)
          },
          { timeout: 15_000, message: 'observer SSE stream receives projected checkout.transaction.failed' },
        )
        .toBe(true)

      expect(failedFrame!.payload).toEqual({
        transactionId: failedTxId,
        linkId: failedLink.id,
        organizationId,
        tenantId,
      })
      expect(failedFrame!.raw).not.toContain(String(amount))
      expect(failedFrame!.raw).not.toContain('USD')
      expect(failedFrame!.raw).not.toContain('mock_processing')
      expect(failedFrame!.raw).not.toContain(failedGatewayTxId)
      expect(failedFrame!.raw).not.toContain(failedLink.slug)
      expect(failedFrame!.raw).not.toContain(payerEmail)

      // Control: a staff user in another organization receives zero checkout frames for these entities.
      const foreignMatches = foreignStream.events.filter((event) => {
        const id = event.payload?.id
        const linkId = event.payload?.linkId
        const transactionId = event.payload?.transactionId
        return (
          id === completedLink.id
          || id === failedLink.id
          || linkId === completedLink.id
          || linkId === failedLink.id
          || transactionId === completedTxId
          || transactionId === failedTxId
        )
      })
      expect(foreignMatches).toEqual([])
    } finally {
      if (observerStream) await observerStream.close()
      if (foreignStream) await foreignStream.close()
      await deleteCheckoutEntityIfExists(request, adminToken, 'links', completedLinkId)
      await deleteCheckoutEntityIfExists(request, adminToken, 'links', failedLinkId)
      await deleteUserIfExists(request, superadminToken, observerUserId)
      await deleteUserIfExists(request, superadminToken, foreignUserId)
      await deleteRoleIfExists(request, superadminToken, roleId)
      await deleteOrganizationIfExists(request, superadminToken, foreignOrgId)
    }
  })
})
