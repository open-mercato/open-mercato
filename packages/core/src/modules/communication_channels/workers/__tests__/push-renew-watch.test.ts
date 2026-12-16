const pushRenewMock = jest.fn()
const emitMock = jest.fn(async () => {})
const findWithDecryptionMock = jest.fn()
const findOneWithDecryptionMock = jest.fn()
const registryGetMock = jest.fn()

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => findOneWithDecryptionMock(...args),
  findWithDecryption: (...args: unknown[]) => findWithDecryptionMock(...args),
}))
jest.mock('../../lib/adapter-registry-singleton', () => ({
  getChannelAdapterRegistry: () => ({ get: (...args: unknown[]) => registryGetMock(...args) }),
}))
jest.mock('../../commands/push-renew', () => ({
  pushRenew: (...args: unknown[]) => pushRenewMock(...args),
}))
jest.mock('../../events', () => ({
  emitCommunicationChannelsEvent: (...args: unknown[]) => emitMock(...args),
}))

import handle from '../push-renew-watch'

describe('push-renew-watch worker (provider-agnostic)', () => {
  beforeEach(() => {
    pushRenewMock.mockReset()
    emitMock.mockReset()
    findWithDecryptionMock.mockReset()
    registryGetMock.mockReset()
  })

  it('renews expiring non-Gmail push channels and retries failed registrations', async () => {
    findWithDecryptionMock.mockResolvedValue([
      {
        id: 'ch-expiring',
        providerKey: 'google_calendar',
        tenantId: 't-1',
        organizationId: 'o-1',
        userId: 'u-1',
        channelState: { pushStatus: 'active', watchExpirationMs: Date.now() + 60_000 },
      },
      {
        id: 'ch-failed',
        providerKey: 'google_calendar',
        tenantId: 't-1',
        organizationId: 'o-1',
        userId: 'u-2',
        channelState: { pushStatus: 'failed' },
      },
      {
        id: 'ch-fresh',
        providerKey: 'google_calendar',
        tenantId: 't-1',
        organizationId: 'o-1',
        userId: 'u-3',
        channelState: { pushStatus: 'active', watchExpirationMs: Date.now() + 7 * 24 * 60 * 60 * 1000 },
      },
    ])
    registryGetMock.mockReturnValue({
      registerPush: jest.fn(),
      unregisterPush: jest.fn(),
      resolvePushNotificationUrl: () => 'https://example.com/api/calendar_sync/webhook/google_calendar',
    })
    pushRenewMock.mockResolvedValue({ channelId: 'ch-expiring', pushStatus: 'active' })

    await handle(
      { id: 'j-1', payload: { scope: { tenantId: 't-1', organizationId: 'o-1' } }, createdAt: new Date().toISOString() } as never,
      { resolve: (name: string) => (name === 'em' ? { fork: () => ({}) } : null) } as never,
    )

    expect(pushRenewMock).toHaveBeenCalledTimes(2)
    expect(pushRenewMock.mock.calls.map((c) => c[0].input.channelId)).toEqual(['ch-expiring', 'ch-failed'])
    expect(emitMock).toHaveBeenCalledTimes(2)
  })

  it('renews legacy calendar watches only in the owner home organization', async () => {
    findWithDecryptionMock.mockResolvedValue([{
      id: 'legacy',
      channelType: 'calendar',
      providerKey: 'google_calendar',
      tenantId: 't-1',
      organizationId: null,
      userId: 'u-1',
      channelState: { pushStatus: 'active', pushExpiresAt: new Date(0).toISOString() },
    }])
    registryGetMock.mockReturnValue({ registerPush: jest.fn(), unregisterPush: jest.fn() })
    pushRenewMock.mockResolvedValue({ channelId: 'legacy', pushStatus: 'active' })
    findOneWithDecryptionMock.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: 'u-1' })
    for (const organizationId of ['o-2', 'o-1']) {
      await handle(
        { payload: { scope: { tenantId: 't-1', organizationId } } } as never,
        { resolve: () => ({ fork: () => ({}) }) } as never,
      )
    }
    expect(findWithDecryptionMock.mock.calls[1][2].$or).toContainEqual({ organizationId: null, channelType: 'calendar' })
    expect(findOneWithDecryptionMock.mock.calls[1][2]).toMatchObject({ tenantId: 't-1', organizationId: 'o-1', id: 'u-1' })
    expect(pushRenewMock).toHaveBeenCalledTimes(1)
    expect(pushRenewMock.mock.calls[0][0].scope.organizationId).toBe('o-1')
  })

  it('skips channels when resolvePushNotificationUrl returns null (polling-only)', async () => {
    findWithDecryptionMock.mockResolvedValue([
      {
        id: 'ch-poll',
        providerKey: 'google_calendar',
        tenantId: 't-1',
        organizationId: 'o-1',
        userId: 'u-1',
        channelState: { pushStatus: 'failed' },
      },
    ])
    registryGetMock.mockReturnValue({
      registerPush: jest.fn(),
      unregisterPush: jest.fn(),
      resolvePushNotificationUrl: () => null,
    })

    await handle(
      { id: 'j-2', payload: { scope: { tenantId: 't-1', organizationId: 'o-1' } }, createdAt: new Date().toISOString() } as never,
      { resolve: (name: string) => (name === 'em' ? { fork: () => ({}) } : null) } as never,
    )

    expect(pushRenewMock).not.toHaveBeenCalled()
  })
})
