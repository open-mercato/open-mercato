/** @jest-environment node */

import { describe, it, expect, jest, beforeEach } from '@jest/globals'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (_key: string, fallback: string) => fallback }),
}))

const administration = {
  invalidateGrantCaches: jest.fn(async (_container: unknown, _input: { tenantId: string | null; userId: string | null }) => undefined),
}
jest.mock('../services/grantAdministration', () => administration)

const crudCache = {
  invalidateCrudCache: jest.fn(async (..._args: unknown[]) => undefined),
}
jest.mock('@open-mercato/shared/lib/crud/cache', () => {
  const actual = jest.requireActual<typeof import('@open-mercato/shared/lib/crud/cache')>('@open-mercato/shared/lib/crud/cache')
  return { ...actual, invalidateCrudCache: (...args: unknown[]) => crudCache.invalidateCrudCache(...args) }
})

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (em: { find: (...args: unknown[]) => unknown }, entity: unknown, where: unknown, options: unknown) => em.find(entity, where, options),
  findOneWithDecryption: (em: { findOne: (...args: unknown[]) => unknown }, entity: unknown, where: unknown, options: unknown) => em.findOne(entity, where, options),
}))

jest.mock('@open-mercato/shared/lib/commands/flush', () => ({
  withAtomicFlush: async (em: { flush: () => Promise<void> }, phases: Array<() => unknown>) => {
    for (const phase of phases) {
      await phase()
      await em.flush()
    }
  },
}))

const optimisticLock = {
  enforceCommandOptimisticLockWithGuards: jest.fn(async (_container: unknown, input: { current: Date; expected: string | null }) => {
    if (input.expected && input.expected !== input.current.toISOString()) {
      throw new CrudHttpError(409, { error: 'conflict' })
    }
  }),
}
jest.mock('@open-mercato/shared/lib/crud/optimistic-lock-command', () => optimisticLock)

const PRODUCT = 'catalog:catalog_product'
const DEAL = 'customers:customer_deal'

jest.mock('../lib/registry', () => {
  const { defineRelationshipBinding, defineCommandBinding } = jest.requireActual<typeof import('../lib/declarations')>('../lib/declarations')
  const product = {
    entityId: 'catalog:catalog_product',
    restrictions: [],
    relationship: {
      ...defineRelationshipBinding({
        entityId: 'catalog:catalog_product',
        team: { kind: 'assignments' },
        hierarchy: true,
        recordFeatures: { read: 'catalog.products.view', write: 'catalog.products.manage' },
      }),
      moduleId: 'test',
    },
    parent: null,
    fields: [],
  }
  const deal = {
    entityId: 'customers:customer_deal',
    restrictions: [],
    relationship: { ...defineRelationshipBinding({ entityId: 'customers:customer_deal', owner: ['owner_user_id'] }), moduleId: 'test' },
    parent: null,
    fields: [],
  }
  const command = { ...defineCommandBinding({ entityId: 'catalog:catalog_product', commandIds: ['catalog.products.update'] }), moduleId: 'test' }
  return {
    getAccessScopeEntityBindings: (entityId: string) => ({ [product.entityId]: product, [deal.entityId]: deal } as Record<string, unknown>)[entityId] ?? null,
    getAccessScopeRegistry: () => ({
      commands: new Map([['catalog.products.update', command]]),
      entities: new Map<string, unknown>([[product.entityId, product], [deal.entityId, deal]]),
    }),
  }
})

import { AccessScopeRecordAssignment } from '../data/entities'
import { createRecordAssignmentCommands, accessScopeRecordAssignmentCrudEvents } from '../commands/recordAssignments'
import {
  ACCESS_SCOPE_ASSIGNMENT_ERROR_CODES,
  crudCacheResourcesFor,
  decideAssignment,
  type RecordAssignmentEnvironment,
} from '../services/recordAssignments'

const TENANT = '10000000-0000-4000-8000-000000000001'
const ORG = '10000000-0000-4000-8000-0000000000aa'
const RECORD = '30000000-0000-4000-8000-000000000001'
const HIDDEN_RECORD = '30000000-0000-4000-8000-000000000002'

function uid(index: number): string {
  return `20000000-0000-4000-8000-${String(index).padStart(12, '0')}`
}

const [ME, COLLEAGUE, OTHER] = [1, 2, 3].map(uid)
const MANAGE = 'access_scopes.record_assignments.manage'
const REASSIGN = 'access_scopes.record_assignments.reassign'

type Row = Record<string, unknown>

function matches(row: Row, where: Row): boolean {
  return Object.entries(where).every(([key, expected]) => {
    const actual = row[key]
    if (expected === null) return actual === null || actual === undefined
    return actual === expected
  })
}

type EnvOptions = { features?: string[]; writable?: boolean; readable?: boolean }

function setup(options: EnvOptions = {}) {
  const rows: Row[] = []
  const changes: Array<{ action: string; entity: Row; payload: unknown }> = []
  let sequence = 0
  const em = {
    find: jest.fn(async (_entity: unknown, where: Row) => rows.filter((row) => matches(row, where))),
    findOne: jest.fn(async (_entity: unknown, where: Row) => rows.find((row) => matches(row, where)) ?? null),
    create: jest.fn((_entity: unknown, data: Row) => {
      sequence += 1
      return { id: uid(900 + sequence), createdAt: new Date(), updatedAt: new Date('2026-12-11T00:00:00.000Z'), deletedAt: null, ...data }
    }),
    persist: jest.fn((row: Row) => { rows.push(row) }),
    flush: jest.fn(async () => undefined),
    fork: () => em,
  }
  const dataEngine = {
    markOrmEntityChange: jest.fn((change: { action: string; entity: Row; events: typeof accessScopeRecordAssignmentCrudEvents }) => {
      const buildPayload = change.events.buildPayload
      changes.push({
        action: change.action,
        entity: change.entity,
        payload: buildPayload ? buildPayload({ action: change.action, entity: change.entity, identifiers: { id: '', organizationId: null, tenantId: '' } } as never) : null,
      })
    }),
  }
  const services: Record<string, unknown> = { em, dataEngine }
  const container = {
    resolve: (name: string) => {
      if (name in services) return services[name]
      throw new Error(`[internal] missing ${name}`)
    },
    hasRegistration: (name: string) => name in services,
  }
  const granted = new Set(options.features ?? ['catalog.products.view', 'catalog.products.manage'])
  const env: RecordAssignmentEnvironment = {
    resolveCallerUserId: jest.fn(async () => ME),
    loadRecord: jest.fn(async (_entityId: string, recordId: string) => (recordId === RECORD || recordId === HIDDEN_RECORD ? { organizationId: ORG } : null)),
    canRead: jest.fn(async (_entityId: string, recordId: string) => recordId === RECORD && options.readable !== false),
    canWrite: jest.fn(async () => options.writable !== false),
    hasFeatures: jest.fn(async (features: readonly string[]) => features.every((feature) => granted.has(feature))),
    hasBroadWrite: jest.fn(async () => false),
    userExists: jest.fn(async (userId: string) => [ME, COLLEAGUE, OTHER].includes(userId)),
    teamExists: jest.fn(async (teamId: string) => teamId === uid(40)),
  }
  const ctx = {
    container,
    auth: { sub: ME, tenantId: TENANT, orgId: ORG },
    organizationScope: null,
    selectedOrganizationId: null,
    organizationIds: null,
  } as unknown as CommandRuntimeContext
  const { assign, revoke } = createRecordAssignmentCommands(() => env)
  const live = () => rows.filter((row) => row.deletedAt === null)
  const seed = (data: Partial<Row>) => {
    sequence += 1
    const row: Row = {
      id: uid(500 + sequence),
      tenantId: TENANT,
      organizationId: ORG,
      entityId: PRODUCT,
      recordId: RECORD,
      userId: null,
      teamId: null,
      relation: 'assignee',
      assignedByUserId: null,
      createdAt: new Date(),
      updatedAt: new Date('2026-12-10T00:00:00.000Z'),
      deletedAt: null,
      ...data,
    }
    rows.push(row)
    return row
  }
  return { assign, revoke, ctx, env, rows, live, seed, changes }
}

async function rejection(promise: Promise<unknown>): Promise<CrudHttpError> {
  try {
    await promise
  } catch (error) {
    if (error instanceof CrudHttpError) return error
    throw error
  }
  throw new Error('[internal] expected a CrudHttpError')
}

beforeEach(() => {
  administration.invalidateGrantCaches.mockClear()
  crudCache.invalidateCrudCache.mockClear()
})

describe('record assignment commands', () => {
  it('lets a writer assign themselves without the assignment manage feature and notifies through the created event', async () => {
    const store = setup()
    const result = await store.assign.execute({ entityId: PRODUCT, recordId: RECORD, userId: ME }, store.ctx)
    expect(result).toMatchObject({ changed: true, userId: ME, relation: 'assignee', displacedIds: [] })
    expect(store.live()).toHaveLength(1)
    expect(store.changes).toEqual([{
      action: 'created',
      entity: expect.objectContaining({ userId: ME }),
      payload: expect.objectContaining({ entityId: PRODUCT, recordId: RECORD, userId: ME, assignedByUserId: ME, tenantId: TENANT, organizationId: ORG }),
    }])
    expect(administration.invalidateGrantCaches).toHaveBeenCalledWith(store.ctx.container, { tenantId: TENANT, userId: ME })
    expect(crudCache.invalidateCrudCache).toHaveBeenCalledWith(
      store.ctx.container,
      'catalog.catalog_product',
      { id: RECORD, organizationId: ORG, tenantId: TENANT },
      TENANT,
      'access_scopes.record_assignment',
      ['catalog.product'],
    )
  })

  it('is idempotent for an identical live assignment', async () => {
    const store = setup()
    const existing = store.seed({ userId: ME })
    const result = await store.assign.execute({ entityId: PRODUCT, recordId: RECORD, userId: ME }, store.ctx)
    expect(result).toMatchObject({ id: existing.id, changed: false })
    expect(store.changes).toEqual([])
  })

  it('requires the manage feature (and the record write feature) to assign another user', async () => {
    const denied = setup({ features: ['catalog.products.view'] })
    const error = await rejection(denied.assign.execute({ entityId: PRODUCT, recordId: RECORD, userId: COLLEAGUE }, denied.ctx))
    expect(error.status).toBe(403)
    expect(error.body).toMatchObject({ code: ACCESS_SCOPE_ASSIGNMENT_ERROR_CODES.denied })
    expect(denied.live()).toHaveLength(0)
    const allowed = setup({ features: ['catalog.products.view', 'catalog.products.manage', MANAGE] })
    await expect(allowed.assign.execute({ entityId: PRODUCT, recordId: RECORD, userId: COLLEAGUE }, allowed.ctx))
      .resolves.toMatchObject({ changed: true, userId: COLLEAGUE })
  })

  it('rejects reassigning an owned record without the reassign feature', async () => {
    const store = setup({ features: ['catalog.products.view', 'catalog.products.manage', MANAGE] })
    store.seed({ userId: COLLEAGUE, relation: 'owner' })
    const error = await rejection(store.assign.execute({ entityId: PRODUCT, recordId: RECORD, userId: OTHER, relation: 'owner' }, store.ctx))
    expect(error.status).toBe(403)
    expect(error.body).toMatchObject({ code: ACCESS_SCOPE_ASSIGNMENT_ERROR_CODES.reassignDenied })
    const selfTake = await rejection(store.assign.execute({ entityId: PRODUCT, recordId: RECORD, userId: ME, relation: 'owner' }, store.ctx))
    expect(selfTake.body).toMatchObject({ code: ACCESS_SCOPE_ASSIGNMENT_ERROR_CODES.reassignDenied })
  })

  it('displaces the previous owner with the reassign feature and emits both changes', async () => {
    const store = setup({ features: ['catalog.products.view', 'catalog.products.manage', MANAGE, REASSIGN] })
    const previous = store.seed({ userId: COLLEAGUE, relation: 'owner' })
    const result = await store.assign.execute({ entityId: PRODUCT, recordId: RECORD, userId: OTHER, relation: 'owner' }, store.ctx)
    expect(result).toMatchObject({ changed: true, userId: OTHER, displacedIds: [previous.id] })
    expect(store.live().map((row) => row.userId)).toEqual([OTHER])
    expect(store.changes.map((change) => `${change.action}:${String(change.entity.userId)}`)).toEqual([`deleted:${COLLEAGUE}`, `created:${OTHER}`])
    const invalidated = administration.invalidateGrantCaches.mock.calls.map((call) => call[1].userId)
    expect(invalidated).toEqual(expect.arrayContaining([OTHER, COLLEAGUE]))
  })

  it('lets a user with the write feature but outside the write rule claim only an unassigned record', async () => {
    const claim = setup({ writable: false, features: ['catalog.products.view', 'catalog.products.manage'] })
    await expect(claim.assign.execute({ entityId: PRODUCT, recordId: RECORD, userId: ME }, claim.ctx)).resolves.toMatchObject({ changed: true })
    const taken = setup({ writable: false, features: ['catalog.products.view', 'catalog.products.manage'] })
    taken.seed({ userId: COLLEAGUE })
    const error = await rejection(taken.assign.execute({ entityId: PRODUCT, recordId: RECORD, userId: ME }, taken.ctx))
    expect(error.body).toMatchObject({ code: ACCESS_SCOPE_ASSIGNMENT_ERROR_CODES.writeDenied })
  })

  it('answers 404 for a team outside the tenant or missing', async () => {
    const store = setup({ features: ['catalog.products.view', 'catalog.products.manage', MANAGE] })
    await expect(rejection(store.assign.execute({ entityId: PRODUCT, recordId: RECORD, teamId: uid(41) }, store.ctx)))
      .resolves.toMatchObject({ status: 404 })
    expect(store.live()).toEqual([])
    await expect(store.assign.execute({ entityId: PRODUCT, recordId: RECORD, teamId: uid(40) }, store.ctx))
      .resolves.toMatchObject({ changed: true, teamId: uid(40) })
  })

  it('rejects a claim by a reader without the write feature', async () => {
    const reader = setup({ writable: false, features: ['catalog.products.view'] })
    const error = await rejection(reader.assign.execute({ entityId: PRODUCT, recordId: RECORD, userId: ME, relation: 'owner' }, reader.ctx))
    expect(error.body).toMatchObject({ code: ACCESS_SCOPE_ASSIGNMENT_ERROR_CODES.writeDenied })
    expect(reader.live()).toEqual([])
  })

  it.each(['assignee', 'owner'] as const)('rejects a self-%s by a reader without the write feature even when the write rule is open', async (relation) => {
    const reader = setup({ writable: true, features: ['catalog.products.view'] })
    const error = await rejection(reader.assign.execute({ entityId: PRODUCT, recordId: RECORD, userId: ME, relation }, reader.ctx))
    expect(error.status).toBe(403)
    expect(error.body).toMatchObject({ code: ACCESS_SCOPE_ASSIGNMENT_ERROR_CODES.writeDenied })
    expect(reader.live()).toEqual([])
  })

  it('answers 404 for unreadable or missing records and 400 for record types without assignments', async () => {
    const store = setup()
    await expect(rejection(store.assign.execute({ entityId: PRODUCT, recordId: HIDDEN_RECORD, userId: ME }, store.ctx)))
      .resolves.toMatchObject({ status: 404 })
    await expect(rejection(store.assign.execute({ entityId: PRODUCT, recordId: uid(77), userId: ME }, store.ctx)))
      .resolves.toMatchObject({ status: 404 })
    await expect(rejection(store.assign.execute({ entityId: DEAL, recordId: RECORD, userId: ME }, store.ctx)))
      .resolves.toMatchObject({ status: 400, body: { code: ACCESS_SCOPE_ASSIGNMENT_ERROR_CODES.unsupported } })
    const blind = setup({ features: [], readable: true })
    const withoutView = { ...blind.env, hasFeatures: jest.fn(async () => false) }
    const { assign } = createRecordAssignmentCommands(() => withoutView)
    await expect(rejection(assign.execute({ entityId: PRODUCT, recordId: RECORD, userId: ME }, blind.ctx)))
      .resolves.toMatchObject({ status: 404 })
  })

  it('revokes own assignments freely and needs manage for others, with optimistic locking', async () => {
    const store = setup()
    const mine = store.seed({ userId: ME })
    const theirs = store.seed({ userId: COLLEAGUE })
    await expect(rejection(store.revoke.execute({ id: theirs.id }, store.ctx)))
      .resolves.toMatchObject({ status: 403, body: { code: ACCESS_SCOPE_ASSIGNMENT_ERROR_CODES.denied } })
    await expect(rejection(store.revoke.execute({ id: mine.id, updatedAt: '2020-01-01T00:00:00.000Z' }, store.ctx)))
      .resolves.toMatchObject({ status: 409 })
    await expect(store.revoke.execute({ id: mine.id, updatedAt: '2026-12-10T00:00:00.000Z' }, store.ctx)).resolves.toMatchObject({ changed: true })
    expect(store.live().map((row) => row.userId)).toEqual([COLLEAGUE])
    expect(store.changes.map((change) => change.action)).toEqual(['deleted'])
    await expect(rejection(store.revoke.execute({ id: mine.id }, store.ctx))).resolves.toMatchObject({ status: 404 })
  })

  it('undoes an assignment by revoking it and restoring the displaced owner', async () => {
    const store = setup({ features: ['catalog.products.view', 'catalog.products.manage', MANAGE, REASSIGN] })
    const previous = store.seed({ userId: COLLEAGUE, relation: 'owner' })
    const result = await store.assign.execute({ entityId: PRODUCT, recordId: RECORD, userId: OTHER, relation: 'owner' }, store.ctx)
    const log = await store.assign.buildLog!({ input: {}, result, snapshots: {}, ctx: store.ctx } as never)
    await store.assign.undo!({ ctx: store.ctx, logEntry: { commandPayload: log!.payload } } as never)
    expect(store.live().map((row) => row.id)).toEqual([previous.id])
  })

  it('answers 409 ACCESS_SCOPE_OWNER_CONFLICT when a concurrent owner assignment wins the unique owner index', async () => {
    const store = setup({ features: ['catalog.products.view', 'catalog.products.manage', MANAGE, REASSIGN] })
    const em = store.ctx.container.resolve('em') as { flush: jest.Mock<() => Promise<void>> }
    const violation = Object.assign(new Error('duplicate key value violates unique constraint "access_scope_record_assignments_owner_uidx"'), { code: '23505' })
    em.flush.mockImplementationOnce(async () => undefined).mockImplementationOnce(async () => { throw violation })
    const error = await rejection(store.assign.execute({ entityId: PRODUCT, recordId: RECORD, userId: OTHER, relation: 'owner' }, store.ctx))
    expect(error.status).toBe(409)
    expect(error.body).toMatchObject({ code: ACCESS_SCOPE_ASSIGNMENT_ERROR_CODES.ownerConflict })
    expect(store.changes).toEqual([])
  })

  it('refuses to undo an owner change when the record got another owner since, so it never has two owners', async () => {
    const store = setup({ features: ['catalog.products.view', 'catalog.products.manage', MANAGE, REASSIGN] })
    store.seed({ userId: COLLEAGUE, relation: 'owner' })
    const first = await store.assign.execute({ entityId: PRODUCT, recordId: RECORD, userId: OTHER, relation: 'owner' }, store.ctx)
    const firstLog = await store.assign.buildLog!({ input: {}, result: first, snapshots: {}, ctx: store.ctx } as never)
    const second = await store.assign.execute({ entityId: PRODUCT, recordId: RECORD, userId: ME, relation: 'owner' }, store.ctx)
    const changesBefore = store.changes.length

    const error = await rejection(store.assign.undo!({ ctx: store.ctx, logEntry: { commandPayload: firstLog!.payload } } as never))
    expect(error.status).toBe(409)
    expect(error.body).toMatchObject({ code: ACCESS_SCOPE_ASSIGNMENT_ERROR_CODES.ownerConflict })
    const owners = store.live().filter((row) => row.relation === 'owner')
    expect(owners.map((row) => row.id)).toEqual([second.id])
    expect(store.changes).toHaveLength(changesBefore)
  })

  it('refuses to undo an owner revocation once another owner was assigned', async () => {
    const store = setup({ features: ['catalog.products.view', 'catalog.products.manage', MANAGE, REASSIGN] })
    const owner = store.seed({ userId: COLLEAGUE, relation: 'owner' })
    const revoked = await store.revoke.execute({ id: owner.id }, store.ctx)
    const revokeLog = await store.revoke.buildLog!({ input: { id: owner.id }, result: revoked, snapshots: { before: { id: owner.id } }, ctx: store.ctx } as never)
    const next = await store.assign.execute({ entityId: PRODUCT, recordId: RECORD, userId: OTHER, relation: 'owner' }, store.ctx)

    const error = await rejection(store.revoke.undo!({ ctx: store.ctx, logEntry: { commandPayload: revokeLog!.payload } } as never))
    expect(error.body).toMatchObject({ code: ACCESS_SCOPE_ASSIGNMENT_ERROR_CODES.ownerConflict })
    expect(store.live().filter((row) => row.relation === 'owner').map((row) => row.id)).toEqual([next.id])
  })
})

describe('assignment decisions', () => {
  const base = { callerUserId: ME, canWrite: true, hasWriteFeature: true, hasManage: false, hasReassign: false }

  it('allows a team assignment only with the manage feature', () => {
    const target = { userId: null, teamId: uid(40) }
    expect(decideAssignment({ ...base, target, relation: 'assignee', live: [] })).toEqual({ ok: false, code: ACCESS_SCOPE_ASSIGNMENT_ERROR_CODES.denied })
    expect(decideAssignment({ ...base, hasManage: true, target, relation: 'assignee', live: [] })).toEqual({ ok: true, existing: null, displaced: [] })
  })

  it('adds assignees next to existing ones without reassignment', () => {
    const live = [{ id: 'a', userId: COLLEAGUE, teamId: null, relation: 'assignee' as const }]
    expect(decideAssignment({ ...base, target: { userId: ME, teamId: null }, relation: 'assignee', live })).toEqual({ ok: true, existing: null, displaced: [] })
  })
})

describe('crud cache resources', () => {
  it('derives the CRUD list resources of the record type from its entity id and declared commands', () => {
    expect(crudCacheResourcesFor(PRODUCT)).toEqual(['catalog.catalog_product', 'catalog.product'])
  })
})

describe('repeated assignment of another user', () => {
  const live = [{ id: 'a', userId: COLLEAGUE, teamId: null, relation: 'assignee' as const }]
  const input = { callerUserId: ME, canWrite: false, hasWriteFeature: false, hasManage: false, hasReassign: false, relation: 'assignee' as const, live }

  it('needs the same permissions as a new assignment, so it does not disclose the existing one', () => {
    const target = { userId: COLLEAGUE, teamId: null }
    expect(decideAssignment({ ...input, target })).toEqual({ ok: false, code: ACCESS_SCOPE_ASSIGNMENT_ERROR_CODES.denied })
    expect(decideAssignment({ ...input, target, hasManage: true })).toEqual({ ok: false, code: ACCESS_SCOPE_ASSIGNMENT_ERROR_CODES.writeDenied })
    expect(decideAssignment({ ...input, target, hasManage: true, canWrite: true })).toEqual({ ok: true, existing: live[0], displaced: [] })
  })

  it('stays idempotent for the caller', () => {
    expect(decideAssignment({ ...input, callerUserId: COLLEAGUE, target: { userId: COLLEAGUE, teamId: null } })).toEqual({ ok: true, existing: live[0], displaced: [] })
  })
})
