/** @jest-environment node */

import { describe, it, expect, jest, beforeEach } from '@jest/globals'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (_key: string, fallback: string) => fallback }),
}))

const administration = {
  invalidateGrantCaches: jest.fn(async () => undefined),
}

jest.mock('../services/grantAdministration', () => administration)

const relationshipBound = new Set(['customers:customer_deal'])

jest.mock('../lib/registry', () => ({
  getAccessScopeEntityBindings: (entityId: string) => (relationshipBound.has(entityId) ? { entityId, relationship: { kind: 'relationship' } } : null),
}))

import { updateVisibilityPolicyCommand } from '../commands/visibilityPolicies'

const TENANT = '10000000-0000-4000-8000-000000000001'
const POLICY = '50000000-0000-4000-8000-000000000001'
const DEAL = 'customers:customer_deal'
const STORED_AT = new Date('2026-12-10T00:00:00.000Z')

type StoredPolicy = Record<string, unknown> & { id: string; updatedAt: Date; deletedAt: Date | null }

function storedPolicy(): StoredPolicy {
  return {
    id: POLICY,
    tenantId: TENANT,
    entityId: DEAL,
    readRule: 'open',
    readIncludeTeam: false,
    readIncludeSubordinates: false,
    writeRule: null,
    writeIncludeTeam: null,
    writeIncludeSubordinates: null,
    updatedAt: STORED_AT,
    deletedAt: null,
  }
}

function createContext(existing: StoredPolicy | null = null, options: { tenantWide?: boolean } = {}) {
  const persisted: StoredPolicy[] = []
  const em = {
    create: jest.fn((_entity: unknown, data: Record<string, unknown>) => ({
      id: POLICY,
      updatedAt: new Date('2026-12-11T00:00:00.000Z'),
      deletedAt: null,
      ...data,
    })),
    persist: jest.fn((entity: StoredPolicy) => { persisted.push(entity) }),
    flush: jest.fn(async () => undefined),
    findOne: jest.fn(async () => existing),
    fork: () => em,
  }
  const dataEngine = { markOrmEntityChange: jest.fn() }
  const rbacService = {
    resolveFeatureOrganizationAccess: jest.fn(async () => ({ unrestricted: options.tenantWide !== false, filterOrganizationIds: () => [] })),
  }
  const ctx = {
    container: { resolve: (name: string) => (name === 'em' ? em : name === 'dataEngine' ? dataEngine : name === 'rbacService' ? rbacService : {}) },
    auth: { sub: 'admin', tenantId: TENANT, orgId: null },
    organizationScope: null,
    selectedOrganizationId: null,
    organizationIds: null,
  } as unknown as CommandRuntimeContext
  return { ctx, em, persisted }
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

describe('visibility policy update command', () => {
  it('creates the policy on first save and invalidates the tenant caches', async () => {
    const { ctx, persisted } = createContext()
    const result = await updateVisibilityPolicyCommand.execute({ entityId: DEAL, readPreset: 'own_team', writePreset: 'own' }, ctx)
    expect(result).toEqual({ id: POLICY, entityId: DEAL, updatedAt: '2026-12-11T00:00:00.000Z' })
    expect(persisted[0]).toMatchObject({
      tenantId: TENANT,
      entityId: DEAL,
      readRule: 'restricted',
      readIncludeTeam: true,
      readIncludeSubordinates: false,
      writeRule: 'restricted',
      writeIncludeTeam: false,
      writeIncludeSubordinates: false,
    })
    expect(administration.invalidateGrantCaches).toHaveBeenCalledWith(ctx.container, { tenantId: TENANT, userId: null })
  })

  it('updates an existing policy and resets the write rule to follow the read rule', async () => {
    const existing = { ...storedPolicy(), readRule: 'restricted', writeRule: 'restricted', writeIncludeTeam: false, writeIncludeSubordinates: false }
    const { ctx, em } = createContext(existing)
    await updateVisibilityPolicyCommand.execute({ entityId: DEAL, readPreset: 'own_subordinates', writePreset: null, updatedAt: STORED_AT.toISOString() }, ctx)
    expect(em.create).not.toHaveBeenCalled()
    expect(existing).toMatchObject({
      readRule: 'restricted',
      readIncludeSubordinates: true,
      writeRule: null,
      writeIncludeTeam: null,
      writeIncludeSubordinates: null,
    })
  })

  it('answers 409 to a stale update without writing', async () => {
    const { ctx, em } = createContext(storedPolicy())
    const error = await rejection(updateVisibilityPolicyCommand.execute({
      entityId: DEAL,
      readPreset: 'own',
      updatedAt: '2026-12-01T00:00:00.000Z',
    }, ctx))
    expect(error.status).toBe(409)
    expect(em.flush).not.toHaveBeenCalled()
    expect(administration.invalidateGrantCaches).not.toHaveBeenCalled()
  })

  it('rejects a record type without relationship rules and a write preset wider than read', async () => {
    const { ctx } = createContext()
    await expect(rejection(updateVisibilityPolicyCommand.execute({ entityId: 'customers:customer_person', readPreset: 'own' }, ctx)))
      .resolves.toMatchObject({ status: 404 })
    await expect(updateVisibilityPolicyCommand.execute({ entityId: DEAL, readPreset: 'own', writePreset: 'own_team' }, ctx))
      .rejects.toThrow()
  })
})

describe('visibility policy removed since the form was opened', () => {
  it('answers 409 instead of recreating the policy', async () => {
    const { ctx, em } = createContext()
    const error = await rejection(updateVisibilityPolicyCommand.execute({ entityId: DEAL, readPreset: 'own', updatedAt: STORED_AT.toISOString() }, ctx))
    expect(error).toMatchObject({ status: 409, body: { code: 'optimistic_lock_conflict' } })
    expect(em.persist).not.toHaveBeenCalled()
  })
})
