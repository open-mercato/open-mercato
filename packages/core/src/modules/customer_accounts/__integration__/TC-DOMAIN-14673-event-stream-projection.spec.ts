import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createFreshOrgActor, type ScopedActor } from '@open-mercato/core/helpers/integration/scopedActorFixtures'

export const integrationMeta = {
  description:
    'Domain mapping browser SSE events omit hostname, DNS records, and failure reasons for staff without customer_accounts.domain.manage (#14673)',
  dependsOnModules: ['customer_accounts', 'events'],
}

const BASE_URL = process.env.BASE_URL?.trim() || 'http://localhost:3000'
const EVENTS_STREAM_PATH = '/api/events/stream'
const DOMAIN_MAPPINGS_PATH = '/api/customer_accounts/admin/domain-mappings'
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
    originInstanceId: `tc-domain-14673-${randomUUID()}`,
  })
  await withClient(async (client) => {
    await client.query('SELECT pg_notify($1, $2)', [POSTGRES_BRIDGE_CHANNEL, envelope])
  })
}

test('TC-DOMAIN-14673: staff SSE stream omits hostname, DNS records, and failure reasons on domain_mapping events', async ({
  request,
}) => {
  const superadminToken = await getAuthToken(request, 'superadmin')

  let observer: ScopedActor | null = null
  let stream: StaffEventStream | null = null
  let mappingId: string | null = null

  try {
    observer = await createFreshOrgActor(request, {
      features: [],
      label: 'domain-sse-observer',
    })

    const forbiddenRes = await apiRequest(
      request,
      'GET',
      `${DOMAIN_MAPPINGS_PATH}?organizationId=${encodeURIComponent(observer.homeOrgId)}`,
      { token: observer.token },
    )
    expect(
      forbiddenRes.status(),
      'staff without customer_accounts.domain.manage cannot list domain mappings',
    ).toBe(403)

    stream = await openStaffEventStream(observer.token)

    const stamp = randomUUID().replaceAll('-', '').slice(0, 12)
    const hostname = `sse-domain-${stamp}.example.test`
    const createRes = await apiRequest(request, 'POST', DOMAIN_MAPPINGS_PATH, {
      token: superadminToken,
      data: {
        hostname,
        organizationId: observer.homeOrgId,
      },
    })
    expect(createRes.status(), 'superadmin registers custom domain in observer org').toBe(201)
    const createBody = await readJsonSafe<{ domainMapping?: { id?: string } }>(createRes)
    mappingId = createBody?.domainMapping?.id ?? null
    expect(mappingId).toBeTruthy()

    let createdFrame: SseEventFrame | undefined
    await expect
      .poll(
        () => {
          createdFrame = stream?.events.find(
            (event) => event.id === 'customer_accounts.domain_mapping.created' && event.payload?.id === mappingId,
          )
          return Boolean(createdFrame)
        },
        {
          timeout: 15_000,
          message: 'staff SSE stream receives projected customer_accounts.domain_mapping.created event',
        },
      )
      .toBe(true)

    expect(createdFrame!.payload).toEqual({
      id: mappingId,
      organizationId: observer.homeOrgId,
      tenantId: observer.tenantId,
    })
    expect(createdFrame!.payload).not.toHaveProperty('hostname')
    expect(createdFrame!.payload).not.toHaveProperty('status')
    expect(createdFrame!.raw).not.toContain(hostname)

    const deleteRes = await apiRequest(request, 'DELETE', `${DOMAIN_MAPPINGS_PATH}?id=${encodeURIComponent(mappingId!)}`, {
      token: superadminToken,
    })
    expect(deleteRes.status(), 'superadmin removes custom domain').toBe(200)
    const deletedMappingId = mappingId
    mappingId = null

    let deletedFrame: SseEventFrame | undefined
    await expect
      .poll(
        () => {
          deletedFrame = stream?.events.find(
            (event) => event.id === 'customer_accounts.domain_mapping.deleted' && event.payload?.id === deletedMappingId,
          )
          return Boolean(deletedFrame)
        },
        {
          timeout: 15_000,
          message: 'staff SSE stream receives projected customer_accounts.domain_mapping.deleted event',
        },
      )
      .toBe(true)

    expect(deletedFrame!.payload).toEqual({
      id: deletedMappingId,
      organizationId: observer.homeOrgId,
      tenantId: observer.tenantId,
    })
    expect(deletedFrame!.payload).not.toHaveProperty('hostname')
    expect(deletedFrame!.raw).not.toContain(hostname)

    const sensitiveHostname = `internal-staging-${stamp}.corp.test`
    const replacedHostname = `legacy-staging-${stamp}.corp.test`
    const dnsReason = `Unexpected CNAME target internal-lb-${stamp}.corp.test`
    const detectedRecordValue = `internal-lb-${stamp}.corp.test`
    const tlsReason = `TLS origin proof mismatch on ${sensitiveHostname}`

    const bridgeCases: Array<{
      eventId: string
      entityId: string
      payload: Record<string, unknown>
      forbiddenTokens: string[]
    }> = [
      {
        eventId: 'customer_accounts.domain_mapping.verified',
        entityId: randomUUID(),
        payload: {
          hostname: sensitiveHostname,
          organizationId: observer.homeOrgId,
          tenantId: observer.tenantId,
        },
        forbiddenTokens: [sensitiveHostname],
      },
      {
        eventId: 'customer_accounts.domain_mapping.activated',
        entityId: randomUUID(),
        payload: {
          hostname: sensitiveHostname,
          organizationId: observer.homeOrgId,
          tenantId: observer.tenantId,
        },
        forbiddenTokens: [sensitiveHostname],
      },
      {
        eventId: 'customer_accounts.domain_mapping.dns_failed',
        entityId: randomUUID(),
        payload: {
          hostname: sensitiveHostname,
          organizationId: observer.homeOrgId,
          tenantId: observer.tenantId,
          reason: dnsReason,
          detectedRecords: [{ type: 'CNAME', value: detectedRecordValue }],
        },
        forbiddenTokens: [sensitiveHostname, dnsReason, detectedRecordValue],
      },
      {
        eventId: 'customer_accounts.domain_mapping.tls_failed',
        entityId: randomUUID(),
        payload: {
          hostname: sensitiveHostname,
          organizationId: observer.homeOrgId,
          tenantId: observer.tenantId,
          reason: tlsReason,
          retryCount: 3,
        },
        forbiddenTokens: [sensitiveHostname, tlsReason],
      },
      {
        eventId: 'customer_accounts.domain_mapping.replaced',
        entityId: randomUUID(),
        payload: {
          hostname: sensitiveHostname,
          organizationId: observer.homeOrgId,
          tenantId: observer.tenantId,
          replacedDomainId: randomUUID(),
          replacedHostname,
        },
        forbiddenTokens: [sensitiveHostname, replacedHostname],
      },
    ]

    for (const bridgeCase of bridgeCases) {
      await publishBridgeEnvelope(bridgeCase.eventId, {
        id: bridgeCase.entityId,
        ...bridgeCase.payload,
      })

      let matched: SseEventFrame | undefined
      await expect
        .poll(
          () => {
            matched = stream?.events.find(
              (event) => event.id === bridgeCase.eventId && event.payload?.id === bridgeCase.entityId,
            )
            return Boolean(matched)
          },
          {
            timeout: 15_000,
            message: `staff SSE stream receives projected ${bridgeCase.eventId} event`,
          },
        )
        .toBe(true)

      expect(matched!.payload).toEqual({
        id: bridgeCase.entityId,
        organizationId: observer.homeOrgId,
        tenantId: observer.tenantId,
      })
      for (const token of bridgeCase.forbiddenTokens) {
        expect(matched!.raw).not.toContain(token)
      }
    }
  } finally {
    if (stream) await stream.close()
    if (mappingId) {
      await apiRequest(request, 'DELETE', `${DOMAIN_MAPPINGS_PATH}?id=${encodeURIComponent(mappingId)}`, {
        token: superadminToken,
      }).catch(() => undefined)
    }
    if (observer) await observer.cleanup()
  }
})
