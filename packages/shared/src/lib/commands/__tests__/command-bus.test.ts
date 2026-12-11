import { createContainer, asValue, InjectionMode } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import {
  commandRegistry,
  registerCommand,
  registerCommandLoaders,
  CommandBus,
  CommandInterceptorError,
  isCommandInterceptorError,
  withAuditCorrelation,
  getTransactionLifetime,
} from '@open-mercato/shared/lib/commands'
import {
  beginTransactionLifetime,
  completeTransactionLifetime,
} from '@open-mercato/shared/lib/commands/transaction-lifetime'
import { withAtomicFlush } from '@open-mercato/shared/lib/commands/flush'
import { resetCommandTelemetryWarningsForTests } from '@open-mercato/shared/lib/commands/command-bus'
import { registerCommandInterceptors } from '@open-mercato/shared/lib/commands/command-interceptor-store'
import type { CommandInterceptor, CommandInterceptorContext } from '@open-mercato/shared/lib/commands/command-interceptor'
import { bindMatchedApiRoutePath } from '@open-mercato/shared/lib/modules/api-route-identity'
import { registerApiRouteManifests } from '@open-mercato/shared/modules/registry'
import { recordAuthorizedApiRouteFeatures } from '@open-mercato/shared/lib/modules/api-route-metadata'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import {
  registerLoggerExtension,
  resetLoggerExtension,
  type LoggerExtensionRecord,
} from '@open-mercato/shared/lib/logger'
import {
  registerTelemetryRuntime,
  resetTelemetryRuntime,
  type TelemetryRuntime,
  type TelemetrySpan,
  type TelemetrySpanAttributes,
  type TelemetrySpanOptions,
} from '@open-mercato/shared/lib/telemetry/runtime'

describe('CommandBus', () => {
  afterEach(() => {
    commandRegistry.clear()
    registerCommandInterceptors([])
    registerApiRouteManifests([])
  })

  it('executes registered command and logs action metadata', async () => {
    const logMock = jest.fn(async () => ({ id: 'log-entry' }))
    registerCommand({
      id: 'test.command',
      execute: jest.fn(async () => ({ ok: true })),
      buildLog: jest.fn(() => ({ actionLabel: 'Test', resourceKind: 'test', resourceId: '123' })),
    })

    const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
    container.register({ actionLogService: asValue({ log: logMock }) })

    const bus = new CommandBus()
    const ctx = {
      container,
      auth: { sub: 'user-1', tenantId: 'tenant-1', orgId: null },
      organizationScope: null,
      selectedOrganizationId: null,
      organizationIds: null,
    }

    const { result, logEntry } = await bus.execute('test.command', { input: {}, ctx })

    expect(result).toEqual({ ok: true })
    expect(logMock).toHaveBeenCalledWith(
      expect.objectContaining({
        commandId: 'test.command',
        tenantId: 'tenant-1',
        actorUserId: 'user-1',
        resourceId: '123',
      })
    )
    expect(logEntry).toEqual({ id: 'log-entry' })
  })

  it('authorizes undo before claiming the log or running mutations', async () => {
    const authorizeReplay = jest.fn(async () => {
      throw new Error('replay denied')
    })
    const undo = jest.fn(async () => undefined)
    const claimForUndo = jest.fn(async () => true)
    const markUndone = jest.fn(async () => undefined)
    registerCommand({
      id: 'test.command.undo-guarded',
      execute: jest.fn(),
      authorizeReplay,
      undo,
    })

    const logEntry = {
      id: 'log-guarded',
      commandId: 'test.command.undo-guarded',
      commandPayload: { __redoInput: { id: 'record-1' } },
    }
    const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
    container.register({
      actionLogService: asValue({
        findByUndoToken: jest.fn(async () => logEntry),
        claimForUndo,
        markUndone,
      }),
    })
    const ctx = {
      container,
      auth: { sub: 'user-1', tenantId: 'tenant-1', orgId: null },
      organizationScope: null,
      selectedOrganizationId: null,
      organizationIds: null,
    }

    await expect(new CommandBus().undo('undo-token', ctx)).rejects.toThrow('replay denied')

    expect(authorizeReplay).toHaveBeenCalledWith(
      expect.objectContaining({ operation: 'undo', logEntry })
    )
    expect(claimForUndo).not.toHaveBeenCalled()
    expect(undo).not.toHaveBeenCalled()
    expect(markUndone).not.toHaveBeenCalled()
  })

  it('rechecks the command feature before claiming an undo log', async () => {
    const undo = jest.fn(async () => undefined)
    const claimForUndo = jest.fn(async () => true)
    const logEntry = {
      id: 'log-feature-guarded',
      commandId: 'test.command.feature-guarded',
      commandPayload: { __redoInput: { id: 'record-1' } },
      contextJson: { requiredFeatures: ['customers.people.manage'], requiredFeaturesResolved: true },
      tenantId: 'tenant-1',
      organizationId: null,
    }
    registerCommand({ id: 'test.command.feature-guarded', execute: jest.fn(), undo })
    const userHasAllFeatures = jest.fn(async () => false)
    const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
    container.register({
      actionLogService: asValue({
        findByUndoToken: jest.fn(async () => logEntry),
        claimForUndo,
        markUndone: jest.fn(),
      }),
      rbacService: asValue({ userHasAllFeatures }),
    })
    const ctx = {
      container,
      auth: { sub: 'user-1', tenantId: 'tenant-1', orgId: null },
      organizationScope: null,
      selectedOrganizationId: null,
      organizationIds: null,
    }

    await expect(new CommandBus().undo('undo-token', ctx)).rejects.toMatchObject({ status: 403 })

    expect(userHasAllFeatures).toHaveBeenCalledWith(
      'user-1',
      ['customers.people.manage'],
      { tenantId: 'tenant-1', organizationId: null },
    )
    expect(claimForUndo).not.toHaveBeenCalled()
    expect(undo).not.toHaveBeenCalled()
  })

  it('rechecks the command feature before claiming or executing a redo', async () => {
    const execute = jest.fn(async () => ({ ok: true }))
    const claimForRedo = jest.fn(async () => true)
    registerCommand({
      id: 'test.command.redo-feature-guarded',
      requiredFeatures: ['customers.people.manage'],
      execute,
      undo: jest.fn(),
    })
    const userHasAllFeatures = jest.fn(async () => false)
    const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
    container.register({
      actionLogService: asValue({ claimForRedo, log: jest.fn() }),
      rbacService: asValue({ userHasAllFeatures }),
    })
    const ctx = {
      container,
      auth: { sub: 'user-1', tenantId: 'tenant-1', orgId: null },
      organizationScope: null,
      selectedOrganizationId: null,
      organizationIds: null,
    }

    await expect(new CommandBus().execute('test.command.redo-feature-guarded', {
      input: { id: 'record-1' },
      ctx,
      redoLogEntry: {
        id: 'source-log',
        commandId: 'test.command.redo-feature-guarded',
        contextJson: { requiredFeatures: ['customers.people.manage'] },
        tenantId: 'tenant-1',
        organizationId: null,
      },
    })).rejects.toMatchObject({ status: 403 })

    expect(claimForRedo).not.toHaveBeenCalled()
    expect(execute).not.toHaveBeenCalled()
  })

  it('declines replay of a legacy action log with no established feature requirements', async () => {
    const claimForUndo = jest.fn(async () => true)
    const undo = jest.fn(async () => undefined)
    const logEntry = {
      id: 'legacy-log',
      commandId: 'test.command.legacy-feature-unknown',
      commandPayload: { __redoInput: { id: 'record-1' } },
      contextJson: null,
      tenantId: 'tenant-1',
      organizationId: null,
    }
    registerCommand({ id: 'test.command.legacy-feature-unknown', execute: jest.fn(), undo })
    const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
    container.register({
      actionLogService: asValue({
        findByUndoToken: jest.fn(async () => logEntry),
        claimForUndo,
        markUndone: jest.fn(),
      }),
    })
    const ctx = {
      container,
      auth: { sub: 'user-1', tenantId: 'tenant-1', orgId: null },
      organizationScope: null,
      selectedOrganizationId: null,
      organizationIds: null,
    }

    await expect(new CommandBus().undo('legacy-token', ctx)).rejects.toMatchObject({ status: 403 })

    expect(claimForUndo).not.toHaveBeenCalled()
    expect(undo).not.toHaveBeenCalled()
  })

  it.each(['hook', 'declaration'] as const)(
    'replays a historical action through its trusted %s and denies revoked access',
    async (source) => {
      const undo = jest.fn(async () => undefined)
      const execute = jest.fn(async () => ({ ok: true }))
      const claimForUndo = jest.fn(async () => true)
      const claimForRedo = jest.fn(async () => true)
      let allowed = true
      const authorizeReplay = jest.fn(async () => {
        if (!allowed) throw new Error('replay denied')
      })
      const userHasAllFeatures = jest.fn(async () => allowed)
      registerCommand({
        id: 'test.command.historical',
        ...(source === 'hook' ? { authorizeReplay } : { requiredFeatures: ['test.records.manage'] }),
        execute,
        undo,
      })
      const logEntry = {
        id: 'historical-log',
        commandId: 'test.command.historical',
        commandPayload: { __redoInput: { id: 'record-1' } },
        contextJson: null,
        tenantId: 'tenant-1',
        organizationId: null,
      }
      const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
      container.register({
        actionLogService: asValue({
          findByUndoToken: jest.fn(async () => logEntry),
          claimForUndo,
          claimForRedo,
          releaseRedoClaim: jest.fn(async () => true),
          markUndone: jest.fn(),
          log: jest.fn(),
        }),
        rbacService: asValue({ userHasAllFeatures }),
      })
      const ctx = {
        container,
        auth: { sub: 'user-1', tenantId: 'tenant-1', orgId: null },
        organizationScope: null,
        selectedOrganizationId: null,
        organizationIds: null,
      }
      const bus = new CommandBus()
      await bus.undo('historical-token', ctx)
      await bus.execute('test.command.historical', { input: {}, ctx, redoLogEntry: logEntry })
      expect(undo).toHaveBeenCalledTimes(1)
      expect(execute).toHaveBeenCalledTimes(1)
      expect(claimForUndo).toHaveBeenCalledTimes(1)
      expect(claimForRedo).toHaveBeenCalledTimes(1)

      allowed = false
      await expect(bus.undo('historical-token', ctx)).rejects.toThrow()
      await expect(bus.execute('test.command.historical', {
        input: {}, ctx, redoLogEntry: logEntry,
      })).rejects.toThrow()
      expect(undo).toHaveBeenCalledTimes(1)
      expect(execute).toHaveBeenCalledTimes(1)
      expect(claimForUndo).toHaveBeenCalledTimes(1)
      expect(claimForRedo).toHaveBeenCalledTimes(1)
    },
  )

  it('snapshots declared requirements for a command executed without an API request', async () => {
    const log = jest.fn(async () => ({ id: 'non-http-log' }))
    registerCommand({
      id: 'test.command.non-http',
      isUndoable: true,
      requiredFeatures: ['test.records.manage'],
      execute: jest.fn(async () => ({ ok: true })),
      undo: jest.fn(async () => undefined),
      buildLog: jest.fn(() => ({ resourceKind: 'test', resourceId: 'record-1' })),
    })
    const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
    container.register({ actionLogService: asValue({ log }) })
    await new CommandBus().execute('test.command.non-http', {
      input: {},
      ctx: {
        container,
        auth: { sub: 'user-1', tenantId: 'tenant-1', orgId: null },
        organizationScope: null,
        selectedOrganizationId: null,
        organizationIds: null,
      },
    })
    expect(log).toHaveBeenCalledWith(expect.objectContaining({
      context: { requiredFeatures: ['test.records.manage'], requiredFeaturesResolved: true },
    }))
  })

  it('snapshots only route feature requirements recorded by the dispatcher', async () => {
    const log = jest.fn(async () => ({ id: 'route-log' }))
    registerCommand({
      id: 'test.command.dispatched-route-feature',
      isUndoable: true,
      execute: jest.fn(async () => ({ ok: true })),
      undo: jest.fn(async () => undefined),
      buildLog: jest.fn(() => ({ resourceKind: 'test.route', resourceId: 'record-1' })),
    })
    registerApiRouteManifests([{
      moduleId: 'test',
      kind: 'legacy',
      path: '/test/flat-feature-route',
      method: 'POST',
      methods: ['POST'],
      load: async () => ({ metadata: { requireFeatures: ['test.records.manage'] } }),
    }])
    const request = new Request('http://localhost/api/test/flat-feature-route', { method: 'POST' })
    expect(bindMatchedApiRoutePath(request, '/test/flat-feature-route', {})).toBe(true)
    const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
    container.register({ actionLogService: asValue({ log }) })
    const ctx = {
      container,
      auth: { sub: 'user-1', tenantId: 'tenant-1', orgId: null },
      organizationScope: null,
      selectedOrganizationId: null,
      organizationIds: null,
      request,
    }

    await new CommandBus().execute('test.command.dispatched-route-feature', { input: {}, ctx })

    expect(log.mock.calls[0]?.[0].context).toBeUndefined()

    recordAuthorizedApiRouteFeatures(request, ['test.records.manage'])
    await new CommandBus().execute('test.command.dispatched-route-feature', { input: {}, ctx })

    expect(log).toHaveBeenCalledWith(expect.objectContaining({
      context: { requiredFeatures: ['test.records.manage'], requiredFeaturesResolved: true },
    }))
  })

  it('authorizes redo before snapshots, mutations, or log writes', async () => {
    const authorizeReplay = jest.fn(async () => {
      throw new Error('redo denied')
    })
    const prepare = jest.fn(async () => ({ before: { value: 'before' } }))
    const execute = jest.fn(async () => ({ ok: true }))
    const undo = jest.fn(async () => undefined)
    const log = jest.fn(async () => ({ id: 'unexpected-log' }))
    registerCommand({
      id: 'test.command.redo-guarded',
      prepare,
      execute,
      authorizeReplay,
      undo,
    })

    const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
    container.register({ actionLogService: asValue({ log }) })
    const ctx = {
      container,
      auth: { sub: 'user-1', tenantId: 'tenant-1', orgId: null },
      organizationScope: null,
      selectedOrganizationId: null,
      organizationIds: null,
    }

    await expect(
      new CommandBus().execute('test.command.redo-guarded', {
        input: { id: 'record-1' },
        ctx,
        redoLogEntry: { id: 'source-log', commandId: 'test.command.redo-guarded' },
      })
    ).rejects.toThrow('redo denied')

    expect(authorizeReplay).toHaveBeenCalledWith(
      expect.objectContaining({ operation: 'redo' })
    )
    expect(prepare).not.toHaveBeenCalled()
    expect(execute).not.toHaveBeenCalled()
    expect(log).not.toHaveBeenCalled()
  })

  it.each([
    ['auth.users.create', 'Password-bearing user create'],
    ['auth.users.update', 'Password-bearing user update'],
  ])('persists %s as audit-only without credentials, hashes, payload, or undo token', async (commandId, actionLabel) => {
    const log = jest.fn(async (entry: Record<string, unknown>) => ({ id: 'log-sensitive', ...entry }))
    registerCommand({
      id: commandId,
      execute: jest.fn(async () => ({ ok: true })),
      undo: jest.fn(async () => undefined),
      buildLog: jest.fn(() => ({
        replayable: false,
        actionLabel,
        resourceKind: 'auth.user',
        resourceId: 'user-1',
        snapshotAfter: { email: 'person@example.com' },
        payload: {
          undo: {
            after: {
              passwordHash: '$2b$10$persisted-hash-must-not-survive',
            },
          },
        },
      })),
    })

    const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
    container.register({ actionLogService: asValue({ log }) })
    const ctx = {
      container,
      auth: { sub: 'user-1', tenantId: 'tenant-1', orgId: null },
      organizationScope: null,
      selectedOrganizationId: null,
      organizationIds: null,
    }

    await new CommandBus().execute(commandId, {
      input: { password: 'plain-text-secret' },
      ctx,
    })

    const persisted = log.mock.calls[0]?.[0]
    expect(persisted.undoToken).toBeUndefined()
    expect(persisted.commandPayload).toBeUndefined()
    const persistedJson = JSON.stringify(persisted)
    expect(persistedJson).not.toContain('plain-text-secret')
    expect(persistedJson).not.toContain('persisted-hash-must-not-survive')
    expect(persistedJson).not.toContain('passwordHash')
  })

  it('persists a redacted redoInput without dropping the undo token', async () => {
    // A credential-bearing create must keep the secret out of `action_logs`
    // WITHOUT losing undo: undoing a create only deletes the row, so suppressing
    // the whole entry (`replayable: false`) would remove a safe affordance.
    const log = jest.fn(async (entry: Record<string, unknown>) => ({ id: 'log-redacted', ...entry }))
    registerCommand({
      id: 'test.command.redacted-input',
      execute: jest.fn(async () => ({ ok: true })),
      undo: jest.fn(async () => undefined),
      buildLog: jest.fn(() => ({
        redoInput: { email: 'person@example.com' },
        actionLabel: 'Create user',
        resourceKind: 'auth.user',
        resourceId: 'user-1',
        payload: { undo: { after: { id: 'user-1', email: 'person@example.com' } } },
      })),
    })

    const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
    container.register({ actionLogService: asValue({ log }) })

    await new CommandBus().execute('test.command.redacted-input', {
      input: { email: 'person@example.com', password: 'plain-text-secret' },
      ctx: {
        container,
        auth: { sub: 'user-1', tenantId: 'tenant-1', orgId: null },
        organizationScope: null,
        selectedOrganizationId: null,
        organizationIds: null,
      },
    })

    const persisted = log.mock.calls[0]?.[0] as Record<string, unknown>
    const commandPayload = persisted.commandPayload as Record<string, unknown>
    expect(typeof persisted.undoToken).toBe('string')
    expect(commandPayload.__redoInput).toEqual({ email: 'person@example.com' })
    expect(JSON.stringify(persisted)).not.toContain('plain-text-secret')
  })

  it('records the system actor marker when a trusted command has no auth actor', async () => {
    const logMock = jest.fn(async () => ({ id: 'system-log-entry' }))
    registerCommand({
      id: 'test.system-command',
      execute: jest.fn(async () => ({ ok: true })),
      buildLog: jest.fn(() => ({ actionLabel: 'System test', resourceKind: 'test', resourceId: 'system-123' })),
    })

    const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
    container.register({ actionLogService: asValue({ log: logMock }) })

    const bus = new CommandBus()
    const ctx = {
      container,
      auth: null,
      organizationScope: null,
      selectedOrganizationId: null,
      organizationIds: null,
      systemActor: true,
    }

    await bus.execute('test.system-command', { input: {}, ctx })

    expect(logMock).toHaveBeenCalledWith(
      expect.objectContaining({
        actorUserId: undefined,
        context: { systemActor: 'system:command' },
      })
    )
  })

  it('passes captureAfter snapshot to buildLog as snapshots.after', async () => {
    const logMock = jest.fn(async () => ({ id: 'log-entry-2' }))
    const buildLogMock = jest.fn(() => ({
      actionLabel: 'Test with capture',
      resourceKind: 'test',
      resourceId: '456',
    }))

    registerCommand({
      id: 'test.command.with-capture',
      prepare: jest.fn(async () => ({ before: { state: 'before-snapshot' } })),
      execute: jest.fn(async () => ({ id: 'result-123' })),
      captureAfter: jest.fn(async (_input, result) => ({ state: 'after-snapshot', resultId: result.id })),
      buildLog: buildLogMock,
    })

    const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
    container.register({ actionLogService: asValue({ log: logMock }) })

    const bus = new CommandBus()
    const ctx = {
      container,
      auth: { sub: 'user-2', tenantId: 'tenant-2', orgId: null },
      organizationScope: null,
      selectedOrganizationId: null,
      organizationIds: null,
    }

    await bus.execute('test.command.with-capture', { input: { foo: 'bar' }, ctx })

    // Verify buildLog received both before and after snapshots
    expect(buildLogMock).toHaveBeenCalledWith(
      expect.objectContaining({
        snapshots: {
          before: { state: 'before-snapshot' },
          after: { state: 'after-snapshot', resultId: 'result-123' },
        },
      })
    )
  })

  it('defers opted-in before snapshots until after the transactional write guard', async () => {
    const calls: string[] = []
    const transactionalEm = { id: 'transaction-em' }
    const buildLogMock = jest.fn(() => ({
      actionLabel: 'Transaction snapshot',
      resourceKind: 'test',
      resourceId: 'transactional',
    }))
    const prepare = jest.fn(async (_input, ctx) => {
      calls.push('prepare')
      expect(ctx.transactionalEm).toBe(transactionalEm)
      return { before: { state: 'locked-before' } }
    })

    registerCommand({
      id: 'test.command.transactional-snapshot',
      prepare,
      prepareSnapshotInsideTransaction: true,
      execute: jest.fn(async (_input, ctx) => {
        calls.push('execute')
        await ctx.beforeTransactionalWrite?.(transactionalEm as never)
        calls.push('mutate')
        return { ok: true }
      }),
      buildLog: buildLogMock,
    })

    const logMock = jest.fn(async () => ({ id: 'transaction-log' }))
    const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
    container.register({ actionLogService: asValue({ log: logMock }) })
    const bus = new CommandBus()
    const ctx = {
      container,
      auth: { sub: 'user-transaction', tenantId: 'tenant-transaction', orgId: null },
      organizationScope: null,
      selectedOrganizationId: null,
      organizationIds: null,
      beforeTransactionalWrite: jest.fn(async () => {
        calls.push('lock')
      }),
    }

    await bus.execute('test.command.transactional-snapshot', { input: {}, ctx })

    expect(calls).toEqual(['execute', 'lock', 'prepare', 'mutate'])
    expect(prepare).toHaveBeenCalledTimes(1)
    expect(buildLogMock).toHaveBeenCalledWith(expect.objectContaining({
      snapshots: { before: { state: 'locked-before' }, after: undefined },
    }))
  })

  it('loads a command file lazily before execution', async () => {
    const execute = jest.fn(async () => ({ ok: true }))
    registerCommandLoaders([
      {
        moduleId: 'test',
        id: 'test.command.lazy',
        key: 'test:commands:lazy',
        load: async () => {
          registerCommand({
            id: 'test.command.lazy',
            execute,
          })
        },
      },
    ])

    const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
    const bus = new CommandBus()
    const ctx = {
      container,
      auth: { sub: 'user-3', tenantId: 'tenant-3', orgId: null },
      organizationScope: null,
      selectedOrganizationId: null,
      organizationIds: null,
    }

    expect(commandRegistry.get('test.command.lazy')).toBeNull()

    const { result } = await bus.execute('test.command.lazy', { input: {}, ctx })

    expect(result).toEqual({ ok: true })
    expect(execute).toHaveBeenCalledTimes(1)
  })

  it('merges command interceptor beforeExecute returned metadata.logContext into logged context with correct precedence', async () => {
    const logMock = jest.fn(async () => ({ id: 'log-entry' }))
    registerCommand({
      id: 'test.command.interceptor-context',
      execute: jest.fn(async () => ({ ok: true })),
      buildLog: jest.fn(() => ({
        actionLabel: 'Test',
        resourceKind: 'test',
        resourceId: '123',
        context: {
          original: 'buildlog-original-value',
          interceptorOverridden: 'buildlog-takes-precedence',
        },
      })),
    })

    registerCommandInterceptors([
      {
        moduleId: 'test-module',
        interceptors: [
          {
            id: 'test-interceptor-priority-2',
            targetCommand: 'test.command.*',
            priority: 60, // runs second
            beforeExecute: async () => ({
              ok: true,
              metadata: {
                logContext: {
                  ip: '127.0.0.1',
                  requestId: 'req-second',
                  interceptorOverlap: 'second-wins',
                },
              },
            }),
          },
          {
            id: 'test-interceptor-priority-1',
            targetCommand: 'test.command.*',
            priority: 40, // runs first
            beforeExecute: async () => ({
              ok: true,
              metadata: {
                logContext: {
                  requestId: 'req-first',
                  interceptorOverlap: 'first-loss',
                  baseOverridden: 'interceptor-wins-over-base',
                  interceptorOverridden: 'interceptor-loss-to-buildlog',
                },
              },
            }),
          },
        ],
      },
    ])

    const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
    container.register({ actionLogService: asValue({ log: logMock }) })

    const bus = new CommandBus()
    const ctx = {
      container,
      auth: { sub: 'user-1', tenantId: 'tenant-1', orgId: null },
      organizationScope: null,
      selectedOrganizationId: null,
      organizationIds: null,
    }

    await bus.execute('test.command.interceptor-context', {
      input: {},
      ctx,
      metadata: {
        context: {
          original: 'base-original-value', // will be overridden by buildLog
          baseOverridden: 'base-original-to-be-overridden',
          untouched: 'base-untouched',
        },
      },
    })

    expect(logMock).toHaveBeenCalledWith(
      expect.objectContaining({
        context: {
          untouched: 'base-untouched',
          baseOverridden: 'interceptor-wins-over-base',
          requestId: 'req-second',
          interceptorOverlap: 'second-wins',
          ip: '127.0.0.1',
          original: 'buildlog-original-value',
          interceptorOverridden: 'buildlog-takes-precedence',
        },
      })
    )
  })

  it('does not promote a generic interceptor metadata.context key into the logged context', async () => {
    const logMock = jest.fn(async () => ({ id: 'log-entry' }))
    registerCommand({
      id: 'test.command.private-metadata',
      execute: jest.fn(async () => ({ ok: true })),
      buildLog: jest.fn(() => ({
        actionLabel: 'Test',
        resourceKind: 'test',
        resourceId: '123',
      })),
    })

    registerCommandInterceptors([
      {
        moduleId: 'test-module',
        interceptors: [
          {
            id: 'test-interceptor-private-metadata',
            targetCommand: 'test.command.*',
            beforeExecute: async () => ({
              ok: true,
              // `context` here is the interceptor's own after-hook state, not audit input.
              metadata: { context: { internalHandle: 'must-stay-private' } },
            }),
          },
        ],
      },
    ])

    const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
    container.register({ actionLogService: asValue({ log: logMock }) })

    await new CommandBus().execute('test.command.private-metadata', {
      input: {},
      ctx: {
        container,
        auth: { sub: 'user-1', tenantId: 'tenant-1', orgId: null },
        organizationScope: null,
        selectedOrganizationId: null,
        organizationIds: null,
      },
      metadata: { context: { untouched: 'base-untouched' } },
    })

    expect(logMock).toHaveBeenCalledWith(
      expect.objectContaining({ context: { untouched: 'base-untouched' } })
    )
  })

  // Agent Identity & On-Behalf-Of (Wave 4 P2): when ctx.runAs is set the SAME
  // audit path attributes the write to the agent principal on behalf of the human,
  // sourced 'agent' — not a parallel audit route.
  it('stamps actorUserId=agent + onBehalfOfUserId=human + source=agent when ctx.runAs is set', async () => {
    const logMock = jest.fn(async () => ({ id: 'log-runas' }))
    registerCommand({
      id: 'test.command.runas',
      execute: jest.fn(async () => ({ ok: true })),
      buildLog: jest.fn(() => ({ actionLabel: 'Agent write', resourceKind: 'deal', resourceId: 'deal-9' })),
    })

    const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
    container.register({ actionLogService: asValue({ log: logMock }) })

    const bus = new CommandBus()
    const ctx = {
      container,
      // The invoking human still carries the JWT auth, but runAs overrides the actor.
      auth: { sub: 'human-1', tenantId: 'tenant-1', orgId: 'org-1' },
      organizationScope: null,
      selectedOrganizationId: 'org-1',
      organizationIds: ['org-1'],
      runAs: { actorUserId: 'agent-user-1', onBehalfOfUserId: 'human-1', source: 'agent' as const },
    }

    await bus.execute('test.command.runas', { input: {}, ctx })

    expect(logMock).toHaveBeenCalledWith(
      expect.objectContaining({
        commandId: 'test.command.runas',
        actorUserId: 'agent-user-1',
        onBehalfOfUserId: 'human-1',
        context: expect.objectContaining({ source: 'agent' }),
      })
    )
  })

  describe('auditCorrelation', () => {
    async function runWithCorrelation(
      commandId: string,
      auditCorrelation: Record<string, unknown> | undefined,
      metadataContext?: Record<string, unknown>,
    ): Promise<Record<string, unknown>> {
      const logMock = jest.fn(async () => ({ id: 'log-correlation' }))
      registerCommand({
        id: commandId,
        execute: jest.fn(async () => ({ ok: true })),
        buildLog: jest.fn(() => ({ actionLabel: 'Correlated', resourceKind: 'test', resourceId: '1' })),
      })
      const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
      container.register({ actionLogService: asValue({ log: logMock }) })
      await new CommandBus().execute(commandId, {
        input: {},
        ctx: {
          container,
          auth: { sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1' },
          organizationScope: null,
          selectedOrganizationId: 'org-1',
          organizationIds: ['org-1'],
          auditCorrelation: auditCorrelation as Record<string, string> | undefined,
        },
        metadata: metadataContext ? { context: metadataContext } : undefined,
      })
      return logMock.mock.calls[0][0] as Record<string, unknown>
    }

    it('merges ctx.auditCorrelation into context.correlation', async () => {
      const payload = await runWithCorrelation('test.correlation.merge', { agentRunId: 'run-1', proposalId: 'prop-1' })
      expect(payload.context).toEqual({ correlation: { agentRunId: 'run-1', proposalId: 'prop-1' } })
    })

    it('keeps existing context and correlation keys instead of overwriting them', async () => {
      const payload = await runWithCorrelation(
        'test.correlation.no-overwrite',
        { agentRunId: 'run-new', proposalId: 'prop-1', source: 'evil' },
        { source: 'api', correlation: { agentRunId: 'run-existing' } },
      )
      expect(payload.context).toEqual({
        source: 'api',
        correlation: { agentRunId: 'run-existing', proposalId: 'prop-1', source: 'evil' },
      })
    })

    it('drops non-string values and leaves the context untouched when nothing remains', async () => {
      const payload = await runWithCorrelation(
        'test.correlation.non-string',
        { agentRunId: 42, nested: { id: 'x' }, empty: '' },
        { untouched: true },
      )
      expect(payload.context).toEqual({ untouched: true })
    })

    it('does not replace a non-object correlation value', async () => {
      const payload = await runWithCorrelation(
        'test.correlation.scalar',
        { agentRunId: 'run-1' },
        { correlation: 'legacy' },
      )
      expect(payload.context).toEqual({ correlation: 'legacy' })
    })

    it('omits correlation when no auditCorrelation is provided', async () => {
      const payload = await runWithCorrelation('test.correlation.absent', undefined)
      expect(payload.context).toBeUndefined()
    })

    it('merges the ambient correlation when no explicit correlation is provided', async () => {
      const payload = await withAuditCorrelation({ agentRunId: 'run-ambient' }, () =>
        runWithCorrelation('test.correlation.ambient', undefined),
      )
      expect(payload.context).toEqual({ correlation: { agentRunId: 'run-ambient' } })
    })

    it('ranks existing context keys over explicit correlation over the ambient scope', async () => {
      const payload = await withAuditCorrelation(
        { agentRunId: 'run-ambient', proposalId: 'prop-ambient', workflowInstanceId: 'wf-ambient' },
        () =>
          runWithCorrelation(
            'test.correlation.precedence',
            { proposalId: 'prop-explicit', correlationId: 'corr-explicit' },
            { correlation: { workflowInstanceId: 'wf-existing' } },
          ),
      )
      expect(payload.context).toEqual({
        correlation: {
          workflowInstanceId: 'wf-existing',
          proposalId: 'prop-explicit',
          correlationId: 'corr-explicit',
          agentRunId: 'run-ambient',
        },
      })
    })

    it('does not leak an ambient correlation into writes outside the scope', async () => {
      await withAuditCorrelation({ agentRunId: 'run-scoped' }, async () => undefined)
      const payload = await runWithCorrelation('test.correlation.outside-scope', undefined)
      expect(payload.context).toBeUndefined()
    })
  })

  it('does not set onBehalfOfUserId for ordinary (non-runAs) human writes — additive default', async () => {
    const logMock = jest.fn(async () => ({ id: 'log-plain' }))
    registerCommand({
      id: 'test.command',
      execute: jest.fn(async () => ({ ok: true })),
      buildLog: jest.fn(() => ({ actionLabel: 'Plain', resourceKind: 'test', resourceId: '7' })),
    })

    const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
    container.register({ actionLogService: asValue({ log: logMock }) })

    const bus = new CommandBus()
    const ctx = {
      container,
      auth: { sub: 'user-1', tenantId: 'tenant-1', orgId: null },
      organizationScope: null,
      selectedOrganizationId: null,
      organizationIds: null,
    }

    await bus.execute('test.command', { input: {}, ctx })

    const payload = logMock.mock.calls[0][0] as Record<string, unknown>
    expect(payload.actorUserId).toBe('user-1')
    expect(payload.onBehalfOfUserId).toBeUndefined()
  })

  describe('interceptor rejections', () => {
    it('passes the original request to beforeExecute for preflight version checks', async () => {
      registerCommand({ id: 'test.request-context', execute: jest.fn(async () => ({ ok: true })) })
      const beforeExecute = jest.fn(async (_input: unknown, context: { request?: Request | null }) => {
        expect(context.request?.headers.get('x-om-ext-optimistic-lock-expected-updated-at')).toBe('2026-09-29T11:00:00.000Z')
        return { ok: false, status: 422 }
      })
      registerCommandInterceptors([{ moduleId: 'test', interceptors: [{
        id: 'test.request-context-interceptor', targetCommand: 'test.request-context', beforeExecute,
      }] }])
      const request = new Request('http://localhost/test', { headers: { 'x-om-ext-optimistic-lock-expected-updated-at': '2026-09-29T11:00:00.000Z' } })
      const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
      const bus = new CommandBus()
      await expect(bus.execute('test.request-context', { input: {}, ctx: {
        container,
        auth: { sub: 'user-1', tenantId: 'tenant-1', orgId: null },
        organizationScope: null,
        selectedOrganizationId: null,
        organizationIds: null,
        request,
      } })).rejects.toMatchObject({ status: 422 })
      expect(beforeExecute).toHaveBeenCalledTimes(1)
    })

    it('passes request and organization scope to both execution lifecycle hooks', async () => {
      registerCommand({ id: 'test.lifecycle-context', execute: async () => ({ ok: true }) })
      const request = new Request('http://localhost/test')
      const organizationScope = { selectedId: 'parent', filterIds: ['parent', 'child'], allowedIds: ['parent', 'child'], tenantId: 'tenant-1' }
      const beforeExecute = jest.fn(async (_input: unknown, context: CommandInterceptorContext) => {
        expect(context.request).toBe(request)
        expect(context.organizationScope).toBe(organizationScope)
        return { ok: true }
      })
      const afterExecute = jest.fn(async (_input: unknown, _result: unknown, context: CommandInterceptorContext) => {
        expect(context.request).toBe(request)
        expect(context.organizationScope).toBe(organizationScope)
      })
      registerCommandInterceptors([{ moduleId: 'test', interceptors: [{
        id: 'test.lifecycle-context-interceptor', targetCommand: 'test.lifecycle-context', beforeExecute, afterExecute,
      }] }])
      await new CommandBus().execute('test.lifecycle-context', { input: {}, ctx: {
        container: createContainer({ injectionMode: InjectionMode.CLASSIC }),
        auth: { sub: 'user-1', tenantId: 'tenant-1', orgId: 'parent' },
        organizationScope, selectedOrganizationId: 'parent', organizationIds: ['parent', 'child'], request,
      } })
      expect(beforeExecute).toHaveBeenCalledTimes(1)
      expect(afterExecute).toHaveBeenCalledTimes(1)
    })

    const blockingInterceptor = (result: Record<string, unknown>): CommandInterceptor => ({
      id: 'test.block',
      targetCommand: 'test.*',
      beforeExecute: async () => result,
    })

    const runBlockedCommand = async (interceptor: CommandInterceptor) => {
      const execute = jest.fn(async () => ({ ok: true }))
      registerCommand({ id: 'test.command.blocked', execute })
      registerCommandInterceptors([{ moduleId: 'test', interceptors: [interceptor] }])

      const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
      const bus = new CommandBus()
      const ctx = {
        container,
        auth: { sub: 'user-4', tenantId: 'tenant-4', orgId: null },
        organizationScope: null,
        selectedOrganizationId: null,
        organizationIds: null,
      }

      const error = await bus.execute('test.command.blocked', { input: {}, ctx }).catch((e: unknown) => e)
      return { error, execute }
    }

    it('forwards the interceptor status and derived body onto the thrown error', async () => {
      const { error, execute } = await runBlockedCommand(
        blockingInterceptor({ ok: false, message: 'Missing required fields: VAT id', status: 422 }),
      )

      expect(isCommandInterceptorError(error)).toBe(true)
      expect((error as { status?: number }).status).toBe(422)
      expect((error as { body?: Record<string, unknown> }).body).toEqual({
        error: 'Missing required fields: VAT id',
      })
      expect(execute).not.toHaveBeenCalled()
    })

    it('forwards an explicit interceptor body verbatim', async () => {
      const body = { error: 'Blocked', missingFields: ['vatId'] }
      const { error } = await runBlockedCommand(
        blockingInterceptor({ ok: false, message: 'Blocked', status: 409, body }),
      )

      expect((error as { status?: number }).status).toBe(409)
      expect((error as { body?: Record<string, unknown> }).body).toEqual(body)
    })

    it('leaves status and body undefined when the interceptor supplies no status', async () => {
      const { error } = await runBlockedCommand(blockingInterceptor({ ok: false, message: 'Blocked' }))

      expect(isCommandInterceptorError(error)).toBe(true)
      expect((error as Error).message).toBe('Blocked')
      expect((error as { status?: number }).status).toBeUndefined()
      expect((error as { body?: unknown }).body).toBeUndefined()
    })
  })

  describe('telemetry instrumentation', () => {
    type RecordedSpan = {
      name: string
      options?: TelemetrySpanOptions
      attributes: TelemetrySpanAttributes
      parentName: string | null
      ended: boolean
    }

    const makeCtx = (extra: Record<string, unknown> = {}) => {
      const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
      container.register({
        actionLogService: asValue({
          log: jest.fn(async () => ({ id: 'log-1' })),
        }),
        ...extra,
      })
      return {
        container,
        auth: { sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1' },
        organizationScope: null,
        selectedOrganizationId: 'org-1',
        organizationIds: null,
      }
    }

    const createFakeTelemetry = (overrides: Partial<TelemetryRuntime> = {}) => {
      const spans: RecordedSpan[] = []
      const activeStack: RecordedSpan[] = []
      const recordHistogram = (overrides.recordHistogram as jest.Mock | undefined) ?? jest.fn()
      const withSpan = jest.fn(
        <T,>(name: string, fn: (span: TelemetrySpan) => T, options?: TelemetrySpanOptions): T => {
          const entry: RecordedSpan = {
            name,
            options,
            attributes: { ...(options?.attributes ?? {}) },
            parentName: activeStack.length > 0 ? activeStack[activeStack.length - 1]!.name : null,
            ended: false,
          }
          spans.push(entry)
          activeStack.push(entry)
          const span: TelemetrySpan = {
            setAttributes(attrs) {
              Object.assign(entry.attributes, attrs)
            },
          }
          const finish = () => {
            entry.ended = true
            activeStack.pop()
          }
          try {
            const out = fn(span)
            if (out && typeof (out as PromiseLike<unknown>).then === 'function') {
              return (out as unknown as Promise<unknown>).finally(finish) as unknown as T
            }
            finish()
            return out
          } catch (err) {
            finish()
            throw err
          }
        },
      )

      const runtime: TelemetryRuntime = {
        canUseGlobalTracePropagation: () => false,
        captureTraceContext: () => ({}),
        continueTrace: (_carrier, _name, fn) => fn(),
        withSpan,
        recordHistogram,
        recordHttpDuration: jest.fn(),
        reportError: jest.fn(),
        shutdown: jest.fn(async () => undefined),
        ...overrides,
      }

      return { runtime, spans, activeStack, withSpan, recordHistogram }
    }

    const mockPerformanceNow = (values: number[]) => {
      let index = 0
      return jest.spyOn(performance, 'now').mockImplementation(() => {
        const value = values[Math.min(index, values.length - 1)]
        index += 1
        return value
      })
    }

    const buildTransactionalEm = () => {
      let inTx = false
      return {
        isInTransaction: () => inTx,
        begin: jest.fn(async () => { inTx = true }),
        commit: jest.fn(async () => { inTx = false }),
        rollback: jest.fn(async () => { inTx = false }),
        flush: jest.fn(async () => undefined),
        getUnitOfWork: () => ({
          computeChangeSets: () => undefined,
          getChangeSets: () => [],
        }),
      } as unknown as EntityManager
    }

    afterEach(() => {
      resetTelemetryRuntime()
      resetCommandTelemetryWarningsForTests()
      resetLoggerExtension()
      jest.restoreAllMocks()
    })

    it('emits an internal span and duration histogram in seconds for a successful execute', async () => {
      const { runtime, spans, recordHistogram } = createFakeTelemetry()
      registerTelemetryRuntime(runtime)
      mockPerformanceNow([100, 350])

      registerCommand({
        id: 'customers.people.create',
        execute: jest.fn(async () => ({ id: 'person-1' })),
      })

      const res = await new CommandBus().execute('customers.people.create', {
        input: { name: 'Ada' },
        ctx: makeCtx(),
      })

      expect(res.result).toEqual({ id: 'person-1' })
      expect(spans).toHaveLength(1)
      expect(spans[0]).toMatchObject({
        name: 'command customers.people.create',
        options: {
          kind: 'internal',
          attributes: {
            'command.id': 'customers.people.create',
            'command.mode': 'execute',
          },
        },
        ended: true,
      })
      expect(recordHistogram).toHaveBeenCalledTimes(1)
      expect(recordHistogram).toHaveBeenCalledWith(
        'om.command.duration',
        0.25,
        {
          'command.id': 'customers.people.create',
          'command.mode': 'execute',
          outcome: 'ok',
        },
        's',
      )
    })

    it('records outcome=error, sets span-only error.type, and rethrows throwing handlers unchanged', async () => {
      const { runtime, spans, recordHistogram } = createFakeTelemetry()
      registerTelemetryRuntime(runtime)
      mockPerformanceNow([10, 60, 100, 140, 200, 230, 250, 270, 300, 320])

      const conflictErr = new CrudHttpError(409, { error: 'stale_record' })
      registerCommand({
        id: 'test.telemetry.conflict',
        execute: jest.fn(async () => { throw conflictErr }),
      })
      const boomErr = new TypeError('bad field')
      registerCommand({
        id: 'test.telemetry.type-error',
        execute: jest.fn(async () => { throw boomErr }),
      })
      registerCommand({
        id: 'test.telemetry.interceptor-blocked',
        execute: jest.fn(async () => ({ ok: true })),
      })
      registerCommand({
        id: 'test.telemetry.interceptor-blocked-no-status',
        execute: jest.fn(async () => ({ ok: true })),
      })
      registerCommand({
        id: 'test.telemetry.non-error',
        execute: jest.fn(async () => { throw 'raw-string-error' }),
      })
      registerCommandInterceptors([{
        moduleId: 'test',
        interceptors: [
          {
            id: 'test.telemetry.blocker',
            targetCommand: 'test.telemetry.interceptor-blocked',
            beforeExecute: async () => ({ ok: false, message: 'blocked', status: 422 }),
          },
          {
            id: 'test.telemetry.blocker-no-status',
            targetCommand: 'test.telemetry.interceptor-blocked-no-status',
            beforeExecute: async () => ({ ok: false, message: 'blocked without status' }),
          },
        ],
      }])

      const bus = new CommandBus()
      await expect(bus.execute('test.telemetry.conflict', { input: {}, ctx: makeCtx() })).rejects.toBe(conflictErr)
      await expect(bus.execute('test.telemetry.type-error', { input: {}, ctx: makeCtx() })).rejects.toBe(boomErr)
      await expect(bus.execute('test.telemetry.interceptor-blocked', { input: {}, ctx: makeCtx() })).rejects.toThrow('blocked')
      await expect(bus.execute('test.telemetry.interceptor-blocked-no-status', { input: {}, ctx: makeCtx() })).rejects.toThrow('blocked without status')
      await expect(bus.execute('test.telemetry.non-error', { input: {}, ctx: makeCtx() })).rejects.toBe('raw-string-error')

      expect(spans.map((s) => s.attributes['error.type'])).toEqual([
        'http_409',
        'TypeError',
        'http_422',
        'command_interceptor_error',
        'unknown_error',
      ])
      expect(recordHistogram).toHaveBeenCalledTimes(5)
      for (const [, , labels, unit] of recordHistogram.mock.calls) {
        expect(labels).toMatchObject({ 'command.mode': 'execute', outcome: 'error' })
        expect(labels).not.toHaveProperty('error.type')
        expect(unit).toBe('s')
      }
    })

    it('records command.mode=redo when options.redoLogEntry is set', async () => {
      const { runtime, spans, recordHistogram } = createFakeTelemetry()
      registerTelemetryRuntime(runtime)
      mockPerformanceNow([10, 90])

      registerCommand({
        id: 'test.telemetry.redo',
        requiredFeatures: [],
        execute: jest.fn(async () => ({ redone: true })),
      })

      const redoLogEntry = {
        id: 'source-log-1',
        commandId: 'test.telemetry.redo',
        commandPayload: { value: 1 },
        tenantId: 'tenant-1',
        organizationId: 'org-1',
      } as never

      const res = await new CommandBus().execute('test.telemetry.redo', {
        input: { value: 1 },
        ctx: makeCtx({
          actionLogService: asValue({
            claimForRedo: jest.fn(async () => true),
            log: jest.fn(async () => ({ id: 'redo-log-2' })),
          }),
        }),
        redoLogEntry,
      })

      expect(res.result).toEqual({ redone: true })
      expect(spans[0]).toMatchObject({
        name: 'command test.telemetry.redo',
        attributes: { 'command.id': 'test.telemetry.redo', 'command.mode': 'redo' },
      })
      expect(recordHistogram).toHaveBeenCalledWith(
        'om.command.duration',
        0.08,
        { 'command.id': 'test.telemetry.redo', 'command.mode': 'redo', outcome: 'ok' },
        's',
      )
    })

    it('records command.mode=undo on undo() including non-undoable registered commands', async () => {
      const { runtime, spans, recordHistogram } = createFakeTelemetry()
      registerTelemetryRuntime(runtime)
      mockPerformanceNow([100, 220, 300, 315])

      const undoFn = jest.fn(async () => undefined)
      registerCommand({
        id: 'test.telemetry.undoable',
        requiredFeatures: [],
        execute: jest.fn(async () => ({ ok: true })),
        undo: undoFn,
      })
      registerCommand({
        id: 'test.telemetry.not-undoable',
        execute: jest.fn(async () => ({ ok: true })),
      })

      const bus = new CommandBus()
      await bus.undo(
        'undo-tok-1',
        makeCtx({
          actionLogService: asValue({
            findByUndoToken: jest.fn(async () => ({
              id: 'log-undo-1',
              commandId: 'test.telemetry.undoable',
              commandPayload: { id: 'r1' },
              tenantId: 'tenant-1',
              organizationId: 'org-1',
            })),
            claimForUndo: jest.fn(async () => true),
            markUndone: jest.fn(async () => undefined),
          }),
        }),
      )

      expect(undoFn).toHaveBeenCalledTimes(1)
      expect(spans[0]).toMatchObject({
        name: 'command test.telemetry.undoable',
        attributes: { 'command.id': 'test.telemetry.undoable', 'command.mode': 'undo' },
      })
      expect(recordHistogram).toHaveBeenNthCalledWith(
        1,
        'om.command.duration',
        0.12,
        { 'command.id': 'test.telemetry.undoable', 'command.mode': 'undo', outcome: 'ok' },
        's',
      )

      await expect(
        bus.undo(
          'undo-tok-2',
          makeCtx({
            actionLogService: asValue({
              findByUndoToken: jest.fn(async () => ({
                id: 'log-undo-2',
                commandId: 'test.telemetry.not-undoable',
                commandPayload: {},
                tenantId: 'tenant-1',
                organizationId: 'org-1',
              })),
            }),
          }),
        ),
      ).rejects.toThrow('Command test.telemetry.not-undoable is not undoable')

      expect(spans[1]).toMatchObject({
        name: 'command test.telemetry.not-undoable',
        attributes: {
          'command.id': 'test.telemetry.not-undoable',
          'command.mode': 'undo',
          'error.type': 'Error',
        },
      })
      expect(recordHistogram).toHaveBeenNthCalledWith(
        2,
        'om.command.duration',
        0.015,
        { 'command.id': 'test.telemetry.not-undoable', 'command.mode': 'undo', outcome: 'error' },
        's',
      )
    })

    it('emits no span or histogram carrying raw IDs for unknown commands or missing undo tokens', async () => {
      const { runtime, spans, recordHistogram } = createFakeTelemetry()
      registerTelemetryRuntime(runtime)

      const bus = new CommandBus()
      await expect(
        bus.execute('unregistered.arbitrary.user_input_12345', { input: {}, ctx: makeCtx() }),
      ).rejects.toThrow('Command handler not registered')

      await expect(
        bus.undo(
          'expired-token',
          makeCtx({
            actionLogService: asValue({
              findByUndoToken: jest.fn(async () => null),
            }),
          }),
        ),
      ).rejects.toThrow('Undo token expired or not found')

      await expect(
        bus.undo(
          'token-with-unknown-command',
          makeCtx({
            actionLogService: asValue({
              findByUndoToken: jest.fn(async () => ({
                id: 'log-unknown',
                commandId: 'unregistered.from.db_999',
                commandPayload: {},
              })),
            }),
          }),
        ),
      ).rejects.toThrow('Command handler not registered')

      expect(spans).toHaveLength(0)
      expect(recordHistogram).not.toHaveBeenCalled()
    })

    it('nests spans and records independent histogram points for re-entrant nested commands', async () => {
      const { runtime, spans, recordHistogram } = createFakeTelemetry()
      registerTelemetryRuntime(runtime)
      mockPerformanceNow([100, 120, 170, 250])

      const bus = new CommandBus()
      registerCommand({
        id: 'test.telemetry.inner',
        execute: jest.fn(async () => ({ inner: true })),
      })
      registerCommand({
        id: 'test.telemetry.outer',
        execute: jest.fn(async (_input, ctx) => {
          await bus.execute('test.telemetry.inner', { input: {}, ctx })
          return { outer: true }
        }),
      })

      await bus.execute('test.telemetry.outer', { input: {}, ctx: makeCtx() })

      expect(spans).toHaveLength(2)
      expect(spans[0]).toMatchObject({
        name: 'command test.telemetry.outer',
        parentName: null,
        ended: true,
      })
      expect(spans[1]).toMatchObject({
        name: 'command test.telemetry.inner',
        parentName: 'command test.telemetry.outer',
        ended: true,
      })
      expect(recordHistogram).toHaveBeenCalledTimes(2)
      expect(recordHistogram).toHaveBeenNthCalledWith(
        1,
        'om.command.duration',
        0.05,
        { 'command.id': 'test.telemetry.inner', 'command.mode': 'execute', outcome: 'ok' },
        's',
      )
      expect(recordHistogram).toHaveBeenNthCalledWith(
        2,
        'om.command.duration',
        0.15,
        { 'command.id': 'test.telemetry.outer', 'command.mode': 'execute', outcome: 'ok' },
        's',
      )
    })

    it('tags command.post_commit=deferred and excludes deferred post-commit work in ambient execute and joined atomic undo', async () => {
      const { runtime, spans, recordHistogram } = createFakeTelemetry()
      registerTelemetryRuntime(runtime)
      // Ambient execute: [10, 40], then deferred post-commit runs after execute returns
      // Joined atomic undo: [200, 260], then deferred post-commit runs after undo returns
      mockPerformanceNow([10, 40, 200, 260])

      const em = buildTransactionalEm()
      const bus = new CommandBus()
      const afterExecute = jest.fn(async () => undefined)
      const afterUndo = jest.fn(async () => undefined)

      registerCommand({
        id: 'test.telemetry.ambient',
        requiredFeatures: [],
        atomicReplay: true,
        execute: jest.fn(async (input, ctx) => {
          await ctx.beforeTransactionalWrite?.(em, input)
          return { id: 'amb-1' }
        }),
        undo: jest.fn(async () => undefined),
      })
      registerCommandInterceptors([{
        moduleId: 'test',
        interceptors: [{
          id: 'test.telemetry.deferred-check',
          targetCommand: 'test.telemetry.ambient',
          afterExecute,
          afterUndo,
        }],
      }])

      await withAtomicFlush(em, [async () => {
        const lifetime = getTransactionLifetime(em) ?? undefined
        await bus.execute('test.telemetry.ambient', {
          input: {},
          ctx: {
            ...makeCtx(),
            transactionalEm: em,
            transactionLifetime: lifetime,
          },
        })
        // Span and histogram already finished before transaction commit triggers afterExecute
        expect(spans[0]).toMatchObject({
          name: 'command test.telemetry.ambient',
          ended: true,
          attributes: {
            'command.id': 'test.telemetry.ambient',
            'command.mode': 'execute',
            'command.post_commit': 'deferred',
          },
        })
        expect(afterExecute).not.toHaveBeenCalled()
        expect(recordHistogram).toHaveBeenCalledTimes(1)
        expect(recordHistogram).toHaveBeenNthCalledWith(
          1,
          'om.command.duration',
          0.03,
          { 'command.id': 'test.telemetry.ambient', 'command.mode': 'execute', outcome: 'ok' },
          's',
        )
      }], { transaction: true, label: 'ambient-execute-test' })

      expect(afterExecute).toHaveBeenCalledTimes(1)
      expect(recordHistogram).toHaveBeenCalledTimes(1)

      await withAtomicFlush(em, [async () => {
        const lifetime = getTransactionLifetime(em) ?? undefined
        await bus.undo('undo-tok-atomic', {
          ...makeCtx({
            em: asValue(em),
            actionLogService: asValue({
              findByUndoToken: jest.fn(async () => ({
                id: 'log-atomic-1',
                commandId: 'test.telemetry.ambient',
                commandPayload: {},
                tenantId: 'tenant-1',
                organizationId: 'org-1',
              })),
              claimForUndo: jest.fn(async () => true),
              markUndone: jest.fn(async () => undefined),
            }),
          }),
          transactionalEm: em,
          transactionLifetime: lifetime,
        })
        expect(spans[1]).toMatchObject({
          name: 'command test.telemetry.ambient',
          ended: true,
          attributes: {
            'command.id': 'test.telemetry.ambient',
            'command.mode': 'undo',
            'command.post_commit': 'deferred',
          },
        })
        expect(afterUndo).not.toHaveBeenCalled()
        expect(recordHistogram).toHaveBeenCalledTimes(2)
        expect(recordHistogram).toHaveBeenNthCalledWith(
          2,
          'om.command.duration',
          0.06,
          { 'command.id': 'test.telemetry.ambient', 'command.mode': 'undo', outcome: 'ok' },
          's',
        )
      }], { transaction: true, label: 'ambient-undo-test' })

      expect(afterUndo).toHaveBeenCalledTimes(1)
      expect(recordHistogram).toHaveBeenCalledTimes(2)
    })

    it('tags command.post_commit=deferred on joined ambient atomic-replay redo execute()', async () => {
      const { runtime, spans, recordHistogram } = createFakeTelemetry()
      registerTelemetryRuntime(runtime)
      mockPerformanceNow([100, 175])

      const em = buildTransactionalEm()
      const bus = new CommandBus()
      const afterExecute = jest.fn(async () => undefined)
      registerCommand({
        id: 'test.telemetry.atomic-redo-joined',
        requiredFeatures: [],
        atomicReplay: true,
        execute: jest.fn(async () => ({ id: 'redo-1' })),
        undo: jest.fn(async () => undefined),
      })
      registerCommandInterceptors([{
        moduleId: 'test',
        interceptors: [{
          id: 'test.telemetry.atomic-redo-after',
          targetCommand: 'test.telemetry.atomic-redo-joined',
          afterExecute,
        }],
      }])

      await withAtomicFlush(em, [async () => {
        const lifetime = getTransactionLifetime(em) ?? undefined
        await bus.execute('test.telemetry.atomic-redo-joined', {
          input: {},
          ctx: {
            ...makeCtx({
              em: asValue(em),
              actionLogService: asValue({
                claimForRedo: jest.fn(async () => true),
                log: jest.fn(async () => ({ id: 'redo-log-joined' })),
              }),
            }),
            transactionalEm: em,
            transactionLifetime: lifetime,
          },
          redoLogEntry: {
            id: 'source-log-joined',
            commandId: 'test.telemetry.atomic-redo-joined',
            commandPayload: {},
            tenantId: 'tenant-1',
            organizationId: 'org-1',
          } as never,
        })

        expect(spans[0]).toMatchObject({
          name: 'command test.telemetry.atomic-redo-joined',
          ended: true,
          attributes: {
            'command.id': 'test.telemetry.atomic-redo-joined',
            'command.mode': 'redo',
            'command.post_commit': 'deferred',
          },
        })
        expect(afterExecute).not.toHaveBeenCalled()
        expect(recordHistogram).toHaveBeenCalledWith(
          'om.command.duration',
          0.075,
          { 'command.id': 'test.telemetry.atomic-redo-joined', 'command.mode': 'redo', outcome: 'ok' },
          's',
        )
      }], { transaction: true, label: 'ambient-atomic-redo-test' })

      expect(afterExecute).toHaveBeenCalledTimes(1)
    })

    it('isolates throwing recordHistogram on ok and error paths and throttles warnings per commandId', async () => {
      const warnings: LoggerExtensionRecord[] = []
      registerLoggerExtension({
        emit(record) {
          if (record.level === 'warn') warnings.push(record)
        },
      })

      const metricErr = new Error('[internal] telemetry sink down')
      const { runtime, recordHistogram } = createFakeTelemetry({
        recordHistogram: jest.fn(() => {
          throw metricErr
        }),
      })
      registerTelemetryRuntime(runtime)
      // 1st fail at 10ms (logged), 2nd fail at 1010ms (throttled),
      // other command fail at 2010ms (logged), 3rd fail of first command at 31020ms (logged again),
      // failing command at 32010ms (throttled for first command, original error preserved)
      mockPerformanceNow([0, 10, 1_000, 1_010, 2_000, 2_010, 31_000, 31_020, 32_000, 32_010])

      registerCommand({
        id: 'test.telemetry.metric-fail-a',
        execute: jest.fn(async (input: { shouldThrow?: boolean }) => {
          if (input?.shouldThrow) throw new Error('handler failure')
          return { ok: true }
        }),
      })
      registerCommand({
        id: 'test.telemetry.metric-fail-b',
        execute: jest.fn(async () => ({ ok: 'b' })),
      })

      const bus = new CommandBus()
      await expect(bus.execute('test.telemetry.metric-fail-a', { input: {}, ctx: makeCtx() })).resolves.toMatchObject({ result: { ok: true } })
      await expect(bus.execute('test.telemetry.metric-fail-a', { input: {}, ctx: makeCtx() })).resolves.toMatchObject({ result: { ok: true } })
      expect(warnings).toHaveLength(1)
      expect(warnings[0]).toMatchObject({
        message: 'Command duration metric recording failed',
        fields: {
          commandId: 'test.telemetry.metric-fail-a',
          metric: 'om.command.duration',
          err: metricErr,
        },
      })

      await expect(bus.execute('test.telemetry.metric-fail-b', { input: {}, ctx: makeCtx() })).resolves.toMatchObject({ result: { ok: 'b' } })
      expect(warnings).toHaveLength(2)
      expect(warnings[1]?.fields?.commandId).toBe('test.telemetry.metric-fail-b')

      await expect(bus.execute('test.telemetry.metric-fail-a', { input: {}, ctx: makeCtx() })).resolves.toMatchObject({ result: { ok: true } })
      expect(warnings).toHaveLength(3)

      await expect(
        bus.execute('test.telemetry.metric-fail-a', { input: { shouldThrow: true }, ctx: makeCtx() }),
      ).rejects.toThrow('handler failure')
      expect(recordHistogram).toHaveBeenCalledTimes(5)
    })

    it('classifies bounded error.type across invalid HTTP statuses, allowlisted JS errors, custom errors, non-Errors, and throwing getters', async () => {
      const { runtime, spans } = createFakeTelemetry()
      registerTelemetryRuntime(runtime)

      class CustomDomainError extends Error {
        constructor(message: string) {
          super(message)
          this.name = 'CustomDomainError'
        }
      }

      const mutatedNameError = new Error('mutated')
      mutatedNameError.name = 'UserId_12345_Leak'

      const changingNameError = new Error('changing name getter')
      Object.defineProperty(changingNameError, 'name', {
        get: jest.fn().mockReturnValueOnce('TypeError').mockReturnValue('UserId_12345_Leak'),
      })

      const changingCrudStatusError = new CrudHttpError(409, { error: 'conflict' })
      Object.defineProperty(changingCrudStatusError, 'status', {
        get: jest.fn().mockReturnValueOnce(409).mockReturnValue(200),
      })

      const throwingNameError = new Error('broken name getter')
      Object.defineProperty(throwingNameError, 'name', {
        get() { throw new Error('name getter threw') },
      })

      const throwingCrudStatusError = new CrudHttpError(409, { error: 'conflict' })
      Object.defineProperty(throwingCrudStatusError, 'status', {
        get() { throw new Error('status getter threw') },
      })

      const throwingInterceptorBodyError = new CommandInterceptorError('blocked', { status: 422 })
      Object.defineProperty(throwingInterceptorBodyError, 'body', {
        get() { throw new Error('body getter threw') },
      })

      const cases: Array<{ label: string; err: unknown; expected: string }> = [
        // Invalid HTTP statuses on CrudHttpError -> 'Error' (not 'CrudHttpError')
        { label: 'crud-neg', err: new CrudHttpError(-1, 'bad'), expected: 'Error' },
        { label: 'crud-zero', err: new CrudHttpError(0, 'bad'), expected: 'Error' },
        { label: 'crud-200', err: new CrudHttpError(200, 'ok-status'), expected: 'Error' },
        { label: 'crud-600', err: new CrudHttpError(600, 'out-of-range'), expected: 'Error' },
        { label: 'crud-float', err: new CrudHttpError(404.5, 'float'), expected: 'Error' },
        { label: 'crud-400', err: new CrudHttpError(400, 'min-valid'), expected: 'http_400' },
        { label: 'crud-599', err: new CrudHttpError(599, 'max-valid'), expected: 'http_599' },
        // Invalid HTTP statuses on CommandInterceptorError -> 'command_interceptor_error'
        { label: 'int-neg', err: new CommandInterceptorError('bad', { status: -1 }), expected: 'command_interceptor_error' },
        { label: 'int-zero', err: new CommandInterceptorError('bad', { status: 0 }), expected: 'command_interceptor_error' },
        { label: 'int-200', err: new CommandInterceptorError('ok', { status: 200 }), expected: 'command_interceptor_error' },
        { label: 'int-600', err: new CommandInterceptorError('oob', { status: 600 }), expected: 'command_interceptor_error' },
        { label: 'int-float', err: new CommandInterceptorError('float', { status: 422.5 }), expected: 'command_interceptor_error' },
        { label: 'int-403', err: new CommandInterceptorError('denied', { status: 403 }), expected: 'http_403' },
        // Custom subclass & mutated error name -> 'Error'
        { label: 'changing-status', err: changingCrudStatusError, expected: 'http_409' },
        { label: 'changing-name', err: changingNameError, expected: 'TypeError' },
        { label: 'custom-subclass', err: new CustomDomainError('domain fail'), expected: 'Error' },
        { label: 'mutated-name', err: mutatedNameError, expected: 'Error' },
        // Allowlisted standard JS errors
        { label: 'eval-err', err: new EvalError('e'), expected: 'EvalError' },
        { label: 'range-err', err: new RangeError('e'), expected: 'RangeError' },
        { label: 'ref-err', err: new ReferenceError('e'), expected: 'ReferenceError' },
        { label: 'syntax-err', err: new SyntaxError('e'), expected: 'SyntaxError' },
        { label: 'type-err', err: new TypeError('e'), expected: 'TypeError' },
        { label: 'uri-err', err: new URIError('e'), expected: 'URIError' },
        { label: 'agg-err', err: new AggregateError([], 'e'), expected: 'AggregateError' },
        // Non-Error throws -> 'unknown_error'
        { label: 'non-err-num', err: 42, expected: 'unknown_error' },
        { label: 'non-err-null', err: null, expected: 'unknown_error' },
        { label: 'non-err-obj', err: { code: 'RAW' }, expected: 'unknown_error' },
        // Throwing getters -> span.setAttributes actually receives { 'error.type': 'unknown_error' }
        { label: 'throw-name', err: throwingNameError, expected: 'unknown_error' },
        { label: 'throw-crud-status', err: throwingCrudStatusError, expected: 'unknown_error' },
        { label: 'throw-int-body', err: throwingInterceptorBodyError, expected: 'unknown_error' },
      ]

      const bus = new CommandBus()
      for (const testCase of cases) {
        const commandId = `test.telemetry.classify.${testCase.label}`
        registerCommand({
          id: commandId,
          execute: jest.fn(async () => { throw testCase.err }),
        })
        await expect(bus.execute(commandId, { input: {}, ctx: makeCtx() })).rejects.toBe(testCase.err)
      }

      expect(spans).toHaveLength(cases.length)
      for (let i = 0; i < cases.length; i += 1) {
        expect({ label: cases[i]!.label, errorType: spans[i]!.attributes['error.type'] }).toEqual({
          label: cases[i]!.label,
          errorType: cases[i]!.expected,
        })
      }
    })

    it.each(['setup', 'finalization'])('preserves command results, reports telemetry error, and records histogram when span %s fails', async (phase) => {
      const commandError = new Error('command failed')
      Object.defineProperty(commandError, 'name', {
        get() { throw new Error('error name unavailable') },
      })
      const execute = jest.fn(async (input: { fail?: boolean }) => {
        if (input.fail) throw commandError
        return { ok: true }
      })
      const setAttributes = jest.fn()
      const reportError = jest.fn()
      const recordHistogram = jest.fn()
      const spanFailure = new Error(phase === 'setup' ? 'cannot start span' : 'cannot finish span')
      registerCommand({ id: 'test.telemetry.span-lifecycle', execute })
      registerTelemetryRuntime({
        canUseGlobalTracePropagation: () => false,
        captureTraceContext: () => ({}),
        continueTrace: (_carrier, _name, fn) => fn(),
        withSpan: (_name, fn) => {
          if (phase === 'setup') throw spanFailure
          const result = fn({ setAttributes })
          return Promise.resolve(result).finally(() => {
            throw spanFailure
          }) as unknown as typeof result
        },
        recordHistogram,
        recordHttpDuration: jest.fn(),
        reportError,
        shutdown: jest.fn(async () => undefined),
      })

      const bus = new CommandBus()
      await expect(bus.execute('test.telemetry.span-lifecycle', { input: {}, ctx: makeCtx() }))
        .resolves.toMatchObject({ result: { ok: true } })
      await expect(bus.execute('test.telemetry.span-lifecycle', { input: { fail: true }, ctx: makeCtx() }))
        .rejects.toBe(commandError)

      expect(execute).toHaveBeenCalledTimes(2)
      expect(recordHistogram).toHaveBeenCalledTimes(2)
      expect(recordHistogram).toHaveBeenNthCalledWith(
        1,
        'om.command.duration',
        expect.any(Number),
        { 'command.id': 'test.telemetry.span-lifecycle', 'command.mode': 'execute', outcome: 'ok' },
        's',
      )
      expect(recordHistogram).toHaveBeenNthCalledWith(
        2,
        'om.command.duration',
        expect.any(Number),
        { 'command.id': 'test.telemetry.span-lifecycle', 'command.mode': 'execute', outcome: 'error' },
        's',
      )
      const expectedCode = phase === 'setup' ? 'commands.span_setup_failed' : 'commands.span_finalization_failed'
      expect(reportError).toHaveBeenCalledTimes(2)
      expect(reportError).toHaveBeenNthCalledWith(1, spanFailure, { module: 'commands', code: expectedCode })
      expect(reportError).toHaveBeenNthCalledWith(2, spanFailure, { module: 'commands', code: expectedCode })
      if (phase === 'finalization') {
        expect(setAttributes).toHaveBeenCalledWith({ 'error.type': 'unknown_error' })
      }
    })

    it('does not report span errors when a normal withSpan propagates the command rejection', async () => {
      const reportError = jest.fn()
      const { runtime } = createFakeTelemetry({ reportError })
      registerTelemetryRuntime(runtime)

      const commandError = new Error('normal handler failure')
      registerCommand({
        id: 'test.telemetry.normal-rejection',
        execute: jest.fn(async () => { throw commandError }),
      })

      await expect(
        new CommandBus().execute('test.telemetry.normal-rejection', { input: {}, ctx: makeCtx() }),
      ).rejects.toBe(commandError)
      expect(reportError).not.toHaveBeenCalled()
    })

    it('executes the command once and records histogram when a faulty withSpan returns without calling fn', async () => {
      const execute = jest.fn(async () => ({ ok: 'untraced' }))
      const recordHistogram = jest.fn()
      const reportError = jest.fn()
      mockPerformanceNow([50, 125])
      registerCommand({ id: 'test.telemetry.skipped-callback', execute })
      registerTelemetryRuntime({
        canUseGlobalTracePropagation: () => false,
        captureTraceContext: () => ({}),
        continueTrace: (_carrier, _name, fn) => fn(),
        withSpan: (() => undefined) as unknown as TelemetryRuntime['withSpan'],
        recordHistogram,
        recordHttpDuration: jest.fn(),
        reportError,
        shutdown: jest.fn(async () => undefined),
      })

      const res = await new CommandBus().execute('test.telemetry.skipped-callback', { input: {}, ctx: makeCtx() })
      expect(res.result).toEqual({ ok: 'untraced' })
      expect(execute).toHaveBeenCalledTimes(1)
      expect(recordHistogram).toHaveBeenCalledTimes(1)
      expect(recordHistogram).toHaveBeenCalledWith(
        'om.command.duration',
        0.075,
        { 'command.id': 'test.telemetry.skipped-callback', 'command.mode': 'execute', outcome: 'ok' },
        's',
      )
      expect(reportError).not.toHaveBeenCalled()
    })

    it.each([
      'sync-throw-after-start',
      'async-tick-then-reject',
      'async-tick-then-resolve',
    ] as const)('emits zero unhandledRejection events when faulty withSpan fails (%s)', async (faultMode) => {
      const unhandled: unknown[] = []
      const onUnhandled = (reason: unknown) => { unhandled.push(reason) }
      process.on('unhandledRejection', onUnhandled)

      try {
        const commandError = new Error(`command rejected (${faultMode})`)
        const reportError = jest.fn()
        registerCommand({
          id: `test.telemetry.unhandled.${faultMode}`,
          execute: jest.fn(async () => {
            throw commandError
          }),
        })
        registerTelemetryRuntime({
          canUseGlobalTracePropagation: () => false,
          captureTraceContext: () => ({}),
          continueTrace: (_carrier, _name, fn) => fn(),
          withSpan: (_name, fn) => {
            void fn({ setAttributes: jest.fn() })
            if (faultMode === 'sync-throw-after-start') {
              throw new Error('sync wrapper blowup')
            }
            return new Promise((resolve, reject) => {
              setTimeout(() => {
                if (faultMode === 'async-tick-then-reject') {
                  reject(new Error('delayed wrapper rejection'))
                } else {
                  resolve(undefined)
                }
              }, 10)
            }) as never
          },
          recordHistogram: jest.fn(),
          recordHttpDuration: jest.fn(),
          reportError,
          shutdown: jest.fn(async () => undefined),
        })

        await expect(
          new CommandBus().execute(`test.telemetry.unhandled.${faultMode}`, { input: {}, ctx: makeCtx() }),
        ).rejects.toBe(commandError)

        // Allow Node to flush any queued unhandledRejection check
        await new Promise((resolve) => setImmediate(resolve))
        expect(unhandled).toEqual([])
        if (faultMode === 'async-tick-then-resolve') {
          expect(reportError).not.toHaveBeenCalled()
        } else {
          expect(reportError).toHaveBeenCalledWith(
            expect.any(Error),
            { module: 'commands', code: 'commands.span_finalization_failed' },
          )
        }
      } finally {
        process.off('unhandledRejection', onUnhandled)
      }
    })

    it('takes the telemetry-disabled fast-path without calling performance.now when no runtime is registered', async () => {
      resetTelemetryRuntime()
      const nowSpy = jest.spyOn(performance, 'now')

      const handlerErr = new Error('disabled failure')
      registerCommand({
        id: 'test.telemetry.disabled-fast-path',
        requiredFeatures: [],
        execute: jest.fn(async (input: { fail?: boolean }) => {
          if (input?.fail) throw handlerErr
          return { ok: true }
        }),
        undo: jest.fn(async () => undefined),
      })

      const bus = new CommandBus()
      await expect(
        bus.execute('test.telemetry.disabled-fast-path', { input: {}, ctx: makeCtx() }),
      ).resolves.toMatchObject({ result: { ok: true } })
      await expect(
        bus.execute('test.telemetry.disabled-fast-path', { input: { fail: true }, ctx: makeCtx() }),
      ).rejects.toBe(handlerErr)
      await bus.undo(
        'undo-tok-disabled',
        makeCtx({
          actionLogService: asValue({
            findByUndoToken: jest.fn(async () => ({
              id: 'log-disabled',
              commandId: 'test.telemetry.disabled-fast-path',
              commandPayload: {},
              tenantId: 'tenant-1',
              organizationId: 'org-1',
            })),
            claimForUndo: jest.fn(async () => true),
            markUndone: jest.fn(async () => undefined),
          }),
        }),
      )

      expect(nowSpy).not.toHaveBeenCalled()
    })

    it('does not set command.post_commit=deferred when ownsTransactionLifetime throws on joined ambient atomic replay', async () => {
      const { runtime, spans, recordHistogram } = createFakeTelemetry()
      registerTelemetryRuntime(runtime)
      mockPerformanceNow([10, 35, 100, 140])

      const em = buildTransactionalEm()
      const bus = new CommandBus()

      registerCommand({
        id: 'test.telemetry.lost-lifetime',
        requiredFeatures: [],
        atomicReplay: true,
        execute: jest.fn(async (_input, ctx) => {
          if (ctx.transactionLifetime) {
            await completeTransactionLifetime(em, ctx.transactionLifetime, 'rolled_back')
          }
          return { id: 'lost-1' }
        }),
        undo: jest.fn(async ({ ctx }) => {
          if (ctx.transactionLifetime) {
            await completeTransactionLifetime(em, ctx.transactionLifetime, 'rolled_back')
          }
        }),
      })

      // 1) Joined ambient atomic redo execute()
      await em.begin()
      const redoLifetime = beginTransactionLifetime(em)
      await expect(
        bus.execute('test.telemetry.lost-lifetime', {
          input: {},
          ctx: {
            ...makeCtx({
              em: asValue(em),
              actionLogService: asValue({
                claimForRedo: jest.fn(async () => true),
                log: jest.fn(async () => ({ id: 'redo-log-lost' })),
              }),
            }),
            transactionalEm: em,
            transactionLifetime: redoLifetime,
          },
          redoLogEntry: {
            id: 'source-log-lost',
            commandId: 'test.telemetry.lost-lifetime',
            commandPayload: {},
            tenantId: 'tenant-1',
            organizationId: 'org-1',
          } as never,
        }),
      ).rejects.toThrow('[internal] Ambient atomic replay lost its outer transaction lifetime owner')
      await em.rollback()

      expect(spans[0]!.attributes['command.post_commit']).toBeUndefined()
      expect(spans[0]!.attributes['error.type']).toBe('Error')
      expect(recordHistogram).toHaveBeenNthCalledWith(
        1,
        'om.command.duration',
        0.025,
        { 'command.id': 'test.telemetry.lost-lifetime', 'command.mode': 'redo', outcome: 'error' },
        's',
      )

      // 2) Joined ambient atomic undo()
      await em.begin()
      const undoLifetime = beginTransactionLifetime(em)
      await expect(
        bus.undo('undo-tok-lost', {
          ...makeCtx({
            em: asValue(em),
            actionLogService: asValue({
              findByUndoToken: jest.fn(async () => ({
                id: 'log-undo-lost',
                commandId: 'test.telemetry.lost-lifetime',
                commandPayload: {},
                tenantId: 'tenant-1',
                organizationId: 'org-1',
              })),
              claimForUndo: jest.fn(async () => true),
              markUndone: jest.fn(async () => undefined),
            }),
          }),
          transactionalEm: em,
          transactionLifetime: undoLifetime,
        }),
      ).rejects.toThrow('[internal] Ambient atomic replay lost its outer transaction lifetime owner')
      await em.rollback()

      expect(spans[1]!.attributes['command.post_commit']).toBeUndefined()
      expect(spans[1]!.attributes['error.type']).toBe('Error')
      expect(recordHistogram).toHaveBeenNthCalledWith(
        2,
        'om.command.duration',
        0.04,
        { 'command.id': 'test.telemetry.lost-lifetime', 'command.mode': 'undo', outcome: 'error' },
        's',
      )
    })

    it('isolates throwing span.setAttributes and older or absent telemetry runtimes', async () => {
      registerCommand({
        id: 'test.telemetry.partial-runtime',
        execute: jest.fn(async (input: { fail?: boolean }) => {
          if (input?.fail) throw new Error('command failed')
          return { ok: true }
        }),
      })

      const bus = new CommandBus()

      // Disabled telemetry (no active runtime)
      resetTelemetryRuntime()
      await expect(bus.execute('test.telemetry.partial-runtime', { input: {}, ctx: makeCtx() })).resolves.toMatchObject({ result: { ok: true } })

      // Partial runtime with recordHistogram but without withSpan
      const partialRecordHistogram = jest.fn()
      mockPerformanceNow([10, 50])
      registerTelemetryRuntime({
        canUseGlobalTracePropagation: () => false,
        captureTraceContext: () => ({}),
        continueTrace: (_carrier, _name, fn) => fn(),
        recordHistogram: partialRecordHistogram,
        recordHttpDuration: jest.fn(),
        reportError: jest.fn(),
        shutdown: jest.fn(async () => undefined),
      })
      await expect(bus.execute('test.telemetry.partial-runtime', { input: {}, ctx: makeCtx() })).resolves.toMatchObject({ result: { ok: true } })
      expect(partialRecordHistogram).toHaveBeenCalledWith(
        'om.command.duration',
        0.04,
        { 'command.id': 'test.telemetry.partial-runtime', 'command.mode': 'execute', outcome: 'ok' },
        's',
      )

      // Older runtime without withSpan or recordHistogram
      registerTelemetryRuntime({
        canUseGlobalTracePropagation: () => false,
        captureTraceContext: () => ({}),
        continueTrace: (_carrier, _name, fn) => fn(),
        recordHttpDuration: jest.fn(),
        reportError: jest.fn(),
        shutdown: jest.fn(async () => undefined),
      })
      await expect(bus.execute('test.telemetry.partial-runtime', { input: {}, ctx: makeCtx() })).resolves.toMatchObject({ result: { ok: true } })

      // Runtime whose span.setAttributes throws
      registerTelemetryRuntime({
        canUseGlobalTracePropagation: () => false,
        captureTraceContext: () => ({}),
        continueTrace: (_carrier, _name, fn) => fn(),
        withSpan: (_name, fn) => fn({
          setAttributes() {
            throw new Error('broken span')
          },
        }),
        recordHttpDuration: jest.fn(),
        reportError: jest.fn(),
        shutdown: jest.fn(async () => undefined),
      })
      await expect(
        bus.execute('test.telemetry.partial-runtime', { input: { fail: true }, ctx: makeCtx() }),
      ).rejects.toThrow('command failed')
    })
  })
})
