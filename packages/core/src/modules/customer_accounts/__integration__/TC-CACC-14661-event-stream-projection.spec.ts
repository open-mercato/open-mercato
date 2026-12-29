import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createMinimalRoleUser, type ScopedActor } from '@open-mercato/core/helpers/integration/scopedActorFixtures'
import {
  createCustomerCompanyFixture,
  createCustomerRoleFixture,
  createCustomerUserFixture,
  deleteCustomerCompanyFixture,
  deleteCustomerRoleFixture,
  deleteCustomerUserFixture,
  uniqueSuffix,
} from '@open-mercato/core/helpers/integration/customerAccountsFixtures'

export const integrationMeta = {
  dependsOnModules: ['customer_accounts', 'customers', 'events'],
}

const BASE_URL = process.env.BASE_URL?.trim() || 'http://localhost:3000'
const EVENTS_STREAM_PATH = '/api/events/stream'

type SseEventFrame = {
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
  expect(response.status, 'authenticated staff user can open /api/events/stream').toBe(200)
  expect(response.headers.get('content-type') ?? '').toContain('text/event-stream')

  const events: SseEventFrame[] = []
  let connected = false
  const reader = response.body!.getReader()
  const decoder = new TextDecoder()

  const pump = (async () => {
    let buffer = ''
    for (;;) {
      const { value, done } = await reader.read()
      if (done) return
      buffer += decoder.decode(value, { stream: true })
      const frames = buffer.split('\n\n')
      buffer = frames.pop() ?? ''
      for (const frame of frames) {
        if (frame.startsWith(': connected')) connected = true
        const data = frame
          .split('\n')
          .filter((line) => line.startsWith('data: '))
          .map((line) => line.slice(6))
          .join('\n')
        if (!data || data === ':heartbeat') continue
        try {
          events.push(JSON.parse(data) as SseEventFrame)
        } catch {
          continue
        }
      }
    }
  })().catch(() => undefined)

  await expect
    .poll(() => connected, { timeout: 15_000, message: 'staff SSE stream flushes its connected comment' })
    .toBe(true)

  return {
    events,
    close: async () => {
      controller.abort()
      await reader.cancel().catch(() => undefined)
      await pump
    },
  }
}

test('TC-CACC-14661: staff SSE stream omits portal user email and customerEntityId on user.created and user.invited events', async ({
  request,
}) => {
  const adminToken = await getAuthToken(request, 'admin')
  const { tenantId, organizationId } = getTokenContext(adminToken)

  let observer: ScopedActor | null = null
  let stream: StaffEventStream | null = null
  let createdUserId: string | null = null
  let invitedId: string | null = null
  let companyId: string | null = null
  let roleId: string | null = null

  try {
    observer = await createMinimalRoleUser(request, {
      features: [],
      label: 'cacc-event-stream-observer',
    })
    const forbiddenUsersRes = await apiRequest(request, 'GET', '/api/customer_accounts/admin/users', {
      token: observer.token,
    })
    expect(forbiddenUsersRes.status(), 'staff without customer_accounts.view cannot list portal users').toBe(403)

    stream = await openStaffEventStream(observer.token)

    const suffix = uniqueSuffix()
    const createdEmail = `qa-sse-created-${suffix}@example.com`
    const invitedEmail = `qa-sse-invited-${suffix}@example.com`

    const role = await createCustomerRoleFixture(request, adminToken)
    roleId = role.id
    companyId = await createCustomerCompanyFixture(request, adminToken, `QA SSE Company ${suffix}`)
    const createdUser = await createCustomerUserFixture(request, adminToken, {
      email: createdEmail,
      displayName: `QA SSE User ${suffix}`,
      customerEntityId: companyId,
    })
    createdUserId = createdUser.id

    const inviteRes = await apiRequest(request, 'POST', '/api/customer_accounts/admin/users-invite', {
      token: adminToken,
      data: {
        email: invitedEmail,
        displayName: `QA SSE Invited ${suffix}`,
        customerEntityId: companyId,
        roleIds: [roleId],
      },
    })
    expect(inviteRes.status(), 'admin invitation succeeds').toBe(201)
    const inviteBody = await readJsonSafe<{ invitation?: { id?: string } }>(inviteRes)
    invitedId = inviteBody?.invitation?.id ?? null
    expect(invitedId).toBeTruthy()

    let createdFrame: SseEventFrame | undefined
    await expect
      .poll(
        () => {
          createdFrame = stream?.events.find(
            (event) => event.id === 'customer_accounts.user.created' && event.payload?.id === createdUserId,
          )
          return Boolean(createdFrame)
        },
        {
          timeout: 15_000,
          message: 'staff SSE stream receives projected customer_accounts.user.created event',
        },
      )
      .toBe(true)

    expect(createdFrame!.payload).toEqual({
      id: createdUserId,
      tenantId,
      organizationId,
    })
    expect(createdFrame!.payload).not.toHaveProperty('email')
    expect(createdFrame!.payload).not.toHaveProperty('createdBy')
    expect(JSON.stringify(createdFrame)).not.toContain(createdEmail)

    let invitedFrame: SseEventFrame | undefined
    await expect
      .poll(
        () => {
          invitedFrame = stream?.events.find(
            (event) => event.id === 'customer_accounts.user.invited' && event.payload?.invitationId === invitedId,
          )
          return Boolean(invitedFrame)
        },
        {
          timeout: 15_000,
          message: 'staff SSE stream receives projected customer_accounts.user.invited event',
        },
      )
      .toBe(true)

    expect(invitedFrame!.payload).toEqual({
      invitationId: invitedId,
      tenantId,
      organizationId,
    })
    expect(invitedFrame!.payload).not.toHaveProperty('email')
    expect(invitedFrame!.payload).not.toHaveProperty('customerEntityId')
    expect(invitedFrame!.payload).not.toHaveProperty('invitedByType')
    const invitedSerialized = JSON.stringify(invitedFrame)
    expect(invitedSerialized).not.toContain(invitedEmail)
    expect(invitedSerialized).not.toContain(companyId)
  } finally {
    if (stream) await stream.close()
    if (invitedId) {
      await apiRequest(request, 'DELETE', `/api/customer_accounts/admin/users-invite?id=${invitedId}`, {
        token: adminToken,
      }).catch(() => undefined)
    }
    await deleteCustomerUserFixture(request, adminToken, createdUserId)
    await deleteCustomerCompanyFixture(request, adminToken, companyId)
    await deleteCustomerRoleFixture(request, adminToken, roleId)
    if (observer) await observer.cleanup()
  }
})
