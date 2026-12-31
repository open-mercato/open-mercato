/** @jest-environment node */

import { describe, it, expect, jest, beforeEach } from '@jest/globals'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (_key: string, fallback: string) => fallback }),
}))

const mockReportTelemetryError = jest.fn()
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  ...jest.requireActual<typeof import('@open-mercato/shared/lib/telemetry/runtime')>('@open-mercato/shared/lib/telemetry/runtime'),
  reportTelemetryError: (...args: unknown[]) => mockReportTelemetryError(...args),
}))

const administration = {
  invalidateGrantCaches: jest.fn(async () => undefined),
}

jest.mock('../services/grantAdministration', () => administration)

const fieldBinding = {
  kind: 'field',
  entityId: 'customers:customer_deal',
  moduleId: 'access_scope_fixtures',
  fields: ['value_amount', 'probability'],
  derived: { weighted_value: { derivedFrom: ['value_amount', 'probability'] } },
  sensitivity: { value_amount: 'confidential' },
}

jest.mock('../lib/registry', () => {
  const bindings = { entityId: 'customers:customer_deal', restrictions: [], relationship: null, parent: null, fields: [fieldBinding] }
  return {
    getAccessScopeEntityBindings: (entityId: string) => (entityId === bindings.entityId ? bindings : null),
    getAccessScopeRegistry: () => ({ entities: new Map([[bindings.entityId, bindings]]) }),
  }
})

import { deleteFieldPolicyCommand, updateFieldPolicyCommand } from '../commands/fieldPolicies'
import { accessScopeFieldPolicyUpdateSchema } from '../data/validators'
import { listFieldPolicyItems } from '../services/fieldPolicies'

const TENANT = '10000000-0000-4000-8000-000000000001'
const POLICY = '50000000-0000-4000-8000-000000000001'
const DEAL = 'customers:customer_deal'
const STORED_AT = new Date('2026-12-10T00:00:00.000Z')

type StoredPolicy = Record<string, unknown> & { id: string; updatedAt: Date; deletedAt: Date | null }

function storedPolicy(overrides: Record<string, unknown> = {}): StoredPolicy {
  return {
    id: POLICY,
    tenantId: TENANT,
    entityId: DEAL,
    field: 'value_amount',
    defaultAccess: 'masked',
    maskRule: { kind: 'keep_last', count: 2 },
    revealFeatures: [],
    editFeatures: [],
    revealRequiresAction: false,
    updatedAt: STORED_AT,
    deletedAt: null,
    ...overrides,
  }
}

function createContext(existing: StoredPolicy | null = null, options: { tenantWide?: boolean } = {}) {
  const persisted: StoredPolicy[] = []
  const em = {
    create: jest.fn((_entity: unknown, data: Record<string, unknown>) => ({
      id: POLICY,
      updatedAt: new Date('2026-12-11T00:00:00.000Z'),
      deletedAt: null,
      maskRule: null,
      revealFeatures: [],
      editFeatures: [],
      revealRequiresAction: false,
      ...data,
    })),
    persist: jest.fn((entity: StoredPolicy) => { persisted.push(entity) }),
    flush: jest.fn(async () => undefined),
    begin: jest.fn(async () => undefined),
    commit: jest.fn(async () => undefined),
    rollback: jest.fn(async () => undefined),
    findOne: jest.fn(async () => existing),
    find: jest.fn(async () => (existing ? [existing] : [])),
    fork: () => em,
  }
  const dataEngine = { markOrmEntityChange: jest.fn() }
  const eventBus = { emitEvent: jest.fn(async () => undefined) }
  const rbacService = {
    resolveFeatureOrganizationAccess: jest.fn(async () => ({ unrestricted: options.tenantWide !== false, filterOrganizationIds: () => [] })),
  }
  const services: Record<string, unknown> = { em, dataEngine, eventBus, rbacService }
  const ctx = {
    container: {
      resolve: (name: string) => services[name] ?? {},
      hasRegistration: (name: string) => name in services,
    },
    auth: { sub: 'admin', tenantId: TENANT, orgId: null },
    organizationScope: null,
    selectedOrganizationId: null,
    organizationIds: null,
  } as unknown as CommandRuntimeContext
  return { ctx, em, persisted, eventBus }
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
  jest.clearAllMocks()
})

describe('field policy update command', () => {
  it('creates a policy, invalidates the tenant caches and requests a reindex', async () => {
    const { ctx, persisted, eventBus, em } = createContext()
    const result = await updateFieldPolicyCommand.execute({
      entityId: DEAL,
      field: 'value_amount',
      defaultAccess: 'masked',
      maskRule: { kind: 'keep_last', count: 4 },
      revealFeatures: ['sales.margin.reveal', 'sales.margin.reveal'],
    }, ctx)
    expect(result).toEqual({ id: POLICY, entityId: DEAL, field: 'value_amount', updatedAt: '2026-12-11T00:00:00.000Z' })
    expect(persisted[0]).toMatchObject({
      tenantId: TENANT,
      entityId: DEAL,
      field: 'value_amount',
      defaultAccess: 'masked',
      maskRule: { kind: 'keep_last', count: 4 },
      revealFeatures: ['sales.margin.reveal'],
      editFeatures: [],
      revealRequiresAction: false,
    })
    expect(em.begin).toHaveBeenCalled()
    expect(em.commit).toHaveBeenCalled()
    expect(administration.invalidateGrantCaches).toHaveBeenCalledWith(ctx.container, { tenantId: TENANT, userId: null })
    expect(eventBus.emitEvent).toHaveBeenCalledWith(
      'query_index.reindex',
      { entityType: DEAL, tenantId: TENANT },
      expect.objectContaining({ persistent: true, tenantId: TENANT }),
    )
  })

  it('updates an existing policy without a reindex and drops the mask rule of a non-masked mode', async () => {
    const existing = storedPolicy()
    const { ctx, em, eventBus } = createContext(existing)
    await updateFieldPolicyCommand.execute({
      entityId: DEAL,
      field: 'value_amount',
      defaultAccess: 'hidden',
      editFeatures: ['customers.deals.value.edit'],
      updatedAt: STORED_AT.toISOString(),
    }, ctx)
    expect(em.create).not.toHaveBeenCalled()
    expect(existing).toMatchObject({ defaultAccess: 'hidden', maskRule: null, editFeatures: ['customers.deals.value.edit'] })
    expect(eventBus.emitEvent).not.toHaveBeenCalledWith('query_index.reindex', expect.anything(), expect.anything())
  })

  it('answers 409 to a stale update without writing', async () => {
    const { ctx, em } = createContext(storedPolicy())
    const error = await rejection(updateFieldPolicyCommand.execute({
      entityId: DEAL,
      field: 'value_amount',
      defaultAccess: 'hidden',
      updatedAt: '2026-12-01T00:00:00.000Z',
    }, ctx))
    expect(error.status).toBe(409)
    expect(em.flush).not.toHaveBeenCalled()
    expect(administration.invalidateGrantCaches).not.toHaveBeenCalled()
  })

  it('rejects a field no binding declares with 404', async () => {
    const { ctx } = createContext()
    await expect(rejection(updateFieldPolicyCommand.execute({ entityId: DEAL, field: 'title', defaultAccess: 'hidden' }, ctx)))
      .resolves.toMatchObject({ status: 404 })
    await expect(rejection(updateFieldPolicyCommand.execute({ entityId: 'customers:customer_person', field: 'value_amount', defaultAccess: 'hidden' }, ctx)))
      .resolves.toMatchObject({ status: 404 })
  })

  it('accepts a policy on a derived field', async () => {
    const { ctx, persisted } = createContext()
    await updateFieldPolicyCommand.execute({ entityId: DEAL, field: 'weighted_value', defaultAccess: 'hidden' }, ctx)
    expect(persisted[0]).toMatchObject({ field: 'weighted_value', defaultAccess: 'hidden' })
  })

  it('undo of a creation removes the policy', async () => {
    const created = storedPolicy()
    const { ctx } = createContext(created)
    await updateFieldPolicyCommand.undo?.({
      input: {},
      ctx,
      logEntry: { commandPayload: { undo: { before: null, after: { ...storedPolicySnapshot(), deleted: false } } } },
    } as never)
    expect(created.deletedAt).toBeInstanceOf(Date)
  })

  it('undo of an update restores the previous values', async () => {
    const current = storedPolicy({ defaultAccess: 'hidden', maskRule: null })
    const { ctx } = createContext(current)
    await updateFieldPolicyCommand.undo?.({
      input: {},
      ctx,
      logEntry: { commandPayload: { undo: { before: storedPolicySnapshot(), after: { ...storedPolicySnapshot(), defaultAccess: 'hidden', maskRule: null } } } },
    } as never)
    expect(current).toMatchObject({ defaultAccess: 'masked', maskRule: { kind: 'keep_last', count: 2 }, deletedAt: null })
  })
})

function storedPolicySnapshot() {
  return {
    id: POLICY,
    tenantId: TENANT,
    entityId: DEAL,
    field: 'value_amount',
    defaultAccess: 'masked' as const,
    maskRule: { kind: 'keep_last' as const, count: 2 },
    revealFeatures: [],
    editFeatures: [],
    revealRequiresAction: false,
    deleted: false,
    updatedAt: STORED_AT.toISOString(),
  }
}

describe('field policy delete command', () => {
  it('soft-deletes the policy and requests a reindex', async () => {
    const existing = storedPolicy()
    const { ctx, eventBus } = createContext(existing)
    const result = await deleteFieldPolicyCommand.execute({ entityId: DEAL, field: 'value_amount', updatedAt: STORED_AT.toISOString() }, ctx)
    expect(result).toEqual({ id: POLICY, entityId: DEAL, field: 'value_amount' })
    expect(existing.deletedAt).toBeInstanceOf(Date)
    expect(eventBus.emitEvent).toHaveBeenCalledWith('query_index.reindex', { entityType: DEAL, tenantId: TENANT }, expect.anything())
  })

  it('answers 404 for a missing policy and 409 for a stale delete', async () => {
    await expect(rejection(deleteFieldPolicyCommand.execute({ entityId: DEAL, field: 'value_amount' }, createContext().ctx)))
      .resolves.toMatchObject({ status: 404 })
    const stale = await rejection(deleteFieldPolicyCommand.execute(
      { entityId: DEAL, field: 'value_amount', updatedAt: '2026-12-01T00:00:00.000Z' },
      createContext(storedPolicy()).ctx,
    ))
    expect(stale.status).toBe(409)
  })

  it('undo restores the deleted policy', async () => {
    const deleted = storedPolicy({ deletedAt: new Date() })
    const { ctx } = createContext(deleted)
    await deleteFieldPolicyCommand.undo?.({
      input: {},
      ctx,
      logEntry: { commandPayload: { undo: { before: storedPolicySnapshot(), after: { ...storedPolicySnapshot(), deleted: true } } } },
    } as never)
    expect(deleted.deletedAt).toBeNull()
  })
})

describe('field policy delete undo conflicts', () => {
  it('answers 409 instead of restoring when a newer live policy exists for the field', async () => {
    const deleted = storedPolicy({ deletedAt: new Date() })
    const { ctx, em } = createContext(deleted)
    const newer = storedPolicy({ id: '50000000-0000-4000-8000-000000000099' })
    em.findOne.mockImplementation(async (_entity: unknown, where: unknown) => {
      const filter = where as Record<string, unknown>
      return filter.id ? deleted : newer
    })
    const conflict = await rejection(Promise.resolve(deleteFieldPolicyCommand.undo?.({
      input: {},
      ctx,
      logEntry: { commandPayload: { undo: { before: storedPolicySnapshot(), after: { ...storedPolicySnapshot(), deleted: true } } } },
    } as never)))
    expect(conflict.status).toBe(409)
    expect(deleted.deletedAt).toBeInstanceOf(Date)
  })
})

describe('field policy delete undo races', () => {
  const undoDelete = (ctx: CommandRuntimeContext) => rejection(Promise.resolve(deleteFieldPolicyCommand.undo?.({
    input: {},
    ctx,
    logEntry: { commandPayload: { undo: { before: storedPolicySnapshot() } } },
  } as never)))

  it('answers 409 instead of overwriting a policy that is live again with newer values', async () => {
    const live = storedPolicy({ defaultAccess: 'hidden', maskRule: null, updatedAt: new Date('2026-12-20T00:00:00.000Z') })
    const conflict = await undoDelete(createContext(live).ctx)
    expect(conflict.status).toBe(409)
    expect(live).toMatchObject({ defaultAccess: 'hidden', maskRule: null })
  })

  it('answers 409 when a concurrent create wins the unique index', async () => {
    const { ctx, em } = createContext(storedPolicy({ deletedAt: new Date() }))
    em.findOne.mockImplementation(async (_entity: unknown, where: unknown) => (
      (where as Record<string, unknown>).id ? storedPolicy({ deletedAt: new Date() }) : null
    ))
    em.flush.mockImplementation(async () => {
      throw Object.assign(new Error('duplicate key value violates unique constraint "access_scope_field_policies_tenant_entity_field_uidx"'), { code: '23505' })
    })
    expect((await undoDelete(ctx)).status).toBe(409)
  })
})

describe('field policy validation and listing', () => {
  it('rejects a mask rule on a non-masked mode, an unsafe regex and a bad field name', () => {
    expect(accessScopeFieldPolicyUpdateSchema.safeParse({
      entityId: DEAL, field: 'value_amount', defaultAccess: 'hidden', maskRule: { kind: 'fixed', text: 'x' },
    }).success).toBe(false)
    expect(accessScopeFieldPolicyUpdateSchema.safeParse({
      entityId: DEAL, field: 'value_amount', defaultAccess: 'masked', maskRule: { kind: 'regex', pattern: '(a|b)*c', replacement: '' },
    }).success).toBe(false)
    expect(accessScopeFieldPolicyUpdateSchema.safeParse({ entityId: DEAL, field: 'Value-Amount', defaultAccess: 'hidden' }).success).toBe(false)
    expect(accessScopeFieldPolicyUpdateSchema.safeParse({ entityId: DEAL, field: 'cf:secret', defaultAccess: 'read_only' }).success).toBe(true)
    expect(accessScopeFieldPolicyUpdateSchema.safeParse({
      entityId: DEAL, field: 'value_amount', defaultAccess: 'masked', revealFeatures: Array.from({ length: 21 }, (_, index) => `f.${index}`),
    }).success).toBe(false)
  })

  it('lists every eligible field with its stored policy and unlock feature ids', async () => {
    const { em } = createContext(storedPolicy())
    const items = await listFieldPolicyItems(em as never, TENANT, DEAL)
    expect(items.map((item) => item.field)).toEqual(['probability', 'value_amount', 'weighted_value'])
    expect(items[1]).toMatchObject({
      configured: true,
      defaultAccess: 'masked',
      maskRule: { kind: 'keep_last', count: 2 },
      sensitivity: 'confidential',
      unlockFeatures: {
        reveal: 'access_scopes.fields.customers:customer_deal.value_amount.reveal',
        edit: 'access_scopes.fields.customers:customer_deal.value_amount.edit',
      },
      updatedAt: STORED_AT.toISOString(),
    })
    expect(items[2]).toMatchObject({ configured: false, derivedFrom: ['value_amount', 'probability'], defaultAccess: null })
  })
})

describe('field policy removed since the form was opened', () => {
  it('answers 409 to an update and a delete that carry the version of the removed policy', async () => {
    const target = { entityId: DEAL, field: 'value_amount', updatedAt: STORED_AT.toISOString() }
    const { ctx, em } = createContext()
    await expect(rejection(updateFieldPolicyCommand.execute({ ...target, defaultAccess: 'hidden' }, ctx)))
      .resolves.toMatchObject({ status: 409, body: { code: 'optimistic_lock_conflict' } })
    await expect(rejection(deleteFieldPolicyCommand.execute(target, ctx))).resolves.toMatchObject({ status: 409 })
    expect(em.persist).not.toHaveBeenCalled()
  })
})

describe('field policy reindex failure', () => {
  it('keeps the policy change and reports the error', async () => {
    const { ctx, eventBus, persisted } = createContext()
    const failure = new Error('queue down')
    eventBus.emitEvent.mockImplementationOnce(async () => { throw failure })
    await updateFieldPolicyCommand.execute({ entityId: DEAL, field: 'value_amount', defaultAccess: 'hidden' }, ctx)
    expect(persisted).toHaveLength(1)
    expect(mockReportTelemetryError).toHaveBeenCalledWith(failure, {
      module: 'access_scopes',
      code: 'access_scopes.field_policy_reindex_failed',
      attributes: { entityId: DEAL },
    })
  })
})
