/** @jest-environment node */

import { describe, it, expect, jest, beforeEach } from '@jest/globals'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (_key: string, fallback: string) => fallback }),
}))

const encryptionFind = jest.requireActual<typeof import('@open-mercato/shared/lib/encryption/find')>('@open-mercato/shared/lib/encryption/find')
const mockFindOne = jest.fn((...args: unknown[]) => Reflect.apply(encryptionFind.findOneWithDecryption, null, args))
const mockFind = jest.fn((...args: unknown[]) => Reflect.apply(encryptionFind.findWithDecryption, null, args))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindOne(...args),
  findWithDecryption: (...args: unknown[]) => mockFind(...args),
}))

const administration = {
  loadGrantSubject: jest.fn(),
  assertSubjectNotProtected: jest.fn(async () => undefined),
  assertGrantWithinReach: jest.fn(async () => undefined),
  invalidateGrantCaches: jest.fn(async () => undefined),
  resolveAccessScopeRbac: jest.fn(() => ({})),
}

jest.mock('../services/grantAdministration', () => administration)

import { transactionStub } from './support/transactionStub'
import { AccessScopeGrant } from '../data/entities'
import { createGrantCommand, deleteGrantCommand, updateGrantCommand } from '../commands/grants'

const TENANT = '10000000-0000-4000-8000-000000000001'
const USER_TARGET = '30000000-0000-4000-8000-000000000001'
const ROLE = '50000000-0000-4000-8000-000000000001'
const GRANT = '40000000-0000-4000-8000-000000000001'
const ORG = '20000000-0000-4000-8000-00000000000a'

type StoredGrant = Record<string, unknown> & { id: string; updatedAt: Date; deletedAt: Date | null }

function createContext(existing: StoredGrant | null = null) {
  const persisted: StoredGrant[] = []
  const em = {
    ...transactionStub(),
    create: jest.fn((_entity: unknown, data: Record<string, unknown>) => ({
      id: GRANT,
      updatedAt: new Date('2026-12-11T00:00:00.000Z'),
      deletedAt: null,
      ...data,
    })),
    persist: jest.fn((entity: StoredGrant) => { persisted.push(entity) }),
    flush: jest.fn(async () => undefined),
    findOne: jest.fn(async () => existing),
    find: jest.fn(async () => []),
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
  id: USER_TARGET,
  tenantId: TENANT,
  userId: USER_TARGET,
  roleIds: ['role-1'],
  roleFeatures: ['transport.orders.view'],
}

function storedGrant(): StoredGrant {
  return {
    id: GRANT,
    tenantId: TENANT,
    subjectKind: 'role_assignment',
    subjectId: USER_TARGET,
    roleId: ROLE,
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
      subjectId: USER_TARGET,
      roleId: ROLE,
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
      subjectId: USER_TARGET,
      roleId: ROLE,
      organizationIds: [ORG],
      replacesGeneral: true,
    }, ctx)
    expect(result.id).toBe(GRANT)
    expect(em.create).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      tenantId: TENANT,
      subjectId: USER_TARGET,
      roleId: ROLE,
      replacesGeneral: true,
      source: 'manual',
    }))
    expect(administration.loadGrantSubject).toHaveBeenCalledWith(expect.anything(), TENANT, 'role_assignment', USER_TARGET, ROLE)
    expect(administration.assertGrantWithinReach).toHaveBeenCalledWith(expect.objectContaining({ actorUserId: 'grantor' }))
    expect(dataEngine.markOrmEntityChange).toHaveBeenCalledWith(expect.objectContaining({ action: 'created' }))
    expect(administration.invalidateGrantCaches).toHaveBeenCalledWith(ctx.container, { tenantId: TENANT, userId: USER_TARGET })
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

  it('checks the released narrowing when a replacing grant is deleted', async () => {
    const existing = { ...storedGrant(), replacesGeneral: true, restrictions: { sales_pipeline: ['p1'] } }
    const { ctx } = createContext(existing)
    await deleteGrantCommand.execute({ id: GRANT }, ctx)
    const call = administration.assertGrantWithinReach.mock.calls[0] as unknown as [{ shapes: Record<string, unknown>[] }]
    expect(call[0].shapes).toEqual([
      expect.objectContaining({ organizationIds: [ORG], restrictions: { sales_pipeline: ['p1'] } }),
      expect.objectContaining({ organizationIds: ['__all__'], restrictions: { sales_pipeline: ['__all__'] } }),
    ])
  })

  it('does not add a released shape when deleting an additive grant without restrictions', async () => {
    const { ctx } = createContext(storedGrant())
    await deleteGrantCommand.execute({ id: GRANT }, ctx)
    const call = administration.assertGrantWithinReach.mock.calls[0] as unknown as [{ shapes: unknown[] }]
    expect(call[0].shapes).toHaveLength(1)
  })

  it('rejects deleting a narrowing grant when the released scope escalates', async () => {
    administration.assertGrantWithinReach.mockImplementation(async (...args: unknown[]) => {
      const input = args[0] as { shapes: { organizationIds: string[] | null }[] }
      if (input.shapes.some((shape) => shape.organizationIds?.includes('__all__'))) {
        throw new CrudHttpError(403, { error: 'denied', code: 'ACCESS_SCOPE_ESCALATION' })
      }
    })
    const existing = { ...storedGrant(), replacesGeneral: true }
    const { ctx } = createContext(existing)
    const failure = await Promise.resolve(deleteGrantCommand.execute({ id: GRANT }, ctx)).catch((error) => error)
    expect((failure as CrudHttpError).body).toMatchObject({ code: 'ACCESS_SCOPE_ESCALATION' })
    expect(existing.deletedAt).toBeNull()
  })

  it('checks the released narrowing when an update stops replacing or inherits role companies', async () => {
    const { ctx } = createContext({ ...storedGrant(), replacesGeneral: true })
    await updateGrantCommand.execute({ id: GRANT, replacesGeneral: false }, ctx)
    const first = administration.assertGrantWithinReach.mock.calls[0] as unknown as [{ shapes: { organizationIds: string[] | null }[] }]
    expect(first[0].shapes.map((shape) => shape.organizationIds)).toEqual([[ORG], [ORG], ['__all__']])
    const inherit = createContext(storedGrant())
    await updateGrantCommand.execute({ id: GRANT, organizationIds: null }, inherit.ctx)
    const second = administration.assertGrantWithinReach.mock.calls[1] as unknown as [{ shapes: { organizationIds: string[] | null }[] }]
    expect(second[0].shapes.map((shape) => shape.organizationIds)).toEqual([[ORG], null, ['__all__']])
  })

  it('answers 404 for a grant outside the caller tenant', async () => {
    const { ctx } = createContext(null)
    const failure = await Promise.resolve(deleteGrantCommand.execute({ id: GRANT }, ctx)).catch((error) => error)
    expect((failure as CrudHttpError).status).toBe(404)
  })
})

describe('grant reads', () => {
  it('go through the decryption helpers with the tenant scope', async () => {
    const { ctx, em } = createContext()
    em.findOne.mockImplementationOnce(async () => storedGrant())
    await deleteGrantCommand.execute({ id: GRANT }, ctx)
    expect(mockFindOne).toHaveBeenCalledWith(
      expect.anything(), AccessScopeGrant, { id: GRANT, tenantId: TENANT, deletedAt: null }, {}, { tenantId: TENANT, organizationId: null },
    )
    expect(mockFind).toHaveBeenCalledWith(expect.anything(), AccessScopeGrant, expect.anything(), {}, { tenantId: TENANT, organizationId: null })
  })
})
