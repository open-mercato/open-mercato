import type { EntityManager } from '@mikro-orm/postgresql'
import { TeamsNotificationDelivery, TeamsUserLink } from '../../data/entities'
import { ConnectorError } from '../connector-client'
import { processTeamsDeliveryJob, MAX_ATTEMPTS } from '../delivery'
import { createTeamsDeliveryStrategy, isTeamsEligibleType } from '../delivery-strategy'

const mockRegisteredTypes = new Map<string, Record<string, unknown>>()
const mockStoredOverrides = new Map<string, { channels: string[] | null; nonOptOut: boolean | null }>()

jest.mock('@open-mercato/core/modules/notifications/lib/notification-type-registry', () => ({
  getNotificationType: (typeId: string) => mockRegisteredTypes.get(typeId),
}))
jest.mock('@open-mercato/core/modules/notifications/lib/typeOverrides', () => ({
  getNotificationTypeOverrides: async (_em: unknown, _tenantId: string, typeIds: string[]) =>
    new Map(typeIds.filter((id) => mockStoredOverrides.has(id)).map((id) => [id, mockStoredOverrides.get(id)])),
}))

type Row = Record<string, unknown>

function matches(row: Row, where: Row): boolean {
  return Object.entries(where).every(([key, value]) =>
    value === null ? row[key] == null : row[key] === value,
  )
}

export function createFakeEm(links: Row[] = [], deliveries: Row[] = []) {
  const stores = new Map<unknown, Row[]>([
    [TeamsUserLink, links],
    [TeamsNotificationDelivery, deliveries],
  ])
  let seq = 0
  const em = {
    fork: () => em,
    findOne: async (entity: unknown, where: Row) => stores.get(entity)!.find((row) => matches(row, where)) ?? null,
    create: (entity: unknown, data: Row) => {
      const row = { id: `d${++seq}`, status: 'pending', attempts: 0, ...data }
      stores.get(entity)!.push(row)
      return row
    },
    flush: async () => undefined,
    nativeUpdate: async (entity: unknown, where: Row, patch: Row) => {
      const rows = stores.get(entity)!.filter((row) => matches(row, where))
      for (const row of rows) {
        for (const [key, value] of Object.entries(patch)) {
          row[key] = key === 'attempts' && typeof value === 'object' ? (row.attempts as number) + 1 : value
        }
      }
      return rows.length
    },
  }
  return { em: em as unknown as EntityManager, links, deliveries }
}

const tenantId = 't1'
const organizationId = 'o1'
const credentials = { appId: 'a', clientSecret: 'super-secret', entraTenantId: 'e' }
const activeLink = (): Row => ({
  id: 'l1', tenantId, organizationId, userId: 'u1', status: 'active', serviceUrl: 'https://smba.trafficmanager.net/emea/',
  conversationId: 'c1', deletedAt: null,
})
const notification = { id: 'n1', tenantId, type: 'x.y', recipientUserId: 'u1', organizationId } as never

function strategyCtx(em: EntityManager) {
  return { notification, resolve: (name: string) => (name === 'em' ? em : undefined) } as never
}

describe('teams delivery strategy', () => {
  it('enqueues exactly once and is idempotent', async () => {
    const { em, deliveries } = createFakeEm([activeLink()])
    const enqueue = jest.fn().mockResolvedValue('job')
    const strategy = createTeamsDeliveryStrategy({ enqueue })
    await strategy.deliver(strategyCtx(em))
    await strategy.deliver(strategyCtx(em))
    expect(deliveries).toHaveLength(1)
    expect(deliveries[0]).toMatchObject({ status: 'pending', linkId: 'l1', notificationId: 'n1', organizationId })
    expect(enqueue).toHaveBeenCalledTimes(1)
    expect(enqueue).toHaveBeenCalledWith({ deliveryId: deliveries[0].id, tenantId, organizationId })
  })

  it.each([
    ['no link', []],
    ['blocked link', [{ ...activeLink(), status: 'blocked' }]],
    ['removed link', [{ ...activeLink(), deletedAt: new Date() }]],
  ])('%s: no row, no throw', async (_name, links) => {
    const { em, deliveries } = createFakeEm(links as Row[])
    const enqueue = jest.fn()
    await createTeamsDeliveryStrategy({ enqueue }).deliver(strategyCtx(em))
    expect(deliveries).toHaveLength(0)
    expect(enqueue).not.toHaveBeenCalled()
  })

  it('isConfigured is false for an unconfigured tenant and true when credentials resolve', async () => {
    mockRegisteredTypes.set('x.y', { type: 'x.y' })
    const { em } = createFakeEm([activeLink()])
    const loadCredentials = jest.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(credentials)
    const strategy = createTeamsDeliveryStrategy({ loadCredentials })
    expect(await strategy.isConfigured!(strategyCtx(em))).toBe(false)
    expect(await strategy.isConfigured!(strategyCtx(em))).toBe(true)
    expect(loadCredentials.mock.calls[0][1]).toEqual({ tenantId, organizationId })
  })

  it('marks the row failed when enqueue throws', async () => {
    const { em, deliveries } = createFakeEm([activeLink()])
    await createTeamsDeliveryStrategy({ enqueue: jest.fn().mockRejectedValue(new Error('down')) }).deliver(strategyCtx(em))
    expect(deliveries[0].status).toBe('failed')
  })
})

describe('isTeamsEligibleType', () => {
  const { em } = createFakeEm()
  afterEach(() => {
    mockRegisteredTypes.clear()
    mockStoredOverrides.clear()
  })

  it.each([
    ['declares channels (core already enforced them)', { channels: ['in_app', 'teams'] }, null, true],
    ['declares no channels and is listed in settings (documented fallback)', {}, null, true],
    ['is hidden from settings with no override (admin custom push)', { hiddenFromSettings: true, nonOptOut: true }, null, false],
    ['is hidden from settings but the operator override lists teams', { hiddenFromSettings: true }, ['push', 'teams'], true],
    ['is hidden from settings and the override omits teams', { hiddenFromSettings: true }, ['push'], false],
  ])('a registered type that %s -> %p', async (_label, definition, override, expected) => {
    mockRegisteredTypes.set('t.type', { type: 't.type', ...definition })
    if (override) mockStoredOverrides.set('t.type', { channels: override, nonOptOut: null })
    expect(await isTeamsEligibleType(em, tenantId, 't.type')).toBe(expected)
  })

  it('an unregistered type needs an override that lists teams', async () => {
    expect(await isTeamsEligibleType(em, tenantId, 'gone.type')).toBe(false)
    mockStoredOverrides.set('gone.type', { channels: ['teams'], nonOptOut: null })
    expect(await isTeamsEligibleType(em, tenantId, 'gone.type')).toBe(true)
  })

  it('isConfigured rejects an ineligible type before looking up the link or credentials', async () => {
    mockRegisteredTypes.set('x.y', { type: 'x.y', hiddenFromSettings: true })
    const { em: linkedEm } = createFakeEm([activeLink()])
    const loadCredentials = jest.fn().mockResolvedValue(credentials)
    expect(await createTeamsDeliveryStrategy({ loadCredentials }).isConfigured!(strategyCtx(linkedEm))).toBe(false)
    expect(loadCredentials).not.toHaveBeenCalled()
  })
})

describe('processTeamsDeliveryJob', () => {
  const job = { deliveryId: 'd1', tenantId, organizationId }
  const baseDelivery = (): Row => ({ id: 'd1', tenantId, organizationId, notificationId: 'n1', linkId: 'l1', status: 'pending', attempts: 0 })
  const loadCredentials = async () => credentials
  const loadNotification = async () => ({ title: 'Hello', body: 'World', linkHref: '/backend/x' })
  const resolve = (() => undefined) as never

  function setup(extra: Partial<Parameters<typeof processTeamsDeliveryJob>[3]> = {}) {
    const fake = createFakeEm([activeLink()], [baseDelivery()])
    const send = jest.fn().mockResolvedValue({ activityId: 'act-1' })
    const enqueue = jest.fn().mockResolvedValue('job')
    const deps = { send, enqueue, loadCredentials, loadNotification, ...extra }
    return { ...fake, send, enqueue, run: () => processTeamsDeliveryJob(fake.em, job, resolve, deps) }
  }

  it('sends an Adaptive Card and marks sent', async () => {
    const { run, send, deliveries } = setup()
    const result = await run()
    expect(result?.status).toBe('sent')
    expect(deliveries[0]).toMatchObject({ status: 'sent', activityId: 'act-1', attempts: 1 })
    expect(deliveries[0].sentAt).toBeInstanceOf(Date)
    const arg = send.mock.calls[0][0]
    expect(arg.conversationId).toBe('c1')
    expect(arg.activity.attachments[0].content.body[0].text).toBe('Hello')
  })

  it('a redelivered job loses the claim and does not send again', async () => {
    const { run, send } = setup()
    await run()
    await run()
    expect(send).toHaveBeenCalledTimes(1)
  })

  it('retryable error reschedules honoring Retry-After', async () => {
    const error = new ConnectorError({ status: 429, category: 'retryable', reason: 'throttled', retryAfterMs: 90_000 })
    const { run, enqueue, deliveries } = setup({ send: jest.fn().mockRejectedValue(error) })
    const result = await run()
    expect(result?.status).toBe('pending')
    expect(deliveries[0].status).toBe('pending')
    expect(enqueue).toHaveBeenCalledTimes(1)
    expect(enqueue.mock.calls[0][1]).toBeGreaterThanOrEqual(90_000)
    expect((deliveries[0].nextRetryAt as Date).getTime()).toBeGreaterThan(Date.now() + 80_000)
  })

  it('retryable error expires after max attempts', async () => {
    const error = new ConnectorError({ status: 503, category: 'retryable', reason: 'server_error' })
    const { run, deliveries, enqueue } = setup({ send: jest.fn().mockRejectedValue(error) })
    deliveries[0].attempts = MAX_ATTEMPTS - 1
    const result = await run()
    expect(result?.status).toBe('expired')
    expect(enqueue).not.toHaveBeenCalled()
  })

  it('blocked error fails the delivery and marks the link blocked', async () => {
    const error = new ConnectorError({ status: 403, category: 'blocked', reason: 'message_writes_blocked', code: 'MessageWritesBlocked' })
    const { run, deliveries, links } = setup({ send: jest.fn().mockRejectedValue(error) })
    const result = await run()
    expect(result?.status).toBe('failed')
    expect(deliveries[0].status).toBe('failed')
    expect(links[0].status).toBe('blocked')
  })

  it('permanent error fails without touching the link and leaks no secret', async () => {
    const error = new ConnectorError({ status: 401, category: 'permanent', reason: 'unauthorized' })
    const { run, deliveries, links } = setup({ send: jest.fn().mockRejectedValue(error) })
    await run()
    expect(deliveries[0].status).toBe('failed')
    expect(links[0].status).toBe('active')
    expect(String(deliveries[0].lastError)).toContain('unauthorized')
    expect(String(deliveries[0].lastError)).not.toContain('super-secret')
  })

  it('unexpected errors store a generic last_error, never the raw message', async () => {
    const { run, deliveries } = setup({ send: jest.fn().mockRejectedValue(new Error('Bearer super-secret-token')) })
    await run()
    expect(String(deliveries[0].lastError)).not.toContain('super-secret')
  })

  it('does not load a delivery from another tenant', async () => {
    const fake = createFakeEm([activeLink()], [baseDelivery()])
    const send = jest.fn()
    const result = await processTeamsDeliveryJob(fake.em, { ...job, tenantId: 'other' }, resolve, { send, loadCredentials, loadNotification })
    expect(result).toBeNull()
    expect(send).not.toHaveBeenCalled()
    expect(fake.deliveries[0].status).toBe('pending')
  })

  it('skips when the link is no longer active', async () => {
    const { run, send, links, deliveries } = setup()
    links[0].status = 'uninstalled'
    expect((await run())?.status).toBe('skipped')
    expect(send).not.toHaveBeenCalled()
    expect(deliveries[0].status).toBe('skipped')
  })
})
