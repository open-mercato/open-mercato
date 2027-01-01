jest.mock('@open-mercato/shared/lib/db/advisoryLock', () => ({
  withAdvisoryXactLock: jest.fn((em: unknown, _key: string, fn: (txEm: unknown) => Promise<unknown>) => fn(em)),
}))

jest.mock('../../lib/credential-cleanup', () => ({
  ...jest.requireActual('../../lib/credential-cleanup'),
  scheduleDisconnectedChannelCredentialCleanup: jest.fn(async () => true),
}))

import disconnectChannelCommand, {
  COMMUNICATION_CHANNELS_DISCONNECT_CHANNEL_COMMAND_ID,
  extractUndoPayload,
} from '../disconnect-channel'
import { scheduleDisconnectedChannelCredentialCleanup } from '../../lib/credential-cleanup'
const scheduleCleanupMock = scheduleDisconnectedChannelCredentialCleanup as unknown as jest.Mock

describe('disconnectChannelCommand metadata', () => {
  it('exports the canonical command id', () => {
    expect(COMMUNICATION_CHANNELS_DISCONNECT_CHANNEL_COMMAND_ID).toBe(
      'communication_channels.channel.disconnect',
    )
    expect(disconnectChannelCommand.id).toBe(COMMUNICATION_CHANNELS_DISCONNECT_CHANNEL_COMMAND_ID)
  })
})

describe('disconnectChannelCommand input validation', () => {
  function emptyCtx() {
    return {
      container: { resolve: () => null } as any,
      auth: null,
      organizationScope: null,
      selectedOrganizationId: null,
      organizationIds: null,
    }
  }

  it('rejects malformed channelId', async () => {
    await expect(
      disconnectChannelCommand.execute(
        {
          channelId: 'not-a-uuid',
          userId: '11111111-1111-1111-1111-111111111111',
          scope: { tenantId: '22222222-2222-2222-2222-222222222222', organizationId: null },
        } as never,
        emptyCtx(),
      ),
    ).rejects.toThrow()
  })

  it('rejects malformed userId', async () => {
    await expect(
      disconnectChannelCommand.execute(
        {
          channelId: '11111111-1111-1111-1111-111111111111',
          userId: 'not-a-uuid',
          scope: { tenantId: '22222222-2222-2222-2222-222222222222', organizationId: null },
        } as never,
        emptyCtx(),
      ),
    ).rejects.toThrow()
  })
})

describe('disconnectChannelCommand behaviour', () => {
  function makeCtxWithChannel(channel: Record<string, unknown> | null) {
    const em = {
      findOne: jest.fn(async () => channel),
      flush: jest.fn(async () => undefined),
    }
    return {
      em,
      ctx: {
        container: {
          resolve: ((name: string) => {
            if (name === 'em') return { fork: () => em }
            return null
          }) as <T>(name: string) => T,
        },
        auth: null,
        organizationScope: null,
        selectedOrganizationId: null,
        organizationIds: null,
      } as never,
    }
  }

  // UUID v4 format: version nibble = 4, variant nibble = 8|9|a|b. Zod v4 enforces
  // both — earlier zod versions tolerated any hex.
  const validInput = {
    channelId: '11111111-1111-4111-8111-111111111111',
    userId: '22222222-2222-4222-8222-222222222222',
    scope: { tenantId: '33333333-3333-4333-8333-333333333333', organizationId: null },
  }

  it('returns noop when channel is missing', async () => {
    const { ctx } = makeCtxWithChannel(null)
    const result = await disconnectChannelCommand.execute(validInput, ctx)
    expect(result).toMatchObject({ status: 'noop' })
  })

  it('returns not_owner when channel.userId differs', async () => {
    const { ctx } = makeCtxWithChannel({ id: validInput.channelId, userId: 'someone-else' })
    const result = await disconnectChannelCommand.execute(validInput, ctx)
    expect(result).toMatchObject({ status: 'not_owner' })
  })

  it('returns noop when channel is already disconnected', async () => {
    const { ctx } = makeCtxWithChannel({
      id: validInput.channelId,
      userId: validInput.userId,
      status: 'disconnected',
      isActive: false,
    })
    const result = await disconnectChannelCommand.execute(validInput, ctx)
    expect(result).toMatchObject({ status: 'noop' })
  })

  it('disconnects connected channel, captures undo snapshot, and schedules delayed credential cleanup', async () => {
    scheduleCleanupMock.mockClear()
    const credId = '55555555-5555-4555-8555-555555555555'
    const channel = {
      id: validInput.channelId,
      userId: validInput.userId,
      tenantId: validInput.scope.tenantId,
      organizationId: null,
      providerKey: 'gmail',
      channelType: 'email',
      status: 'connected',
      isActive: true,
      isPrimary: true,
      credentialsRef: credId,
      lastError: null,
      lastPolledAt: null,
      lifecycleGeneration: '1',
    }
    const { ctx, em } = makeCtxWithChannel(channel)
    const result = await disconnectChannelCommand.execute(validInput, ctx)
    expect(result).toMatchObject({
      status: 'disconnected',
      channelId: channel.id,
      undo: {
        channelId: channel.id,
        previousStatus: 'connected',
        previousIsActive: true,
        previousIsPrimary: true,
        previousCredentialsRef: credId,
        previousLastError: null,
      },
    })
    expect(em.flush).toHaveBeenCalledTimes(1)
    expect(channel.status).toBe('disconnected')
    expect(channel.isActive).toBe(false)
    expect(channel.isPrimary).toBe(false)
    expect(channel.credentialsRef).toBeNull()
    expect(channel.lastError).toBe('user-disconnected')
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

  it.each([true, false])('undo() restores credentials only when verified (%s)', async (verified) => {
    const channel = {
      id: validInput.channelId,
      tenantId: validInput.scope.tenantId,
      organizationId: validInput.scope.organizationId,
      userId: validInput.userId,
      providerKey: 'gmail',
      status: 'disconnected',
      isActive: false,
      isPrimary: false,
      credentialsRef: null,
      lastError: 'user-disconnected',
    }
    const em = {
      findOne: jest.fn(async () => channel),
      flush: jest.fn(async () => undefined),
    }
    const hasInstance = jest.fn().mockResolvedValue(verified)
    const ctx = {
      container: {
        resolve: ((name: string) => (name === 'em' ? { fork: () => em } : { hasInstance })) as <T>(name: string) => T,
      },
    } as never
    // The canonical CommandHandler.undo signature is `undo({ input, ctx, logEntry })`.
    // The shared `extractUndoPayload` helper unwraps the snapshot from
    // `logEntry.commandPayload.undo`.
    await disconnectChannelCommand.undo!({
      input: { channelId: validInput.channelId } as never,
      ctx,
      logEntry: {
        commandPayload: {
          undo: {
            channelId: validInput.channelId,
            tenantId: validInput.scope.tenantId,
            previousStatus: 'connected',
            previousIsActive: true,
            previousIsPrimary: true,
            previousCredentialsRef: 'cred-1',
            previousLastError: null,
          },
        },
      } as never,
    })
    expect(em.flush).toHaveBeenCalledTimes(1)
    expect(hasInstance).toHaveBeenCalledWith('cred-1', 'channel_gmail', channel.id, {
      tenantId: channel.tenantId,
      organizationId: channel.organizationId ?? channel.tenantId,
      userId: channel.userId,
    })
    expect(channel.status).toBe(verified ? 'connected' : 'requires_reauth')
    expect(channel.isActive).toBe(verified)
    expect(channel.isPrimary).toBe(verified)
    expect(channel.credentialsRef).toBe(verified ? 'cred-1' : null)
    expect(channel.lastError).toBe(verified ? null : 'credentials_shared_reconnect_required')
  })

  // Regression guard: buildLog must persist the undo snapshot under payload.undo,
  // otherwise the command bus mints an undo token but never stores the snapshot
  // and undo() silently no-ops in production (the isolated undo() test above still
  // passes because it feeds the snapshot directly).
  it('buildLog persists the undo snapshot under payload.undo for a disconnected result', async () => {
    const undoSnapshot = {
      channelId: validInput.channelId,
      tenantId: validInput.scope.tenantId,
      previousStatus: 'connected',
      previousIsActive: true,
      previousIsPrimary: true,
      previousCredentialsRef: 'cred-1',
      previousLastError: null,
    }
    const meta = await disconnectChannelCommand.buildLog!({
      input: validInput as never,
      result: { status: 'disconnected', channelId: validInput.channelId, undo: undoSnapshot } as never,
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

  it('buildLog returns null when there is nothing to undo', async () => {
    expect(
      await disconnectChannelCommand.buildLog!({
        input: validInput as never,
        result: { status: 'noop', reason: 'already disconnected' } as never,
        ctx: {} as never,
        snapshots: {},
      }),
    ).toBeNull()
  })
})

describe('extractUndoPayload', () => {
  it('returns null on non-snapshot values', () => {
    expect(extractUndoPayload(null)).toBeNull()
    expect(extractUndoPayload(undefined)).toBeNull()
    expect(extractUndoPayload(42)).toBeNull()
    expect(extractUndoPayload({ unrelated: true })).toBeNull()
  })

  it('parses the .undo nested shape from command results', () => {
    const snapshot = extractUndoPayload({
      status: 'disconnected',
      channelId: 'unused',
      undo: {
        channelId: 'ch-7',
        previousStatus: 'connected',
        previousIsActive: true,
        previousIsPrimary: false,
        previousCredentialsRef: 'cred-7',
        previousLastError: null,
      },
    })
    expect(snapshot?.channelId).toBe('ch-7')
    expect(snapshot?.previousStatus).toBe('connected')
  })

  it('parses a bare snapshot shape', () => {
    const snapshot = extractUndoPayload({
      channelId: 'ch-8',
      previousStatus: 'connected',
      previousIsActive: true,
      previousIsPrimary: true,
      previousCredentialsRef: null,
      previousLastError: 'transient-error',
    })
    expect(snapshot?.channelId).toBe('ch-8')
    expect(snapshot?.previousLastError).toBe('transient-error')
  })

  it('fills defaults for missing optional fields', () => {
    const snapshot = extractUndoPayload({ channelId: 'ch-9' })
    expect(snapshot).toEqual({
      channelId: 'ch-9',
      previousStatus: 'connected',
      previousIsActive: true,
      previousIsPrimary: false,
      previousCredentialsRef: null,
      previousLastError: null,
    })
  })
})

describe('disconnectChannelCommand authorizeReplay', () => {
  const OWNER_ID = '22222222-2222-4222-8222-222222222222'
  const ADMIN_ID = '99999999-9999-4999-8999-999999999999'
  const TENANT_ID = '33333333-3333-4333-8333-333333333333'
  const OTHER_TENANT_ID = '44444444-4444-4444-8444-444444444444'
  const CHANNEL_ID = '11111111-1111-4111-8111-111111111111'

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
            sub: options.sub ?? OWNER_ID,
            tenantId: options.tenantId === undefined ? TENANT_ID : options.tenantId,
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
    tenantId: TENANT_ID,
    organizationId: null,
    actorUserId: OWNER_ID,
    resourceId: CHANNEL_ID,
    commandPayload: {
      undo: {
        channelId: CHANNEL_ID,
        tenantId: TENANT_ID,
        previousStatus: 'connected',
        previousIsActive: true,
        previousIsPrimary: false,
        previousCredentialsRef: 'cred-1',
        previousLastError: null,
      },
    },
  } as never

  it('allows the personal channel owner on undo and redo', async () => {
    const channel = { id: CHANNEL_ID, tenantId: TENANT_ID, userId: OWNER_ID }
    await expect(
      disconnectChannelCommand.authorizeReplay!({
        operation: 'undo',
        input: {} as never,
        ctx: makeReplayCtx({ sub: OWNER_ID, channel }),
        logEntry: baseLogEntry,
      }),
    ).resolves.toBeUndefined()

    await expect(
      disconnectChannelCommand.authorizeReplay!({
        operation: 'redo',
        input: { channelId: CHANNEL_ID, userId: OWNER_ID, scope: { tenantId: TENANT_ID, organizationId: null } },
        ctx: makeReplayCtx({ sub: OWNER_ID, channel }),
        logEntry: baseLogEntry,
      }),
    ).resolves.toBeUndefined()
  })

  it('rejects an admin or other user with 403 on undo and redo', async () => {
    const channel = { id: CHANNEL_ID, tenantId: TENANT_ID, userId: OWNER_ID }
    await expect(
      disconnectChannelCommand.authorizeReplay!({
        operation: 'undo',
        input: {} as never,
        ctx: makeReplayCtx({ sub: ADMIN_ID, channel }),
        logEntry: baseLogEntry,
      }),
    ).rejects.toMatchObject({ status: 403 })

    await expect(
      disconnectChannelCommand.authorizeReplay!({
        operation: 'undo',
        input: {} as never,
        ctx: makeReplayCtx({ sub: ADMIN_ID, channel }),
        logEntry: { ...(baseLogEntry as Record<string, unknown>), actorUserId: null } as never,
      }),
    ).rejects.toMatchObject({ status: 403 })

    await expect(
      disconnectChannelCommand.authorizeReplay!({
        operation: 'redo',
        input: { channelId: CHANNEL_ID, userId: OWNER_ID, scope: { tenantId: TENANT_ID, organizationId: null } },
        ctx: makeReplayCtx({ sub: ADMIN_ID, channel }),
        logEntry: baseLogEntry,
      }),
    ).rejects.toMatchObject({ status: 403 })
  })

  it('fails closed with 403 for shared channel, API key, missing auth, or cross-tenant replay', async () => {
    await expect(
      disconnectChannelCommand.authorizeReplay!({
        operation: 'undo',
        input: {} as never,
        ctx: makeReplayCtx({ sub: OWNER_ID, channel: { id: CHANNEL_ID, tenantId: TENANT_ID, userId: null } }),
        logEntry: baseLogEntry,
      }),
    ).rejects.toMatchObject({ status: 403 })

    await expect(
      disconnectChannelCommand.authorizeReplay!({
        operation: 'undo',
        input: {} as never,
        ctx: makeReplayCtx({ sub: OWNER_ID, isApiKey: true, channel: { id: CHANNEL_ID, tenantId: TENANT_ID, userId: OWNER_ID } }),
        logEntry: baseLogEntry,
      }),
    ).rejects.toMatchObject({ status: 403 })

    await expect(
      disconnectChannelCommand.authorizeReplay!({
        operation: 'undo',
        input: {} as never,
        ctx: makeReplayCtx({ sub: null, channel: { id: CHANNEL_ID, tenantId: TENANT_ID, userId: OWNER_ID } }),
        logEntry: baseLogEntry,
      }),
    ).rejects.toMatchObject({ status: 403 })

    await expect(
      disconnectChannelCommand.authorizeReplay!({
        operation: 'undo',
        input: {} as never,
        ctx: makeReplayCtx({ sub: OWNER_ID, tenantId: OTHER_TENANT_ID, channel: { id: CHANNEL_ID, tenantId: TENANT_ID, userId: OWNER_ID } }),
        logEntry: baseLogEntry,
      }),
    ).rejects.toMatchObject({ status: 403 })
  })
})
