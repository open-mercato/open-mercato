import { asValue, createContainer, InjectionMode } from 'awilix'
import {
  CommandBus,
  CommandWriteRecoveryError,
  clearMemoryCommandOperationStore,
  createCacheBackedCommandOperationStore,
  commandRegistry,
  isCommandWriteRecoveryError,
  makeCreateRedo,
  registerCommand,
} from '@open-mercato/shared/lib/commands'
import { DefaultDataEngine } from '@open-mercato/shared/lib/data/engine'

describe('CommandBus write recovery and replay consistency (CRUD-08 & CRUD-11)', () => {
  afterEach(() => {
    commandRegistry.clear()
    clearMemoryCommandOperationStore()
  })

  it('expires the process fallback with the durable recovery window', async () => {
    jest.useFakeTimers()
    try {
      const store = createCacheBackedCommandOperationStore()
      await store.set({
        operationId: 'expired', commandId: 'test.expiry', mode: 'execute', status: 'completed',
        tenantId: 'tenant-1', organizationId: 'org-1', updatedAt: new Date().toISOString(),
      })
      expect(await store.get('expired')).toBeTruthy()
      jest.advanceTimersByTime(24 * 60 * 60 * 1000 + 1)
      expect(await store.get('expired')).toBeNull()
    } finally {
      jest.useRealTimers()
    }
  })

  function createCacheMock() {
    const map = new Map<string, unknown>()
    return {
      map,
      get: jest.fn(async (key: string) => map.get(key) ?? null),
      set: jest.fn(async (key: string, value: unknown) => {
        map.set(key, value)
      }),
      deleteByTags: jest.fn(async () => undefined),
    }
  }

  describe('CRUD-08: operation identity, post-commit recovery, and reconciliation', () => {
    it.each(['capture', 'build_log', 'persist_log'] as const)(
      'captures durable recovery state, drains pending effects, invalidates cache, and reconciles once after %s failure',
      async (fault) => {
        const commandId = `test.recovery.${fault}`
        let domainWrites = 0
        let captureAttempts = 0
        let buildAttempts = 0
        let logAttempts = 0
        const emittedEffects: string[] = []
        const loggedPayloads: any[] = []
        const cache = createCacheMock()

        const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
        const dataEngine = new DefaultDataEngine({} as any, container)
        dataEngine.emitOrmEntityEvent = jest.fn(async (opts: any) => {
          emittedEffects.push(opts.identifiers.id)
        })
        const actionLogService = {
          log: jest.fn(async (payload: any) => {
            logAttempts += 1
            if (fault === 'persist_log' && logAttempts === 1) {
              throw new Error('audit storage unavailable')
            }
            const entry = { id: `log-${logAttempts}`, ...payload, contextJson: payload.context }
            loggedPayloads.push(entry)
            return entry
          }),
          findByOperationId: jest.fn(async (opId: string) =>
            loggedPayloads.find((e) => e.context?.operationId === opId) ?? null,
          ),
        }
        container.register({
          dataEngine: asValue(dataEngine),
          actionLogService: asValue(actionLogService),
          cache: asValue(cache),
        })

        registerCommand({
          id: commandId,
          prepare: () => ({ before: { title: 'Original title' } }),
          async execute(input: { title: string }) {
            domainWrites += 1
            const entity = { id: `row-${domainWrites}`, title: input.title }
            dataEngine.markOrmEntityChange({
              action: 'created',
              entity,
              identifiers: { id: entity.id, tenantId: 'tenant-1', organizationId: 'org-1' },
              indexer: { entityType: 'catalog:catalog_service' },
            })
            return { serviceId: entity.id }
          },
          async captureAfter(_input, result: { serviceId: string }) {
            captureAttempts += 1
            if (fault === 'capture' && captureAttempts === 1) {
              throw new Error('snapshot capture failed')
            }
            return { id: result.serviceId }
          },
          async buildLog({ snapshots }) {
            buildAttempts += 1
            if (fault === 'build_log' && buildAttempts === 1) throw new Error('history unavailable')
            return {
              redoInput: { title: 'Service A' },
              resourceKind: 'catalog.service',
              resourceId: (snapshots.after as { id: string }).id,
              tenantId: 'tenant-1',
              organizationId: 'org-1',
              snapshotAfter: snapshots.after,
            }
          },
          async undo() {},
        })

        const ctx = {
          container,
          auth: { sub: 'user-1', tenantId: 'tenant-1', orgId: 'home-org' },
          organizationScope: {
            tenantId: 'tenant-1', selectedId: null, allowedIds: ['org-1', 'home-org'], filterIds: ['org-1', 'home-org'],
          },
          selectedOrganizationId: null,
          organizationIds: ['org-1', 'home-org'],
        }
        const bus = new CommandBus()
        const operationId = `op-${fault}-001`

        let caught: unknown
        try {
          await bus.execute(commandId, {
            input: { title: 'Service A', password: 'private-test-value' },
            ctx,
            operationId,
            metadata: { resourceKind: 'catalog.service', tenantId: 'tenant-1', organizationId: 'org-1' },
          })
        } catch (err) {
          caught = err
        }

        expect(isCommandWriteRecoveryError(caught)).toBe(true)
        const recoveryErr = caught as CommandWriteRecoveryError
        expect(recoveryErr.operationId).toBe(operationId)
        expect(recoveryErr.stage).toBe(fault)
        if (fault === 'persist_log') {
          expect((await bus.lookupOperation(operationId, ctx))?.input).toEqual({ title: 'Service A' })
        } else {
          expect((await bus.lookupOperation(operationId, ctx))?.recoveryInputRedacted).toBe(true)
        }
        expect(JSON.stringify([...cache.map.values()])).not.toContain('private-test-value')
        expect(recoveryErr.reconciliationRequired).toBe(true)
        // Pending effects were drained into durable recovery state — zero marks stranded in engine
        expect(dataEngine.drainPendingOrmEntityChanges()).toHaveLength(0)
        expect(domainWrites).toBe(1)
        expect(loggedPayloads).toHaveLength(0)
        expect(emittedEffects).toHaveLength(0)

        const otherTenant = { ...ctx, auth: { ...ctx.auth, tenantId: 'tenant-2' } }
        const otherOrganization = { ...ctx, organizationScope: null, selectedOrganizationId: 'org-2' }
        const revokedOrganization = {
          ...ctx,
          organizationScope: { ...ctx.organizationScope, allowedIds: ['home-org'], filterIds: ['home-org'] },
        }
        await expect(bus.lookupOperation(operationId, otherTenant)).resolves.toBeNull()
        await expect(bus.reconcileOperation(operationId, otherOrganization)).resolves.toBeNull()
        await expect(bus.reconcileOperation(operationId, revokedOrganization)).resolves.toBeNull()

        // Simulate process restart by clearing the in-memory map — cache-backed store survives
        clearMemoryCommandOperationStore()
        await expect(bus.lookupOperation(operationId, otherOrganization)).resolves.toBeNull()
        const lookedUp = await bus.lookupOperation(operationId, ctx)
        expect(lookedUp?.status).toBe('domain_committed')
        expect(lookedUp?.operationId).toBe(operationId)

        // Retry with the same operationId reconciles without duplicating domain write
        const reconciled = await bus.execute(commandId, {
          input: { title: 'Service A' },
          ctx,
          operationId,
          metadata: { resourceKind: 'catalog.service', tenantId: 'tenant-1', organizationId: 'org-1' },
        })
        expect(reconciled.reconciled).toBe(true)
        expect(reconciled.operationId).toBe(operationId)
        expect(domainWrites).toBe(1)
        expect(loggedPayloads).toHaveLength(1)
        expect(loggedPayloads[0].context.operationId).toBe(operationId)
        expect(loggedPayloads[0].snapshotBefore).toEqual({ title: 'Original title' })
        expect(loggedPayloads[0].undoToken).toEqual(expect.any(String))
        expect(loggedPayloads[0].commandPayload.__redoInput).toEqual({ title: 'Service A' })
        expect(emittedEffects).toEqual(['row-1'])

        // Verify the audit lookup independently of either operation cache.
        clearMemoryCommandOperationStore()
        cache.map.clear()
        await expect(bus.lookupOperation(operationId, otherTenant)).resolves.toBeNull()
        await expect(bus.lookupOperation(operationId, otherOrganization)).resolves.toBeNull()
        expect(actionLogService.findByOperationId).toHaveBeenLastCalledWith(operationId, {
          tenantId: 'tenant-1', organizationId: 'org-2',
        })
        const secondRetry = await bus.execute(commandId, {
          input: { title: 'Service A' },
          ctx,
          operationId,
        })
        expect(secondRetry.reconciled).toBe(true)
        expect(domainWrites).toBe(1)
        expect(loggedPayloads).toHaveLength(1)
        expect(emittedEffects).toEqual(['row-1'])
      },
    )

    it.each(['cache', 'audit'] as const)('requires the originating command, actor, and replay source with %s recovery', async (storage) => {
      const container = createContainer()
      const cache = createCacheMock()
      const commandId = 'test.recovery.identity'
      const operationId = 'op-recovery-identity'
      const execute = jest.fn(async () => ({ id: 'record-1' }))
      const log = jest.fn(async (payload: Record<string, unknown>) => ({
        ...payload, id: 'log-1', contextJson: payload.context,
      }))
      container.register({
        cache: asValue(cache),
        actionLogService: asValue({ log, findByOperationId: async () => log.mock.results[0]?.value ?? null }),
      })
      registerCommand({ id: commandId, execute, buildLog: () => ({ resourceId: 'record-1' }) })
      const ctx = {
        container,
        auth: { sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1' },
        organizationScope: null,
        selectedOrganizationId: 'org-1',
        organizationIds: ['org-1'],
      }
      const bus = new CommandBus()
      const options = { input: {}, ctx, operationId }
      await bus.execute(commandId, options)
      if (storage === 'audit') {
        clearMemoryCommandOperationStore()
        cache.map.clear()
      }
      const otherActor = { ...ctx, auth: { ...ctx.auth, sub: 'user-2' } }
      const conflict = { status: 409, body: { code: 'command_operation_conflict' } }
      await expect(bus.lookupOperation(operationId, otherActor)).resolves.toBeNull()
      await expect(bus.reconcileOperation(operationId, otherActor)).resolves.toBeNull()
      await expect(bus.execute(commandId, { ...options, ctx: otherActor })).rejects.toMatchObject(conflict)
      await expect(bus.execute('test.recovery.other', options)).rejects.toMatchObject(conflict)
      await expect(bus.execute(commandId, {
        ...options,
        redoLogEntry: { id: 'different-source', commandId },
      })).rejects.toMatchObject(conflict)
      await expect(bus.execute(commandId, options)).resolves.toMatchObject({ reconciled: true })
      expect(execute).toHaveBeenCalledTimes(1)
      expect(log).toHaveBeenCalledTimes(1)
    })

    it.each(['cache', 'memory'] as const)('stores the reduced result in %s and returns the full one to the caller', async (storage) => {
      const cache = createCacheMock()
      const container = createContainer()
      if (storage === 'cache') container.register({ cache: asValue(cache) })
      const commandId = 'test.recovery.reduced-result'
      const operationId = 'op-reduced-result'
      const full = { id: 'record-1', secret: 'private-test-value' }
      const execute = jest.fn(async () => full)
      registerCommand({
        id: commandId,
        execute,
        toRecoveryResult: ({ id }: typeof full) => ({ id }),
      })
      const ctx = {
        container,
        auth: { sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1' },
        organizationScope: null,
        selectedOrganizationId: 'org-1',
        organizationIds: ['org-1'],
      }
      const bus = new CommandBus()
      const options = { input: {}, ctx, operationId }

      await expect(bus.execute(commandId, options)).resolves.toMatchObject({ result: full })

      const stored = await bus.lookupOperation(operationId, ctx)
      expect(stored).toMatchObject({ status: 'completed', result: { id: 'record-1' } })
      expect(JSON.stringify(stored)).not.toContain(full.secret)
      expect(cache.map.size).toBe(storage === 'cache' ? 1 : 0)
      expect(JSON.stringify([...cache.map.values()])).not.toContain(full.secret)
      const repeated = await bus.execute(commandId, options)
      expect(repeated).toMatchObject({ reconciled: true })
      expect(repeated.result).toEqual({ id: 'record-1' })
      expect(execute).toHaveBeenCalledTimes(1)
    })

    it('rebuilds a missing log entry from the reduced result', async () => {
      const cache = createCacheMock()
      const container = createContainer()
      const log = jest.fn(async (payload: Record<string, unknown>) => ({ id: 'log-1', ...payload }))
      container.register({ cache: asValue(cache), actionLogService: asValue({ log }) })
      const commandId = 'test.recovery.reduced-result-log'
      const full = { id: 'record-1', secret: 'private-test-value' }
      const buildLog = jest.fn(({ result }: { result: { id: string } }) => ({ resourceId: result.id }))
        .mockImplementationOnce(() => { throw new Error('history unavailable') })
      registerCommand({
        id: commandId,
        isUndoable: false,
        execute: async () => full,
        toRecoveryResult: ({ id }: typeof full) => ({ id }),
        buildLog,
      })
      const ctx = {
        container,
        auth: { sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1' },
        organizationScope: null,
        selectedOrganizationId: 'org-1',
        organizationIds: ['org-1'],
      }
      const bus = new CommandBus()
      const options = { input: {}, ctx, operationId: 'op-reduced-result-log' }

      await expect(bus.execute(commandId, options)).rejects.toBeInstanceOf(CommandWriteRecoveryError)
      expect(JSON.stringify([...cache.map.values()])).not.toContain(full.secret)

      await expect(bus.execute(commandId, options)).resolves.toMatchObject({ reconciled: true, result: { id: 'record-1' } })
      expect(buildLog).toHaveBeenCalledTimes(2)
      expect(buildLog.mock.lastCall?.[0].result).toEqual({ id: 'record-1' })
      expect(log).toHaveBeenCalledWith(expect.objectContaining({ resourceId: 'record-1' }))
    })

    it('keeps recovery snapshots and withholds replay data when the input policy is unknown', async () => {
      const container = createContainer()
      const log = jest.fn(async (payload: Record<string, unknown>) => ({ id: 'log-1', ...payload }))
      container.register({ actionLogService: asValue({ log }) })
      const captureAfter = jest.fn()
        .mockRejectedValueOnce(new Error('capture interrupted'))
        .mockResolvedValue({ title: 'After' })
      const commandId = 'test.recovery.unclassified-input'
      const execute = jest.fn(async () => ({ id: 'record-1' }))
      registerCommand({
        id: commandId,
        execute,
        prepare: () => ({ before: { title: 'Before' } }),
        captureAfter,
        buildLog: () => ({ undoToken: 'unused-token', payload: { reason: 'unclassified' } }),
        undo: async () => undefined,
      })
      const ctx = {
        container,
        auth: { sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1' },
        organizationScope: null,
        selectedOrganizationId: 'org-1',
        organizationIds: ['org-1'],
      }
      const bus = new CommandBus()
      const options = { input: { password: 'private-test-value' }, ctx, operationId: 'op-unclassified' }
      await expect(bus.execute(commandId, options)).rejects.toBeInstanceOf(CommandWriteRecoveryError)
      await expect(bus.execute(commandId, options)).resolves.toMatchObject({ reconciled: true })
      expect(execute).toHaveBeenCalledTimes(1)
      expect(log.mock.calls[0][0]).toMatchObject({
        snapshotBefore: { title: 'Before' },
        snapshotAfter: { title: 'After' },
      })
      expect(log.mock.calls[0][0]).not.toHaveProperty('undoToken')
      expect(log.mock.calls[0][0]).not.toHaveProperty('commandPayload')
    })

    it('records rolled_back with zero work left behind when domain execution fails before commit', async () => {
      const commandId = 'test.recovery.rollback'
      const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
      const dataEngine = new DefaultDataEngine({} as any, container)
      container.register({ dataEngine: asValue(dataEngine) })
      const execute = jest.fn()
        .mockRejectedValueOnce(new Error('domain validation failed'))
        .mockResolvedValue({ id: 'record-1' })
      registerCommand({ id: commandId, execute, buildLog: () => ({ organizationId: 'org-1' }) })
      const ctx = {
        container,
        auth: { sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1' },
        organizationScope: { tenantId: 'tenant-1', selectedId: null, allowedIds: ['org-1'], filterIds: ['org-1'] },
        selectedOrganizationId: null,
        organizationIds: ['org-1'],
      }
      const bus = new CommandBus()
      const operationId = 'op-rollback-001'
      await expect(bus.execute(commandId, { input: {}, ctx, operationId })).rejects.toThrow('domain validation failed')
      const state = await bus.lookupOperation(operationId, ctx)
      expect(state?.status).toBe('rolled_back')
      expect(dataEngine.drainPendingOrmEntityChanges()).toHaveLength(0)
      await expect(bus.execute(commandId, { input: {}, ctx, operationId })).resolves.toMatchObject({
        result: { id: 'record-1' },
      })
      expect(execute).toHaveBeenCalledTimes(2)
    })

    it('preserves skipLog and bulkImport suppression during execution and reconciliation', async () => {
      const commandId = 'test.recovery.bulk'
      const emittedCalls: any[] = []
      const logSpy = jest.fn(async () => ({ id: 'log-1' }))
      const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
      const dataEngine = new DefaultDataEngine({} as any, container)
      dataEngine.emitOrmEntityEvent = jest.fn(async (opts: any) => {
        emittedCalls.push(opts)
      })
      container.register({
        dataEngine: asValue(dataEngine),
        actionLogService: asValue({ log: logSpy }),
      })
      registerCommand({
        id: commandId,
        async execute() {
          dataEngine.markOrmEntityChange({
            action: 'created',
            entity: { id: 'bulk-1' },
            identifiers: { id: 'bulk-1', tenantId: 'tenant-1', organizationId: 'org-1' },
            indexer: { entityType: 'catalog:catalog_product' },
          })
          return { id: 'bulk-1' }
        },
      })
      const ctx = {
        container,
        auth: { sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1' },
        organizationScope: null,
        selectedOrganizationId: 'org-1',
        organizationIds: ['org-1'],
        bulkImport: { skipReindex: true, skipEvents: true },
      }
      const res = await new CommandBus().execute(commandId, {
        input: {},
        ctx,
        metadata: { skipLog: true },
      })
      expect(res.logEntry).toBeNull()
      expect(logSpy).not.toHaveBeenCalled()
      expect(emittedCalls).toHaveLength(1)
      expect(emittedCalls[0].suppress).toEqual({ skipReindex: true, skipEvents: true })
    })
  })

  describe('CRUD-11: atomic replay rollback and independent-writer claim safety', () => {
    class FakePriceKind {
      id = ''
      code = ''
      title = ''
      tenantId = ''
      organizationId: string | null = null
      isActive = true
      deletedAt: Date | null = null
    }

    it('atomicReplay rolls back both restored row and source claim when replay log storage fails', async () => {
      const commandId = 'test.atomic.priceKind.create'
      const committedRows: FakePriceKind[] = []
      let stagedRows: FakePriceKind[] = []
      let committedSourceState = 'undone'
      let stagedSourceState = 'undone'
      let inTx = false

      const txEm = {
        isInTransaction: () => inTx,
        fork() {
          return txEm
        },
        begin: jest.fn(async () => {
          inTx = true
          stagedRows = [...committedRows]
          stagedSourceState = committedSourceState
        }),
        flush: jest.fn(async () => undefined),
        commit: jest.fn(async () => {
          committedRows.splice(0, committedRows.length, ...stagedRows)
          committedSourceState = stagedSourceState
          inTx = false
        }),
        rollback: jest.fn(async () => {
          stagedRows = [...committedRows]
          stagedSourceState = committedSourceState
          inTx = false
        }),
        findOne: jest.fn(async (_Model: any, { id }: { id: string }) =>
          (inTx ? stagedRows : committedRows).find((r) => r.id === id) ?? null,
        ),
        create: jest.fn((Model: any, data: Record<string, unknown>) => Object.assign(new Model(), data)),
        persist: jest.fn((row: FakePriceKind) => {
          ;(inTx ? stagedRows : committedRows).push(row)
        }),
      }

      const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
      const dataEngine = new DefaultDataEngine(txEm as any, container)
      dataEngine.emitOrmEntityEvent = jest.fn(async () => undefined)
      const actionLogService = {
        claimForRedo: jest.fn(async (_id: string, em?: any) => {
          expect(em).toBe(txEm)
          if (stagedSourceState !== 'undone') return false
          stagedSourceState = 'redone'
          return true
        }),
        log: jest.fn(async () => {
          throw new Error('replay audit storage failed')
        }),
      }
      container.register({
        em: asValue(txEm),
        dataEngine: asValue(dataEngine),
        actionLogService: asValue(actionLogService),
        rbacService: asValue({
          userHasAllFeatures: jest.fn(async () => true),
          resolveFeatureOrganizationAccess: jest.fn(async () => ({
            unrestricted: true,
            filterOrganizationIds: () => [],
          })),
        }),
      })

      registerCommand({
        id: commandId,
        atomicReplay: true,
        replayAuthorization: { features: ['catalog.settings.manage'] },
        execute: async () => ({ priceKindId: 'pk-1' }),
        undo: async () => undefined,
        redo: makeCreateRedo({
          entityClass: FakePriceKind as any,
          buildResult: (entity) => ({ priceKindId: entity.id }),
          indexer: { entityType: 'catalog:catalog_price_kind' },
        }),
        buildLog: async ({ result }) => ({
          resourceKind: 'catalog.priceKind',
          resourceId: (result as { priceKindId: string }).priceKindId,
          tenantId: 'tenant-1',
        }),
      })

      const ctx = {
        container,
        auth: { sub: 'user-1', tenantId: 'tenant-1', orgId: null },
        organizationScope: null,
        selectedOrganizationId: null,
        organizationIds: null,
      }
      const sourceLog = {
        id: 'source-1',
        commandId,
        resourceId: 'pk-1',
        snapshotAfter: {
          id: 'pk-1',
          tenantId: 'tenant-1',
          organizationId: null,
          code: 'retail',
          title: 'Retail',
          isActive: true,
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      }

      await expect(
        new CommandBus().execute(commandId, { input: {}, ctx, redoLogEntry: sourceLog }),
      ).rejects.toThrow('replay audit storage failed')

      expect(txEm.rollback).toHaveBeenCalledTimes(1)
      expect(txEm.commit).not.toHaveBeenCalled()
      expect(committedRows).toHaveLength(0)
      expect(committedSourceState).toBe('undone')
    })

    it('non-atomic independent redo keeps source claimed and exposes recovery error when log fails after restoration', async () => {
      const commandId = 'test.nonAtomic.redo.lateLogFail'
      const restored: string[] = []
      const source = { executionState: 'undone' }
      let logCalls = 0
      const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
      const dataEngine = new DefaultDataEngine({} as any, container)
      dataEngine.emitOrmEntityEvent = jest.fn(async () => undefined)
      const actionLogService = {
        claimForRedo: jest.fn(async () => {
          if (source.executionState !== 'undone') return false
          source.executionState = 'redone'
          return true
        }),
        releaseRedoClaim: jest.fn(async () => {
          source.executionState = 'undone'
          return true
        }),
        log: jest.fn(async (payload: any) => {
          logCalls += 1
          if (logCalls === 1) throw new Error('audit storage failed')
          return { id: 'reconciled-log', ...payload }
        }),
      }
      container.register({
        dataEngine: asValue(dataEngine),
        actionLogService: asValue(actionLogService),
        rbacService: asValue({
          userHasAllFeatures: jest.fn(async () => true),
          resolveFeatureOrganizationAccess: jest.fn(async () => ({
            unrestricted: true,
            filterOrganizationIds: () => [],
          })),
        }),
      })

      registerCommand({
        id: commandId,
        replayAuthorization: { features: ['catalog.settings.manage'] },
        execute: async () => ({ id: 'row-1' }),
        redo: async () => {
          restored.push('row-1')
          return { id: 'row-1' }
        },
        undo: async () => undefined,
        buildLog: async () => ({ resourceKind: 'catalog.priceKind', resourceId: 'row-1', tenantId: 'tenant-1' }),
      })

      const ctx = {
        container,
        auth: { sub: 'user-1', tenantId: 'tenant-1', orgId: null },
        organizationScope: null,
        selectedOrganizationId: null,
        organizationIds: null,
      }
      const bus = new CommandBus()
      let err: unknown
      const replayOptions = {
        input: {},
        ctx,
        operationId: 'op-redo-recovery',
        redoLogEntry: { id: 'src-1', commandId },
      }
      try {
        await bus.execute(commandId, replayOptions)
      } catch (e) {
        err = e
      }

      expect(isCommandWriteRecoveryError(err)).toBe(true)
      expect(restored).toEqual(['row-1'])
      // Source MUST remain claimed (`redone`), NOT reopened to `undone`!
      expect(source.executionState).toBe('redone')
      expect(actionLogService.releaseRedoClaim).not.toHaveBeenCalled()

      // Explicit reconciliation completes the missing trace log without duplicating restoration
      await expect(bus.execute(commandId, {
        ...replayOptions, redoLogEntry: { ...replayOptions.redoLogEntry, id: 'other-source' },
      })).rejects.toMatchObject({ status: 409 })
      const reconciled = await bus.execute(commandId, replayOptions)
      expect(reconciled?.reconciled).toBe(true)
      expect(restored).toEqual(['row-1'])
      expect(logCalls).toBe(2)
    })

    it('non-atomic independent undo keeps claim held when markUndone fails after domain undo committed', async () => {
      const commandId = 'test.nonAtomic.undo.lateLogFail'
      const undoneRows: string[] = []
      const source = { executionState: 'done' }
      let markUndoneCalls = 0
      const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
      const dataEngine = new DefaultDataEngine({} as any, container)
      dataEngine.emitOrmEntityEvent = jest.fn(async () => undefined)
      const actionLogService = {
        findByUndoToken: jest.fn(async () => ({
          id: 'src-undo-1',
          commandId,
          tenantId: 'tenant-1',
          organizationId: 'org-1',
          resourceKind: 'catalog.priceKind',
          resourceId: 'pk-1',
          commandPayload: {},
        })),
        claimForUndo: jest.fn(async () => {
          if (source.executionState !== 'done') return false
          source.executionState = 'undoing'
          return true
        }),
        releaseUndoClaim: jest.fn(async () => {
          source.executionState = 'done'
          return true
        }),
        markUndone: jest.fn(async () => {
          markUndoneCalls += 1
          if (markUndoneCalls === 1) throw new Error('undo trace write failed')
          source.executionState = 'undone'
          return { id: 'undo-trace-1' }
        }),
      }
      container.register({
        dataEngine: asValue(dataEngine),
        actionLogService: asValue(actionLogService),
        rbacService: asValue({
          userHasAllFeatures: jest.fn(async () => true),
          resolveFeatureOrganizationAccess: jest.fn(async () => ({
            unrestricted: true,
            filterOrganizationIds: () => [],
          })),
        }),
      })

      registerCommand({
        id: commandId,
        replayAuthorization: { features: ['catalog.settings.manage'] },
        execute: async () => ({ id: 'pk-1' }),
        undo: async () => {
          undoneRows.push('pk-1')
        },
      })

      const ctx = {
        container,
        auth: { sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1' },
        organizationScope: null,
        selectedOrganizationId: 'org-1',
        organizationIds: ['org-1'],
      }
      const bus = new CommandBus()
      let err: unknown
      try {
        await bus.undo('token-1', ctx)
      } catch (e) {
        err = e
      }

      expect(isCommandWriteRecoveryError(err)).toBe(true)
      expect(undoneRows).toEqual(['pk-1'])
      expect(source.executionState).toBe('undoing')
      expect(actionLogService.releaseUndoClaim).not.toHaveBeenCalled()

      const reconciled = await bus.reconcileOperation((err as CommandWriteRecoveryError).operationId, ctx)
      expect(reconciled?.reconciled).toBe(true)
      expect(source.executionState).toBe('undone')
      expect(undoneRows).toEqual(['pk-1'])
    })

    it('preserves null organizationId on All-organizations undo trace logs instead of falling back to auth.orgId', async () => {
      const commandId = 'test.undo.all-orgs-trace'
      const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
      const dataEngine = new DefaultDataEngine({} as any, container)
      const markUndone = jest.fn(async (_id: string, traceLog?: Record<string, unknown>) => ({ id: 'undo-trace-all', ...traceLog }))
      container.register({
        dataEngine: asValue(dataEngine),
        actionLogService: asValue({
          findByUndoToken: jest.fn(async () => ({
            id: 'src-undo-all',
            commandId,
            tenantId: 'tenant-1',
            organizationId: null,
            resourceKind: 'catalog.priceKind',
            resourceId: 'pk-all',
            commandPayload: {},
          })),
          claimForUndo: jest.fn(async () => true),
          releaseUndoClaim: jest.fn(async () => true),
          markUndone,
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
        id: commandId,
        replayAuthorization: { features: ['catalog.settings.manage'] },
        execute: async () => ({ id: 'pk-all' }),
        undo: async () => {},
      })
      const ctx = {
        container,
        auth: { sub: 'user-1', tenantId: 'tenant-1', orgId: 'home-org', isSuperAdmin: true },
        organizationScope: {
          tenantId: 'tenant-1',
          selectedId: null,
          allowedIds: null,
          filterIds: null,
        },
        selectedOrganizationId: null,
        organizationIds: null,
        operationId: 'op-undo-all-orgs',
      }

      await new CommandBus().undo('token-all-orgs', ctx)
      expect(markUndone).toHaveBeenCalledWith(
        'src-undo-all',
        expect.objectContaining({
          tenantId: 'tenant-1',
          organizationId: null,
        }),
      )
    })
  })
})
