import { User } from '@open-mercato/core/modules/auth/data/entities'
import { CommunicationChannel } from '../../data/entities'
import handler, { metadata } from '../user-deactivated-pause'

const emitMock = jest.fn(async () => undefined)
jest.mock('../../events', () => ({
  emitCommunicationChannelsEvent: (...args: unknown[]) => emitMock(...args),
}))

const pushUnregisterMock = jest.fn(async () => ({ channelId: 'ch-1', status: 'unregistered' }))
jest.mock('../../commands/push-unregister', () => ({
  pushUnregister: (...args: unknown[]) => pushUnregisterMock(...args),
}))

function makeChannel(overrides: Record<string, unknown> = {}) {
  return {
    id: 'ch-1',
    userId: 'user-1',
    tenantId: 'tenant-1',
    organizationId: 'org-1',
    providerKey: 'imap',
    channelType: 'email',
    status: 'connected',
    isActive: true,
    isPrimary: true,
    credentialsRef: 'cred-1',
    lastError: null,
    lifecycleGeneration: '1',
    channelState: null,
    ...overrides,
  }
}

function makeCtx(
  em: Record<string, unknown>,
  scope: { tenantId?: string | null; organizationId?: string | null; databaseTenantInferred?: boolean } = {},
) {
  return {
    ...scope,
    resolve: <T>(name: string): T => {
      if (name === 'em') return { fork: () => em } as unknown as T
      return null as unknown as T
    },
  }
}

describe('user-deactivated-pause subscriber metadata', () => {
  it('subscribes to auth.user.updated persistently with a stable id', () => {
    expect(metadata.event).toBe('auth.user.updated')
    expect(metadata.persistent).toBe(true)
    expect(metadata.id).toBe('communication_channels:user-deactivated-pause')
  })
})

describe('user-deactivated-pause subscriber behaviour', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('no-ops (fail-closed) when id or tenantId is missing', async () => {
    const findOne = jest.fn()
    const find = jest.fn()
    const flush = jest.fn()
    await handler({}, makeCtx({ findOne, find, flush }))
    await handler({ id: 'user-1' }, makeCtx({ findOne, find, flush }))
    expect(findOne).not.toHaveBeenCalled()
    expect(find).not.toHaveBeenCalled()
    expect(flush).not.toHaveBeenCalled()
  })

  it('no-ops when the updated user is still active (isConfirmed=true)', async () => {
    const findOne = jest.fn(async () => ({ id: 'user-1', isConfirmed: true, organizationId: 'org-1' }))
    const find = jest.fn()
    const flush = jest.fn()
    await handler({ id: 'user-1', tenantId: 'tenant-1', organizationId: 'org-1' }, makeCtx({ findOne, find, flush }))
    expect(findOne).toHaveBeenCalledWith(
      User,
      { id: 'user-1', tenantId: 'tenant-1', deletedAt: null },
      { fields: ['id', 'isConfirmed', 'organizationId'] },
    )
    expect(find).not.toHaveBeenCalled()
    expect(flush).not.toHaveBeenCalled()
    expect(emitMock).not.toHaveBeenCalled()
  })

  it('pauses active personal channels for a deactivated user while preserving credentials and ignoring shared channels', async () => {
    const personalActive = makeChannel({ id: 'ch-personal', userId: 'user-1', isActive: true, credentialsRef: 'cred-1' })
    const personalAlreadyPaused = makeChannel({ id: 'ch-paused', userId: 'user-1', isActive: false })
    const findOne = jest.fn(async () => ({ id: 'user-1', isConfirmed: false, organizationId: 'org-1' }))
    const find = jest.fn(async (_entity, where) => {
      // Must query strictly by userId (never touches shared channels where userId is null)
      expect(where).toEqual({ userId: 'user-1', tenantId: 'tenant-1', deletedAt: null })
      return [personalActive, personalAlreadyPaused]
    })
    const flush = jest.fn(async () => undefined)

    await handler(
      { id: 'user-1', tenantId: 'tenant-1', organizationId: 'org-1' },
      makeCtx({ findOne, find, flush }, { tenantId: 'tenant-1', organizationId: 'org-1' }),
    )

    expect(find).toHaveBeenCalledWith(
      CommunicationChannel,
      { userId: 'user-1', tenantId: 'tenant-1', deletedAt: null },
      undefined,
    )
    expect(personalActive.isActive).toBe(false)
    expect(personalActive.lastError).toBe('user-deactivated')
    expect(personalActive.credentialsRef).toBe('cred-1')
    expect(personalActive.lifecycleGeneration).not.toBe('1')
    expect(flush).toHaveBeenCalledTimes(1)
    expect(emitMock).toHaveBeenCalledTimes(1)
    expect(emitMock).toHaveBeenCalledWith(
      'communication_channels.channel.disconnected',
      expect.objectContaining({
        channelId: 'ch-personal',
        userId: 'user-1',
        tenantId: 'tenant-1',
      }),
      { persistent: true, tenantId: 'tenant-1', organizationId: 'org-1' },
    )
  })

  it('does not promote untrusted payload scope into emit options or pushUnregister eventScope when ctx scope is missing, mismatched, or database-inferred', async () => {
    for (const ctxScope of [
      {},
      { tenantId: 'other-tenant', organizationId: 'org-1' },
      { tenantId: 'tenant-1', organizationId: 'org-1', databaseTenantInferred: true },
    ]) {
      jest.clearAllMocks()
      const personalActive = makeChannel({
        id: 'ch-untrusted',
        userId: 'user-1',
        isActive: true,
        organizationId: 'org-1',
        channelState: { pushStatus: 'active', watchExpirationMs: Date.now() + 60_000 },
      })
      const findOne = jest.fn(async (entity) => {
        if (entity === User) return { id: 'user-1', isConfirmed: false, organizationId: 'org-1' }
        if (entity === CommunicationChannel) return personalActive
        return null
      })
      const find = jest.fn(async () => [personalActive])
      const flush = jest.fn(async () => undefined)
      const transactional = jest.fn(async (fn: (tx: unknown) => Promise<unknown>) =>
        fn({ findOne, flush }),
      )
      const em = {
        findOne,
        find,
        flush,
        transactional,
        fork: () => ({ findOne, find, flush, transactional }),
      }

      await handler(
        { id: 'user-1', tenantId: 'tenant-1', organizationId: 'org-1' },
        makeCtx(em, ctxScope),
      )

      expect(pushUnregisterMock).toHaveBeenCalledWith(
        expect.objectContaining({
          input: { channelId: 'ch-untrusted' },
          eventScope: { tenantId: null, organizationId: null },
        }),
      )
      expect(emitMock).toHaveBeenCalledWith(
        'communication_channels.channel.disconnected',
        expect.objectContaining({ channelId: 'ch-untrusted', tenantId: 'tenant-1' }),
        { persistent: true, tenantId: null, organizationId: null },
      )
    }
  })

  it('unregisters active push delivery before pausing a deactivated user channel', async () => {
    const gmailChannel = makeChannel({
      id: 'ch-gmail',
      providerKey: 'gmail',
      channelState: { pushStatus: 'active', watchExpirationMs: Date.now() + 60_000 },
    })
    const findOne = jest.fn(async (entity) => {
      if (entity === User) return { id: 'user-1', isConfirmed: false, organizationId: 'org-1' }
      if (entity === CommunicationChannel) return gmailChannel
      return null
    })
    const find = jest.fn(async () => [gmailChannel])
    const flush = jest.fn(async () => undefined)
    const transactional = jest.fn(async (fn: (tx: unknown) => Promise<unknown>) =>
      fn({ findOne, flush }),
    )
    const em = {
      findOne,
      find,
      flush,
      transactional,
      fork: () => ({ findOne, find, flush, transactional }),
    }

    await handler(
      { id: 'user-1', tenantId: 'tenant-1', organizationId: 'org-1' },
      makeCtx(em, { tenantId: 'tenant-1', organizationId: 'org-1' }),
    )

    expect(pushUnregisterMock).toHaveBeenCalledWith(
      expect.objectContaining({
        scope: { tenantId: 'tenant-1', organizationId: 'org-1', userId: 'user-1' },
        input: { channelId: 'ch-gmail' },
        eventScope: { tenantId: 'tenant-1', organizationId: 'org-1' },
      }),
    )
    expect(gmailChannel.isActive).toBe(false)
    expect(gmailChannel.lastError).toBe('user-deactivated')
    expect(emitMock).toHaveBeenCalledTimes(1)
  })
})
