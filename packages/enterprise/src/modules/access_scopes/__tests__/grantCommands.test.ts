/** @jest-environment node */

import { describe, it, expect, jest, beforeEach } from '@jest/globals'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (_key: string, fallback: string) => fallback }),
}))

const administration = {
  loadGrantSubject: jest.fn(),
  assertSubjectNotProtected: jest.fn(async () => undefined),
  assertGrantWithinReach: jest.fn(async () => undefined),
  invalidateGrantCaches: jest.fn(async () => undefined),
  resolveAccessScopeRbac: jest.fn(() => ({})),
}

jest.mock('../services/grantAdministration', () => administration)

import { createGrantCommand, deleteGrantCommand, updateGrantCommand } from '../commands/grants'

const TENANT = '10000000-0000-4000-8000-000000000001'
const ASSIGNMENT = '30000000-0000-4000-8000-000000000001'
const GRANT = '40000000-0000-4000-8000-000000000001'
const ORG = '20000000-0000-4000-8000-00000000000a'

type StoredGrant = Record<string, unknown> & { id: string; updatedAt: Date; deletedAt: Date | null }

function createContext(existing: StoredGrant | null = null) {
  const persisted: StoredGrant[] = []
  const em = {
    create: jest.fn((_entity: unknown, data: Record<string, unknown>) => ({
      id: GRANT,
      updatedAt: new Date('2026-12-11T00:00:00.000Z'),
      deletedAt: null,
      ...data,
    })),
    persist: jest.fn((entity: StoredGrant) => { persisted.push(entity) }),
    flush: jest.fn(async () => undefined),
    findOne: jest.fn(async () => existing),
    fork: () => em,
  }
  const dataEngine = { markOrmEntityChange: jest.fn() }
  const ctx = {
    container: { resolve: (name: string) => (name === 'em' ? em : name === 'dataEngine' ? dataEngine : {}) },
    auth: { sub: 'grantor', tenantId: TENANT, orgId: null },
    organizationScope: null,
    selectedOrganizationId: null,
    organizationIds: null,
  } as unknown as CommandRuntimeContext
  return { ctx, em, dataEngine, persisted }
}

const subject = {
  kind: 'role_assignment',
  id: ASSIGNMENT,
  tenantId: TENANT,
  userId: 'user-target',
  roleIds: ['role-1'],
  roleFeatures: ['transport.orders.view'],
}

function storedGrant(): StoredGrant {
  return {
    id: GRANT,
    tenantId: TENANT,
    subjectKind: 'role_assignment',
    subjectId: ASSIGNMENT,
    featurePatterns: null,
    organizationIds: [ORG],
    includeDescendants: false,
    replacesGeneral: false,
    restrictions: {},
    source: 'manual',
    note: null,
    updatedAt: new Date('2026-12-10T00:00:00.000Z'),
    deletedAt: null,
  }
}

beforeEach(() => {
  jest.clearAllMocks()
  administration.loadGrantSubject.mockImplementation(async () => subject)
  administration.assertGrantWithinReach.mockImplementation(async () => undefined)
})

describe('access scope grant commands', () => {
  it('rejects an escalating grant without writing or invalidating', async () => {
    administration.assertGrantWithinReach.mockImplementation(async () => {
      throw new CrudHttpError(403, { error: 'denied', code: 'ACCESS_SCOPE_ESCALATION' })
    })
    const { ctx, em } = createContext()
    const failure = await Promise.resolve(createGrantCommand.execute({
      subjectKind: 'role_assignment',
      subjectId: ASSIGNMENT,
      organizationIds: [ORG],
    }, ctx)).catch((error) => error)
    expect((failure as CrudHttpError).body).toMatchObject({ code: 'ACCESS_SCOPE_ESCALATION' })
    expect(em.persist).not.toHaveBeenCalled()
    expect(administration.invalidateGrantCaches).not.toHaveBeenCalled()
  })

  it('creates a grant within reach, emits the created event and invalidates the subject cache', async () => {
    const { ctx, em, dataEngine } = createContext()
    const result = await createGrantCommand.execute({
      subjectKind: 'role_assignment',
      subjectId: ASSIGNMENT,
      organizationIds: [ORG],
      replacesGeneral: true,
    }, ctx)
    expect(result.id).toBe(GRANT)
    expect(em.create).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ tenantId: TENANT, replacesGeneral: true, source: 'manual' }))
    expect(administration.assertGrantWithinReach).toHaveBeenCalledWith(expect.objectContaining({ actorUserId: 'grantor' }))
    expect(dataEngine.markOrmEntityChange).toHaveBeenCalledWith(expect.objectContaining({ action: 'created' }))
    expect(administration.invalidateGrantCaches).toHaveBeenCalledWith(ctx.container, { tenantId: TENANT, userId: 'user-target' })
  })

  it('checks both the previous and next shape on update and invalidates the cache', async () => {
    const existing = storedGrant()
    const { ctx } = createContext(existing)
    await updateGrantCommand.execute({ id: GRANT, organizationIds: ['__all__'] }, ctx)
    const call = administration.assertGrantWithinReach.mock.calls[0] as unknown as [{ shapes: { organizationIds: string[] }[] }]
    expect(call[0].shapes.map((shape) => shape.organizationIds)).toEqual([[ORG], ['__all__']])
    expect(existing.organizationIds).toEqual(['__all__'])
    expect(administration.invalidateGrantCaches).toHaveBeenCalledTimes(1)
  })

  it('soft-deletes a grant within reach and invalidates the cache', async () => {
    const existing = storedGrant()
    const { ctx, dataEngine } = createContext(existing)
    await deleteGrantCommand.execute({ id: GRANT }, ctx)
    expect(existing.deletedAt).toBeInstanceOf(Date)
    expect(dataEngine.markOrmEntityChange).toHaveBeenCalledWith(expect.objectContaining({ action: 'deleted' }))
    expect(administration.invalidateGrantCaches).toHaveBeenCalledTimes(1)
  })

  it('answers 404 for a grant outside the caller tenant', async () => {
    const { ctx } = createContext(null)
    const failure = await Promise.resolve(deleteGrantCommand.execute({ id: GRANT }, ctx)).catch((error) => error)
    expect((failure as CrudHttpError).status).toBe(404)
  })
})
