import { asValue, createContainer, InjectionMode } from 'awilix'
import {
  CommandBus,
  commandRegistry,
  registerCommand,
} from '@open-mercato/shared/lib/commands'
import { registerCommandInterceptors } from '@open-mercato/shared/lib/commands/command-interceptor-store'
import { SafeCommandRecovery, type SafeRecoveryContract, type SafeRecoveryInvocation } from '@open-mercato/shared/lib/commands/safe-recovery'
import { registerLoggerExtension, type LoggerExtensionRecord } from '@open-mercato/shared/lib/logger'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands/types'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const USER_ID = '33333333-3333-4333-8333-333333333333'
const API_KEY_SUB = 'api_key:44444444-4444-4444-8444-444444444444'

function buildTransactionalEm(label = 'tx-em') {
  let inTransaction = false
  const em = {
    label,
    isInTransaction: () => inTransaction,
    begin: jest.fn(async () => { inTransaction = true }),
    commit: jest.fn(async () => { inTransaction = false }),
    rollback: jest.fn(async () => { inTransaction = false }),
    flush: jest.fn(async () => undefined),
    getUnitOfWork: () => ({
      computeChangeSets: () => undefined,
      getChangeSets: () => [],
    }),
    fork: jest.fn(),
  }
  em.fork.mockImplementation(() => buildTransactionalEm(`${label}-fork`))
  return em
}

function makeActionLogService(commandId: string, overrides: Record<string, unknown> = {}) {
  return {
    findByUndoToken: jest.fn(async () => ({
      id: 'log-1',
      commandId,
      actorUserId: USER_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      resourceKind: 'test.item',
      resourceId: 'item-1',
      commandPayload: { id: 'item-1' },
      snapshotBefore: { id: 'item-1', name: 'Before' },
      snapshotAfter: { id: 'item-1', name: 'After' },
    })),
    claimForUndo: jest.fn(async () => true),
    releaseUndoClaim: jest.fn(async () => true),
    markUndone: jest.fn(async () => undefined),
    claimForRedo: jest.fn(async () => true),
    releaseRedoClaim: jest.fn(async () => true),
    log: jest.fn(async () => ({ id: 'log-redo-1' })),
    ...overrides,
  }
}

describe('CommandBus fail-closed replay authorization', () => {
  let unregisterLogger: (() => void) | null = null
  let warnings: LoggerExtensionRecord[] = []

  beforeEach(() => {
    warnings = []
    unregisterLogger = registerLoggerExtension({
      emit(record) {
        if (record.level === 'warn') warnings.push(record)
      },
    })
  })

  afterEach(() => {
    unregisterLogger?.()
    unregisterLogger = null
    commandRegistry.clear()
    registerCommandInterceptors([])
    jest.restoreAllMocks()
  })

  it('does not affect plain execute() when replayAuthorization and rbacService are absent', async () => {
    const execute = jest.fn(async () => ({ ok: true }))
    registerCommand({
      id: 'test.plain.execute',
      execute,
      undo: jest.fn(async () => undefined),
    })
    const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
    container.register({
      actionLogService: asValue(makeActionLogService('test.plain.execute')),
    })
    const ctx: CommandRuntimeContext = {
      container,
      auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: ORG_ID },
      organizationScope: null,
      selectedOrganizationId: ORG_ID,
      organizationIds: [ORG_ID],
    }

    const res = await new CommandBus().execute('test.plain.execute', { input: {}, ctx })
    expect(res.result).toEqual({ ok: true })
    expect(execute).toHaveBeenCalledTimes(1)
  })

  it('denies missing replayAuthorization with 403 and warning log on legacy undo and redo before claim or handler', async () => {
    const commandId = 'test.missing.policy'
    const undo = jest.fn(async () => undefined)
    const execute = jest.fn(async () => ({ ok: true }))
    const authorizeReplay = jest.fn(async () => undefined)
    registerCommand({ id: commandId, execute, undo, authorizeReplay })

    const service = makeActionLogService(commandId)
    const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
    container.register({
      actionLogService: asValue(service),
      rbacService: asValue({ userHasAllFeatures: jest.fn(async () => true) }),
    })
    const ctx: CommandRuntimeContext = {
      container,
      auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: ORG_ID },
      organizationScope: null,
      selectedOrganizationId: ORG_ID,
      organizationIds: [ORG_ID],
    }

    await expect(new CommandBus().undo('tok-1', ctx)).rejects.toMatchObject({ status: 403 })
    await expect(new CommandBus().execute(commandId, {
      input: {},
      ctx,
      redoLogEntry: { id: 'log-1', commandId, tenantId: TENANT_ID, organizationId: ORG_ID },
    })).rejects.toMatchObject({ status: 403 })

    expect(authorizeReplay).not.toHaveBeenCalled()
    expect(service.claimForUndo).not.toHaveBeenCalled()
    expect(service.claimForRedo).not.toHaveBeenCalled()
    expect(undo).not.toHaveBeenCalled()
    expect(execute).not.toHaveBeenCalled()
    expect(warnings.filter((w) => w.message === 'Command replay denied: missing replayAuthorization policy')).toHaveLength(2)
  })

  it('enforces { deny: true } for superadmins and API keys while allowing systemActor: true && !ctx.auth', async () => {
    const commandId = 'test.deny.policy'
    const undo = jest.fn(async () => undefined)
    registerCommand({
      id: commandId,
      replayAuthorization: { deny: true },
      execute: jest.fn(async () => ({ ok: true })),
      undo,
    })

    const service = makeActionLogService(commandId)
    const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
    container.register({
      actionLogService: asValue(service),
      dataEngine: asValue({ flushOrmEntityChanges: jest.fn(async () => undefined) }),
      rbacService: asValue({
        loadAcl: jest.fn(async () => ({ isSuperAdmin: true, features: ['*'], organizations: null })),
        userHasAllFeatures: jest.fn(async () => true),
      }),
    })

    // Superadmin denied
    await expect(new CommandBus().undo('tok-1', {
      container,
      auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: ORG_ID, isSuperAdmin: true },
      organizationScope: null,
      selectedOrganizationId: ORG_ID,
      organizationIds: null,
    })).rejects.toMatchObject({ status: 403 })

    // API key denied
    await expect(new CommandBus().undo('tok-1', {
      container,
      auth: { sub: API_KEY_SUB, tenantId: TENANT_ID, orgId: ORG_ID, isApiKey: true },
      organizationScope: null,
      selectedOrganizationId: ORG_ID,
      organizationIds: null,
    })).rejects.toMatchObject({ status: 403 })

    // systemActor: true WITH auth does NOT bypass
    await expect(new CommandBus().undo('tok-1', {
      container,
      systemActor: true,
      auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: ORG_ID, isSuperAdmin: true },
      organizationScope: null,
      selectedOrganizationId: ORG_ID,
      organizationIds: null,
    })).rejects.toMatchObject({ status: 403 })

    // Missing auth without systemActor fails closed
    await expect(new CommandBus().undo('tok-1', {
      container,
      auth: null,
      organizationScope: null,
      selectedOrganizationId: ORG_ID,
      organizationIds: null,
    })).rejects.toMatchObject({ status: 403 })

    expect(undo).not.toHaveBeenCalled()

    // systemActor: true && !ctx.auth succeeds even without rbacService
    const bareContainer = createContainer({ injectionMode: InjectionMode.CLASSIC })
    bareContainer.register({
      actionLogService: asValue(service),
      dataEngine: asValue({ flushOrmEntityChanges: jest.fn(async () => undefined) }),
    })
    await expect(new CommandBus().undo('tok-1', {
      container: bareContainer,
      systemActor: true,
      auth: null,
      organizationScope: null,
      selectedOrganizationId: ORG_ID,
      organizationIds: null,
    })).resolves.toBeUndefined()
    expect(undo).toHaveBeenCalledTimes(1)
  })

  it('denies { custom: true } without authorizeReplay with 403 + warning log', async () => {
    const commandId = 'test.custom.no-hook'
    const undo = jest.fn(async () => undefined)
    registerCommand({
      id: commandId,
      replayAuthorization: { custom: true },
      execute: jest.fn(async () => ({ ok: true })),
      undo,
    })

    const service = makeActionLogService(commandId)
    const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
    container.register({ actionLogService: asValue(service) })

    await expect(new CommandBus().undo('tok-1', {
      container,
      auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: ORG_ID },
      organizationScope: null,
      selectedOrganizationId: ORG_ID,
      organizationIds: [ORG_ID],
    })).rejects.toMatchObject({ status: 403 })

    expect(undo).not.toHaveBeenCalled()
    expect(warnings).toContainEqual(expect.objectContaining({
      message: 'Command replay denied: custom replayAuthorization missing authorizeReplay hook',
    }))
  })

  it('passes api_key:<uuid> directly to live RBAC checks and enforces grants', async () => {
    const commandId = 'test.apikey.replay'
    const undo = jest.fn(async () => undefined)
    registerCommand({
      id: commandId,
      replayAuthorization: { features: ['test.items.manage'] },
      execute: jest.fn(async () => ({ ok: true })),
      undo,
    })

    const forkedEm = { id: 'forked-em' }
    const rootEm = { fork: jest.fn(() => forkedEm) }
    const userHasAllFeaturesWithEntityManager = jest.fn(async (_em: unknown, sub: string) => sub === API_KEY_SUB)
    const service = makeActionLogService(commandId)
    const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
    container.register({
      em: asValue(rootEm),
      actionLogService: asValue(service),
      dataEngine: asValue({ flushOrmEntityChanges: jest.fn(async () => undefined) }),
      rbacService: asValue({ userHasAllFeaturesWithEntityManager }),
    })

    await new CommandBus().undo('tok-1', {
      container,
      auth: { sub: API_KEY_SUB, tenantId: TENANT_ID, orgId: ORG_ID, isApiKey: true },
      organizationScope: null,
      selectedOrganizationId: ORG_ID,
      organizationIds: [ORG_ID],
    })

    expect(rootEm.fork).toHaveBeenCalledTimes(1)
    expect(userHasAllFeaturesWithEntityManager).toHaveBeenCalledWith(
      forkedEm,
      API_KEY_SUB,
      ['test.items.manage'],
      { tenantId: TENANT_ID, organizationId: ORG_ID },
    )
    expect(undo).toHaveBeenCalledTimes(1)

    // When revoked, api_key:<uuid> fails closed with 403
    userHasAllFeaturesWithEntityManager.mockResolvedValueOnce(false)
    await expect(new CommandBus().undo('tok-1', {
      container,
      auth: { sub: API_KEY_SUB, tenantId: TENANT_ID, orgId: ORG_ID, isApiKey: true },
      organizationScope: null,
      selectedOrganizationId: ORG_ID,
      organizationIds: [ORG_ID],
    })).rejects.toMatchObject({ status: 403 })
    expect(undo).toHaveBeenCalledTimes(1)
  })

  describe('legacy undo and redo forked-EM fail-closed semantics', () => {
    it.each(['missing_em', 'missing_fork', 'fork_throws'] as const)(
      'fails closed (403) without falling back to cached RBAC when %s and rbacService exposes *WithEntityManager',
      async (failureMode) => {
        const commandId = `test.legacy.em-fail.${failureMode}`
        const undo = jest.fn(async () => undefined)
        const execute = jest.fn(async () => ({ ok: true }))
        registerCommand({
          id: commandId,
          replayAuthorization: { features: ['test.items.manage'] },
          execute,
          undo,
        })

        const cachedCheck = jest.fn(async () => true)
        const liveCheck = jest.fn(async () => true)
        const service = makeActionLogService(commandId)
        const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
        container.register({
          actionLogService: asValue(service),
          rbacService: asValue({
            userHasAllFeatures: cachedCheck,
            userHasAllFeaturesWithEntityManager: liveCheck,
          }),
        })
        if (failureMode === 'missing_fork') {
          container.register({ em: asValue({}) })
        } else if (failureMode === 'fork_throws') {
          container.register({
            em: asValue({
              fork: jest.fn(() => { throw new Error('pool exhausted') }),
            }),
          })
        }

        const ctx: CommandRuntimeContext = {
          container,
          auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: ORG_ID },
          organizationScope: null,
          selectedOrganizationId: ORG_ID,
          organizationIds: [ORG_ID],
        }

        await expect(new CommandBus().undo('tok-1', ctx)).rejects.toMatchObject({ status: 403 })
        await expect(new CommandBus().execute(commandId, {
          input: {},
          ctx,
          redoLogEntry: { id: 'log-1', commandId, tenantId: TENANT_ID, organizationId: ORG_ID },
        })).rejects.toMatchObject({ status: 403 })

        expect(cachedCheck).not.toHaveBeenCalled()
        expect(liveCheck).not.toHaveBeenCalled()
        expect(undo).not.toHaveBeenCalled()
        expect(execute).not.toHaveBeenCalled()
      },
    )

    it('uses forked EM on legacy undo and redo when rbacService exposes *WithEntityManager', async () => {
      const commandId = 'test.legacy.forked-em.ok'
      const order: string[] = []
      const undo = jest.fn(async () => { order.push('undo') })
      const execute = jest.fn(async () => {
        order.push('execute')
        return { ok: true }
      })
      const authorizeReplay = jest.fn(async ({ operation }: { operation: string }) => {
        order.push(`authorizeReplay:${operation}`)
      })
      registerCommand({
        id: commandId,
        replayAuthorization: { features: ['test.items.manage'] },
        authorizeReplay,
        execute,
        undo,
      })

      const forkedEm = buildTransactionalEm('forked-live-em')
      const rootEm = { fork: jest.fn(() => forkedEm) }
      const userHasAllFeaturesWithEntityManager = jest.fn(async (em: unknown) => {
        expect(em).toBe(forkedEm)
        order.push('enforceReplayAuthorization')
        return true
      })
      const service = makeActionLogService(commandId)
      const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
      container.register({
        em: asValue(rootEm),
        actionLogService: asValue(service),
        dataEngine: asValue({ flushOrmEntityChanges: jest.fn(async () => undefined) }),
        rbacService: asValue({ userHasAllFeaturesWithEntityManager }),
      })
      const ctx: CommandRuntimeContext = {
        container,
        auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: ORG_ID },
        organizationScope: null,
        selectedOrganizationId: ORG_ID,
        organizationIds: [ORG_ID],
        replayTransactionGuard: jest.fn(async ({ operation }) => {
          order.push(`replayTransactionGuard:${operation}`)
        }),
      }

      await new CommandBus().undo('tok-1', ctx)
      await new CommandBus().execute(commandId, {
        input: {},
        ctx,
        redoLogEntry: { id: 'log-1', commandId, tenantId: TENANT_ID, organizationId: ORG_ID },
      })

      expect(order).toEqual([
        'replayTransactionGuard:undo',
        'enforceReplayAuthorization',
        'authorizeReplay:undo',
        'undo',
        'replayTransactionGuard:redo',
        'enforceReplayAuthorization',
        'authorizeReplay:redo',
        'execute',
      ])
    })

    it('falls back to cached RBAC reads on legacy replay only when rbacService omits all *WithEntityManager methods', async () => {
      const commandId = 'test.legacy.cached-double'
      const undo = jest.fn(async () => undefined)
      registerCommand({
        id: commandId,
        replayAuthorization: { features: ['test.items.manage'] },
        execute: jest.fn(async () => ({ ok: true })),
        undo,
      })

      const cachedCheck = jest.fn(async () => true)
      const service = makeActionLogService(commandId)
      const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
      container.register({
        actionLogService: asValue(service),
        dataEngine: asValue({ flushOrmEntityChanges: jest.fn(async () => undefined) }),
        rbacService: asValue({ userHasAllFeatures: cachedCheck }),
      })
      const ctx: CommandRuntimeContext = {
        container,
        auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: ORG_ID },
        organizationScope: null,
        selectedOrganizationId: ORG_ID,
        organizationIds: [ORG_ID],
      }

      await new CommandBus().undo('tok-1', ctx)

      expect(cachedCheck).toHaveBeenCalledWith(USER_ID, ['test.items.manage'], {
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
      })
      expect(undo).toHaveBeenCalledTimes(1)
    })
  })

  describe('atomic undo and atomic redo enforcement ordering', () => {
    it('runs atomic undo enforceCommandReplayAuthorization before beforeUndo interceptors and before authorizeReplay with replayEm', async () => {
      const commandId = 'test.atomic.undo.order'
      const order: string[] = []
      const em = buildTransactionalEm('atomic-undo-em')
      registerCommandInterceptors([{
        moduleId: 'test',
        interceptors: [{
          id: 'test.atomic.before-undo',
          targetCommand: commandId,
          beforeUndo: jest.fn(async () => {
            order.push('beforeUndo')
            return { ok: true }
          }),
        }],
      }])
      const authorizeReplay = jest.fn(async () => { order.push('authorizeReplay') })
      const undo = jest.fn(async () => { order.push('undo') })
      registerCommand({
        id: commandId,
        atomicReplay: true,
        replayAuthorization: { features: ['test.items.manage'] },
        authorizeReplay,
        execute: jest.fn(),
        undo,
      })

      let allowFeature = false
      const userHasAllFeaturesWithEntityManager = jest.fn(async (passedEm: unknown) => {
        expect(passedEm).toBe(em)
        expect(em.isInTransaction()).toBe(true)
        order.push('enforceReplayAuthorization')
        return allowFeature
      })
      const service = makeActionLogService(commandId, {
        claimForUndo: jest.fn(async () => {
          order.push('claimForUndo')
          return true
        }),
      })
      const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
      container.register({
        em: asValue(em),
        actionLogService: asValue(service),
        dataEngine: asValue({ flushOrmEntityChanges: jest.fn(async () => undefined) }),
        rbacService: asValue({
          getGrantedFeaturesWithEntityManager: jest.fn(async () => ['test.items.manage']),
          userHasAllFeaturesWithEntityManager,
        }),
      })
      const ctx: CommandRuntimeContext = {
        container,
        auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: ORG_ID },
        organizationScope: null,
        selectedOrganizationId: ORG_ID,
        organizationIds: [ORG_ID],
        replayTransactionGuard: jest.fn(async () => { order.push('replayTransactionGuard') }),
      }

      // Denied: rolls back before beforeUndo interceptors, authorizeReplay, or claimForUndo
      await expect(new CommandBus().undo('tok-1', ctx)).rejects.toMatchObject({ status: 403 })
      expect(order).toEqual(['replayTransactionGuard', 'enforceReplayAuthorization'])
      expect(authorizeReplay).not.toHaveBeenCalled()
      expect(service.claimForUndo).not.toHaveBeenCalled()
      expect(em.rollback).toHaveBeenCalledTimes(1)

      // Allowed: runs enforceReplayAuthorization before beforeUndo and authorizeReplay after beforeUndo
      order.length = 0
      allowFeature = true
      await new CommandBus().undo('tok-1', ctx)
      expect(order).toEqual([
        'replayTransactionGuard',
        'enforceReplayAuthorization',
        'beforeUndo',
        'authorizeReplay',
        'claimForUndo',
        'undo',
      ])
    })

    it('runs atomic redo enforceCommandReplayAuthorization before beforeExecute interceptors and authorizeReplay after beforeExecute with replayEm', async () => {
      const commandId = 'test.atomic.redo.order'
      const order: string[] = []
      const em = buildTransactionalEm('atomic-redo-em')
      registerCommandInterceptors([{
        moduleId: 'test',
        interceptors: [{
          id: 'test.atomic.before-execute',
          targetCommand: commandId,
          beforeExecute: jest.fn(async () => {
            order.push('beforeExecute')
            return { ok: true }
          }),
        }],
      }])
      const authorizeReplay = jest.fn(async () => { order.push('authorizeReplay') })
      const redo = jest.fn(async () => {
        order.push('redo')
        return { ok: true }
      })
      registerCommand({
        id: commandId,
        atomicReplay: true,
        replayAuthorization: { features: ['test.items.manage'] },
        authorizeReplay,
        execute: jest.fn(),
        redo,
        undo: jest.fn(),
      })

      let allowFeature = false
      const userHasAllFeaturesWithEntityManager = jest.fn(async (passedEm: unknown) => {
        expect(passedEm).toBe(em)
        expect(em.isInTransaction()).toBe(true)
        order.push('enforceReplayAuthorization')
        return allowFeature
      })
      const service = makeActionLogService(commandId, {
        claimForRedo: jest.fn(async () => {
          order.push('claimForRedo')
          return true
        }),
      })
      const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
      container.register({
        em: asValue(em),
        actionLogService: asValue(service),
        dataEngine: asValue({ flushOrmEntityChanges: jest.fn(async () => undefined) }),
        rbacService: asValue({
          getGrantedFeaturesWithEntityManager: jest.fn(async () => ['test.items.manage']),
          userHasAllFeaturesWithEntityManager,
        }),
      })
      const ctx: CommandRuntimeContext = {
        container,
        auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: ORG_ID },
        organizationScope: null,
        selectedOrganizationId: ORG_ID,
        organizationIds: [ORG_ID],
        replayTransactionGuard: jest.fn(async () => { order.push('replayTransactionGuard') }),
      }
      const redoLogEntry = {
        id: 'log-1',
        commandId,
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
      }

      // Denied: rolls back before beforeExecute interceptors, authorizeReplay, or claimForRedo
      await expect(new CommandBus().execute(commandId, { input: {}, ctx, redoLogEntry })).rejects.toMatchObject({ status: 403 })
      expect(order).toEqual(['replayTransactionGuard', 'enforceReplayAuthorization'])
      expect(authorizeReplay).not.toHaveBeenCalled()
      expect(service.claimForRedo).not.toHaveBeenCalled()
      expect(em.rollback).toHaveBeenCalledTimes(1)

      // Allowed: runs enforceReplayAuthorization before beforeExecute and authorizeReplay after beforeExecute
      order.length = 0
      allowFeature = true
      await new CommandBus().execute(commandId, { input: {}, ctx, redoLogEntry })
      expect(order).toEqual([
        'replayTransactionGuard',
        'enforceReplayAuthorization',
        'beforeExecute',
        'authorizeReplay',
        'claimForRedo',
        'redo',
      ])
    })
  })

  describe('safe recovery replay enforcement', () => {
    it.each(['undo', 'redo'] as const)(
      'enforces replayAuthorization in safe recovery %s with the recovery transaction EM before authorizeReplay and claim',
      async (mode) => {
        const commandId = `test.safe-recovery.${mode}`
        const order: string[] = []
        const rootEm = buildTransactionalEm('safe-root')
        const txEm = buildTransactionalEm('safe-tx')
        rootEm.fork.mockReturnValue(txEm)

        const authorizeReplay = jest.fn(async () => { order.push('authorizeReplay') })
        const undo = jest.fn(async () => { order.push('undo') })
        const redo = jest.fn(async () => {
          order.push('redo')
          return { ok: true }
        })
        registerCommand({
          id: commandId,
          atomicReplay: true,
          replayAuthorization: { features: ['test.items.manage'] },
          authorizeReplay,
          execute: jest.fn(),
          undo,
          redo,
        })

        let allowFeature = false
        const userHasAllFeaturesWithEntityManager = jest.fn(async (passedEm: unknown) => {
          expect(passedEm).toBe(txEm)
          expect(txEm.isInTransaction()).toBe(true)
          order.push('enforceReplayAuthorization')
          return allowFeature
        })

        const sourceLog = {
          id: 'src-recovery-1',
          commandId,
          actorUserId: USER_ID,
          tenantId: TENANT_ID,
          organizationId: ORG_ID,
          commandPayload: { id: 'item-1' },
        }
        const actionLogService = {
          recoveryTransactionVersion: '1' as const,
          findForRecovery: jest.fn(async () => sourceLog),
          claimForUndo: jest.fn(async () => { order.push('claimForUndo'); return true }),
          claimForRedo: jest.fn(async () => { order.push('claimForRedo'); return true }),
          markUndone: jest.fn(async () => undefined),
          log: jest.fn(async () => ({ id: 'recovery-log-2' })),
        }
        const contract: SafeRecoveryContract = {
          id: 'test-contract',
          version: '1',
          normalizerVersion: '1',
          intentManifestVersion: '1',
          resultCodec: 'json/1',
          commandId,
          mode,
          realm: 'test',
          isReady: () => true,
          authorizeCurrent: jest.fn(),
          normalize: (inv) => inv.input,
          prepareInput: (inv) => inv.input,
          authorizeMutation: jest.fn(async () => undefined),
          materialize: () => [],
          validateResult: (result) => result,
          validateStage: jest.fn(),
          publishStage: jest.fn(async () => undefined),
        }

        const identity = {
          protocol: 'command-recovery/v1' as const,
          namespaceId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          operationId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
          issuanceId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
        }

        jest.spyOn(SafeCommandRecovery.prototype, 'execute').mockImplementation(async (_id, _inv, run) => {
          await run({
            operation: {
              identity,
              attempt: 1,
              owner: 'owner-1',
            } as never,
            prepare: jest.fn(async () => undefined),
            acknowledgeRollback: jest.fn(async () => undefined),
            commit: jest.fn(async () => undefined),
          })
          return { kind: 'completed', identity, attempt: 1, result: { ok: true } } as never
        })

        const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
        container.register({
          em: asValue(rootEm),
          actionLogService: asValue(actionLogService),
          rbacService: asValue({ userHasAllFeaturesWithEntityManager }),
          commandOperationLedger: asValue({
            protocol: 'command-recovery/v1',
            lockForDomain: jest.fn(async () => undefined),
          }),
          commandRecoveryPurposeKeys: asValue({}),
          commandRecoveryContracts: asValue({
            current: () => contract,
            historical: () => contract,
          }),
        })

        const invocation: SafeRecoveryInvocation = {
          commandId,
          mode,
          realm: 'test',
          sourceLogId: sourceLog.id,
          input: { id: 'item-1' },
          ctx: {
            container,
            auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: ORG_ID },
            organizationScope: null,
            selectedOrganizationId: ORG_ID,
            organizationIds: [ORG_ID],
            replayTransactionGuard: jest.fn(async () => { order.push('replayTransactionGuard') }),
          },
        }

        // Denied: fails closed with 403 and rolls back recovery tx before authorizeReplay / claim
        await expect(new CommandBus().executeSafeOperation(identity, invocation)).rejects.toMatchObject({ status: 403 })
        expect(order).toEqual(['replayTransactionGuard', 'enforceReplayAuthorization'])
        expect(authorizeReplay).not.toHaveBeenCalled()
        expect(actionLogService.claimForUndo).not.toHaveBeenCalled()
        expect(actionLogService.claimForRedo).not.toHaveBeenCalled()
        expect(txEm.rollback).toHaveBeenCalledTimes(1)

        // Allowed: passes declarative auth, runs authorizeReplay, claims, and executes replay
        order.length = 0
        allowFeature = true
        await expect(new CommandBus().executeSafeOperation(identity, invocation)).resolves.toMatchObject({ kind: 'completed' })
        expect(order).toEqual([
          'replayTransactionGuard',
          'enforceReplayAuthorization',
          'authorizeReplay',
          mode === 'undo' ? 'claimForUndo' : 'claimForRedo',
          mode,
        ])
      },
    )
  })
})
