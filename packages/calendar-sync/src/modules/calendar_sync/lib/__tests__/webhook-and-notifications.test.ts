import { randomUUID } from 'node:crypto'
import { registerTelemetryErrorReporter } from '@open-mercato/shared/lib/telemetry/runtime'
import type { EntityManager } from '@mikro-orm/postgresql'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import { CommunicationChannel } from '@open-mercato/core/modules/communication_channels/data/entities'
import { CalendarConnection } from '../../data/entities'
import {
  constantTimeTokenMatchesHash,
  handleCalendarWebhookRequest,
  sha256Hex,
} from '../webhook-handler'
import { createRuntimeEventEmitter } from '../runtime-deps'
import type { CalendarProviderAdapter } from '../provider/types'
import connectionFailedSubscriber from '../../subscribers/notification-connection-failed'
import privacyKeptSubscriber from '../../subscribers/notification-privacy-kept'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const USER_ID = '33333333-3333-4333-8333-333333333333'
const CHANNEL_ID = '44444444-4444-4444-8444-444444444444'
const CONN_ID = '55555555-5555-4555-8555-555555555555'

function makeEm(
  channel: Record<string, unknown> | null,
  conn: CalendarConnection | null,
  options: { ownerActive?: boolean } = {},
) {
  const em = {
    find: jest.fn(async (entity: unknown, where: { id?: { $in: string[] }; $or?: { channelId: string; tenantId: string }[] }) => {
      if (entity === CommunicationChannel && channel && where.id?.$in.includes(channel.id as string)) return [channel]
      if (entity === CalendarConnection && conn && where.$or?.some((key) => key.channelId === conn.channelId && key.tenantId === conn.tenantId)) return [conn]
      return []
    }),
    findOne: jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
      if (entity === CommunicationChannel) {
        return channel && where.id === channel.id ? channel : null
      }
      if (entity === CalendarConnection) {
        return conn && (!where.id || where.id === conn.id) && (!where.channelId || where.channelId === conn.channelId)
          ? conn
          : null
      }
      if (entity === User) {
        if (options.ownerActive === false) return null
        return conn?.userId && where.id === conn.userId ? { id: conn.userId } : null
      }
      return null
    }),
    fork: jest.fn(),
  }
  em.fork.mockReturnValue(em)
  return em as unknown as EntityManager
}

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => {
    const { createTranslator } = jest.requireActual<typeof import('@open-mercato/shared/lib/i18n/translate')>(
      '@open-mercato/shared/lib/i18n/translate',
    )
    const dictionary = jest.requireActual<typeof import('../../i18n/pl.json')>('../../i18n/pl.json')
    return { t: createTranslator(dictionary) }
  },
}))

describe('handleCalendarWebhookRequest', () => {
  it('returns 413 when body exceeds maxBodyBytes before calling adapter', async () => {
    const parseNotification = jest.fn()
    const req = new Request('https://app.example.com/api/calendar_sync/webhook/test_provider', {
      method: 'POST',
      body: 'x'.repeat(200),
    })

    const res = await handleCalendarWebhookRequest(req, 'test_provider', {
      em: makeEm(null, null),
      maxBodyBytes: 50,
      getAdapter: () => ({ parseNotification } as unknown as CalendarProviderAdapter),
    })
    expect(res.status).toBe(413)
    expect(res.headers.get('connection')).toBe('close')
    expect(await res.json()).toEqual({ error: 'Treść żądania jest zbyt duża' })
    expect(parseNotification).not.toHaveBeenCalled()
  })

  it('bounds parser failures and batch size, verifies watch ids, and batches duplicate notifications', async () => {
    const channel = {
      id: CHANNEL_ID, tenantId: TENANT_ID, isActive: true, status: 'connected',
      channelState: { watchChannelId: CHANNEL_ID + '.active', pushTokenHash: sha256Hex('token') },
    }
    const em = makeEm(channel, Object.assign(new CalendarConnection(), { id: CONN_ID, tenantId: TENANT_ID, channelId: CHANNEL_ID }))
    const enqueueInbound = jest.fn()
    const req = (parseNotification: () => unknown) => handleCalendarWebhookRequest(
      new Request('https://app.example.com/webhook', { method: 'POST' }), 'test',
      { em, enqueueInbound, getAdapter: () => ({ parseNotification }) as CalendarProviderAdapter },
    )
    expect((await req(() => { throw new Error('Malformed input') })).status).toBe(400)
    const good = { channelId: CHANNEL_ID + '.active', token: 'token' }
    expect((await req(() => ({ kind: 'changes', items: Array(101).fill(good) }))).status).toBe(413)
    expect(em.find).not.toHaveBeenCalled()
    const stale = { ...good, channelId: CHANNEL_ID + '.expired' }
    expect((await req(() => ({ kind: 'changes', items: [stale] }))).status).toBe(202)
    expect(enqueueInbound).not.toHaveBeenCalled()
    expect((await req(() => ({ kind: 'changes', items: [stale, good, good] }))).status).toBe(202)
    expect(em.find).toHaveBeenCalledTimes(3)
    expect(enqueueInbound).toHaveBeenCalledTimes(1)
  })

  it('returns 404 for unknown provider', async () => {
    const req = new Request('https://app.example.com/api/calendar_sync/webhook/unknown', {
      method: 'POST',
      body: '{}',
    })
    const res = await handleCalendarWebhookRequest(req, 'unknown', {
      em: makeEm(null, null),
      getAdapter: () => null,
    })
    expect(res.status).toBe(404)
    expect(await res.json()).toEqual({ error: 'Nieznany dostawca webhooka kalendarza' })
  })

  it('always serves validation challenges as text/plain; charset=utf-8 with nosniff', async () => {
    const req = new Request('https://app.example.com/api/calendar_sync/webhook/graph?validationToken=abc', {
      method: 'POST',
      body: '',
    })
    const res = await handleCalendarWebhookRequest(req, 'graph', {
      em: makeEm(null, null),
      getAdapter: () =>
        ({
          parseNotification: () => ({
            kind: 'validation',
            response: { status: 200, body: 'abc', contentType: 'text/html' },
          }),
        }) as unknown as CalendarProviderAdapter,
    })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('text/plain; charset=utf-8')
    expect(res.headers.get('x-content-type-options')).toBe('nosniff')
    expect(await res.text()).toBe('abc')
  })

  it('verifies token with constant-time sha256 match, enqueues inbound, and returns uniform 202 for bad tokens', async () => {
    const secretToken = 'super-secret-watch-token'
    const channel = {
      id: CHANNEL_ID,
      tenantId: TENANT_ID,
      providerKey: 'google_calendar',
      isActive: true,
      status: 'connected',
      channelState: { pushTokenHash: sha256Hex(secretToken) },
    }
    const conn = Object.assign(new CalendarConnection(), {
      id: CONN_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      channelId: CHANNEL_ID,
      userId: USER_ID,
      providerKey: 'google_calendar',
      status: 'active',
    })
    const em = makeEm(channel, conn)
    const enqueueInbound = jest.fn(async () => {})

    // Valid token (with Google's `<channelId>.<random>` watch id format)
    const reqGood = new Request('https://app.example.com/api/calendar_sync/webhook/google_calendar', {
      method: 'POST',
      body: '',
    })
    const resGood = await handleCalendarWebhookRequest(reqGood, 'google_calendar', {
      em,
      enqueueInbound,
      getAdapter: () =>
        ({
          parseNotification: () => ({
            kind: 'changes',
            items: [{ channelId: `${CHANNEL_ID}.rand123`, token: secretToken }],
          }),
        }) as unknown as CalendarProviderAdapter,
    })
    expect(resGood.status).toBe(202)
    expect(enqueueInbound).toHaveBeenCalledWith({ connectionId: CONN_ID, tenantId: TENANT_ID })

    // Deactivated owner -> dropped silently with uniform 202 (#13938)
    enqueueInbound.mockClear()
    const resDeactivated = await handleCalendarWebhookRequest(
      new Request('https://app.example.com/api/calendar_sync/webhook/google_calendar', { method: 'POST', body: '' }),
      'google_calendar',
      {
        em: makeEm(channel, conn, { ownerActive: false }),
        enqueueInbound,
        getAdapter: () =>
          ({
            parseNotification: () => ({
              kind: 'changes',
              items: [{ channelId: `${CHANNEL_ID}.rand123`, token: secretToken }],
            }),
          }) as unknown as CalendarProviderAdapter,
      },
    )
    expect(resDeactivated.status).toBe(202)
    expect(enqueueInbound).not.toHaveBeenCalled()

    // Paused channel (isActive=false) -> dropped silently with uniform 202 (#13938)
    enqueueInbound.mockClear()
    const resPaused = await handleCalendarWebhookRequest(
      new Request('https://app.example.com/api/calendar_sync/webhook/google_calendar', { method: 'POST', body: '' }),
      'google_calendar',
      {
        em: makeEm({ ...channel, isActive: false }, conn),
        enqueueInbound,
        getAdapter: () =>
          ({
            parseNotification: () => ({
              kind: 'changes',
              items: [{ channelId: `${CHANNEL_ID}.rand123`, token: secretToken }],
            }),
          }) as unknown as CalendarProviderAdapter,
      },
    )
    expect(resPaused.status).toBe(202)
    expect(enqueueInbound).not.toHaveBeenCalled()

    // Non-UUID channelId -> dropped before DB query, returns uniform 202 (never Postgres 22P02 500)
    enqueueInbound.mockClear()
    jest.mocked(em.find).mockClear()
    const resNonUuid = await handleCalendarWebhookRequest(
      new Request('https://app.example.com/api/calendar_sync/webhook/google_calendar', { method: 'POST', body: '' }),
      'google_calendar',
      {
        em,
        enqueueInbound,
        getAdapter: () =>
          ({
            parseNotification: () => ({
              kind: 'changes',
              items: [{ channelId: 'not-a-uuid', token: 'bad-token' }],
            }),
          }) as unknown as CalendarProviderAdapter,
      },
    )
    expect(resNonUuid.status).toBe(202)
    expect(enqueueInbound).not.toHaveBeenCalled()
    expect(em.find).not.toHaveBeenCalled()

    // Spoofed token -> dropped, STILL returns uniform 202
    enqueueInbound.mockClear()
    const reqBad = new Request('https://app.example.com/api/calendar_sync/webhook/google_calendar', {
      method: 'POST',
      body: '',
    })
    const resBad = await handleCalendarWebhookRequest(reqBad, 'google_calendar', {
      em,
      enqueueInbound,
      getAdapter: () =>
        ({
          parseNotification: () => ({
            kind: 'changes',
            items: [
              { channelId: `${CHANNEL_ID}.rand123`, token: 'wrong-token' },
              { channelId: randomUUID(), token: secretToken },
            ],
          }),
        }) as unknown as CalendarProviderAdapter,
    })
    expect(resBad.status).toBe(202)
    expect(enqueueInbound).not.toHaveBeenCalled()
    expect(constantTimeTokenMatchesHash(secretToken, sha256Hex(secretToken))).toBe(true)
    expect(constantTimeTokenMatchesHash('nope', sha256Hex(secretToken))).toBe(false)
  })
})

describe('best-effort calendar events and notifications', () => {
  const report = jest.fn()
  let unregister: () => void

  beforeEach(() => {
    report.mockClear()
    unregister = registerTelemetryErrorReporter(report)
  })

  afterEach(() => unregister())

  it('reports a failed emit without forwarding the exception or payload', async () => {
    const event = 'calendar_sync.connection.failed'
    const emit = jest.fn().mockRejectedValue(new Error('private event detail'))
    const emitter = createRuntimeEventEmitter({ resolve: jest.fn().mockReturnValue({ emit }) })
    await expect(emitter.emit(event, { title: 'private event detail' })).resolves.toBeUndefined()
    expect(report).toHaveBeenCalledTimes(1)
    expect(report).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.not.stringContaining('private event detail') }),
      { module: 'calendar_sync', code: 'calendar_sync.event_emit_failed', attributes: { event } },
    )
  })

  it.each([
    { handle: connectionFailedSubscriber, code: 'calendar_sync.connection_notification_failed' },
    { handle: privacyKeptSubscriber, code: 'calendar_sync.privacy_notification_failed' },
  ])('reports $code without propagating or exposing notification errors', async ({ handle, code }) => {
    const conn = Object.assign(new CalendarConnection(), { id: CONN_ID, tenantId: TENANT_ID, userId: USER_ID })
    const em = makeEm(null, conn)
    const create = jest.fn().mockRejectedValue(new Error('private notification detail'))
    const resolve = jest.fn().mockReturnValueOnce({ create }).mockReturnValueOnce(em)
    await expect(handle({ tenantId: TENANT_ID, connectionId: CONN_ID }, { resolve })).resolves.toBeUndefined()
    expect(report).toHaveBeenCalledTimes(1)
    expect(report).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.not.stringContaining('private notification detail') }),
      { module: 'calendar_sync', code, attributes: { connectionId: CONN_ID } },
    )
  })
})

describe('notification subscribers', () => {
  it('creates connection_failed and privacy_changed_kept notifications for connection owner', async () => {
    const conn = Object.assign(new CalendarConnection(), {
      id: CONN_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      userId: USER_ID,
      providerKey: 'google_calendar',
    })
    const em = makeEm(null, conn)
    const create = jest.fn(async () => ({}))
    const resolver = {
      resolve: (k: string) => {
        if (k === 'em') return em
        if (k === 'notificationService') return { create }
        return undefined
      },
    }

    await connectionFailedSubscriber(
      { tenantId: TENANT_ID, organizationId: ORG_ID, connectionId: CONN_ID, reason: 'inbound_event_failed', count: 2 },
      resolver as never,
    )
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        recipientUserId: USER_ID,
        type: 'calendar_sync.connection_failed',
      }),
      { tenantId: TENANT_ID, organizationId: ORG_ID },
    )

    create.mockClear()
    await privacyKeptSubscriber(
      { tenantId: TENANT_ID, organizationId: ORG_ID, connectionId: CONN_ID, linkId: 'link-1', interactionId: 'int-1' },
      resolver as never,
    )
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        recipientUserId: USER_ID,
        type: 'calendar_sync.privacy_changed_kept',
      }),
      { tenantId: TENANT_ID, organizationId: ORG_ID },
    )
  })
})
