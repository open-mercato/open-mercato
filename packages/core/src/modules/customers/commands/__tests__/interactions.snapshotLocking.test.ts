jest.mock('../../lib/customerReferenceLocks', () => ({
  ...jest.requireActual('../../lib/customerReferenceLocks'),
  lockCustomerReferences: jest.fn(async () => undefined),
  lockCustomerReferenceRecord: jest.fn(async () => undefined),
  lockPersonCompanyReferences: jest.fn(async () => undefined),
}))

const findOneWithDecryptionMock = jest.fn()

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => findOneWithDecryptionMock(...args),
  findWithDecryption: async (_em: unknown, _entity: unknown, where: { id?: { $in?: string[] } }) => (where.id?.$in ?? []).map((id) => ({ id })),
}))

jest.mock('@open-mercato/shared/lib/commands/customFieldSnapshots', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/commands/customFieldSnapshots'),
  loadCustomFieldSnapshot: jest.fn(async () => ({})),
}))

jest.mock('@open-mercato/shared/lib/commands/helpers', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/commands/helpers'),
  setCustomFieldsIfAny: jest.fn(async () => undefined),
  emitCrudSideEffects: jest.fn(async () => undefined),
  emitCrudUndoSideEffects: jest.fn(async () => undefined),
}))

jest.mock('@open-mercato/shared/lib/crud/optimistic-lock-command', () => ({
  enforceRecordGoneIsConflict: jest.fn(),
  enforceCommandOptimisticLockWithGuards: jest.fn(async () => undefined),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

jest.mock('../../lib/calendar/eventTypeResolver', () => ({
  resolveScopedCalendarEventTypes: jest.fn(async () => ({
    items: [{
      key: 'meeting',
      selectable: true,
      behavior: {
        schemaVersion: 1,
        baseKind: 'meeting',
        selectable: true,
        order: 0,
        fields: {
          endTime: true,
          allDay: true,
          recurrence: true,
          location: 'location',
          people: 'attendees',
          priority: false,
          resources: true,
        },
        customFieldsetIds: [],
      },
    }],
  })),
  resolveCatalogEventType: (catalog: { items: Array<{ key: string }> }, key: string) =>
    catalog.items.find((item) => item.key === key),
}))

jest.mock('../../lib/interactionProjection', () => ({
  recomputeNextInteraction: jest.fn(async () => ({ nextInteractionId: null })),
}))

jest.mock('../shared', () => ({
  ...jest.requireActual('../shared'),
  requireTimelineParentEntity: jest.fn(async () => ({
    id: '33333333-3333-4333-8333-333333333333',
    kind: 'person',
  })),
  requireDealInScope: jest.fn(async () => undefined),
  emitQueryIndexUpsertEvents: jest.fn(async () => undefined),
  resolveParentResourceKind: jest.fn(() => 'customers.person'),
}))

import type { EntityManager } from '@mikro-orm/postgresql'
import { CommandBus } from '@open-mercato/shared/lib/commands'
import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { CustomerDeal, CustomerInteraction } from '../../data/entities'
import '../interactions'
import { lockCustomerReferenceRecord } from '../../lib/customerReferenceLocks'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORGANIZATION_ID = '22222222-2222-4222-8222-222222222222'
const ENTITY_ID = '33333333-3333-4333-8333-333333333333'
const INTERACTION_ID = '44444444-4444-4444-8444-444444444444'

type Deferred = {
  promise: Promise<void>
  resolve: () => void
}

function deferred(): Deferred {
  let resolve = () => undefined
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

type TestEntityManager = EntityManager & {
  commandIndex: number
  operationReads: number
  workingInteraction?: ReturnType<typeof interactionState>
  releaseLock?: () => void
}

type LoggedAction = {
  id: string
  commandId: string
  commandPayload: unknown
  snapshotBefore: unknown
  snapshotAfter: unknown
  undoToken: string
}

function interactionState() {
  return {
    id: INTERACTION_ID,
    organizationId: ORGANIZATION_ID,
    tenantId: TENANT_ID,
    entity: { id: ENTITY_ID, kind: 'person' },
    dealId: null,
    interactionType: 'meeting',
    title: 'A',
    body: null,
    status: 'planned',
    scheduledAt: new Date('2026-10-01T09:00:00.000Z'),
    occurredAt: null,
    priority: null,
    authorUserId: null,
    ownerUserId: null,
    appearanceIcon: null,
    appearanceColor: null,
    source: null,
    durationMinutes: 30,
    timezone: 'UTC',
    location: null,
    allDay: false,
    recurrenceRule: null,
    recurrenceEnd: null,
    participants: null,
    reminderMinutes: null,
    visibility: null,
    linkedEntities: null,
    guestPermissions: null,
    updatedAt: new Date('2026-10-01T08:00:00.000Z'),
    deletedAt: null,
  }
}

describe('customers.interactions.update locked snapshots', () => {
  it('captures B for the second concurrent update and undo restores B instead of A', async () => {
    const interaction = interactionState()
    const firstAtFlush = deferred()
    const allowFirstCommit = deferred()
    const secondWaitingForLock = deferred()
    const secondSnapshotCaptured = deferred()
    const secondMutationBlocked = deferred()
    const allowSecondMutation = deferred()
    const lockWaiters: Array<() => void> = []
    let lockHeld = false

    const acquireLock = async (em: TestEntityManager) => {
      if (lockHeld) {
        secondWaitingForLock.resolve()
        await new Promise<void>((resolve) => lockWaiters.push(resolve))
      }
      lockHeld = true
      em.releaseLock = () => {
        lockHeld = false
        lockWaiters.shift()?.()
      }
    }

    const makeEm = (commandIndex: number): TestEntityManager => {
      const em = {
        commandIndex,
        operationReads: 0,
        fork: () => em,
        isInTransaction: () => false,
        begin: jest.fn(async () => undefined),
        commit: jest.fn(async () => {
          if (em.workingInteraction) Object.assign(interaction, em.workingInteraction)
          em.releaseLock?.()
          em.releaseLock = undefined
        }),
        rollback: jest.fn(async () => {
          em.releaseLock?.()
          em.releaseLock = undefined
        }),
        flush: jest.fn(async () => {
          if (commandIndex === 1) {
            firstAtFlush.resolve()
            await allowFirstCommit.promise
          }
        }),
        persist: jest.fn(),
        create: jest.fn((_entity: unknown, values: Record<string, unknown>) => values),
        execute: jest.fn(async () => [{ updated_at: interaction.updatedAt }]),
      }
      return em as unknown as TestEntityManager
    }

    findOneWithDecryptionMock.mockImplementation(
      async (em: TestEntityManager, entity: unknown, _where: unknown, options?: { populate?: string[] }) => {
        if (entity !== CustomerInteraction) return null
        if (options?.populate) {
          if (em.commandIndex === 2) secondSnapshotCaptured.resolve()
          return interaction
        }
        em.operationReads += 1
        if (em.commandIndex === 2 && em.operationReads === 1) {
          secondMutationBlocked.resolve()
          await allowSecondMutation.promise
        }
        em.workingInteraction ??= {
          ...interaction,
          entity: { ...interaction.entity },
        }
        return em.workingInteraction
      },
    )

    const logs: LoggedAction[] = []
    const guardInputs: unknown[] = []
    const actionLogService = {
      log: jest.fn(async (input: Record<string, unknown>) => {
        const log = {
          ...input,
          id: `log-${logs.length + 1}`,
          commandId: String(input.commandId),
          commandPayload: input.commandPayload,
          snapshotBefore: input.snapshotBefore,
          snapshotAfter: input.snapshotAfter,
          undoToken: String(input.undoToken),
        } as LoggedAction
        logs.push(log)
        return log
      }),
    }
    const dataEngine = { flushOrmEntityChanges: jest.fn(async () => undefined) }

    const makeContext = (commandIndex: number): CommandRuntimeContext => {
      const em = makeEm(commandIndex)
      const container = {
        hasRegistration: (token: string) => ['em', 'actionLogService', 'dataEngine', 'eventBus', 'organizationHierarchyService', 'tenantEncryptionService'].includes(token),
        resolve: (token: string) => {
          if (token === 'em') return em
          if (token === 'actionLogService') return actionLogService
          if (token === 'dataEngine') return dataEngine
          if (token === 'eventBus') return { emitEvent: jest.fn(async () => undefined) }
          if (token === 'organizationHierarchyService') return { resolveAncestorIds: async () => [] }
          if (token === 'tenantEncryptionService') return undefined
          throw new Error(`Unexpected dependency: ${token}`)
        },
      }
      return {
        container,
        auth: { sub: 'actor', tenantId: TENANT_ID, orgId: ORGANIZATION_ID },
        organizationScope: null,
        selectedOrganizationId: ORGANIZATION_ID,
        organizationIds: [ORGANIZATION_ID],
        beforeTransactionalWrite: async (transactionalEm, input) => {
          guardInputs.push(input)
          await acquireLock(transactionalEm as TestEntityManager)
        },
      } as unknown as CommandRuntimeContext
    }

    const bus = new CommandBus()
    const first = bus.execute('customers.interactions.update', {
      input: { id: INTERACTION_ID, title: 'B' },
      ctx: makeContext(1),
      skipCacheInvalidation: true,
    })
    await firstAtFlush.promise

    const second = bus.execute('customers.interactions.update', {
      input: { id: INTERACTION_ID, title: 'C' },
      ctx: makeContext(2),
      skipCacheInvalidation: true,
    })
    await secondWaitingForLock.promise
    allowFirstCommit.resolve()
    await secondSnapshotCaptured.promise
    await secondMutationBlocked.promise
    await first
    allowSecondMutation.resolve()
    await second

    expect(logs).toHaveLength(2)
    expect(logs[0].snapshotBefore).toMatchObject({ interaction: { title: 'A' } })
    expect(logs[0].snapshotAfter).toMatchObject({ interaction: { title: 'B' } })
    expect(logs[1].snapshotBefore).toMatchObject({ interaction: { title: 'B' } })
    expect(logs[1].snapshotAfter).toMatchObject({ interaction: { title: 'C' } })
    expect(guardInputs).toEqual([
      { id: INTERACTION_ID, title: 'B' },
      { id: INTERACTION_ID, title: 'C' },
    ])
    expect(interaction.title).toBe('C')

    const update = commandRegistry.get('customers.interactions.update') as CommandHandler
    const advisoryLock = lockCustomerReferenceRecord as jest.Mock
    advisoryLock.mockClear()
    findOneWithDecryptionMock.mockClear()
    await update.undo?.({ input: {}, ctx: makeContext(3), logEntry: logs[1] })

    expect(interaction.title).toBe('B')
    const advisoryOrder = advisoryLock.mock.invocationCallOrder[0]
    const rowLockReads = findOneWithDecryptionMock.mock.calls
      .map((call, index) => ({ options: call[3] as { lockMode?: unknown } | undefined, order: findOneWithDecryptionMock.mock.invocationCallOrder[index] }))
      .filter((read) => read.options?.lockMode)
    expect(advisoryOrder).toBeDefined()
    expect(rowLockReads.length).toBeGreaterThan(0)
    expect(rowLockReads.every((read) => read.order > advisoryOrder)).toBe(true)
  })
})

describe('interaction undo/redo lock order', () => {
  const DEAL_PRE = '55555555-5555-4555-8555-555555555555'
  const DEAL_SNAP = '66666666-6666-4666-8666-666666666666'
  const events: string[] = []

  const snapshot = (entityId: string | null) => ({
    interaction: {
      ...interactionState(),
      entityId,
      entityKind: 'person',
      dealId: DEAL_SNAP,
      linkedEntities: [{ id: DEAL_PRE, type: 'deal', label: 'D' }],
      scheduledAt: null,
    },
  })

  const run = async (
    commandId: string,
    phase: 'undo' | 'redo',
    logEntry: Record<string, unknown>,
    options: { stored?: Record<string, unknown> | null; updatedAtOnLock?: Date } = {},
  ) => {
    events.length = 0
    const stored = options.stored === undefined ? { ...interactionState(), dealId: DEAL_PRE } : options.stored
    const em = {
      fork: () => em,
      isInTransaction: () => true,
      begin: jest.fn(async () => undefined),
      commit: jest.fn(async () => undefined),
      rollback: jest.fn(async () => undefined),
      flush: jest.fn(async () => undefined),
      persist: jest.fn(),
      remove: jest.fn(),
      create: jest.fn((_entity: unknown, values: Record<string, unknown>) => values),
      execute: jest.fn(async (sql: string, params?: unknown[]) => {
        if (sql.includes('pg_advisory_xact_lock')) events.push(`advisory:${String(params?.[0]).includes('customer_deal') ? 'deal' : 'customer'}`)
        return [{ updated_at: interactionState().updatedAt }]
      }),
    }
    findOneWithDecryptionMock.mockReset()
    findOneWithDecryptionMock.mockImplementation(async (_em: unknown, entity: unknown, _where: unknown, opts?: { lockMode?: unknown }) => {
      if (entity === CustomerDeal) return { id: (_where as { id: string }).id, tenantId: TENANT_ID, organizationId: ORGANIZATION_ID }
      if (entity !== CustomerInteraction || !stored) return null
      if (opts?.lockMode) {
        events.push('row')
        return options.updatedAtOnLock ? { ...stored, updatedAt: options.updatedAtOnLock } : stored
      }
      return stored
    })
    const container = {
      resolve: (token: string) => {
        if (token === 'em') return em
        if (token === 'dataEngine') return { flushOrmEntityChanges: jest.fn(async () => undefined) }
        if (token === 'eventBus') return { emitEvent: jest.fn(async () => undefined) }
        if (token === 'organizationHierarchyService') return { resolveAncestorIds: async () => [] }
        if (token === 'tenantEncryptionService') return undefined
        return { log: jest.fn() }
      },
    }
    const ctx = {
      container,
      auth: { sub: 'actor', tenantId: TENANT_ID, orgId: ORGANIZATION_ID },
      organizationScope: null,
      selectedOrganizationId: ORGANIZATION_ID,
      organizationIds: [ORGANIZATION_ID],
    } as unknown as CommandRuntimeContext
    const handler = commandRegistry.get(commandId) as CommandHandler
    return (handler[phase] as NonNullable<CommandHandler['undo']>)({ input: {}, ctx, logEntry } as never)
  }

  const expectDealLocksBeforeRow = () => {
    const rowAt = events.indexOf('row')
    expect(rowAt).toBeGreaterThan(-1)
    const dealLocks = events.map((event, index) => ({ event, index })).filter((item) => item.event === 'advisory:deal')
    expect(dealLocks.length).toBeGreaterThan(0)
    expect(dealLocks.every((item) => item.index < rowAt)).toBe(true)
    const customerLocks = events.map((event, index) => ({ event, index })).filter((item) => item.event === 'advisory:customer')
    expect(customerLocks.every((item) => item.index < rowAt)).toBe(true)
    if (customerLocks.length) expect(Math.max(...customerLocks.map((item) => item.index))).toBeLessThan(Math.min(...dealLocks.map((item) => item.index)))
    expect(events.slice(rowAt).some((event) => event.startsWith('advisory'))).toBe(false)
  }

  it.each([
    ['undo create', 'customers.interactions.create', 'undo', () => ({ resourceId: INTERACTION_ID })],
    ['redo create', 'customers.interactions.create', 'redo', () => ({ snapshotAfter: snapshot(ENTITY_ID) })],
    ['undo update', 'customers.interactions.update', 'undo', () => ({ commandPayload: { undo: { before: snapshot(ENTITY_ID) } } })],
    ['undo delete', 'customers.interactions.delete', 'undo', () => ({ commandPayload: { undo: { before: snapshot(ENTITY_ID) } } })],
    ['undo complete', 'customers.interactions.complete', 'undo', () => ({ commandPayload: { undo: { before: snapshot(ENTITY_ID) } } })],
    ['undo cancel', 'customers.interactions.cancel', 'undo', () => ({ commandPayload: { undo: { before: snapshot(ENTITY_ID) } } })],
  ] as const)('%s takes deal advisory locks before the row lock', async (_name, commandId, phase, makeEntry) => {
    await run(commandId, phase, makeEntry() as Record<string, unknown>)
    expectDealLocksBeforeRow()
  })

  it('locks deals from both the stored row and the restored snapshot', async () => {
    await run('customers.interactions.update', 'undo', { commandPayload: { undo: { before: snapshot(ENTITY_ID) } } })
    expect(events.filter((event) => event === 'advisory:deal')).toHaveLength(2)
  })

  it('rejects with 409 when the row changed between the pre-read and the row lock', async () => {
    await expect(run('customers.interactions.update', 'undo', { commandPayload: { undo: { before: snapshot(ENTITY_ID) } } }, {
      updatedAtOnLock: new Date('2026-10-02T00:00:00.000Z'),
    })).rejects.toMatchObject({ status: 409 })
  })

  it('rejects with 409 when a parentless row gains a parent after the row lock', async () => {
    const parentless = { ...interactionState(), entity: null }
    const lockedRow = interactionState()
    let reads = 0
    findOneWithDecryptionMock.mockReset()
    findOneWithDecryptionMock.mockImplementation(async (_em: unknown, entity: unknown, _where: unknown, opts?: { lockMode?: unknown }) => {
      if (entity !== CustomerInteraction) return null
      reads += 1
      return opts?.lockMode ? lockedRow : parentless
    })
    const em = { fork: () => em, isInTransaction: () => true, begin: jest.fn(), commit: jest.fn(), rollback: jest.fn(), flush: jest.fn(), persist: jest.fn(), remove: jest.fn(), execute: jest.fn(async () => []) }
    const ctx = {
      container: { resolve: (token: string) => (token === 'em' ? em : { log: jest.fn() }) },
      auth: { sub: 'actor', tenantId: TENANT_ID, orgId: ORGANIZATION_ID },
      organizationScope: null,
      selectedOrganizationId: ORGANIZATION_ID,
      organizationIds: [ORGANIZATION_ID],
    } as unknown as CommandRuntimeContext
    const handler = commandRegistry.get('customers.interactions.create') as CommandHandler
    await expect(handler.undo?.({ input: {}, ctx, logEntry: { resourceId: INTERACTION_ID } } as never)).rejects.toMatchObject({ status: 409 })
    expect(reads).toBe(2)
  })
})
