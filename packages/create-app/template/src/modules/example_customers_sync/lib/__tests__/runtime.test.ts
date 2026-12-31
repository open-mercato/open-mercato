import { asValue, createContainer, type AwilixContainer } from 'awilix'
import { DefaultDataEngine } from '@open-mercato/shared/lib/data/engine'
import { CommandBus, commandRegistry, registerCommand, clearMemoryCommandOperationStore, type CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { SafeCommandPreconditionError } from '@open-mercato/shared/lib/commands/safe-recovery-contract'
import { ensureOrganizationScope, ensureTenantScope } from '@open-mercato/shared/lib/commands/scope'
import {
  buildExampleCustomersSyncCommandOptions,
  createScopedSyncContainer,
  EXAMPLE_CUSTOMERS_SYNC_INBOUND_ORIGIN,
  EXAMPLE_CUSTOMERS_SYNC_OUTBOUND_ORIGIN,
} from '../runtime'

const TENANT_ID = '22222222-2222-4222-8222-222222222222'
const ORG_ID = '33333333-3333-4333-8333-333333333333'
const OTHER_ID = '44444444-4444-4444-8444-444444444444'

const container = { resolve: <T = unknown>(name: string): T => { throw new Error(`Unexpected resolve: ${name}`) } }
const scope = { tenantId: TENANT_ID, organizationId: ORG_ID }

describe('buildExampleCustomersSyncCommandOptions', () => {
  it.each([EXAMPLE_CUSTOMERS_SYNC_INBOUND_ORIGIN, EXAMPLE_CUSTOMERS_SYNC_OUTBOUND_ORIGIN])(
    'runs %s commands as a trusted system actor instead of a synthetic user',
    (origin) => {
      const { ctx, metadata } = buildExampleCustomersSyncCommandOptions(container, scope, origin)

      expect(ctx.auth).toBeNull()
      expect(ctx.systemActor).toBe(true)
      expect(ctx.tenantId).toBe(TENANT_ID)
      expect(ctx.selectedOrganizationId).toBe(ORG_ID)
      expect(ctx.organizationScope).toEqual({
        selectedId: ORG_ID,
        filterIds: [ORG_ID],
        allowedIds: [ORG_ID],
        tenantId: TENANT_ID,
      })
      expect(ctx.syncOrigin).toBe(origin)
      expect(ctx.container).toBe(container)
      expect(metadata).toEqual({
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        actorUserId: null,
        context: { systemActor: 'system:trusted-context', reason: origin },
      })
    },
  )

  it('keeps the sync confined to its own tenant and organization', () => {
    const { ctx } = buildExampleCustomersSyncCommandOptions(container, scope, EXAMPLE_CUSTOMERS_SYNC_INBOUND_ORIGIN)

    expect(() => ensureTenantScope(ctx, TENANT_ID)).not.toThrow()
    expect(() => ensureOrganizationScope(ctx, ORG_ID)).not.toThrow()
    expect(() => ensureTenantScope(ctx, OTHER_ID)).toThrow()
    expect(() => ensureOrganizationScope(ctx, OTHER_ID)).toThrow()
  })
})


jest.mock('@open-mercato/shared/lib/data/engine', () => ({
  DefaultDataEngine: jest.fn().mockImplementation((em: unknown, parent: unknown) => ({ em, parent, flushOrmEntityChanges: jest.fn(async () => undefined), drainPendingOrmEntityChanges: jest.fn(() => []) })),
}))

describe('actual sync command containers', () => {
  const commandId = 'example_customers_sync.admission_fixture'
  const owned: AwilixContainer[] = []
  let previousHandler: ReturnType<typeof commandRegistry.get>

  beforeEach(() => {
    previousHandler = commandRegistry.get(commandId)
    commandRegistry.unregister(commandId)
    clearMemoryCommandOperationStore()
    jest.mocked(DefaultDataEngine).mockClear()
  })

  afterEach(async () => {
    commandRegistry.unregister(commandId)
    if (previousHandler) registerCommand(previousHandler)
    clearMemoryCommandOperationStore()
    for (const parent of owned.splice(0)) await parent.dispose()
  })

  function fixture(kind: 'absent' | 'unprotected' | 'protected' = 'absent') {
    const parent = createContainer()
    owned.push(parent)
    const scopedEm = { clear: jest.fn() }
    const em = { fork: jest.fn(() => scopedEm) }
    const bus = new CommandBus()
    const admission = jest.fn(async () => {
      if (kind === 'protected') throw new SafeCommandPreconditionError('migration_required')
    })
    parent.register({ commandBus: asValue(bus), em: asValue(em) })
    if (kind !== 'absent') parent.register({ commandOperationLedger: asValue({ protocol: 'command-recovery/v1', assertLegacyWriteAllowed: admission }) })
    const worker = { resolve: parent.resolve.bind(parent), container: parent }
    const seen: CommandRuntimeContext[] = []
    const effect = jest.fn(async () => undefined)
    registerCommand({
      id: commandId,
      async execute(_input: unknown, ctx: CommandRuntimeContext) {
        seen.push(ctx)
        await effect()
        return {}
      },
    })
    return { parent, worker, em, scopedEm, bus, admission, seen, effect }
  }

  it('preserves direct actual-container identity and selects the actual worker container', () => {
    const context = fixture()
    const direct = buildExampleCustomersSyncCommandOptions(context.parent, scope, EXAMPLE_CUSTOMERS_SYNC_INBOUND_ORIGIN)
    const worker = buildExampleCustomersSyncCommandOptions(context.worker, scope, EXAMPLE_CUSTOMERS_SYNC_INBOUND_ORIGIN)
    expect(direct.ctx.container).toBe(context.parent)
    expect(worker.ctx.container).toBe(context.parent)
    expect(worker.ctx.container).not.toBe(context.worker)
    expect(worker.ctx).toMatchObject({ auth: null, systemActor: true, tenantId: TENANT_ID, selectedOrganizationId: ORG_ID })
  })

  it('retains a fresh scoped EM and a lazy per-invocation data engine with truthful memberships', () => {
    const context = fixture()
    const scoped = createScopedSyncContainer(context.worker)
    expect(context.em.fork).toHaveBeenCalledWith({ clear: true })
    expect(scoped.resolve('em')).toBe(context.scopedEm)
    expect(jest.mocked(DefaultDataEngine)).not.toHaveBeenCalled()
    expect(context.parent.hasRegistration('dataEngine')).toBe(false)
    expect(scoped.hasRegistration('em')).toBe(true)
    expect(scoped.hasRegistration('dataEngine')).toBe(true)
    expect(scoped.hasRegistration('commandOperationLedger')).toBe(false)
    expect(scoped.hasRegistration('commandBus')).toBe(true)
    const engine = scoped.resolve('dataEngine')
    expect(scoped.resolve('dataEngine')).toBe(engine)
    expect(jest.mocked(DefaultDataEngine)).toHaveBeenCalledTimes(1)
    expect(jest.mocked(DefaultDataEngine)).toHaveBeenCalledWith(context.scopedEm, context.parent)
    expect(scoped.resolve('commandBus')).toBe(context.bus)
    expect(scoped.resolve('em')).not.toBe(context.em)
  })

  it.each(['absent', 'unprotected'] as const)('executes through real admission with %s ledger and the same scoped overlay', async (kind) => {
    const context = fixture(kind)
    const scoped = createScopedSyncContainer(context.worker)
    const options = buildExampleCustomersSyncCommandOptions(scoped, scope, EXAMPLE_CUSTOMERS_SYNC_OUTBOUND_ORIGIN)
    await context.bus.execute(commandId, { ...options, input: {} })
    expect(context.effect).toHaveBeenCalledTimes(1)
    expect(context.seen[0].container).toBe(scoped)
    expect(context.seen[0].container.resolve('em')).toBe(context.scopedEm)
    if (kind === 'unprotected') expect(context.admission).toHaveBeenCalledWith(scope, commandId, 'execute')
    else expect(context.admission).not.toHaveBeenCalled()
  })

  it('refuses a protected writer before a sync effect', async () => {
    const context = fixture('protected')
    const scoped = createScopedSyncContainer(context.worker)
    const options = buildExampleCustomersSyncCommandOptions(scoped, scope, EXAMPLE_CUSTOMERS_SYNC_OUTBOUND_ORIGIN)
    const execution = context.bus.execute(commandId, { ...options, input: {} })
    await expect(execution).rejects.toBeInstanceOf(SafeCommandPreconditionError)
    await expect(execution).rejects.toMatchObject({ reason: 'migration_required', mutationStarted: false })
    expect(context.admission).toHaveBeenCalledWith(scope, commandId, 'execute')
    expect(context.effect).not.toHaveBeenCalled()
    expect(context.seen).toEqual([])
  })

  it.each([undefined, 'registered'])('refuses malformed parent registration %s before override or command use', async (membership) => {
    const context = fixture()
    jest.spyOn(context.parent, 'hasRegistration').mockReturnValue(membership as never)
    const scoped = createScopedSyncContainer(context.worker)
    expect(() => scoped.hasRegistration('dataEngine')).toThrow(SafeCommandPreconditionError)
    const options = buildExampleCustomersSyncCommandOptions(scoped, scope, EXAMPLE_CUSTOMERS_SYNC_OUTBOUND_ORIGIN)
    const execution = context.bus.execute(commandId, { ...options, input: {} })
    await expect(execution).rejects.toBeInstanceOf(SafeCommandPreconditionError)
    await expect(execution).rejects.toMatchObject({ reason: 'unsupported_host', mutationStarted: false })
    expect(context.admission).not.toHaveBeenCalled()
    expect(context.effect).not.toHaveBeenCalled()
    expect(context.seen).toEqual([])
  })

  it('does not turn a missing or throwing parent registration method into absence', async () => {
    const context = fixture()
    const missing = createScopedSyncContainer({ resolve: context.worker.resolve })
    expect(() => missing.hasRegistration('commandOperationLedger')).toThrow(SafeCommandPreconditionError)
    expect(() => missing.hasRegistration('em')).toThrow(SafeCommandPreconditionError)
    const options = buildExampleCustomersSyncCommandOptions(missing, scope, EXAMPLE_CUSTOMERS_SYNC_OUTBOUND_ORIGIN)
    const execution = context.bus.execute(commandId, { ...options, input: {} })
    await expect(execution).rejects.toBeInstanceOf(SafeCommandPreconditionError)
    await expect(execution).rejects.toMatchObject({ reason: 'unsupported_host', mutationStarted: false })
    const failure = new Error('[internal] Registration unavailable')
    jest.spyOn(context.parent, 'hasRegistration').mockImplementation(() => { throw failure })
    const throwing = createScopedSyncContainer(context.worker)
    expect(() => throwing.hasRegistration('commandOperationLedger')).toThrow(failure)
    expect(() => throwing.hasRegistration('dataEngine')).toThrow(failure)
    expect(context.effect).not.toHaveBeenCalled()
  })
})
