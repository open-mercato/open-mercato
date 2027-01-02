import { asValue, createContainer, InjectionMode, type AwilixContainer } from 'awilix'
import { CommandBus, commandRegistry, registerCommand } from '@open-mercato/shared/lib/commands'
import { buildTrustedCommandContext } from '@open-mercato/shared/lib/commands/trusted-context'
import { resetCommandPinWarningsForTests } from '@open-mercato/shared/lib/commands/command-bus'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands/types'
import type { KmsService, TenantDek } from '@open-mercato/shared/lib/encryption/kms'
import { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { withAtomicFlush } from '@open-mercato/shared/lib/commands/flush'
import { getTransactionLifetime } from '@open-mercato/shared/lib/commands/transaction-lifetime'

const mockWarn = jest.fn()
jest.mock('../../logger', () => {
  const logger: Record<string, unknown> = { debug: jest.fn(), info: jest.fn(), error: jest.fn() }
  logger.warn = (...args: unknown[]) => mockWarn(...args)
  logger.child = () => logger
  return { createLogger: () => logger }
})

const TENANT = '11111111-1111-4111-8111-111111111111'
const COMMAND_ID = 'test.write-pin.command'
const KEY = Buffer.alloc(32, 21).toString('base64')
const originalEnv = { ...process.env }

type KmsState = { available: boolean }

function createKms(state: KmsState): KmsService {
  const dek = (keyId: string): TenantDek | null => (state.available ? { tenantId: keyId, key: KEY, fetchedAt: Date.now() } : null)
  return {
    isHealthy: () => state.available,
    getTenantDek: async (keyId: string) => dek(keyId),
    createTenantDek: async (keyId: string) => dek(keyId),
    getCachedTenantDek: () => null,
  }
}

function createRuntime() {
  const state: KmsState = { available: true }
  const encryption = new TenantDataEncryptionService({ execute: async () => [] } as never, {
    kms: createKms(state),
    isolatedKeyCache: true,
  })
  const sealedWith: Array<{ write: string; key: string | null }> = []
  const seal = async (write: string, keyId: string = TENANT) => {
    const dek = await encryption.requireWriteDek(keyId)
    sealedWith.push({ write, key: dek?.key ?? null })
  }
  const log = jest.fn(async (entry: { tenantId?: string | null }) => {
    await seal('action_log', entry.tenantId ?? TENANT)
    return { id: 'log-1' }
  })
  const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
  container.register({
    actionLogService: asValue({ log }),
    tenantEncryptionService: asValue(encryption),
  })
  const loseKey = () => {
    state.available = false
    encryption.invalidateDek(TENANT)
  }
  return { state, encryption, container, sealedWith, seal, log, loseKey, bus: new CommandBus() }
}

function authContext(container: AwilixContainer): CommandRuntimeContext {
  return {
    container,
    auth: { sub: 'user-1', tenantId: TENANT, orgId: 'org-1' } as CommandRuntimeContext['auth'],
    organizationScope: null,
    selectedOrganizationId: 'org-1',
    organizationIds: ['org-1'],
  }
}

function authlessContext(container: AwilixContainer, extra: Partial<CommandRuntimeContext> = {}): CommandRuntimeContext {
  return { container, auth: null, organizationScope: null, selectedOrganizationId: null, organizationIds: null, ...extra }
}

function registerTestCommand(execute: (input: Record<string, unknown>, ctx: CommandRuntimeContext) => Promise<unknown>, tenantInLog = true) {
  const handler = jest.fn(execute)
  registerCommand({
    id: COMMAND_ID,
    execute: handler,
    buildLog: () => ({ actionLabel: 'Pinned', resourceKind: 'test.thing', resourceId: 'thing-1', ...(tenantInLog ? { tenantId: TENANT } : {}) }),
  })
  return handler
}

beforeEach(() => {
  process.env = { ...originalEnv, TENANT_DATA_ENCRYPTION: 'yes' }
  delete process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY
  delete process.env.OM_KMS_DRIVER
  mockWarn.mockClear()
  resetCommandPinWarningsForTests()
})

afterEach(() => {
  commandRegistry.clear()
})

afterAll(() => {
  process.env = { ...originalEnv }
})

describe('CommandBus write-key pin', () => {
  it('pins transactional execution before begin and retains the key through audit and commit', async () => {
    const runtime = createRuntime()
    let active = false
    const em = {
      isInTransaction: () => active,
      begin: async () => { active = true; runtime.loseKey() },
      flush: async () => undefined,
      commit: async () => { await runtime.seal('commit'); active = false },
      rollback: async () => { active = false },
    }
    runtime.container.register({ em: asValue({ fork: () => em }) })
    registerTestCommand(async (input, ctx) => {
      await ctx.beforeTransactionalWrite?.(ctx.transactionalEm!, input)
      await runtime.seal('entity')
      return { ok: true }
    })

    await runtime.bus.executeInTransaction(COMMAND_ID, { input: {}, ctx: authContext(runtime.container) })

    expect(runtime.sealedWith).toEqual([
      { write: 'entity', key: KEY }, { write: 'action_log', key: KEY }, { write: 'commit', key: KEY },
    ])
    expect(active).toBe(false)
    await expect(runtime.encryption.requireWriteDek(TENANT)).rejects.toMatchObject({ status: 503 })
  })

  it('refuses transactional execution before acquiring a connection when the key is unavailable', async () => {
    const runtime = createRuntime()
    const fork = jest.fn()
    runtime.container.register({ em: asValue({ fork }) })
    runtime.loseKey()
    const handler = registerTestCommand(async () => ({ ok: true }))

    await expect(runtime.bus.executeInTransaction(COMMAND_ID, { input: {}, ctx: authContext(runtime.container) }))
      .rejects.toMatchObject({ status: 503, body: { code: 'ENCRYPTION_UNAVAILABLE' } })
    expect(fork).not.toHaveBeenCalled()
    expect(handler).not.toHaveBeenCalled()
    expect(runtime.log).not.toHaveBeenCalled()
  })

  it('refuses a command before its handler when no key is available, with no audit row', async () => {
    const runtime = createRuntime()
    runtime.loseKey()
    const handler = registerTestCommand(async () => ({ ok: true }))

    await expect(runtime.bus.execute(COMMAND_ID, { input: {}, ctx: authContext(runtime.container) }))
      .rejects.toMatchObject({ status: 503, body: { code: 'ENCRYPTION_UNAVAILABLE' } })
    expect(handler).not.toHaveBeenCalled()
    expect(runtime.log).not.toHaveBeenCalled()
  })

  it('seals the domain write, custom fields and audit row with the pinned key after the key is lost mid-command', async () => {
    const runtime = createRuntime()
    registerTestCommand(async () => {
      runtime.loseKey()
      await runtime.seal('entity')
      await runtime.seal('custom_fields')
      return { ok: true }
    })

    await runtime.bus.execute(COMMAND_ID, { input: {}, ctx: authContext(runtime.container) })

    expect(runtime.sealedWith).toEqual([
      { write: 'entity', key: KEY },
      { write: 'custom_fields', key: KEY },
      { write: 'action_log', key: KEY },
    ])
  })

  it('does not lend the pin to a later command or to work outside the command', async () => {
    const runtime = createRuntime()
    registerTestCommand(async () => ({ ok: true }))
    await runtime.bus.execute(COMMAND_ID, { input: {}, ctx: authContext(runtime.container) })
    runtime.loseKey()

    await expect(runtime.encryption.requireWriteDek(TENANT)).rejects.toMatchObject({ status: 503 })
    await expect(runtime.bus.execute(COMMAND_ID, { input: {}, ctx: authContext(runtime.container) }))
      .rejects.toMatchObject({ status: 503 })
  })

  it('revokes the pin for a promise started inside the command and not awaited', async () => {
    const runtime = createRuntime()
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => { release = resolve })
    let detached: Promise<unknown> = Promise.resolve()
    registerTestCommand(async () => {
      detached = gate.then(() => runtime.encryption.requireWriteDek(TENANT))
      return { ok: true }
    })

    await runtime.bus.execute(COMMAND_ID, { input: {}, ctx: authContext(runtime.container) })
    runtime.loseKey()
    release()

    await expect(detached).rejects.toMatchObject({ status: 503 })
  })

  it('never lends the tenant pin to a write in another key scope', async () => {
    const runtime = createRuntime()
    let systemWrite: unknown
    registerTestCommand(async () => {
      runtime.loseKey()
      systemWrite = await runtime.encryption.requireWriteDek('system:test:thing').catch((err: unknown) => err)
      return { ok: true }
    })

    await runtime.bus.execute(COMMAND_ID, { input: {}, ctx: authContext(runtime.container) })

    expect(systemWrite).toMatchObject({ status: 503 })
  })

  it('stores every write of the command as is under plaintext', async () => {
    process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY = 'plaintext'
    const runtime = createRuntime()
    runtime.loseKey()
    registerTestCommand(async () => {
      await runtime.seal('entity')
      return { ok: true }
    })

    await runtime.bus.execute(COMMAND_ID, { input: {}, ctx: authContext(runtime.container) })

    expect(runtime.sealedWith).toEqual([
      { write: 'entity', key: null },
      { write: 'action_log', key: null },
    ])
  })

  it.each([['off', undefined], ['on', 'true']])(
    'seals the index document flushed after persistLog with the pinned key (always-consistent %s)',
    async (_label, alwaysConsistent) => {
      if (alwaysConsistent) process.env.OM_CACHE_SAFETY_ALWAYS_CONSISTENT = alwaysConsistent
      else delete process.env.OM_CACHE_SAFETY_ALWAYS_CONSISTENT
      const runtime = createRuntime()
      runtime.log.mockImplementation(async () => {
        await runtime.seal('action_log')
        runtime.loseKey()
        return { id: 'log-1' }
      })
      runtime.container.register({
        dataEngine: asValue({ flushOrmEntityChanges: jest.fn(async () => { await runtime.seal('index_document') }) }),
      })
      registerTestCommand(async () => ({ ok: true }))

      await runtime.bus.execute(COMMAND_ID, { input: {}, ctx: authContext(runtime.container) })

      expect(runtime.sealedWith).toEqual([
        { write: 'action_log', key: KEY },
        { write: 'index_document', key: KEY },
      ])
    },
  )

  describe('which tenant is pinned (D12)', () => {
    const contexts: Array<[string, (container: AwilixContainer) => { ctx: CommandRuntimeContext; input: Record<string, unknown> }]> = [
      ['auth: null with ctx.tenantId', (container) => ({ ctx: authlessContext(container, { tenantId: TENANT }), input: {} })],
      ['auth: null with only organizationScope.tenantId', (container) => ({
        ctx: authlessContext(container, { organizationScope: { selectedId: 'org-1', filterIds: ['org-1'], allowedIds: ['org-1'], tenantId: TENANT } }),
        input: {},
      })],
      ['a buildTrustedCommandContext system context', (container) => ({
        ctx: { ...buildTrustedCommandContext({ tenantId: TENANT, organizationId: 'org-1', actorType: 'system', reason: 'test' }).ctx, container },
        input: {},
      })],
      ['a buildTrustedCommandContext user context', (container) => ({
        ctx: { ...buildTrustedCommandContext({ tenantId: TENANT, organizationId: 'org-1', actorType: 'user', actorId: 'user-1', reason: 'test' }).ctx, container },
        input: {},
      })],
      ['only tenantId in the input', (container) => ({ ctx: authlessContext(container), input: { tenantId: TENANT } })],
      ['only entity.tenantId in the input', (container) => ({ ctx: authlessContext(container), input: { entity: { tenantId: TENANT } } })],
    ]

    it.each(contexts)('%s is refused before its handler when the key is missing', async (_label, build) => {
      const runtime = createRuntime()
      runtime.loseKey()
      const handler = registerTestCommand(async () => ({ ok: true }))
      const { ctx, input } = build(runtime.container)

      await expect(runtime.bus.execute(COMMAND_ID, { input, ctx })).rejects.toMatchObject({ status: 503 })
      expect(handler).not.toHaveBeenCalled()
    })

    it.each(contexts)('%s is pinned when the key is present', async (_label, build) => {
      const runtime = createRuntime()
      registerTestCommand(async () => {
        runtime.loseKey()
        await runtime.seal('entity')
        return { ok: true }
      })
      const { ctx, input } = build(runtime.container)

      await runtime.bus.execute(COMMAND_ID, { input, ctx })

      expect(runtime.sealedWith[0]).toEqual({ write: 'entity', key: KEY })
    })

    it('does not wrap or warn for an explicit ctx.tenantId: null', async () => {
      const runtime = createRuntime()
      runtime.loseKey()
      const handler = registerTestCommand(async () => ({ ok: true }), false)
      runtime.log.mockImplementation(async () => ({ id: 'log-1' }))

      await runtime.bus.execute(COMMAND_ID, { input: {}, ctx: authlessContext(runtime.container, { tenantId: null }) })

      expect(handler).toHaveBeenCalledTimes(1)
      expect(mockWarn).not.toHaveBeenCalled()
    })

    it('warns once per command id when auth is null and no context tenant is set', async () => {
      const runtime = createRuntime()
      registerTestCommand(async () => ({ ok: true }))

      await runtime.bus.execute(COMMAND_ID, { input: { tenantId: TENANT }, ctx: authlessContext(runtime.container) })
      await runtime.bus.execute(COMMAND_ID, { input: { tenantId: TENANT }, ctx: authlessContext(runtime.container) })

      const pinWarnings = mockWarn.mock.calls.filter(([message]) => String(message).includes('no context tenant'))
      expect(pinWarnings).toHaveLength(1)
      expect(pinWarnings[0][1]).toEqual({ commandId: COMMAND_ID })
    })
  })

  describe('audit tenant of an auth: null command (D11)', () => {
    it('writes the audit row under ctx.tenantId, sealed, when the handler reports no tenant', async () => {
      const runtime = createRuntime()
      registerTestCommand(async () => {
        runtime.loseKey()
        return { ok: true }
      }, false)

      await runtime.bus.execute(COMMAND_ID, { input: {}, ctx: authlessContext(runtime.container, { tenantId: TENANT }) })

      expect(runtime.log).toHaveBeenCalledWith(expect.objectContaining({ tenantId: TENANT }))
      expect(runtime.sealedWith).toEqual([{ write: 'action_log', key: KEY }])
    })

    it('falls back to organizationScope.tenantId', async () => {
      const runtime = createRuntime()
      registerTestCommand(async () => ({ ok: true }), false)
      const ctx = authlessContext(runtime.container, {
        organizationScope: { selectedId: 'org-1', filterIds: ['org-1'], allowedIds: ['org-1'], tenantId: TENANT },
      })

      await runtime.bus.execute(COMMAND_ID, { input: {}, ctx })

      expect(runtime.log).toHaveBeenCalledWith(expect.objectContaining({ tenantId: TENANT }))
    })

    it('documented residual: an audit tenant other than the pinned one without a key fails after the handler', async () => {
      const otherTenant = '22222222-2222-4222-8222-222222222222'
      const runtime = createRuntime()
      const handler = jest.fn(async () => {
        runtime.state.available = false
        runtime.encryption.invalidateDek(otherTenant)
        return { ok: true }
      })
      registerCommand({
        id: COMMAND_ID,
        execute: handler,
        buildLog: () => ({ actionLabel: 'Pinned', resourceKind: 'test.thing', resourceId: 'thing-1', tenantId: otherTenant }),
      })

      await expect(runtime.bus.execute(COMMAND_ID, { input: {}, ctx: authContext(runtime.container) }))
        .rejects.toMatchObject({
          name: 'CommandWriteRecoveryError',
          stage: 'persist_log',
          cause: { status: 503 },
        })
      expect(handler).toHaveBeenCalledTimes(1)
    })
  })

  describe('undo', () => {
    function undoRuntime(logTenantId: string | null) {
      const runtime = createRuntime()
      const markUndone = jest.fn(async (_id: string, trace: { tenantId?: string | null }) => {
        await runtime.seal('undo_trace', trace?.tenantId ?? TENANT)
        return null
      })
      runtime.container.register({
        actionLogService: asValue({
          findByUndoToken: jest.fn(async () => ({
            id: 'log-1', commandId: COMMAND_ID, actionLabel: 'Pinned', actorUserId: null,
            tenantId: logTenantId, organizationId: null, resourceKind: 'test.thing', resourceId: 'thing-1',
            parentResourceKind: null, parentResourceId: null, relatedResourceKind: null, relatedResourceId: null,
            commandPayload: {}, snapshotBefore: null, snapshotAfter: null, changesJson: null,
          })),
          claimForUndo: jest.fn(async () => true),
          releaseUndoClaim: jest.fn(async () => true),
          markUndone,
        }),
        dataEngine: asValue({ flushOrmEntityChanges: jest.fn(async () => undefined) }),
        rbacService: asValue({
          userHasAllFeatures: jest.fn(async () => true),
          resolveFeatureOrganizationAccess: jest.fn(async () => ({
            unrestricted: true,
            filterOrganizationIds: () => [],
          })),
        }),
      })
      return { ...runtime, markUndone }
    }

    it('pins an auth: null undo of a tenant-less source log to the context tenant and attributes its trace row', async () => {
      const runtime = undoRuntime(null)
      registerCommand({
        id: COMMAND_ID,
        execute: jest.fn(),
        undo: jest.fn(async () => {
          runtime.loseKey()
          await runtime.seal('undo_write')
        }),
      })

      await runtime.bus.undo('undo-token', authlessContext(runtime.container, { tenantId: TENANT, systemActor: true }))

      expect(runtime.sealedWith[0]).toEqual({ write: 'undo_write', key: KEY })
      expect(runtime.markUndone).toHaveBeenCalledWith('log-1', expect.objectContaining({ tenantId: TENANT }))
      expect(runtime.sealedWith).toContainEqual({ write: 'undo_trace', key: KEY })
    })

    it('attributes the undo trace row auth-first (D11) when the source log has no tenant', async () => {
      const selectedTenant = '33333333-3333-4333-8333-333333333333'
      const runtime = undoRuntime(null)
      const loadAcl = jest.fn(async () => ({
        isSuperAdmin: true,
        features: ['test.write-pin.manage'],
        organizations: null,
      }))
      runtime.container.register({
        rbacService: asValue({
          loadAcl,
          userHasAllFeatures: jest.fn(async () => true),
        }),
      })
      registerCommand({ id: COMMAND_ID, replayAuthorization: { features: ['test.write-pin.manage'] }, execute: jest.fn(), undo: jest.fn(async () => undefined) })

      await runtime.bus.undo('undo-token', { ...authContext(runtime.container), tenantId: selectedTenant })

      expect(runtime.markUndone).toHaveBeenCalledWith('log-1', expect.objectContaining({ tenantId: TENANT }))
      expect(loadAcl).toHaveBeenCalledWith('user-1', {
        tenantId: null,
        organizationId: null,
        tenantWide: true,
      })
    })

    it('seals the post-commit index write of an undo with the pinned key', async () => {
      const runtime = undoRuntime(TENANT)
      runtime.container.register({
        dataEngine: asValue({ flushOrmEntityChanges: jest.fn(async () => { await runtime.seal('index_document') }) }),
      })
      registerCommand({
        id: COMMAND_ID,
        replayAuthorization: { features: ['test.write-pin.manage'] },
        execute: jest.fn(),
        undo: jest.fn(async () => { runtime.loseKey() }),
      })

      await runtime.bus.undo('undo-token', authContext(runtime.container))

      expect(runtime.sealedWith).toContainEqual({ write: 'index_document', key: KEY })
    })

    it('refuses an undo before the handler when the source tenant has no key', async () => {
      const runtime = undoRuntime(TENANT)
      runtime.loseKey()
      const undo = jest.fn(async () => {})
      registerCommand({ id: COMMAND_ID, execute: jest.fn(), undo })

      await expect(runtime.bus.undo('undo-token', authContext(runtime.container))).rejects.toMatchObject({ status: 503 })
      expect(undo).not.toHaveBeenCalled()
    })
  })
})

describe('TenantDataEncryptionService.runWithPinnedWriteDek nesting (D13)', () => {
  it('joins an active pin for the same key id and leaves its revocation to the opener', async () => {
    const runtime = createRuntime()
    let innerAfterReturn: unknown
    await runtime.encryption.runWithPinnedWriteDek(TENANT, async () => {
      await runtime.encryption.runWithPinnedWriteDek(TENANT, async () => {
        runtime.loseKey()
      })
      innerAfterReturn = await runtime.encryption.requireWriteDek(TENANT)
    })

    expect((innerAfterReturn as TenantDek | null)?.key).toBe(KEY)
    await expect(runtime.encryption.requireWriteDek(TENANT)).rejects.toMatchObject({ status: 503 })
  })

  it('a command inside a caller-held pin joins it, so the caller still sees the key after the command returns', async () => {
    const runtime = createRuntime()
    registerTestCommand(async () => {
      runtime.loseKey()
      return { ok: true }
    })
    let afterCommand: TenantDek | null = null
    await runtime.encryption.runWithPinnedWriteDek(TENANT, async () => {
      await runtime.bus.execute(COMMAND_ID, { input: {}, ctx: authContext(runtime.container) })
      afterCommand = await runtime.encryption.requireWriteDek(TENANT)
    })

    expect(afterCommand?.key).toBe(KEY)
  })
})

describe('ambient atomic replay and the write-key pin (D13)', () => {
  const REPLAY_ID = 'test.write-pin.ambient-undo'

  function transactionalEm() {
    let inTransaction = false
    return {
      isInTransaction: () => inTransaction,
      begin: jest.fn(async () => { inTransaction = true }),
      commit: jest.fn(async () => { inTransaction = false }),
      rollback: jest.fn(async () => { inTransaction = false }),
      flush: jest.fn(async () => undefined),
      getUnitOfWork: () => ({ computeChangeSets: () => undefined, getChangeSets: () => [] }),
    }
  }

  function replayRuntime() {
    const runtime = createRuntime()
    const em = transactionalEm()
    const flushOrmEntityChanges = jest.fn(async () => { await runtime.seal('index_document') })
    runtime.container.register({
      em: asValue(em),
      dataEngine: asValue({ flushOrmEntityChanges }),
      actionLogService: asValue({
        findByUndoToken: jest.fn(async () => ({ id: 'source-log', commandId: REPLAY_ID, tenantId: TENANT, commandPayload: {} })),
        claimForUndo: jest.fn(async () => true),
        releaseUndoClaim: jest.fn(async () => true),
        markUndone: jest.fn(async () => undefined),
      }),
      rbacService: asValue({
        userHasAllFeatures: jest.fn(async () => true),
        resolveFeatureOrganizationAccess: jest.fn(async () => ({
          unrestricted: true,
          filterOrganizationIds: () => [],
        })),
      }),
    })
    registerCommand({
      id: REPLAY_ID,
      atomicReplay: true,
      replayAuthorization: { features: ['test.write-pin.manage'] },
      execute: jest.fn(),
      undo: jest.fn(async () => { runtime.loseKey() }),
    })
    const replay = (fail = false) => withAtomicFlush(em as never, [async () => {
      await runtime.bus.undo('undo-token', {
        ...authContext(runtime.container),
        transactionalEm: em as never,
        transactionLifetime: getTransactionLifetime(em as never)!,
      })
      if (fail) throw new Error('[internal] outer transaction fails')
    }], { transaction: true })
    return { ...runtime, em, flushOrmEntityChanges, replay }
  }

  it('seals the completion-callback writes with the pin the caller holds, after the outer commit', async () => {
    const runtime = replayRuntime()

    await runtime.encryption.runWithPinnedWriteDek(TENANT, () => runtime.replay())

    expect(runtime.em.commit).toHaveBeenCalledTimes(1)
    expect(runtime.sealedWith).toEqual([{ write: 'index_document', key: KEY }])
  })

  it('runs no completion write on outer rollback and leaves the caller pin to its opener', async () => {
    const runtime = replayRuntime()

    await runtime.encryption.runWithPinnedWriteDek(TENANT, async () => {
      await expect(runtime.replay(true)).rejects.toThrow('outer transaction fails')
      await expect(runtime.encryption.requireWriteDek(TENANT)).resolves.toMatchObject({ key: KEY })
    })

    expect(runtime.em.rollback).toHaveBeenCalledTimes(1)
    expect(runtime.flushOrmEntityChanges).not.toHaveBeenCalled()
    await expect(runtime.encryption.requireWriteDek(TENANT)).rejects.toMatchObject({ status: 503 })
  })

  it('documented residual: without a caller pin the completion callback resolves its own key and fails once it is gone', async () => {
    const runtime = replayRuntime()

    await runtime.replay()

    expect(runtime.flushOrmEntityChanges).toHaveBeenCalledTimes(1)
    expect(runtime.sealedWith).toEqual([])
  })
})

describe('CommandBus with a replacement service that implements only getDek/createDek (D42)', () => {
  function createReplacementRuntime(available: boolean) {
    const state = { available }
    const replacement = {
      isEnabled: () => true,
      getDek: jest.fn(async (keyId: string): Promise<TenantDek | null> => (state.available ? { tenantId: keyId, key: KEY, fetchedAt: Date.now() } : null)),
      createDek: jest.fn(async (): Promise<TenantDek | null> => null),
    }
    const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
    container.register({
      actionLogService: asValue({ log: jest.fn(async () => ({ id: 'log-1' })) }),
      tenantEncryptionService: asValue(replacement),
    })
    return { state, replacement, container, bus: new CommandBus() }
  }

  it('pre-checks the key once and runs the command unpinned', async () => {
    const runtime = createReplacementRuntime(true)
    let lookupsInside = 0
    registerTestCommand(async () => {
      runtime.state.available = false
      lookupsInside = runtime.replacement.getDek.mock.calls.length
      return { ok: true }
    })

    await expect(runtime.bus.execute(COMMAND_ID, { input: {}, ctx: authContext(runtime.container) })).resolves.toBeDefined()
    expect(lookupsInside).toBe(1)
    expect(runtime.replacement.getDek).toHaveBeenCalledWith(TENANT)
  })

  it('refuses the command before its handler without a key under reject', async () => {
    const runtime = createReplacementRuntime(false)
    const handler = registerTestCommand(async () => ({ ok: true }))

    await expect(runtime.bus.execute(COMMAND_ID, { input: {}, ctx: authContext(runtime.container) }))
      .rejects.toMatchObject({ status: 503, body: { code: 'ENCRYPTION_UNAVAILABLE' } })
    expect(handler).not.toHaveBeenCalled()
  })

  it('runs the command without a key under plaintext', async () => {
    process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY = 'plaintext'
    const runtime = createReplacementRuntime(false)
    const handler = registerTestCommand(async () => ({ ok: true }))

    await runtime.bus.execute(COMMAND_ID, { input: {}, ctx: authContext(runtime.container) })
    expect(handler).toHaveBeenCalledTimes(1)
  })
})
