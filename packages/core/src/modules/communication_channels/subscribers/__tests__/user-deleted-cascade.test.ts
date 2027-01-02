import handler, { metadata } from '../user-deleted-cascade'

const emitMock = jest.fn(async () => undefined)
jest.mock('../../events', () => ({
  emitCommunicationChannelsEvent: (...args: unknown[]) => emitMock(...args),
}))

function makeChannel(overrides: Record<string, unknown> = {}) {
  return {
    id: 'ch-1',
    userId: 'user-1',
    status: 'connected',
    isActive: true,
    isPrimary: true,
    credentialsRef: 'cred-1',
    lastError: null,
    lastPolledAt: null,
    ...overrides,
  }
}

function makeCtx(
  em: { find: jest.Mock; flush: jest.Mock },
  deleteForUser?: jest.Mock,
  scope: { tenantId?: string | null; organizationId?: string | null; databaseTenantInferred?: boolean } = {},
) {
  return {
    ...scope,
    resolve: <T>(name: string): T => {
      if (name === 'em') return { fork: () => em } as unknown as T
      if (name === 'integrationCredentialsService' && deleteForUser) {
        return { deleteForUser } as unknown as T
      }
      return null as unknown as T
    },
  }
}

describe('user-deleted-cascade subscriber metadata', () => {
  it('subscribes to auth.user.deleted with a stable id', () => {
    expect(metadata.event).toBe('auth.user.deleted')
    expect(metadata.persistent).toBe(true)
    expect(metadata.id).toBe('communication_channels:user-deleted-cascade')
  })
})

describe('user-deleted-cascade subscriber behaviour', () => {
  it('no-ops when payload is missing both id and userId', async () => {
    const find = jest.fn()
    const flush = jest.fn()
    await handler({}, makeCtx({ find, flush }))
    expect(find).not.toHaveBeenCalled()
    expect(flush).not.toHaveBeenCalled()
  })

  it('no-ops (fail-closed) when payload is missing tenantId', async () => {
    const find = jest.fn()
    const flush = jest.fn()
    await handler({ id: 'user-1' }, makeCtx({ find, flush }))
    expect(find).not.toHaveBeenCalled()
    expect(flush).not.toHaveBeenCalled()
  })

  it('no-ops when the user has no channels', async () => {
    const find = jest.fn().mockResolvedValueOnce([])
    const flush = jest.fn()
    await handler({ id: 'user-1', tenantId: 'tenant-1' }, makeCtx({ find, flush }))
    expect(find).toHaveBeenCalledTimes(1)
    expect(flush).not.toHaveBeenCalled()
  })

  it('disconnects every channel owned by the user for canonical { id, tenantId } payload and deletes credentials', async () => {
    const channelA = makeChannel({ id: 'ch-a', userId: 'user-1' })
    const channelB = makeChannel({ id: 'ch-b', userId: 'user-1', isPrimary: false })
    const find = jest.fn().mockResolvedValueOnce([channelA, channelB])
    const flush = jest.fn()
    const deleteForUser = jest.fn().mockResolvedValueOnce(1)
    await handler({ id: 'user-1', tenantId: 'tenant-1' }, makeCtx({ find, flush }, deleteForUser))
    expect(flush).toHaveBeenCalledTimes(1)
    expect(deleteForUser).toHaveBeenCalledWith({ tenantId: 'tenant-1', userId: 'user-1' })
    for (const ch of [channelA, channelB]) {
      expect(ch.status).toBe('disconnected')
      expect(ch.isActive).toBe(false)
      expect(ch.isPrimary).toBe(false)
      expect(ch.credentialsRef).toBeNull()
      expect(ch.lastError).toBe('user-deleted')
      expect(ch.lastPolledAt).toBeInstanceOf(Date)
    }
  })

  it('supports legacy { userId, tenantId } payload as fallback', async () => {
    const channelA = makeChannel({ id: 'ch-a', userId: 'user-1' })
    const find = jest.fn().mockResolvedValueOnce([channelA])
    const flush = jest.fn()
    await handler({ userId: 'user-1', tenantId: 'tenant-1' }, makeCtx({ find, flush }))
    expect(flush).toHaveBeenCalledTimes(1)
    expect(channelA.status).toBe('disconnected')
  })

  it('is idempotent — already-disconnected channels are not re-flushed', async () => {
    const already = makeChannel({
      id: 'ch-c',
      userId: 'user-1',
      status: 'disconnected',
      isActive: false,
      isPrimary: false,
      credentialsRef: null,
    })
    const find = jest.fn().mockResolvedValueOnce([already])
    const flush = jest.fn()
    await handler({ id: 'user-1', tenantId: 'tenant-1' }, makeCtx({ find, flush }))
    expect(flush).not.toHaveBeenCalled()
  })

  it('forwards trusted ctx tenantId with persisted channel organizationId and fails closed on untrusted ctx', async () => {
    emitMock.mockClear()
    const channelA = makeChannel({ id: 'ch-scoped', userId: 'user-1', organizationId: 'org-1' })
    const find = jest.fn().mockResolvedValueOnce([channelA])
    const flush = jest.fn()

    await handler(
      { id: 'user-1', tenantId: 'tenant-1' },
      makeCtx({ find, flush }, undefined, { tenantId: 'tenant-1', organizationId: 'org-1' }),
    )
    expect(emitMock).toHaveBeenCalledWith(
      'communication_channels.channel.disconnected',
      expect.objectContaining({ channelId: 'ch-scoped', tenantId: 'tenant-1', organizationId: 'org-1' }),
      { persistent: true, tenantId: 'tenant-1', organizationId: 'org-1' },
    )

    for (const untrusted of [
      {},
      { tenantId: 'other-tenant', organizationId: 'org-1' },
      { tenantId: 'tenant-1', organizationId: 'org-1', databaseTenantInferred: true },
    ]) {
      emitMock.mockClear()
      const channelB = makeChannel({ id: 'ch-untrusted', userId: 'user-1', organizationId: 'org-1' })
      await handler(
        { id: 'user-1', tenantId: 'tenant-1' },
        makeCtx({ find: jest.fn().mockResolvedValueOnce([channelB]), flush: jest.fn() }, undefined, untrusted),
      )
      expect(emitMock).toHaveBeenCalledWith(
        'communication_channels.channel.disconnected',
        expect.objectContaining({ channelId: 'ch-untrusted', tenantId: 'tenant-1' }),
        { persistent: true, tenantId: null, organizationId: null },
      )
    }
  })
})
