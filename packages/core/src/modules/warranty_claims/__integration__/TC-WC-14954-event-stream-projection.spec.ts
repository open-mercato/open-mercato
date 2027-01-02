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
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { getTokenContext } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  cancelThenDeleteClaimIfPossible,
  createClaimFixture,
  submitAndExpect,
  transitionAndExpect,
  uniqueLabel,
} from './helpers'

export const integrationMeta = {
  description:
    'Warranty claims browser SSE events omit claimNumber, externalRef, customerId, status, SLA timing, and escalation details for staff without warranty_claims.claim.view (#14954)',
  dependsOnModules: ['warranty_claims', 'events'],
}

const BASE_URL = process.env.BASE_URL?.trim() || 'http://localhost:3000'
const EVENTS_STREAM_PATH = '/api/events/stream'
const POSTGRES_BRIDGE_CHANNEL = 'om_event_bridge'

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

async function publishBridgeEnvelope(event: string, payload: Record<string, unknown>): Promise<void> {
  const options = {
    ...(typeof payload.tenantId === 'string' ? { tenantId: payload.tenantId } : {}),
    ...(typeof payload.organizationId === 'string' ? { organizationId: payload.organizationId } : {}),
  }
  const envelope = JSON.stringify({
    event,
    payload,
    ...(Object.keys(options).length > 0 ? { options } : {}),
    originPid: process.pid,
    originInstanceId: `tc-wc-14954-${randomUUID()}`,
  })
  await withClient(async (client) => {
    await client.query('SELECT pg_notify($1, $2)', [POSTGRES_BRIDGE_CHANNEL, envelope])
  })
}

test.describe('TC-WC-14954: warranty_claims browser SSE payload projection', () => {
  test('omits claimNumber, externalRef, status, customerId, SLA, and escalation fields on staff SSE stream', async ({
    request,
  }) => {
    const superadminToken = await getAuthToken(request, 'superadmin')
    const adminToken = await getAuthToken(request, 'admin')
    const { organizationId, tenantId } = getTokenContext(adminToken)

    const suffix = randomUUID().replaceAll('-', '').slice(0, 10)
    const externalRef = `EXT-REF-${suffix}`
    const syntheticCustomerId = randomUUID()
    const syntheticAssigneeId = randomUUID()

    let roleId: string | null = null
    let observerUserId: string | null = null
    let foreignOrgId: string | null = null
    let foreignUserId: string | null = null
    let claimId: string | null = null
    let observerStream: StaffEventStream | null = null
    let foreignStream: StaffEventStream | null = null

    try {
      // Narrow role with no warranty_claims permissions.
      roleId = await createRoleFixture(request, superadminToken, { name: `wc-sse-observer-${suffix}` })
      await setRoleAclFeatures(request, superadminToken, {
        roleId,
        features: ['customers.people.view'],
      })

      const observerEmail = `wc-sse-observer-${suffix}@example.test`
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
        name: `WC SSE Foreign Org ${suffix}`,
      })
      const foreignEmail = `wc-sse-foreign-${suffix}@example.test`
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

      // Control: narrow-role staff user gets 403 on warranty_claims list API.
      const forbiddenRes = await apiRequest(request, 'GET', '/api/warranty_claims?pageSize=5', {
        token: observerToken,
      })
      expect(forbiddenRes.status(), 'staff without warranty_claims.claim.view gets 403 on /api/warranty_claims').toBe(403)

      observerStream = await openStaffEventStream(observerToken)
      foreignStream = await openStaffEventStream(foreignToken)

      // Real HTTP transition emits warranty_claims.claim.status_changed.
      let claim = await createClaimFixture(request, adminToken, {
        claimType: 'warranty',
        customerName: `QA SSE Claim ${uniqueLabel('wc14954')}`,
        externalRef,
        reasonCode: 'damaged',
        currencyCode: 'USD',
      })
      claimId = claim.id!
      const claimNumber = claim.claimNumber!
      expect(claimNumber).toBeTruthy()

      claim = await submitAndExpect(request, adminToken, claim)
      claim = await transitionAndExpect(request, adminToken, claim, 'in_review')

      let statusChangedFrame: SseEventFrame | undefined
      await expect
        .poll(
          () => {
            statusChangedFrame = observerStream?.events.find(
              (event) =>
                event.id === 'warranty_claims.claim.status_changed'
                && event.payload?.claimId === claimId,
            )
            return Boolean(statusChangedFrame)
          },
          { timeout: 15_000, message: 'observer SSE stream receives projected warranty_claims.claim.status_changed' },
        )
        .toBe(true)

      expect(statusChangedFrame!.payload).toEqual({
        id: claimId,
        claimId,
        organizationId,
        tenantId,
      })
      expect(statusChangedFrame!.raw).not.toContain(claimNumber)
      expect(statusChangedFrame!.raw).not.toContain(externalRef)
      expect(statusChangedFrame!.raw).not.toContain('in_review')
      expect(statusChangedFrame!.raw).not.toContain('submitted')

      // Verify SLA and escalation events are also projected when bridged to SSE connections.
      const syntheticEvents: Array<{ id: string; payload: Record<string, unknown>; forbiddenValues: string[] }> = [
        {
          id: 'warranty_claims.claim.sla_at_risk',
          payload: {
            id: claimId,
            claimId,
            claimNumber,
            claimType: 'warranty',
            status: 'in_review',
            customerId: syntheticCustomerId,
            progressPct: 82.5,
            elapsedBusinessMillis: 7_200_000,
            slaDueAt: '2026-12-31T12:00:00.000Z',
            deliveryId: randomUUID(),
            organizationId,
            tenantId,
          },
          forbiddenValues: [claimNumber, syntheticCustomerId, '82.5', '2026-12-31T12:00:00.000Z'],
        },
        {
          id: 'warranty_claims.claim.sla_breached',
          payload: {
            id: claimId,
            claimId,
            claimNumber,
            claimType: 'warranty',
            status: 'in_review',
            customerId: syntheticCustomerId,
            progressPct: 112.5,
            elapsedBusinessMillis: 14_400_000,
            slaDueAt: '2026-12-31T08:00:00.000Z',
            deliveryId: randomUUID(),
            organizationId,
            tenantId,
          },
          forbiddenValues: [claimNumber, syntheticCustomerId, '112.5', '2026-12-31T08:00:00.000Z'],
        },
        {
          id: 'warranty_claims.claim.escalated',
          payload: {
            id: claimId,
            claimId,
            claimNumber,
            externalRef,
            claimType: 'warranty',
            status: 'in_review',
            customerId: syntheticCustomerId,
            level: 2,
            escalationLevel: 2,
            reassignToUserId: syntheticAssigneeId,
            organizationId,
            tenantId,
          },
          forbiddenValues: [claimNumber, externalRef, syntheticCustomerId, syntheticAssigneeId],
        },
      ]

      for (const spec of syntheticEvents) {
        await publishBridgeEnvelope(spec.id, spec.payload)
        let matchedFrame: SseEventFrame | undefined
        await expect
          .poll(
            () => {
              matchedFrame = observerStream?.events.find(
                (event) => event.id === spec.id && event.payload?.claimId === claimId,
              )
              return Boolean(matchedFrame)
            },
            { timeout: 15_000, message: `observer SSE stream receives projected ${spec.id}` },
          )
          .toBe(true)

        expect(matchedFrame!.payload).toEqual({
          id: claimId,
          claimId,
          organizationId,
          tenantId,
        })
        for (const forbidden of spec.forbiddenValues) {
          expect(matchedFrame!.raw).not.toContain(forbidden)
        }
      }

      // Control: a staff user in a different organization receives zero frames for this claim.
      const foreignMatches = foreignStream.events.filter(
        (event) => event.payload?.claimId === claimId || event.payload?.id === claimId,
      )
      expect(foreignMatches).toEqual([])
    } finally {
      if (observerStream) await observerStream.close()
      if (foreignStream) await foreignStream.close()
      if (claimId) await cancelThenDeleteClaimIfPossible(request, adminToken, claimId)
      await deleteUserIfExists(request, superadminToken, observerUserId)
      await deleteUserIfExists(request, superadminToken, foreignUserId)
      await deleteRoleIfExists(request, superadminToken, roleId)
      await deleteOrganizationIfExists(request, superadminToken, foreignOrgId)
    }
  })
})
