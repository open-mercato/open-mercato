import { asValue, createContainer, type AwilixContainer } from 'awilix'
import { createHash } from 'node:crypto'
import { PushNotificationDelivery } from '../../data/entities'
import { CommandBus, commandRegistry, registerCommand, clearMemoryCommandOperationStore, type CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { checkPushReceipts } from '../push-receipt-reaper'

// push-receipt-reaper → push-delivery → ./queue (bare `@open-mercato/queue`) + ../events. Neither is
// exercised here; stub them so the module graph loads without the queue/event bus (mirrors push-reaper.test).
jest.mock('../queue', () => ({
  enqueuePushDelivery: jest.fn(async () => 'job-id'),
  PUSH_DELIVERIES_QUEUE: 'push-deliveries',
  PUSH_STUCK_RECLAIM_QUEUE: 'push-stuck-reclaim',
}))

jest.mock('../../events', () => ({
  emitPushNotificationsEvent: jest.fn(async () => undefined),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(
    async (em: { find: (...args: unknown[]) => Promise<unknown[]> }, entity: unknown, where: unknown, options: unknown) =>
      em.find(entity, where, options),
  ),
}))

const TENANT = '00000000-0000-0000-0000-000000000001'
const NOW = new Date('2026-07-01T12:00:00.000Z')
// Default receipt window is [now-60m, now-15m]. This is old enough to have a receipt, still in window.
const IN_WINDOW = new Date(NOW.getTime() - 20 * 60 * 1000)
const TOO_FRESH = new Date(NOW.getTime() - 5 * 60 * 1000)
const CURRENT_TOKEN = 'ExponentPushToken[aaaaaaaaaaaa0001]'
const ROTATED_TOKEN = 'ExponentPushToken[bbbbbbbbbbbb0002]'
const TOKEN_VERSION = new Date(IN_WINDOW.getTime() - 10_000)

function providerResponse(externalMessageId = 'ticket-1', token = CURRENT_TOKEN) {
  return {
    externalMessageId,
    sentTokenGeneration: {
      hash: createHash('sha256').update(token).digest('hex'),
      updatedAt: TOKEN_VERSION.toISOString(),
    },
  }
}

function makeRow(overrides: Partial<PushNotificationDelivery> = {}): PushNotificationDelivery {
  return {
    id: `del-${Math.random()}`,
    tenantId: TENANT,
    organizationId: 'org-1',
    userId: 'user-1',
    userDeviceId: 'device-1',
    provider: 'expo',
    status: 'sent',
    attempts: 1,
    lastError: null,
    sentAt: IN_WINDOW,
    tokenSnapshot: CURRENT_TOKEN.slice(-8),
    providerResponse: providerResponse(),
    ...overrides,
  } as PushNotificationDelivery
}

type DeviceRow = {
  id: string
  tenantId: string
  organizationId: string | null
  userId: string
  pushProvider: string | null
  pushToken: string | null
  pushTokenUpdatedAt?: Date | null
  deletedAt: Date | null
}

function makeDevice(overrides: Partial<DeviceRow> = {}): DeviceRow {
  return {
    id: 'device-1',
    tenantId: TENANT,
    organizationId: 'org-1',
    userId: 'user-1',
    pushProvider: 'expo',
    pushToken: CURRENT_TOKEN,
    pushTokenUpdatedAt: TOKEN_VERSION,
    deletedAt: null,
    ...overrides,
  }
}

// EM stub: `find` models the real query — status + sentAt-window filter, the SQL `workableRow`
// predicate (non-empty ticket id AND not already receipt-checked), plus `ORDER BY sent_at ASC` and
// the batch `limit`. A `UserDevice` find returns the active devices matching the `$in` id list. `findOne`
// returns the configured channel; `flush` is a no-op (rows mutate in place).
function ticketOf(row: PushNotificationDelivery): string {
  const id = (row.providerResponse as { externalMessageId?: unknown } | null | undefined)?.externalMessageId
  return typeof id === 'string' ? id : ''
}
function alreadyChecked(row: PushNotificationDelivery): boolean {
  return (row.providerResponse as { receiptChecked?: unknown } | null | undefined)?.receiptChecked === true
}
function makeEm(
  rows: PushNotificationDelivery[],
  channel: Record<string, unknown> | null,
  devices: DeviceRow[] = [makeDevice()],
) {
  return {
    find: jest.fn(async (entity: unknown, where: Record<string, unknown>, options?: { limit?: number }) => {
      if (entity === 'UserDevice') {
        const ids = (where.id as { $in: string[] }).$in
        return devices.filter((d) => ids.includes(d.id) && d.tenantId === where.tenantId && d.deletedAt === null)
      }
      if (where.lastError === 'device_unregistered') {
        return rows.filter((row) => row.lastError === where.lastError && row.providerResponse?.receiptCleanupPending === true)
          .slice(0, options?.limit)
      }
      const providers = (where.provider as { $in: string[] } | undefined)?.$in
      const window = where.sentAt as { $gte: Date; $lte: Date }
      const matched = rows
        .filter(
          (r) =>
            r.status === where.status &&
            (!providers || providers.includes(r.provider)) &&
            r.sentAt instanceof Date &&
            r.sentAt >= window.$gte &&
            r.sentAt <= window.$lte &&
            ticketOf(r).length > 0 &&
            !alreadyChecked(r),
        )
        .sort((a, b) => (a.sentAt as Date).getTime() - (b.sentAt as Date).getTime())
      return typeof options?.limit === 'number' ? matched.slice(0, options.limit) : matched
    }),
    findOne: jest.fn(async () => channel),
    flush: jest.fn(async () => undefined),
  }
}

type ReceiptOutcome = { ticketId: string; unregistered: boolean }

const ownedContainers: AwilixContainer[] = []

afterEach(async () => {
  for (const container of ownedContainers.splice(0)) await container.dispose()
})

function makeResolve(options: {
  channelAdapterRegistry?: unknown
  checkReceipts?: (ids: string[], creds: unknown) => Promise<ReceiptOutcome[]>
  commandBus?: { execute: jest.Mock }
  credentialsService?: unknown
}) {
  const adapter = options.checkReceipts ? { providerKey: 'expo', checkReceipts: options.checkReceipts } : undefined
  const registry =
    options.channelAdapterRegistry ?? { list: () => adapter ? [adapter] : [], get: () => adapter }
  const commandBus = options.commandBus ?? { execute: jest.fn(async () => ({ result: { deactivated: true } })) }
  const container = createContainer()
  ownedContainers.push(container)
  container.register({
    channelAdapterRegistry: asValue(registry),
    commandBus: asValue(commandBus),
    CommunicationChannel: asValue('CommunicationChannel'),
    UserDevice: asValue('UserDevice'),
    integrationCredentialsService: asValue(options.credentialsService),
  })
  return { resolve: container.resolve.bind(container), commandBus, container }
}

describe('checkPushReceipts', () => {
  it('keeps the existing required argument count and optional clock position', () => {
    expect(checkPushReceipts).toHaveLength(3)
  })

  it('soft-deletes the device on a DeviceNotRegistered receipt via devices.deactivate and marks the row', async () => {
    const row = makeRow({ id: 'dead-1', userDeviceId: 'dev-dead' })
    const em = makeEm([row], { providerKey: 'expo', organizationId: 'org-1', userId: null, credentialsRef: null }, [
      makeDevice({ id: 'dev-dead' }),
    ])
    const { resolve, commandBus, container } = makeResolve({
      checkReceipts: async () => [{ ticketId: 'ticket-1', unregistered: true }],
    })

    const result = await checkPushReceipts(em as never, { tenantId: TENANT }, resolve as never, NOW, container)

    expect(result).toEqual({ checked: 1, unregistered: 1 })
    expect(commandBus.execute).toHaveBeenCalledWith(
      'devices.user_devices.deactivate',
      expect.objectContaining({
        input: {
          id: 'dev-dead',
          tenantId: TENANT,
          userId: 'user-1',
          organizationId: 'org-1',
          expectedPushToken: {
            provider: 'expo',
            hash: createHash('sha256').update(CURRENT_TOKEN).digest('hex'),
            updatedAt: TOKEN_VERSION,
          },
        },
      }),
    )
    expect((row.providerResponse as Record<string, unknown>).receiptChecked).toBe(true)
    expect((row.providerResponse as Record<string, unknown>).unregistered).toBe(true)
    expect(row.lastError).toBe('device_unregistered')
  })

  it('hands the command the observed token version so a rotation during the sweep is caught', async () => {
    const row = makeRow({ id: 'versioned-1', userDeviceId: 'dev-versioned' })
    const em = makeEm([row], { providerKey: 'expo', organizationId: 'org-1', userId: null, credentialsRef: null }, [
      makeDevice({ id: 'dev-versioned' }),
    ])
    const { resolve, commandBus, container } = makeResolve({
      checkReceipts: async () => [{ ticketId: 'ticket-1', unregistered: true }],
    })

    await checkPushReceipts(em as never, { tenantId: TENANT }, resolve as never, NOW, container)

    expect(commandBus.execute).toHaveBeenCalledWith(
      'devices.user_devices.deactivate',
      expect.objectContaining({
        input: expect.objectContaining({
          id: 'dev-versioned',
          expectedPushToken: {
            provider: 'expo',
            hash: createHash('sha256').update(CURRENT_TOKEN).digest('hex'),
            updatedAt: TOKEN_VERSION,
          },
        }),
      }),
    )
  })

  it('keeps a device that re-registered a fresh push token after the stale delivery was sent', async () => {
    const row = makeRow({ id: 'stale-1', userDeviceId: 'dev-rotated', tokenSnapshot: CURRENT_TOKEN.slice(-8) })
    const em = makeEm([row], { providerKey: 'expo', organizationId: 'org-1', userId: null, credentialsRef: null }, [
      makeDevice({ id: 'dev-rotated', pushToken: ROTATED_TOKEN }),
    ])
    const { resolve, commandBus, container } = makeResolve({
      checkReceipts: async () => [{ ticketId: 'ticket-1', unregistered: true }],
    })

    const result = await checkPushReceipts(em as never, { tenantId: TENANT }, resolve as never, NOW, container)

    expect(result).toEqual({ checked: 1, unregistered: 0 })
    expect(commandBus.execute).not.toHaveBeenCalled()
    expect((row.providerResponse as Record<string, unknown>).receiptChecked).toBe(true)
    expect((row.providerResponse as Record<string, unknown>).unregistered).toBe(true)
    expect(row.lastError).toBe('device_unregistered')
  })

  it.each([
    { name: 're-registered with the same token before sentAt', device: { pushTokenUpdatedAt: new Date(IN_WINDOW.getTime() - 1) }, response: providerResponse() },
    { name: 'rotated to a token with the same suffix', device: { pushToken: `ExponentPushToken[rotated${CURRENT_TOKEN.slice(-8)}` }, response: providerResponse() },
    { name: 'has a legacy receipt without a recorded generation', device: {}, response: { externalMessageId: 'ticket-1' } },
  ])('keeps the device when it $name', async ({ device, response }) => {
    const row = makeRow({ providerResponse: response })
    const em = makeEm([row], { providerKey: 'expo', organizationId: 'org-1', userId: null, credentialsRef: null }, [
      makeDevice(device),
    ])
    const { resolve, commandBus, container } = makeResolve({
      checkReceipts: async () => [{ ticketId: 'ticket-1', unregistered: true }],
    })

    expect(await checkPushReceipts(em as never, { tenantId: TENANT }, resolve as never, NOW, container)).toEqual({
      checked: 1,
      unregistered: 0,
    })
    expect(commandBus.execute).not.toHaveBeenCalled()
    expect(row.providerResponse).toMatchObject({ receiptChecked: true, unregistered: true })
  })

  it('does not dispatch a deactivation for a device that is already soft-deleted', async () => {
    const row = makeRow({ id: 'gone-1', userDeviceId: 'dev-gone' })
    const em = makeEm([row], { providerKey: 'expo', organizationId: 'org-1', userId: null, credentialsRef: null }, [
      makeDevice({ id: 'dev-gone', deletedAt: new Date('2026-07-01T11:50:00.000Z') }),
    ])
    const { resolve, commandBus, container } = makeResolve({
      checkReceipts: async () => [{ ticketId: 'ticket-1', unregistered: true }],
    })

    const result = await checkPushReceipts(em as never, { tenantId: TENANT }, resolve as never, NOW, container)

    expect(result).toEqual({ checked: 1, unregistered: 0 })
    expect(commandBus.execute).not.toHaveBeenCalled()
    expect((row.providerResponse as Record<string, unknown>).receiptChecked).toBe(true)
  })

  it('never treats an empty current token as matching an empty snapshot', async () => {
    const row = makeRow({ id: 'empty-1', userDeviceId: 'dev-empty', tokenSnapshot: '' })
    const em = makeEm([row], { providerKey: 'expo', organizationId: 'org-1', userId: null, credentialsRef: null }, [
      makeDevice({ id: 'dev-empty', pushToken: '' }),
    ])
    const { resolve, commandBus, container } = makeResolve({
      checkReceipts: async () => [{ ticketId: 'ticket-1', unregistered: true }],
    })

    const result = await checkPushReceipts(em as never, { tenantId: TENANT }, resolve as never, NOW, container)

    expect(result).toEqual({ checked: 1, unregistered: 0 })
    expect(commandBus.execute).not.toHaveBeenCalled()
  })

  it('deactivates a device once when several of its tickets report DeviceNotRegistered for its current token', async () => {
    const first = makeRow({ id: 'dup-1', userDeviceId: 'dev-dup', providerResponse: providerResponse() })
    const second = makeRow({ id: 'dup-2', userDeviceId: 'dev-dup', providerResponse: providerResponse('ticket-2') })
    const em = makeEm([first, second], { providerKey: 'expo', organizationId: 'org-1', userId: null, credentialsRef: null }, [
      makeDevice({ id: 'dev-dup' }),
    ])
    const { resolve, commandBus, container } = makeResolve({
      checkReceipts: async (ids) => ids.map((ticketId) => ({ ticketId, unregistered: true })),
    })

    const result = await checkPushReceipts(em as never, { tenantId: TENANT }, resolve as never, NOW, container)

    expect(result).toEqual({ checked: 2, unregistered: 1 })
    expect(commandBus.execute).toHaveBeenCalledTimes(1)
    expect(commandBus.execute).toHaveBeenCalledWith(
      'devices.user_devices.deactivate',
      expect.objectContaining({
        input: {
          id: 'dev-dup',
          tenantId: TENANT,
          userId: 'user-1',
          organizationId: 'org-1',
          expectedPushToken: {
            provider: 'expo',
            hash: createHash('sha256').update(CURRENT_TOKEN).digest('hex'),
            updatedAt: TOKEN_VERSION,
          },
        },
      }),
    )
  })

  it('a stale ticket for a device does not suppress the deactivation owed to its current-token ticket', async () => {
    const stale = makeRow({
      id: 'mix-stale',
      userDeviceId: 'dev-mix',
      tokenSnapshot: ROTATED_TOKEN.slice(-8),
      providerResponse: providerResponse('ticket-1', ROTATED_TOKEN),
    })
    const current = makeRow({
      id: 'mix-current',
      userDeviceId: 'dev-mix',
      tokenSnapshot: CURRENT_TOKEN.slice(-8),
      providerResponse: providerResponse('ticket-2'),
    })
    const em = makeEm([stale, current], { providerKey: 'expo', organizationId: 'org-1', userId: null, credentialsRef: null }, [
      makeDevice({ id: 'dev-mix' }),
    ])
    const { resolve, commandBus, container } = makeResolve({
      checkReceipts: async (ids) => ids.map((ticketId) => ({ ticketId, unregistered: true })),
    })

    const result = await checkPushReceipts(em as never, { tenantId: TENANT }, resolve as never, NOW, container)

    expect(result).toEqual({ checked: 2, unregistered: 1 })
    expect(commandBus.execute).toHaveBeenCalledTimes(1)
  })

  it('leaves the rows unchecked for the next tick when the device lookup fails', async () => {
    const row = makeRow({ id: 'lookup-fail-1' })
    const em = makeEm([row], { providerKey: 'expo', organizationId: 'org-1', userId: null, credentialsRef: null })
    const baseFind = em.find.getMockImplementation()
    em.find.mockImplementation(async (entity: unknown, where: Record<string, unknown>, options?: { limit?: number }) => {
      if (entity === 'UserDevice') throw new Error('db down')
      return baseFind ? baseFind(entity, where, options) : []
    })
    const { resolve, commandBus, container } = makeResolve({
      checkReceipts: async () => [{ ticketId: 'ticket-1', unregistered: true }],
    })

    await expect(checkPushReceipts(em as never, { tenantId: TENANT }, resolve as never, NOW, container)).rejects.toThrow('db down')

    expect(commandBus.execute).not.toHaveBeenCalled()
    expect(em.flush).not.toHaveBeenCalled()
    expect((row.providerResponse as Record<string, unknown>).receiptChecked).toBeUndefined()
  })

  it('keeps the device on a transient receipt (MessageRateExceeded) but marks the row checked', async () => {
    const row = makeRow({ id: 'rate-1' })
    const em = makeEm([row], { providerKey: 'expo', organizationId: 'org-1', userId: null, credentialsRef: null })
    const { resolve, commandBus, container } = makeResolve({
      checkReceipts: async () => [{ ticketId: 'ticket-1', unregistered: false }],
    })

    const result = await checkPushReceipts(em as never, { tenantId: TENANT }, resolve as never, NOW, container)

    expect(result).toEqual({ checked: 1, unregistered: 0 })
    expect(commandBus.execute).not.toHaveBeenCalled()
    expect((row.providerResponse as Record<string, unknown>).receiptChecked).toBe(true)
    expect((row.providerResponse as Record<string, unknown>).unregistered).toBeUndefined()
  })

  it('skips rows already receipt-checked on a prior sweep (no duplicate poll)', async () => {
    const row = makeRow({ id: 'done-1', providerResponse: { externalMessageId: 'ticket-1', receiptChecked: true } })
    const em = makeEm([row], { providerKey: 'expo', organizationId: 'org-1', userId: null, credentialsRef: null })
    const checkReceipts = jest.fn(async () => [] as ReceiptOutcome[])
    const { resolve, container } = makeResolve({ checkReceipts })

    const result = await checkPushReceipts(em as never, { tenantId: TENANT }, resolve as never, NOW, container)

    expect(result).toEqual({ checked: 0, unregistered: 0 })
    expect(checkReceipts).not.toHaveBeenCalled()
  })

  it('ignores rows too fresh to have a receipt yet', async () => {
    const row = makeRow({ id: 'fresh-1', sentAt: TOO_FRESH })
    const em = makeEm([row], { providerKey: 'expo', organizationId: 'org-1', userId: null, credentialsRef: null })
    const checkReceipts = jest.fn(async () => [] as ReceiptOutcome[])
    const { resolve, container } = makeResolve({ checkReceipts })

    const result = await checkPushReceipts(em as never, { tenantId: TENANT }, resolve as never, NOW, container)

    expect(result).toEqual({ checked: 0, unregistered: 0 })
    expect(checkReceipts).not.toHaveBeenCalled()
  })

  it('does not let a >batch-limit backlog of checked rows starve a still-unchecked row', async () => {
    // Regression for the receipt-reaper starvation bug: resolved rows keep `status: 'sent'` (the
    // marker lives in provider_response JSON), so under the old `LIMIT 500 ORDER BY sent_at ASC`
    // in-memory filter, once >500 oldest checked rows sat in the window every sweep reloaded the same
    // 500 and did zero work forever. With the predicate pushed into SQL the batch skips them entirely,
    // so a newer unchecked row is still reached even behind a huge checked backlog. 600 > default 500.
    const backlog = Array.from({ length: 600 }, (_, i) =>
      makeRow({
        id: `checked-${i}`,
        sentAt: new Date(NOW.getTime() - (55 * 60 * 1000) + i * 1000), // oldest-first, all in window
        providerResponse: { externalMessageId: `old-${i}`, receiptChecked: true },
      }),
    )
    const fresh = makeRow({ id: 'unchecked-1', sentAt: IN_WINDOW, providerResponse: providerResponse() })
    const em = makeEm([...backlog, fresh], { providerKey: 'expo', organizationId: 'org-1', userId: null, credentialsRef: null })
    const checkReceipts = jest.fn(async (ids: string[]) => ids.map((ticketId) => ({ ticketId, unregistered: false })))
    const { resolve, container } = makeResolve({ checkReceipts })

    const result = await checkPushReceipts(em as never, { tenantId: TENANT }, resolve as never, NOW, container)

    expect(result).toEqual({ checked: 1, unregistered: 0 })
    expect(checkReceipts).toHaveBeenCalledWith(['ticket-1'], expect.anything())
    expect((fresh.providerResponse as Record<string, unknown>).receiptChecked).toBe(true)
  })

  it.each([499, 500])('polls an eligible Expo ticket behind %i older FCM messages', async (count) => {
    const expo = makeRow({ sentAt: new Date(NOW.getTime() - 15 * 60_000) })
    const backlog = Array.from({ length: count }, (_, index) => makeRow({
      provider: 'fcm',
      providerResponse: { externalMessageId: `projects/example/messages/${index}` },
      sentAt: new Date(expo.sentAt!.getTime() - 10_000),
    }))
    const em = makeEm([...backlog, expo], { providerKey: 'expo' })
    const checkReceipts = jest.fn(async () => [{ ticketId: 'ticket-1', unregistered: false }])
    const adapters = [{ providerKey: 'fcm' }, { providerKey: 'expo', checkReceipts }]
    const { resolve, container } = makeResolve({
      channelAdapterRegistry: { list: () => adapters, get: (key: string) => adapters.find((adapter) => adapter.providerKey === key) },
    })
    for (let elapsed = 0; elapsed <= 46; elapsed += 2) {
      const now = new Date(NOW.getTime() + elapsed * 60_000)
      const result = await checkPushReceipts(em as never, { tenantId: TENANT }, resolve, now, container)
      expect(result.checked).toBe(elapsed === 0 ? 1 : 0)
    }
    expect(checkReceipts).toHaveBeenCalledTimes(1)
    expect(checkReceipts).toHaveBeenCalledWith(['ticket-1'], expect.anything())
  })

  it.each(['same', 'rotated', 'provider changed'])('retries failed cleanup without another provider poll, device %s', async (state) => {
    const row = makeRow()
    const device = makeDevice()
    const em = makeEm([row], { providerKey: 'expo' }, [device])
    const checkReceipts = jest.fn(async () => [{ ticketId: 'ticket-1', unregistered: true }])
    const execute = jest.fn().mockRejectedValueOnce(new Error('temporary error')).mockResolvedValue({ result: { deactivated: true } })
    const { resolve, container } = makeResolve({ checkReceipts, commandBus: { execute } })
    const sweep = (minutes: number) => checkPushReceipts(em as never, { tenantId: TENANT }, resolve, new Date(NOW.getTime() + minutes * 60_000), container)
    expect(await sweep(0)).toEqual({ checked: 1, unregistered: 0 })
    expect(row.providerResponse).toMatchObject({ receiptChecked: true, receiptCleanupPending: true })
    if (state === 'rotated') device.pushToken = ROTATED_TOKEN
    if (state === 'provider changed') device.pushProvider = 'apns'
    expect(await sweep(62)).toEqual({ checked: 0, unregistered: state === 'same' ? 1 : 0 })
    expect(row.providerResponse?.receiptCleanupPending).toBe(false)
    expect(await sweep(64)).toEqual({ checked: 0, unregistered: 0 })
    expect(execute).toHaveBeenCalledTimes(state === 'same' ? 2 : 1)
    expect(checkReceipts).toHaveBeenCalledTimes(1)
  })

  it('does not count a no-op deactivation as a pruned device', async () => {
    const row = makeRow()
    const em = makeEm([row], { providerKey: 'expo' })
    const { resolve, container } = makeResolve({
      checkReceipts: async () => [{ ticketId: 'ticket-1', unregistered: true }],
      commandBus: { execute: jest.fn().mockResolvedValue({ result: { deactivated: false } }) },
    })
    expect(await checkPushReceipts(em as never, { tenantId: TENANT }, resolve, NOW, container))
      .toEqual({ checked: 1, unregistered: 0 })
    expect(row.providerResponse?.receiptCleanupPending).toBe(false)
  })

  it('bounds cleanup failures without losing the recorded receipt', async () => {
    const row = makeRow()
    const em = makeEm([row], { providerKey: 'expo' })
    const execute = jest.fn().mockRejectedValue(new Error('command unavailable'))
    const { resolve, container } = makeResolve({
      checkReceipts: async () => [{ ticketId: 'ticket-1', unregistered: true }],
      commandBus: { execute },
    })
    for (let tick = 0; tick < 4; tick++) {
      const result = await checkPushReceipts(em as never, { tenantId: TENANT }, resolve, NOW, container)
      expect(result.unregistered).toBe(0)
    }
    expect(execute).toHaveBeenCalledTimes(3)
    expect(row.providerResponse).toMatchObject({ receiptChecked: true, receiptCleanupPending: false, receiptCleanupFailures: 3 })
  })

  it('never calls a provider whose adapter does not support receipt checking (fcm/apns)', async () => {
    const row = makeRow({ id: 'fcm-1', provider: 'fcm' })
    const em = makeEm([row], { providerKey: 'fcm', organizationId: 'org-1', userId: null, credentialsRef: null })
    // Registry returns a plain send-only adapter (no checkReceipts).
    const { resolve, container } = makeResolve({ channelAdapterRegistry: { list: () => [{ providerKey: 'fcm', sendMessage: jest.fn() }] } })

    const result = await checkPushReceipts(em as never, { tenantId: TENANT }, resolve as never, NOW, container)

    expect(result).toEqual({ checked: 0, unregistered: 0 })
    expect(em.findOne).not.toHaveBeenCalled()
  })
})


it('forwards the receipt container and token generation through actual command admission', async () => {
  const commandId = 'devices.user_devices.deactivate'
  const previous = commandRegistry.get(commandId)
  commandRegistry.unregister(commandId)
  clearMemoryCommandOperationStore()
  const row = makeRow({ id: 'actual-receipt', userDeviceId: 'device-1' })
  const em = makeEm([row], { providerKey: 'expo', organizationId: 'org-1', userId: null, credentialsRef: null })
  const context = makeResolve({ checkReceipts: async () => [{ ticketId: 'ticket-1', unregistered: true }] })
  const seen: CommandRuntimeContext[] = []
  const effect = jest.fn(async () => undefined)
  context.container.register({ commandBus: asValue(new CommandBus()), em: asValue(em), dataEngine: asValue({ flushOrmEntityChanges: async () => undefined, drainPendingOrmEntityChanges: () => [] }) })
  registerCommand({
    id: commandId,
    async execute(input: unknown, ctx: CommandRuntimeContext) {
      expect(input).toMatchObject({ id: 'device-1', tenantId: TENANT, organizationId: 'org-1', expectedPushToken: { hash: createHash('sha256').update(CURRENT_TOKEN).digest('hex'), updatedAt: TOKEN_VERSION } })
      seen.push(ctx)
      await effect()
      return {}
    },
  })
  try {
    await checkPushReceipts(em as never, { tenantId: TENANT }, context.resolve, NOW, context.container)
    expect(effect).toHaveBeenCalledTimes(1)
    expect(seen).toHaveLength(1)
    expect(seen[0].container).toBe(context.container)
    expect(seen[0]).toMatchObject({ auth: null, systemActor: true, tenantId: TENANT, selectedOrganizationId: 'org-1', organizationIds: ['org-1'] })
    expect((row.providerResponse as Record<string, unknown>).receiptChecked).toBe(true)
  } finally {
    commandRegistry.unregister(commandId)
    if (previous) registerCommand(previous)
    clearMemoryCommandOperationStore()
  }
})

it('preserves original 4-arg checkPushReceipts deactivation when container is omitted', async () => {
  const commandId = 'devices.user_devices.deactivate'
  const previous = commandRegistry.get(commandId)
  commandRegistry.unregister(commandId)
  clearMemoryCommandOperationStore()
  const row = makeRow({ id: 'legacy-receipt', userDeviceId: 'device-1' })
  const em = makeEm([row], { providerKey: 'expo', organizationId: 'org-1', userId: null, credentialsRef: null })
  const context = makeResolve({ checkReceipts: async () => [{ ticketId: 'ticket-1', unregistered: true }] })
  const seen: CommandRuntimeContext[] = []
  const effect = jest.fn(async () => undefined)
  context.container.register({ commandBus: asValue(new CommandBus()), em: asValue(em), dataEngine: asValue({ flushOrmEntityChanges: async () => undefined, drainPendingOrmEntityChanges: () => [] }) })
  registerCommand({
    id: commandId,
    async execute(input: unknown, ctx: CommandRuntimeContext) {
      expect(input).toMatchObject({ id: 'device-1', tenantId: TENANT, organizationId: 'org-1' })
      seen.push(ctx)
      await effect()
      return {}
    },
  })
  try {
    await checkPushReceipts(em as never, { tenantId: TENANT }, context.resolve, NOW)
    expect(effect).toHaveBeenCalledTimes(1)
    expect(seen).toHaveLength(1)
    expect(seen[0]).toMatchObject({ auth: null, systemActor: true, tenantId: TENANT, selectedOrganizationId: 'org-1', organizationIds: ['org-1'] })
    expect((row.providerResponse as Record<string, unknown>).receiptChecked).toBe(true)
  } finally {
    commandRegistry.unregister(commandId)
    if (previous) registerCommand(previous)
    clearMemoryCommandOperationStore()
  }
})
