jest.mock('@open-mercato/shared/lib/db/advisoryLock', () => ({
  withAdvisoryXactLock: jest.fn((em: unknown, _key: string, fn: (txEm: unknown) => Promise<unknown>) => fn(em)),
}))

import deleteChannelCommand, {
  COMMUNICATION_CHANNELS_DELETE_CHANNEL_COMMAND_ID,
  extractUndoPayload,
} from '../delete-channel'
import { withAdvisoryXactLock } from '@open-mercato/shared/lib/db/advisoryLock'

// Push teardown is a best-effort side effect gated on organizationId; stub it so
// these tests stay focused on the soft-delete + undo behavior.
jest.mock('../push-unregister', () => ({
  pushUnregister: jest.fn(async () => undefined),
}))
jest.mock('../../lib/credential-cleanup', () => ({
  ...jest.requireActual('../../lib/credential-cleanup'),
  scheduleDisconnectedChannelCredentialCleanup: jest.fn(async () => true),
}))

import { pushUnregister } from '../push-unregister'
import { scheduleDisconnectedChannelCredentialCleanup } from '../../lib/credential-cleanup'
const pushUnregisterMock = pushUnregister as unknown as jest.Mock
const scheduleCleanupMock = scheduleDisconnectedChannelCredentialCleanup as unknown as jest.Mock

// UUID v4 format (version nibble = 4, variant nibble = 8|9|a|b) — zod v4 enforces it.
const validInput = {
  channelId: '11111111-1111-4111-8111-111111111111',
  userId: '22222222-2222-4222-8222-222222222222',
  scope: { tenantId: '33333333-3333-4333-8333-333333333333', organizationId: null as string | null },
}
const ORG = '44444444-4444-4444-8444-444444444444'

describe('deleteChannelCommand metadata', () => {
  it('exports the canonical command id', () => {
    expect(COMMUNICATION_CHANNELS_DELETE_CHANNEL_COMMAND_ID).toBe('communication_channels.channel.delete')
    expect(deleteChannelCommand.id).toBe(COMMUNICATION_CHANNELS_DELETE_CHANNEL_COMMAND_ID)
  })
})

describe('deleteChannelCommand input validation', () => {
  const emptyCtx = () =>
    ({
      container: { resolve: () => null } as any,
      auth: null,
      organizationScope: null,
      selectedOrganizationId: null,
      organizationIds: null,
    }) as never

  it('rejects a malformed channelId', async () => {
    await expect(
      deleteChannelCommand.execute(
        { channelId: 'not-a-uuid', userId: validInput.userId, scope: validInput.scope } as never,
        emptyCtx(),
      ),
    ).rejects.toThrow()
  })
})

describe('deleteChannelCommand behaviour', () => {
  function makeCtxWithChannel(channel: Record<string, unknown> | null, siblings: Array<Record<string, unknown>> = []) {
    const em = {
      findOne: jest.fn(async () => channel),
      find: jest.fn(async () => siblings),
      flush: jest.fn(async () => undefined),
    }
    return {
      em,
      ctx: {
        container: {
          resolve: ((name: string) => (name === 'em' ? { fork: () => em } : null)) as <T>(name: string) => T,
        },
        auth: null,
        organizationScope: null,
        selectedOrganizationId: null,
        organizationIds: null,
      } as never,
    }
  }

  beforeEach(() => {
    pushUnregisterMock.mockClear()
    scheduleCleanupMock.mockClear()
  })

  it('returns noop when the channel is missing', async () => {
    const { ctx } = makeCtxWithChannel(null)
    expect(await deleteChannelCommand.execute(validInput, ctx)).toMatchObject({ status: 'noop' })
  })

  it('returns not_owner when channel.userId differs from the caller', async () => {
    const { ctx } = makeCtxWithChannel({ id: validInput.channelId, userId: 'someone-else' })
    expect(await deleteChannelCommand.execute(validInput, ctx)).toMatchObject({ status: 'not_owner' })
  })

  it('rejects stale deletes before unregistering the push watch', async () => {
    const { ctx, em } = makeCtxWithChannel({
      id: validInput.channelId, userId: validInput.userId, updatedAt: new Date('2026-12-16T12:00:00Z'),
    })
    await expect(deleteChannelCommand.execute({
      ...validInput, expectedUpdatedAt: '2026-12-15T12:00:00Z',
    }, ctx)).rejects.toMatchObject({ status: 409 })
    expect(pushUnregisterMock).not.toHaveBeenCalled()
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('soft-deletes the channel, clears isPrimary and credentialsRef, schedules credential cleanup, and returns an undo snapshot', async () => {
    const credId = '77777777-7777-4777-8777-777777777777'
    const channel = {
      id: validInput.channelId,
      userId: validInput.userId,
      tenantId: validInput.scope.tenantId,
      organizationId: null,
      providerKey: 'gmail',
      channelType: 'email',
      credentialsRef: credId as string | null,
      isPrimary: true,
      deletedAt: null as Date | null,
      lifecycleGeneration: '1',
    }
    const { ctx, em } = makeCtxWithChannel(channel)
    const result = await deleteChannelCommand.execute(validInput, ctx)
    expect(result).toMatchObject({
      status: 'deleted',
      channelId: channel.id,
      undo: {
        channelId: channel.id,
        tenantId: validInput.scope.tenantId,
        previousCredentialsRef: credId,
        unidentifiedSiblingIds: [],
      },
    })
    expect(em.flush).toHaveBeenCalledTimes(1)
    expect(channel.deletedAt).toBeInstanceOf(Date)
    expect(channel.isPrimary).toBe(false)
    expect(channel.credentialsRef).toBeNull()
    expect(scheduleCleanupMock).toHaveBeenCalledWith({
      channelId: channel.id,
      credentialsRef: credId,
      providerKey: 'gmail',
      tenantId: validInput.scope.tenantId,
      organizationId: null,
      userId: validInput.userId,
      lifecycleGeneration: '2',
    })
  })

  it.each([true, false])('undo() restores credentialsRef only when verified (%s)', async (verified) => {
    const credId = '77777777-7777-4777-8777-777777777777'
    const channel = {
      id: validInput.channelId,
      tenantId: validInput.scope.tenantId,
      organizationId: ORG,
      userId: validInput.userId,
      providerKey: 'gmail',
      channelType: 'email',
      status: 'connected',
      isActive: true,
      isPrimary: false,
      credentialsRef: null as string | null,
      lastError: null as string | null,
      deletedAt: new Date() as Date | null,
    }
    const em = { findOne: jest.fn(async () => channel), find: jest.fn(async () => []), flush: jest.fn(async () => undefined) }
    const hasInstance = jest.fn().mockResolvedValue(verified)
    const ctx = {
      container: {
        resolve: ((name: string) => (name === 'em' ? { fork: () => em } : { hasInstance })) as <T>(name: string) => T,
      },
    } as never
    await deleteChannelCommand.undo!({
      input: { channelId: validInput.channelId } as never,
      ctx,
      logEntry: {
        commandPayload: {
          undo: {
            channelId: validInput.channelId,
            tenantId: validInput.scope.tenantId,
            previousCredentialsRef: credId,
          },
        },
      } as never,
    })
    expect(em.flush).toHaveBeenCalledTimes(1)
    expect(channel.deletedAt).toBeNull()
    expect(hasInstance).toHaveBeenCalledWith(credId, 'channel_gmail', channel.id, {
      tenantId: channel.tenantId,
      organizationId: ORG,
      userId: channel.userId,
    })
    expect(channel.credentialsRef).toBe(verified ? credId : null)
    expect(channel.status).toBe(verified ? 'connected' : 'requires_reauth')
    expect(channel.isActive).toBe(verified)
  })

  it('undo() moves a legacy connected channel with missing credentials to requires_reauth', async () => {
    const channel = {
      id: validInput.channelId,
      tenantId: validInput.scope.tenantId,
      organizationId: ORG,
      userId: validInput.userId,
      providerKey: 'gmail',
      channelType: 'email',
      status: 'connected',
      isActive: true,
      isPrimary: true,
      credentialsRef: null as string | null,
      lastError: null as string | null,
      deletedAt: new Date() as Date | null,
    }
    const em = { findOne: jest.fn(async () => channel), find: jest.fn(async () => []), flush: jest.fn(async () => undefined) }
    const ctx = {
      container: { resolve: ((name: string) => (name === 'em' ? { fork: () => em } : null)) as <T>(name: string) => T },
    } as never
    await deleteChannelCommand.undo!({
      input: { channelId: validInput.channelId } as never,
      ctx,
      logEntry: {
        commandPayload: {
          undo: { channelId: validInput.channelId, tenantId: validInput.scope.tenantId },
        },
      } as never,
    })
    expect(channel.deletedAt).toBeNull()
    expect(channel.status).toBe('requires_reauth')
    expect(channel.isActive).toBe(false)
    expect(channel.isPrimary).toBe(false)
    expect(channel.credentialsRef).toBeNull()
  })

  it('undo() preserves disconnected status without promoting a deleted disconnected channel', async () => {
    const channel = {
      id: validInput.channelId,
      tenantId: validInput.scope.tenantId,
      organizationId: ORG,
      userId: validInput.userId,
      providerKey: 'gmail',
      channelType: 'email',
      status: 'disconnected',
      isActive: false,
      isPrimary: false,
      credentialsRef: null as string | null,
      lastError: 'user-disconnected',
      deletedAt: new Date() as Date | null,
    }
    const em = { findOne: jest.fn(async () => channel), find: jest.fn(async () => []), flush: jest.fn(async () => undefined) }
    const ctx = {
      container: { resolve: ((name: string) => (name === 'em' ? { fork: () => em } : null)) as <T>(name: string) => T },
    } as never
    await deleteChannelCommand.undo!({
      input: { channelId: validInput.channelId } as never,
      ctx,
      logEntry: {
        commandPayload: {
          undo: { channelId: validInput.channelId, tenantId: validInput.scope.tenantId, previousCredentialsRef: null },
        },
      } as never,
    })
    expect(channel.deletedAt).toBeNull()
    expect(channel.status).toBe('disconnected')
    expect(channel.isActive).toBe(false)
  })

  it('records the live identifier-less rows of the provider in the undo snapshot', async () => {
    const sibling = '55555555-5555-4555-8555-555555555555'
    const channel = {
      id: validInput.channelId,
      userId: validInput.userId,
      tenantId: validInput.scope.tenantId,
      providerKey: 'discord',
      channelType: 'chat',
      externalIdentifier: null,
      isPrimary: false,
      deletedAt: null as Date | null,
    }
    const { ctx, em } = makeCtxWithChannel(channel, [{ id: sibling }])
    const result = await deleteChannelCommand.execute(validInput, ctx)
    expect(result).toMatchObject({ status: 'deleted', undo: { unidentifiedSiblingIds: [sibling] } })
    expect(em.find).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        tenantId: validInput.scope.tenantId,
        userId: validInput.userId,
        providerKey: 'discord',
        externalIdentifier: null,
        deletedAt: null,
        id: { $ne: validInput.channelId },
      }),
      undefined,
    )
  })

  it('records no siblings for a channel that carries an identifier', async () => {
    const channel = {
      id: validInput.channelId,
      userId: validInput.userId,
      tenantId: validInput.scope.tenantId,
      providerKey: 'gmail',
      externalIdentifier: 'owner@example.com',
      isPrimary: false,
      deletedAt: null as Date | null,
    }
    const { ctx, em } = makeCtxWithChannel(channel, [{ id: 'unused' }])
    const result = await deleteChannelCommand.execute(validInput, ctx)
    expect(result).toMatchObject({ status: 'deleted', undo: { unidentifiedSiblingIds: [] } })
    expect(em.find).not.toHaveBeenCalled()
  })

  it('skips push teardown when organizationId is null', async () => {
    const channel = { id: validInput.channelId, userId: validInput.userId, tenantId: validInput.scope.tenantId, isPrimary: false, deletedAt: null }
    const { ctx } = makeCtxWithChannel(channel)
    await deleteChannelCommand.execute(validInput, ctx)
    expect(pushUnregisterMock).not.toHaveBeenCalled()
  })

  it('tears down push delivery (best-effort) when organizationId is present', async () => {
    const channel = { id: validInput.channelId, userId: validInput.userId, tenantId: validInput.scope.tenantId, isPrimary: false, deletedAt: null }
    const { ctx } = makeCtxWithChannel(channel)
    await deleteChannelCommand.execute(
      { ...validInput, scope: { tenantId: validInput.scope.tenantId, organizationId: ORG } },
      ctx,
    )
    expect(pushUnregisterMock).toHaveBeenCalledTimes(1)
  })

  it('batches channel inbox state cleanup on personal channel delete', async () => {
    const channel = {
      id: validInput.channelId,
      userId: validInput.userId,
      tenantId: validInput.scope.tenantId,
      organizationId: ORG,
      providerKey: 'gmail',
      externalIdentifier: 'owner@example.com',
      isPrimary: false,
      deletedAt: null as Date | null,
    }
    const clearForThreads = jest.fn(async () => undefined)
    const em = {
      findOne: jest.fn(async () => channel),
      find: jest.fn(async () => [
        { messageThreadId: 'thread-1', organizationId: ORG },
        { messageThreadId: 'thread-2', organizationId: ORG },
      ]),
      flush: jest.fn(async () => undefined),
    }
    const ctx = {
      container: {
        resolve: ((name: string) => {
          if (name === 'em') return { fork: () => em }
          if (name === 'messagesClearChannelInboxStates') return { clearForThread: jest.fn(), clearForThreads }
          return null
        }) as <T>(name: string) => T,
      },
      auth: null,
      organizationScope: null,
      selectedOrganizationId: null,
      organizationIds: null,
    } as never

    const result = await deleteChannelCommand.execute(
      { ...validInput, scope: { tenantId: validInput.scope.tenantId, organizationId: ORG } },
      ctx,
    )
    expect(result).toMatchObject({ status: 'deleted', channelId: channel.id })
    expect(clearForThreads).toHaveBeenCalledTimes(1)
    expect(clearForThreads).toHaveBeenCalledWith(
      em,
      { tenantId: validInput.scope.tenantId, organizationId: ORG },
      ['thread-1', 'thread-2'],
    )
  })

  it('undo() clears deletedAt to restore the row', async () => {
    const channel = { id: validInput.channelId, deletedAt: new Date() as Date | null, isPrimary: false }
    const em = { findOne: jest.fn(async () => channel), find: jest.fn(async () => []), flush: jest.fn(async () => undefined) }
    const ctx = {
      container: { resolve: ((name: string) => (name === 'em' ? { fork: () => em } : null)) as <T>(name: string) => T },
    } as never
    await deleteChannelCommand.undo!({
      input: { channelId: validInput.channelId } as never,
      ctx,
      logEntry: {
        commandPayload: { undo: { channelId: validInput.channelId, tenantId: validInput.scope.tenantId } },
      } as never,
    })
    expect(em.flush).toHaveBeenCalledTimes(1)
    expect(channel.deletedAt).toBeNull()
  })

  it('undo() no-ops when the snapshot lacks a tenantId (cross-tenant guard)', async () => {
    const em = { findOne: jest.fn(async () => ({})), flush: jest.fn(async () => undefined) }
    const ctx = {
      container: { resolve: ((name: string) => (name === 'em' ? { fork: () => em } : null)) as <T>(name: string) => T },
    } as never
    await deleteChannelCommand.undo!({
      input: {} as never,
      ctx,
      logEntry: { commandPayload: { undo: { channelId: validInput.channelId } } } as never,
    })
    expect(em.flush).not.toHaveBeenCalled()
  })

  // Regression guard: without buildLog the command bus mints an undo token but
  // never persists the snapshot, so undo() silently no-ops in production while
  // the isolated undo() tests above still pass. buildLog must surface the snapshot
  // under `payload.undo` (the shape extractUndoPayload reads back).
  it('buildLog persists the undo snapshot under payload.undo for a deleted result', async () => {
    const undoSnapshot = { channelId: validInput.channelId, tenantId: validInput.scope.tenantId }
    const meta = await deleteChannelCommand.buildLog!({
      input: validInput as never,
      result: { status: 'deleted', channelId: validInput.channelId, undo: undoSnapshot } as never,
      ctx: {} as never,
      snapshots: {},
    })
    expect(meta).toMatchObject({
      resourceKind: 'communication_channels.channel',
      resourceId: validInput.channelId,
      tenantId: validInput.scope.tenantId,
      payload: { undo: undoSnapshot },
    })
  })

  it('buildLog returns null when there is nothing to undo (noop/not_owner)', async () => {
    expect(
      await deleteChannelCommand.buildLog!({
        input: validInput as never,
        result: { status: 'noop', reason: 'channel not found' } as never,
        ctx: {} as never,
        snapshots: {},
      }),
    ).toBeNull()
  })
})

describe('deleteChannelCommand undo against a newer connection', () => {
  const OTHER_ID = '55555555-5555-4555-8555-555555555555'

  function deletedChannel(overrides: Record<string, unknown> = {}) {
    return {
      id: validInput.channelId,
      tenantId: validInput.scope.tenantId,
      userId: validInput.userId,
      providerKey: 'discord',
      channelType: 'chat',
      externalIdentifier: null as string | null,
      isPrimary: false,
      createdAt: new Date('2026-01-01T00:00:00Z'),
      deletedAt: new Date('2026-02-01T00:00:00Z') as Date | null,
      ...overrides,
    }
  }

  function activeChannel(overrides: Record<string, unknown> = {}) {
    return { ...deletedChannel(), id: OTHER_ID, createdAt: new Date('2026-02-02T00:00:00Z'), deletedAt: null, ...overrides }
  }

  async function runUndo(
    channel: Record<string, unknown>,
    active: Array<Record<string, unknown>>,
    record: { unidentifiedSiblingIds?: string[] } = {},
  ) {
    const em = {
      findOne: jest.fn(async () => channel),
      find: jest.fn(async () => active),
      flush: jest.fn(async () => undefined),
    }
    const ctx = {
      container: { resolve: ((name: string) => (name === 'em' ? { fork: () => em } : null)) as <T>(name: string) => T },
    } as never
    const outcome = await deleteChannelCommand
      .undo!({
        input: { channelId: validInput.channelId } as never,
        ctx,
        logEntry: {
          commandPayload: { undo: { channelId: validInput.channelId, tenantId: validInput.scope.tenantId, ...record } },
        } as never,
      })
      .then(
        () => null,
        (err: unknown) => err,
      )
    return { em, outcome }
  }

  it('refuses to restore an identifier-less channel once the same provider was reconnected', async () => {
    const channel = deletedChannel()
    const { em, outcome } = await runUndo(channel, [activeChannel()])
    expect(outcome).toMatchObject({ status: 409 })
    expect((outcome as { body?: { error?: unknown } }).body?.error).toEqual(expect.any(String))
    expect(channel.deletedAt).toBeInstanceOf(Date)
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('refuses to restore a mailbox that is connected again for the same provider', async () => {
    const channel = deletedChannel({ providerKey: 'gmail', externalIdentifier: 'owner@example.com' })
    const { em, outcome } = await runUndo(channel, [
      activeChannel({ providerKey: 'gmail', externalIdentifier: 'owner@example.com' }),
    ])
    expect(outcome).toMatchObject({ status: 409 })
    expect(channel.deletedAt).toBeInstanceOf(Date)
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('refuses to restore a mailbox that is now connected through another provider', async () => {
    const channel = deletedChannel({ providerKey: 'gmail', externalIdentifier: 'owner@example.com' })
    const { outcome } = await runUndo(channel, [
      activeChannel({ providerKey: 'imap', externalIdentifier: 'Owner@Example.com' }),
    ])
    expect(outcome).toMatchObject({ status: 409 })
    expect(channel.deletedAt).toBeInstanceOf(Date)
  })

  it('refuses to restore an identifier-less channel once the provider reported an identifier', async () => {
    const channel = deletedChannel()
    const { outcome } = await runUndo(channel, [activeChannel({ externalIdentifier: 'bot-1234' })])
    expect(outcome).toMatchObject({ status: 409 })
    expect(channel.deletedAt).toBeInstanceOf(Date)
  })

  it('refuses to restore an identified channel next to an identifier-less row of the same provider', async () => {
    const channel = deletedChannel({ externalIdentifier: 'bot-1234' })
    const { outcome } = await runUndo(channel, [activeChannel()])
    expect(outcome).toMatchObject({ status: 409 })
    expect(channel.deletedAt).toBeInstanceOf(Date)
  })

  it('refuses to restore once connect adopted an older identifier-less row of the provider', async () => {
    const channel = deletedChannel()
    const { em, outcome } = await runUndo(
      channel,
      [activeChannel({ createdAt: new Date('2026-01-15T00:00:00Z'), externalIdentifier: 'bot-1234' })],
      { unidentifiedSiblingIds: [OTHER_ID] },
    )
    expect(outcome).toMatchObject({ status: 409 })
    expect(channel.deletedAt).toBeInstanceOf(Date)
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('restores next to an older row that already carried an identifier at delete time', async () => {
    const channel = deletedChannel()
    const { outcome } = await runUndo(
      channel,
      [activeChannel({ createdAt: new Date('2026-01-15T00:00:00Z'), externalIdentifier: 'bot-1234' })],
      { unidentifiedSiblingIds: [] },
    )
    expect(outcome).toBeNull()
    expect(channel.deletedAt).toBeNull()
  })

  it('treats an older identified row as adopted when the undo entry predates the delete-time record', async () => {
    const channel = deletedChannel()
    const { outcome } = await runUndo(channel, [
      activeChannel({ createdAt: new Date('2026-01-15T00:00:00Z'), externalIdentifier: 'bot-1234' }),
    ])
    expect(outcome).toMatchObject({ status: 409 })
    expect(channel.deletedAt).toBeInstanceOf(Date)
  })

  it('checks and restores under the connection lock of the channel owner', async () => {
    const lock = withAdvisoryXactLock as jest.Mock
    lock.mockClear()
    const channel = deletedChannel()
    await runUndo(channel, [])
    expect(lock).toHaveBeenCalledTimes(1)
    expect(lock).toHaveBeenCalledWith(
      expect.anything(),
      `communication_channels:connection:${validInput.scope.tenantId}:${validInput.userId}`,
      expect.any(Function),
    )
    expect(channel.deletedAt).toBeNull()
  })

  it('leaves a channel that is no longer deleted untouched', async () => {
    const channel = deletedChannel({ deletedAt: null })
    const { em, outcome } = await runUndo(channel, [activeChannel()])
    expect(outcome).toBeNull()
    expect(em.find).not.toHaveBeenCalled()
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('restores an identifier-less channel next to the same provider in another organization', async () => {
    const channel = deletedChannel({ organizationId: ORG })
    const { outcome } = await runUndo(channel, [
      activeChannel({ organizationId: '66666666-6666-4666-8666-666666666666' }),
    ])
    expect(outcome).toBeNull()
    expect(channel.deletedAt).toBeNull()
  })

  it('restores an identifier-less channel next to a row of the same provider that predates the delete', async () => {
    const channel = deletedChannel()
    const { outcome } = await runUndo(channel, [
      activeChannel({
        createdAt: new Date('2026-01-15T00:00:00Z'),
        isActive: false,
        status: 'disconnected',
        lastError: 'superseded_by_reconnect',
      }),
    ])
    expect(outcome).toBeNull()
    expect(channel.deletedAt).toBeNull()
  })

  it('refuses to restore once connect healed an older identifier-less row of the provider in place', async () => {
    const channel = deletedChannel()
    const { em, outcome } = await runUndo(
      channel,
      [activeChannel({ createdAt: new Date('2026-01-15T00:00:00Z'), connectedAt: new Date('2026-02-03T00:00:00Z') })],
      { unidentifiedSiblingIds: [OTHER_ID] },
    )
    expect(outcome).toMatchObject({ status: 409 })
    expect(channel.deletedAt).toBeInstanceOf(Date)
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('restores next to an older identifier-less row last connected before the delete', async () => {
    const channel = deletedChannel()
    const { outcome } = await runUndo(
      channel,
      [activeChannel({ createdAt: new Date('2026-01-15T00:00:00Z'), connectedAt: new Date('2026-01-20T00:00:00Z') })],
      { unidentifiedSiblingIds: [OTHER_ID] },
    )
    expect(outcome).toBeNull()
    expect(channel.deletedAt).toBeNull()
  })

  it('restores a chat handle next to one that differs only in case', async () => {
    const channel = deletedChannel({ externalIdentifier: 'Bot-Handle' })
    const { outcome } = await runUndo(channel, [activeChannel({ externalIdentifier: 'bot-handle' })])
    expect(outcome).toBeNull()
    expect(channel.deletedAt).toBeNull()
  })

  it('still restores the channel next to unrelated active channels', async () => {
    const channel = deletedChannel({ providerKey: 'gmail', externalIdentifier: 'owner@example.com' })
    const { em, outcome } = await runUndo(channel, [
      activeChannel({ providerKey: 'gmail', externalIdentifier: 'second@example.com' }),
      activeChannel({ providerKey: 'imap', externalIdentifier: null }),
      activeChannel({ providerKey: 'discord', externalIdentifier: null }),
    ])
    expect(outcome).toBeNull()
    expect(channel.deletedAt).toBeNull()
    expect(em.flush).toHaveBeenCalledTimes(1)
  })

  it('only looks for duplicates among the active channels of the same tenant and owner', async () => {
    const channel = deletedChannel()
    const { em } = await runUndo(channel, [])
    expect(em.find).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        tenantId: validInput.scope.tenantId,
        userId: validInput.userId,
        deletedAt: null,
        id: { $ne: validInput.channelId },
      }),
      undefined,
    )
    expect(channel.deletedAt).toBeNull()
  })
})

describe('extractUndoPayload', () => {
  it('returns null on non-snapshot values', () => {
    expect(extractUndoPayload(null)).toBeNull()
    expect(extractUndoPayload(undefined)).toBeNull()
    expect(extractUndoPayload(42)).toBeNull()
    expect(extractUndoPayload({ unrelated: true })).toBeNull()
  })

  it('parses the nested .undo shape from a command result', () => {
    expect(
      extractUndoPayload({ status: 'deleted', channelId: 'unused', undo: { channelId: 'ch-7', tenantId: 't-1' } }),
    ).toEqual({ channelId: 'ch-7', tenantId: 't-1' })
  })

  it('reads the delete-time sibling record and drops a malformed one', () => {
    expect(extractUndoPayload({ channelId: 'ch-7', tenantId: 't-1', unidentifiedSiblingIds: ['ch-8'] })).toEqual({
      channelId: 'ch-7',
      tenantId: 't-1',
      unidentifiedSiblingIds: ['ch-8'],
    })
    expect(extractUndoPayload({ channelId: 'ch-7', tenantId: 't-1', unidentifiedSiblingIds: [42] })).toEqual({
      channelId: 'ch-7',
      tenantId: 't-1',
    })
  })
})

describe('deleteChannelCommand authorizeReplay', () => {
  const ADMIN_ID = '99999999-9999-4999-8999-999999999999'
  const OTHER_TENANT_ID = '88888888-8888-4888-8888-888888888888'

  function makeReplayCtx(options: {
    sub?: string | null
    tenantId?: string | null
    isApiKey?: boolean
    channel?: Record<string, unknown> | null
  }) {
    const em = {
      findOne: jest.fn(async () => options.channel ?? null),
      find: jest.fn(async () => (options.channel ? [options.channel] : [])),
    }
    return {
      container: {
        resolve: ((name: string) => (name === 'em' ? { fork: () => em } : null)) as <T>(name: string) => T,
      },
      auth: options.sub === null
        ? null
        : {
            sub: options.sub ?? validInput.userId,
            tenantId: options.tenantId === undefined ? validInput.scope.tenantId : options.tenantId,
            orgId: null,
            roles: ['admin'],
            ...(options.isApiKey ? { isApiKey: true } : {}),
          },
      organizationScope: null,
      selectedOrganizationId: null,
      organizationIds: null,
    } as never
  }

  const baseLogEntry = {
    tenantId: validInput.scope.tenantId,
    organizationId: null,
    actorUserId: validInput.userId,
    resourceId: validInput.channelId,
    commandPayload: {
      undo: {
        channelId: validInput.channelId,
        tenantId: validInput.scope.tenantId,
        unidentifiedSiblingIds: [],
      },
    },
  } as never

  it('allows the owner on undo and redo of a soft-deleted personal channel', async () => {
    const channel = {
      id: validInput.channelId,
      tenantId: validInput.scope.tenantId,
      userId: validInput.userId,
      deletedAt: new Date(),
    }
    await expect(
      deleteChannelCommand.authorizeReplay!({
        operation: 'undo',
        input: {} as never,
        ctx: makeReplayCtx({ sub: validInput.userId, channel }),
        logEntry: baseLogEntry,
      }),
    ).resolves.toBeUndefined()

    await expect(
      deleteChannelCommand.authorizeReplay!({
        operation: 'redo',
        input: validInput,
        ctx: makeReplayCtx({ sub: validInput.userId, channel }),
        logEntry: baseLogEntry,
      }),
    ).resolves.toBeUndefined()
  })

  it('rejects an admin or other user with 403 on undo and redo', async () => {
    const channel = {
      id: validInput.channelId,
      tenantId: validInput.scope.tenantId,
      userId: validInput.userId,
      deletedAt: new Date(),
    }
    await expect(
      deleteChannelCommand.authorizeReplay!({
        operation: 'undo',
        input: {} as never,
        ctx: makeReplayCtx({ sub: ADMIN_ID, channel }),
        logEntry: baseLogEntry,
      }),
    ).rejects.toMatchObject({ status: 403 })

    await expect(
      deleteChannelCommand.authorizeReplay!({
        operation: 'undo',
        input: {} as never,
        ctx: makeReplayCtx({ sub: ADMIN_ID, channel }),
        logEntry: { ...(baseLogEntry as Record<string, unknown>), actorUserId: null } as never,
      }),
    ).rejects.toMatchObject({ status: 403 })

    await expect(
      deleteChannelCommand.authorizeReplay!({
        operation: 'redo',
        input: validInput,
        ctx: makeReplayCtx({ sub: ADMIN_ID, channel }),
        logEntry: baseLogEntry,
      }),
    ).rejects.toMatchObject({ status: 403 })
  })

  it('fails closed with 403 for shared channel, API key, missing auth, or cross-tenant replay', async () => {
    await expect(
      deleteChannelCommand.authorizeReplay!({
        operation: 'undo',
        input: {} as never,
        ctx: makeReplayCtx({ sub: validInput.userId, channel: { id: validInput.channelId, tenantId: validInput.scope.tenantId, userId: null } }),
        logEntry: baseLogEntry,
      }),
    ).rejects.toMatchObject({ status: 403 })

    await expect(
      deleteChannelCommand.authorizeReplay!({
        operation: 'undo',
        input: {} as never,
        ctx: makeReplayCtx({ sub: validInput.userId, isApiKey: true, channel: { id: validInput.channelId, tenantId: validInput.scope.tenantId, userId: validInput.userId } }),
        logEntry: baseLogEntry,
      }),
    ).rejects.toMatchObject({ status: 403 })

    await expect(
      deleteChannelCommand.authorizeReplay!({
        operation: 'undo',
        input: {} as never,
        ctx: makeReplayCtx({ sub: null, channel: { id: validInput.channelId, tenantId: validInput.scope.tenantId, userId: validInput.userId } }),
        logEntry: baseLogEntry,
      }),
    ).rejects.toMatchObject({ status: 403 })

    await expect(
      deleteChannelCommand.authorizeReplay!({
        operation: 'undo',
        input: {} as never,
        ctx: makeReplayCtx({ sub: validInput.userId, tenantId: OTHER_TENANT_ID, channel: { id: validInput.channelId, tenantId: validInput.scope.tenantId, userId: validInput.userId } }),
        logEntry: baseLogEntry,
      }),
    ).rejects.toMatchObject({ status: 403 })
  })
})
