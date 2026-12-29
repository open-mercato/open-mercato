import { NotificationPreference } from '../../data/entities'
import { getNotificationType } from '../notification-type-registry'
import { getNotificationTypeOverrides } from '../typeOverrides'
import { createNotificationPreferenceService } from '../notificationPreferenceService'

jest.mock('../notification-type-registry', () => ({
  getNotificationType: jest.fn(),
}))

jest.mock('../typeOverrides', () => ({
  getNotificationTypeOverrides: jest.fn(async () => new Map()),
}))

jest.mock('@open-mercato/shared/lib/commands/flush', () => ({
  withAtomicFlush: jest.fn(async (_em: unknown, phases: Array<() => unknown>) => {
    for (const phase of phases) await phase()
  }),
}))

const getTypeMock = getNotificationType as jest.MockedFunction<typeof getNotificationType>
const getStoredOverridesMock = getNotificationTypeOverrides as jest.MockedFunction<
  typeof getNotificationTypeOverrides
>

const TENANT = '00000000-0000-0000-0000-000000000001'
const scope = { tenantId: TENANT, userId: 'user-1' }

function makeEm() {
  const fork = {
    find: jest.fn(async () => [] as unknown[]),
    create: jest.fn((_entity: unknown, data: Record<string, unknown>) => ({ ...data })),
    persist: jest.fn(),
  }
  const em = { fork: jest.fn(() => fork) }
  return { em, fork }
}

describe('notificationPreferenceService.setPreferences', () => {
  beforeEach(() => {
    getTypeMock.mockReset()
    getTypeMock.mockReturnValue(undefined)
    getStoredOverridesMock.mockReset()
    getStoredOverridesMock.mockResolvedValue(new Map())
  })

  it('persists preferences for ordinary (opt-out-able) types', async () => {
    const { em, fork } = makeEm()
    const service = createNotificationPreferenceService({ em } as never)
    await service.setPreferences(scope, [{ typeId: 'orders.shipped', channel: 'push', enabled: false }])
    expect(fork.create).toHaveBeenCalledTimes(1)
    expect(fork.persist).toHaveBeenCalledTimes(1)
  })

  it('refuses to store an opt-out row for a nonOptOut type', async () => {
    getTypeMock.mockImplementation((type) =>
      type === 'auth.account.locked' ? ({ type, nonOptOut: true } as never) : undefined,
    )
    const { em, fork } = makeEm()
    const service = createNotificationPreferenceService({ em } as never)
    await service.setPreferences(scope, [{ typeId: 'auth.account.locked', channel: 'push', enabled: false }])
    // No writable items ⇒ never creates a row (the single fork is the overrides read).
    expect(fork.create).not.toHaveBeenCalled()
  })

  it('allows an enabled: true row for a nonOptOut type (matches the forced-on state)', async () => {
    getTypeMock.mockImplementation((type) =>
      type === 'auth.account.locked' ? ({ type, nonOptOut: true } as never) : undefined,
    )
    const { em, fork } = makeEm()
    const service = createNotificationPreferenceService({ em } as never)
    await service.setPreferences(scope, [{ typeId: 'auth.account.locked', channel: 'push', enabled: true }])
    expect(fork.create).toHaveBeenCalledTimes(1)
    const created = fork.create.mock.calls[0][1] as Record<string, unknown>
    expect(created.notificationTypeId).toBe('auth.account.locked')
    expect(created.enabled).toBe(true)
  })

  it('drops only the nonOptOut items from a mixed batch', async () => {
    getTypeMock.mockImplementation((type) =>
      type === 'auth.account.locked' ? ({ type, nonOptOut: true } as never) : undefined,
    )
    const { em, fork } = makeEm()
    const service = createNotificationPreferenceService({ em } as never)
    await service.setPreferences(scope, [
      { typeId: 'auth.account.locked', channel: 'push', enabled: false },
      { typeId: 'orders.shipped', channel: 'push', enabled: false },
    ])
    expect(fork.create).toHaveBeenCalledTimes(1)
    const created = fork.create.mock.calls[0][1] as Record<string, unknown>
    expect(created.notificationTypeId).toBe('orders.shipped')
  })

  it('drops writes for a channel outside the stored eligibility override', async () => {
    getStoredOverridesMock.mockResolvedValue(new Map([['orders.shipped', { channels: ['in_app', 'email'], nonOptOut: null }]]))
    const { em, fork } = makeEm()
    const service = createNotificationPreferenceService({ em } as never)
    const changed = await service.setPreferences(scope, [
      { typeId: 'orders.shipped', channel: 'push', enabled: true },
      { typeId: 'orders.shipped', channel: 'email', enabled: false },
    ])
    expect(changed).toBe(1)
    expect(fork.create).toHaveBeenCalledTimes(1)
    const created = fork.create.mock.calls[0][1] as Record<string, unknown>
    expect(created.channel).toBe('email')
  })

  it('reads the stored overrides scoped to the caller tenant', async () => {
    const { em } = makeEm()
    const service = createNotificationPreferenceService({ em } as never)
    await service.setPreferences(scope, [{ typeId: 'orders.shipped', channel: 'push', enabled: true }])
    expect(getStoredOverridesMock).toHaveBeenCalledTimes(1)
    expect(getStoredOverridesMock.mock.calls[0]![1]).toBe(TENANT)
    expect(getStoredOverridesMock.mock.calls[0]![2]).toEqual(['orders.shipped'])
  })

  it('drops writes for a channel outside the code-declared eligibility (no override)', async () => {
    getTypeMock.mockImplementation((type) =>
      type === 'orders.shipped' ? ({ type, channels: ['in_app', 'email'] } as never) : undefined,
    )
    const { em, fork } = makeEm()
    const service = createNotificationPreferenceService({ em } as never)
    const changed = await service.setPreferences(scope, [
      { typeId: 'orders.shipped', channel: 'push', enabled: true },
    ])
    expect(changed).toBe(0)
    expect(fork.create).not.toHaveBeenCalled()
  })

  it('a stored override re-opening a channel lets the write through despite the code set', async () => {
    getTypeMock.mockImplementation((type) =>
      type === 'orders.shipped' ? ({ type, channels: ['in_app', 'email'] } as never) : undefined,
    )
    getStoredOverridesMock.mockResolvedValue(new Map([['orders.shipped', { channels: ['in_app', 'email', 'push'], nonOptOut: null }]]))
    const { em, fork } = makeEm()
    const service = createNotificationPreferenceService({ em } as never)
    const changed = await service.setPreferences(scope, [
      { typeId: 'orders.shipped', channel: 'push', enabled: false },
    ])
    expect(changed).toBe(1)
    expect(fork.create).toHaveBeenCalledTimes(1)
  })

  it('refuses an opt-out when the stored nonOptOut override forces the type on', async () => {
    getStoredOverridesMock.mockResolvedValue(new Map([['orders.shipped', { channels: null, nonOptOut: true }]]))
    const { em, fork } = makeEm()
    const service = createNotificationPreferenceService({ em } as never)
    const changed = await service.setPreferences(scope, [
      { typeId: 'orders.shipped', channel: 'push', enabled: false },
    ])
    expect(changed).toBe(0)
    expect(fork.create).not.toHaveBeenCalled()
  })

  it('allows an opt-out when the stored override relaxes a code-required type', async () => {
    getTypeMock.mockImplementation((type) =>
      type === 'auth.account.locked' ? ({ type, nonOptOut: true } as never) : undefined,
    )
    getStoredOverridesMock.mockResolvedValue(new Map([['auth.account.locked', { channels: null, nonOptOut: false }]]))
    const { em, fork } = makeEm()
    const service = createNotificationPreferenceService({ em } as never)
    const changed = await service.setPreferences(scope, [
      { typeId: 'auth.account.locked', channel: 'push', enabled: false },
    ])
    expect(changed).toBe(1)
    expect(fork.create).toHaveBeenCalledTimes(1)
  })
})

describe('notificationPreferenceService.listForUsersAndType', () => {
  it('returns an empty array without querying when userIds is empty', async () => {
    const find = jest.fn(async () => [])
    const service = createNotificationPreferenceService({ em: { find } } as never)

    await expect(service.listForUsersAndType(TENANT, [], 'sales.order.created')).resolves.toEqual([])
    expect(find).not.toHaveBeenCalled()
  })

  it('fetches preferences in a single tenant-scoped query with deduplicated userIds', async () => {
    const expected = [
      { tenantId: TENANT, userId: 'u1', notificationTypeId: 'sales.order.created', channel: 'email', enabled: false },
      { tenantId: TENANT, userId: 'u2', notificationTypeId: 'sales.order.created', channel: 'push', enabled: true },
    ]
    const find = jest.fn(async () => expected)
    const service = createNotificationPreferenceService({ em: { find } } as never)

    const result = await service.listForUsersAndType(TENANT, ['u1', 'u2', 'u1'], 'sales.order.created')

    expect(result).toEqual(expected)
    expect(find).toHaveBeenCalledTimes(1)
    expect(find).toHaveBeenCalledWith(NotificationPreference, {
      tenantId: TENANT,
      userId: { $in: ['u1', 'u2'] },
      notificationTypeId: 'sales.order.created',
    })
  })

  it('chunks queries at 1000 unique userIds and merges all rows', async () => {
    const userIds = Array.from({ length: 2250 }, (_, index) => `user-${index}`)
    const find = jest.fn(async (_entity: unknown, where: { userId: { $in: string[] } }) => [
      {
        tenantId: TENANT,
        userId: where.userId.$in[0],
        notificationTypeId: 'sales.order.created',
        channel: 'email',
        enabled: false,
      },
    ])
    const service = createNotificationPreferenceService({ em: { find } } as never)

    const result = await service.listForUsersAndType(TENANT, userIds, 'sales.order.created')

    expect(find).toHaveBeenCalledTimes(3)
    expect((find.mock.calls[0]?.[1] as { userId: { $in: string[] } }).userId.$in).toHaveLength(1000)
    expect((find.mock.calls[1]?.[1] as { userId: { $in: string[] } }).userId.$in).toHaveLength(1000)
    expect((find.mock.calls[2]?.[1] as { userId: { $in: string[] } }).userId.$in).toHaveLength(250)
    expect(result).toHaveLength(3)
    expect(result.map((row) => row.userId)).toEqual(['user-0', 'user-1000', 'user-2000'])
  })
})
