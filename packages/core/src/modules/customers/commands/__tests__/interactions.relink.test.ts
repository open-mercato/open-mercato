jest.mock('../../lib/customerReferenceLocks', () => ({
  ...jest.requireActual('../../lib/customerReferenceLocks'),
  lockCustomerReferences: jest.fn(async () => undefined),
  lockCustomerReferenceRecord: jest.fn(async () => undefined),
  lockPersonCompanyReferences: jest.fn(async () => undefined),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (emInstance: EmLike, entity: unknown, filters: unknown, opts?: unknown) =>
    emInstance.find(entity, filters, opts),
  findOneWithDecryption: (emInstance: EmLike, entity: unknown, filters: unknown, opts?: unknown) =>
    emInstance.findOne(entity, filters, opts),
}))

import '@open-mercato/core/modules/customers/commands'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import { Organization } from '@open-mercato/core/modules/directory/data/entities'
import { CustomerDeal, CustomerEntity, CustomerInteraction } from '../../data/entities'
import { registerCoreInjectionTables, registerCoreInjectionWidgets, registerEnabledModuleIds } from '@open-mercato/shared/modules/widgets/injection-loader'

beforeEach(() => {
  registerCoreInjectionWidgets([])
  registerCoreInjectionTables([])
  registerEnabledModuleIds(['customers'])
})

type EmLike = {
  find: (...args: unknown[]) => Promise<unknown>
  findOne: (...args: unknown[]) => Promise<unknown>
}

type EmitCall = {
  event: string
  payload: Record<string, unknown>
}

const TENANT_ID = '99999999-9999-4999-8999-999999999999'
const ORG_ID = '88888888-8888-4888-8888-888888888888'
const INTERACTION_ID = '44444444-4444-4444-8444-444444444444'
const CURRENT_ENTITY_ID = '11111111-1111-4111-8111-111111111111'
const TARGET_ENTITY_ID = '22222222-2222-4222-8222-222222222222'
const DEAL_ENTITY_ID = '33333333-3333-4333-8333-333333333333'
const FOREIGN_ENTITY_ID = '55555555-5555-4555-8555-555555555555'

function createKyselyStub() {
  const chain: Record<string, unknown> = {}
  chain.select = jest.fn(() => chain)
  chain.selectAll = jest.fn(() => chain)
  chain.where = jest.fn(() => chain)
  chain.orderBy = jest.fn(() => chain)
  chain.limit = jest.fn(() => chain)
  chain.values = jest.fn(() => chain)
  chain.set = jest.fn(() => chain)
  chain.onConflict = jest.fn(() => chain)
  chain.returning = jest.fn(() => chain)
  chain.executeTakeFirst = jest.fn(async () => undefined)
  chain.execute = jest.fn(async () => [])
  return {
    selectFrom: jest.fn(() => chain),
    insertInto: jest.fn(() => chain),
    updateTable: jest.fn(() => chain),
    deleteFrom: jest.fn(() => chain),
  }
}

function createEntity(id: string, kind: string, organizationId = ORG_ID): CustomerEntity {
  return {
    id,
    kind,
    organizationId,
    tenantId: TENANT_ID,
    deletedAt: null,
  } as unknown as CustomerEntity
}

function createInteraction(entity: CustomerEntity | null): CustomerInteraction {
  return {
    id: INTERACTION_ID,
    organizationId: ORG_ID,
    tenantId: TENANT_ID,
    entity,
    interactionType: 'task',
    title: 'Follow up',
    body: null,
    status: 'planned',
    scheduledAt: new Date('2026-05-01T10:00:00.000Z'),
    occurredAt: null,
    priority: null,
    authorUserId: null,
    ownerUserId: null,
    dealId: null,
    source: null,
    appearanceIcon: null,
    appearanceColor: null,
    pinned: false,
    durationMinutes: null,
    timezone: 'America/New_York',
    location: null,
    allDay: null,
    recurrenceRule: null,
    recurrenceEnd: null,
    participants: null,
    reminderMinutes: null,
    visibility: null,
    linkedEntities: null,
    guestPermissions: null,
    createdAt: new Date('2026-04-10T08:00:00.000Z'),
    updatedAt: new Date('2026-04-10T08:00:00.000Z'),
    deletedAt: null,
  } as unknown as CustomerInteraction
}

function createHarness(interaction: CustomerInteraction | null, entities: CustomerEntity[], organizationExists = true) {
  const emitCalls: EmitCall[] = []
  const recomputedEntityIds: string[] = []

  const kysely = createKyselyStub()
  const trackingKysely = {
    ...kysely,
    selectFrom: jest.fn((table: string) => {
      const chain = kysely.selectFrom(table) as Record<string, unknown>
      const where = chain.where as (...args: unknown[]) => unknown
      chain.where = jest.fn((column: string, op: string, value: unknown) => {
        if (table === 'customer_interactions' && column === 'entity_id' && typeof value === 'string') {
          recomputedEntityIds.push(value)
        }
        return where(column, op, value)
      })
      return chain
    }),
  }

  const persist = jest.fn()
  const em: Record<string, unknown> = {
    getKysely: jest.fn(() => trackingKysely),
    findOne: jest.fn(async (ctor: unknown, where: Record<string, unknown>) => {
      if (ctor === CustomerInteraction) {
        return where.id === interaction?.id ? interaction : null
      }
      if (ctor === Organization) {
        return organizationExists && where.id === ORG_ID && where.tenant === TENANT_ID &&
          where.deletedAt === null && (where.isActive === undefined || where.isActive === true) ? { id: ORG_ID } : null
      }
      if (ctor === CustomerEntity) {
        return (
          entities.find(
            (candidate) =>
              candidate.id === where.id &&
              candidate.tenantId === where.tenantId &&
              candidate.organizationId === where.organizationId,
          ) ?? null
        )
      }
      if (ctor === CustomerDeal) {
        return where.id === DEAL_ENTITY_ID
          ? ({ id: DEAL_ENTITY_ID, tenantId: TENANT_ID, organizationId: ORG_ID, deletedAt: null } as unknown)
          : null
      }
      return null
    }),
    find: jest.fn(async () => []),
    nativeDelete: jest.fn(async () => {}),
    create: jest.fn((ctor: unknown, payload: Record<string, unknown>) => ({ __entity: ctor, ...payload })),
    persist,
    flush: jest.fn(async () => {}),
    execute: jest.fn(async () => [{ updated_at: interaction.updatedAt }]),
    transactional: jest.fn(async (fn: (inner: unknown) => Promise<unknown>) => fn(em)),
    begin: jest.fn(async () => {}),
    commit: jest.fn(async () => {}),
    rollback: jest.fn(async () => {}),
    getReference: jest.fn(),
    remove: jest.fn(),
  }
  em.fork = jest.fn(() => em)

  const dataEngine: Pick<DataEngine, 'setCustomFields' | 'emitOrmEntityEvent'> & Record<string, unknown> = {
    setCustomFields: jest.fn(async () => {}),
    emitOrmEntityEvent: jest.fn(async () => {}),
  }
  dataEngine.markOrmEntityChange = jest.fn(() => {})
  dataEngine.flushOrmEntityChanges = jest.fn(async () => {})

  const eventBus = {
    emitEvent: jest.fn(async (event: string, payload: Record<string, unknown>) => {
      emitCalls.push({ event, payload })
    }),
  }

  const container = {
    resolve: (token: string) => {
      switch (token) {
        case 'em':
          return em
        case 'dataEngine':
          return dataEngine
        case 'eventBus':
          return eventBus
        case 'organizationHierarchyService':
          return { resolveAncestorIds: async () => [] }
        default:
          throw new Error(`Unexpected dependency: ${token}`)
      }
    },
  }

  const ctx = {
    container,
    auth: { sub: null, tenantId: TENANT_ID, orgId: ORG_ID },
    selectedOrganizationId: ORG_ID,
    organizationScope: null,
    organizationIds: null,
    request: undefined,
  } as unknown as CommandRuntimeContext

  return { ctx, emitCalls, recomputedEntityIds, persist }
}

function nextInteractionTargets(emitCalls: EmitCall[]): string[] {
  return emitCalls
    .filter((call) => call.event === 'customers.next_interaction.updated')
    .map((call) => String(call.payload.entityId))
}

function handler(action = 'update'): CommandHandler {
  const found = commandRegistry.get(`customers.interactions.${action}`) as CommandHandler
  expect(found).toBeDefined()
  return found
}

describe('customers.interactions.update — re-linking to a different CRM record (#5938)', () => {
  afterEach(() => {
    jest.clearAllMocks()
  })

  it('re-attaches the interaction to the requested person', async () => {
    const current = createEntity(CURRENT_ENTITY_ID, 'company')
    const target = createEntity(TARGET_ENTITY_ID, 'person')
    const interaction = createInteraction(current)
    const { ctx } = createHarness(interaction, [current, target])

    await handler().execute!(
      { id: INTERACTION_ID, tenantId: TENANT_ID, organizationId: ORG_ID, entityId: TARGET_ENTITY_ID },
      ctx,
    )

    expect(interaction.entity).toBe(target)
  })

  it('recomputes the next interaction for both the old and the new entity', async () => {
    const current = createEntity(CURRENT_ENTITY_ID, 'company')
    const target = createEntity(TARGET_ENTITY_ID, 'person')
    const interaction = createInteraction(current)
    const { ctx, emitCalls, recomputedEntityIds } = createHarness(interaction, [current, target])

    await handler().execute!(
      { id: INTERACTION_ID, tenantId: TENANT_ID, organizationId: ORG_ID, entityId: TARGET_ENTITY_ID },
      ctx,
    )

    expect(recomputedEntityIds).toEqual(expect.arrayContaining([CURRENT_ENTITY_ID, TARGET_ENTITY_ID]))
    expect(nextInteractionTargets(emitCalls).sort()).toEqual([CURRENT_ENTITY_ID, TARGET_ENTITY_ID].sort())
  })

  it('leaves the link untouched and recomputes once when entityId is omitted', async () => {
    const current = createEntity(CURRENT_ENTITY_ID, 'company')
    const interaction = createInteraction(current)
    const { ctx, emitCalls, recomputedEntityIds } = createHarness(interaction, [current])

    await handler().execute!(
      { id: INTERACTION_ID, tenantId: TENANT_ID, organizationId: ORG_ID, title: 'Renamed' },
      ctx,
    )

    expect(interaction.entity).toBe(current)
    expect(interaction.title).toBe('Renamed')
    expect(recomputedEntityIds).toEqual([CURRENT_ENTITY_ID])
    expect(nextInteractionTargets(emitCalls)).toEqual([CURRENT_ENTITY_ID])
  })

  it('treats re-sending the current entityId as a no-op', async () => {
    const current = createEntity(CURRENT_ENTITY_ID, 'company')
    const interaction = createInteraction(current)
    const { ctx, emitCalls } = createHarness(interaction, [current])

    await handler().execute!(
      { id: INTERACTION_ID, tenantId: TENANT_ID, organizationId: ORG_ID, entityId: CURRENT_ENTITY_ID },
      ctx,
    )

    expect(interaction.entity).toBe(current)
    expect(nextInteractionTargets(emitCalls)).toEqual([CURRENT_ENTITY_ID])
  })

  it('uses the stored UUID for projections when the request uses uppercase', async () => {
    const canonicalId = 'a1b2c3d4-1212-4121-8321-b1c2d3e4f509'
    const current = createEntity(canonicalId, 'company')
    const interaction = createInteraction(current)
    const { ctx, emitCalls, recomputedEntityIds } = createHarness(interaction, [current])

    await handler().execute!({
      id: INTERACTION_ID, tenantId: TENANT_ID, organizationId: ORG_ID, entityId: canonicalId.toUpperCase(),
    }, ctx)

    expect(interaction.entity).toBe(current)
    expect(recomputedEntityIds).toEqual([canonicalId])
    expect(nextInteractionTargets(emitCalls)).toEqual([canonicalId])
  })

  it('rejects an entity that belongs to another organization', async () => {
    const current = createEntity(CURRENT_ENTITY_ID, 'company')
    const foreign = createEntity(FOREIGN_ENTITY_ID, 'person', '77777777-7777-4777-8777-777777777777')
    const interaction = createInteraction(current)
    const { ctx } = createHarness(interaction, [current, foreign])

    await expect(
      handler().execute!(
        { id: INTERACTION_ID, tenantId: TENANT_ID, organizationId: ORG_ID, entityId: FOREIGN_ENTITY_ID },
        ctx,
      ),
    ).rejects.toBeDefined()
    expect(interaction.entity).toBe(current)
  })

  it('rejects re-linking to a deal instead of a person or company', async () => {
    const current = createEntity(CURRENT_ENTITY_ID, 'company')
    const interaction = createInteraction(current)
    const { ctx } = createHarness(interaction, [current])

    await expect(
      handler().execute!(
        { id: INTERACTION_ID, tenantId: TENANT_ID, organizationId: ORG_ID, entityId: DEAL_ENTITY_ID },
        ctx,
      ),
    ).rejects.toMatchObject({ status: 422 })
    expect(interaction.entity).toBe(current)
  })

  describe('undo', () => {
    function buildSnapshot(entityId: string | null): Record<string, unknown> {
      return {
        interaction: {
          id: INTERACTION_ID,
          organizationId: ORG_ID,
          tenantId: TENANT_ID,
          entityId,
          entityKind: entityId ? 'company' : null,
          dealId: null,
          interactionType: 'task',
          title: 'Follow up',
          body: null,
          status: 'planned',
          scheduledAt: new Date('2026-05-01T10:00:00.000Z'),
          occurredAt: null,
          priority: null,
          authorUserId: null,
          ownerUserId: null,
          appearanceIcon: null,
          appearanceColor: null,
          source: null,
          durationMinutes: null,
          timezone: 'Europe/Warsaw',
          location: null,
          allDay: null,
          recurrenceRule: null,
          recurrenceEnd: null,
          participants: null,
          reminderMinutes: null,
          visibility: null,
          linkedEntities: null,
          guestPermissions: null,
        },
        custom: {},
      }
    }

    it('moves the interaction back to the original entity and recomputes both projections', async () => {
      const original = createEntity(CURRENT_ENTITY_ID, 'company')
      const movedTo = createEntity(TARGET_ENTITY_ID, 'person')
      // The interaction currently sits where the re-link left it (TARGET_ENTITY_ID) —
      // undo must move it back to the entity captured in the `before` snapshot.
      const interaction = createInteraction(movedTo)
      const { ctx, emitCalls, recomputedEntityIds } = createHarness(interaction, [original, movedTo])

      const logEntry = {
        commandPayload: {
          undo: {
            before: buildSnapshot(CURRENT_ENTITY_ID),
            after: buildSnapshot(TARGET_ENTITY_ID),
          },
        },
      }

      await handler().undo!({ input: {}, ctx, logEntry: logEntry as never })

      expect(interaction.entity).toBe(original)
      expect(interaction.timezone).toBe('Europe/Warsaw')
      expect(recomputedEntityIds).toEqual(expect.arrayContaining([CURRENT_ENTITY_ID, TARGET_ENTITY_ID]))
      expect(nextInteractionTargets(emitCalls).sort()).toEqual([CURRENT_ENTITY_ID, TARGET_ENTITY_ID].sort())
    })

    it.each([null, CURRENT_ENTITY_ID])('restores the former CRM link %s and refreshes the involved parent', async (formerId) => {
      const parent = createEntity(CURRENT_ENTITY_ID, 'company')
      const interaction = createInteraction(formerId ? null : parent)
      const { ctx, emitCalls, recomputedEntityIds } = createHarness(interaction, [parent])
      const logEntry = {
        commandPayload: {
          undo: {
            before: buildSnapshot(formerId),
            after: buildSnapshot(formerId ? null : CURRENT_ENTITY_ID),
          },
        },
      }

      await handler().undo!({ input: {}, ctx, logEntry: logEntry as never })

      expect(interaction.entity).toBe(formerId ? parent : null)
      expect(recomputedEntityIds).toEqual([CURRENT_ENTITY_ID])
      expect(nextInteractionTargets(emitCalls)).toEqual([CURRENT_ENTITY_ID])
    })

    it('recomputes only the original entity when the interaction was never re-linked', async () => {
      const current = createEntity(CURRENT_ENTITY_ID, 'company')
      const interaction = createInteraction(current)
      const { ctx, emitCalls, recomputedEntityIds } = createHarness(interaction, [current])

      const logEntry = {
        commandPayload: {
          undo: {
            before: buildSnapshot(CURRENT_ENTITY_ID),
            after: buildSnapshot(CURRENT_ENTITY_ID),
          },
        },
      }

      await handler().undo!({ input: {}, ctx, logEntry: logEntry as never })

      expect(recomputedEntityIds).toEqual([CURRENT_ENTITY_ID])
      expect(nextInteractionTargets(emitCalls)).toEqual([CURRENT_ENTITY_ID])
    })
  })
})

describe('native interactions without a CRM parent', () => {
  const scope = { tenantId: TENANT_ID, organizationId: ORG_ID }

  it('creates in an active organization without updating a CRM projection', async () => {
    const { ctx, emitCalls, persist, recomputedEntityIds } = createHarness(null, [])
    await expect(handler('create').execute!({
      ...scope,
      id: INTERACTION_ID,
      interactionType: 'task',
      title: 'Internal task',
    }, ctx)).resolves.toEqual({ interactionId: INTERACTION_ID, entityId: null })

    expect(persist).toHaveBeenCalledWith(expect.objectContaining({ ...scope, entity: null }))
    expect(recomputedEntityIds).toEqual([])
    expect(nextInteractionTargets(emitCalls)).toEqual([])
  })

  it('rejects parentless creation when the target organization cannot be used', async () => {
    const { ctx, persist } = createHarness(null, [], false)
    await expect(handler('create').execute!({
      ...scope, id: INTERACTION_ID, interactionType: 'task',
    }, ctx)).rejects.toMatchObject({ status: 403 })
    expect(persist).not.toHaveBeenCalled()
  })

  it('attaches a CRM parent to a previously internal activity', async () => {
    const target = createEntity(TARGET_ENTITY_ID, 'person')
    const interaction = createInteraction(null)
    const { ctx, emitCalls, recomputedEntityIds } = createHarness(interaction, [target])
    await handler().execute!({ id: INTERACTION_ID, ...scope, entityId: TARGET_ENTITY_ID }, ctx)

    expect(interaction.entity).toBe(target)
    expect(recomputedEntityIds).toEqual([TARGET_ENTITY_ID])
    expect(nextInteractionTargets(emitCalls)).toEqual([TARGET_ENTITY_ID])
  })

  it('clears the CRM parent and refreshes only its projection while preserving an existing deal', async () => {
    const parent = createEntity(CURRENT_ENTITY_ID, 'company')
    const interaction = createInteraction(parent)
    interaction.dealId = DEAL_ENTITY_ID
    const { ctx, emitCalls, recomputedEntityIds } = createHarness(interaction, [parent])
    await handler().execute!({ id: INTERACTION_ID, ...scope, entityId: null }, ctx)

    expect(interaction.entity).toBeNull()
    expect(interaction.dealId).toBe(DEAL_ENTITY_ID)
    expect(recomputedEntityIds).toEqual([CURRENT_ENTITY_ID])
    expect(nextInteractionTargets(emitCalls)).toEqual([CURRENT_ENTITY_ID])
  })

  it.each(['email', 'task'])('rejects a parentless email state when updating a %s', async (existingType) => {
    const parent = createEntity(CURRENT_ENTITY_ID, 'company')
    const interaction = createInteraction(existingType === 'email' ? parent : null)
    interaction.interactionType = existingType
    const { ctx } = createHarness(interaction, [parent])
    await expect(handler().execute!({
      id: INTERACTION_ID, ...scope, entityId: null, interactionType: 'email',
    }, ctx)).rejects.toMatchObject({
      status: 400, body: { fieldErrors: { entityId: 'An email must be linked to a person or company.' } },
    })
    expect(interaction.entity).toBe(existingType === 'email' ? parent : null)
  })

  it.each([
    ['complete', 'done', 'completed'],
    ['cancel', 'canceled', 'canceled'],
  ])('can %s an unlinked activity and publishes its lifecycle event', async (action, status, event) => {
    const interaction = createInteraction(null)
    const { ctx, emitCalls, recomputedEntityIds } = createHarness(interaction, [])
    await handler(action).execute!({ id: INTERACTION_ID }, ctx)

    expect(interaction.status).toBe(status)
    expect(emitCalls).toContainEqual(expect.objectContaining({
      event: `customers.interaction.${event}`,
      payload: expect.objectContaining({ id: INTERACTION_ID, entityId: null }),
    }))
    expect(recomputedEntityIds).toEqual([])
    expect(nextInteractionTargets(emitCalls)).toEqual([])
  })

  it('deletes an unlinked activity without updating a CRM projection', async () => {
    const interaction = createInteraction(null)
    const { ctx, emitCalls, recomputedEntityIds } = createHarness(interaction, [])
    await handler('delete').execute!({ id: INTERACTION_ID }, ctx)
    expect(interaction.deletedAt).toBeInstanceOf(Date)
    expect(recomputedEntityIds).toEqual([])
    expect(nextInteractionTargets(emitCalls)).toEqual([])
  })

  it('can recreate an unlinked activity from its snapshot on redo', async () => {
    const existing = createInteraction(null)
    const existingHarness = createHarness(existing, [])
    const command = handler('create')
    const snapshot = await command.captureAfter!({}, { interactionId: INTERACTION_ID }, existingHarness.ctx)
    const { ctx, emitCalls, persist } = createHarness(null, [])

    await expect(command.redo!({
      input: {}, ctx, logEntry: { snapshotAfter: snapshot } as never,
    })).resolves.toEqual({ interactionId: INTERACTION_ID, entityId: null })
    expect(persist).toHaveBeenCalledWith(expect.objectContaining({ id: INTERACTION_ID, entity: null }))
    expect(nextInteractionTargets(emitCalls)).toEqual([])
  })
})
