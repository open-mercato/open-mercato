const mockFindWithDecryption = jest.fn()
const mockFindOneWithDecryption = jest.fn()

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (...args: unknown[]) => mockFindWithDecryption(...args),
  findOneWithDecryption: (...args: unknown[]) => mockFindOneWithDecryption(...args),
}))

import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import {
  CustomerCompanyBilling,
  CustomerEntity,
  CustomerEntityRole,
  CustomerPersonCompanyRole,
} from '../../data/entities'
import {
  entityRoleDependencyIndexEntries,
  removeCustomerDeleteDependencies,
  restoreCustomerDeleteDependencies,
} from '../entityDeleteDependencies'

const ORG_ID = 'org-1'
const TENANT_ID = 'tenant-1'
const SCOPE = { organizationId: ORG_ID, tenantId: TENANT_ID }

function makeEntity(kind: 'person' | 'company'): CustomerEntity {
  return { id: `${kind}-1`, kind, organizationId: ORG_ID, tenantId: TENANT_ID } as CustomerEntity
}

function makeEm() {
  const created: Array<{ entityClass: unknown; data: Record<string, unknown> }> = []
  const em = {
    nativeDelete: jest.fn(async () => 0),
    create: jest.fn((entityClass: unknown, data: Record<string, unknown>) => {
      created.push({ entityClass, data })
      return data
    }),
    persist: jest.fn(),
  }
  return { em, created, asEm: em as unknown as EntityManager }
}

describe('entityDeleteDependencies — CustomerEntityRole support', () => {
  beforeEach(() => {
    mockFindWithDecryption.mockReset()
    mockFindOneWithDecryption.mockReset()
    mockFindOneWithDecryption.mockResolvedValue(null)
  })

  it('locks and deletes active and soft-deleted CustomerEntityRole rows scoped to entityType, entityId, org, and tenant', async () => {
    const { em, asEm } = makeEm()
    const person = makeEntity('person')
    const createdAt = new Date('2026-01-01T00:00:00.000Z')
    const updatedAt = new Date('2026-01-02T00:00:00.000Z')
    const deletedAt = new Date('2026-01-03T00:00:00.000Z')

    mockFindWithDecryption.mockImplementation(async (_em: unknown, ctor: unknown) => {
      if (ctor === CustomerPersonCompanyRole) return []
      if (ctor === CustomerEntityRole) {
        return [
          { id: 'er-1', entityType: 'person', entityId: person.id, userId: 'u-1', roleType: 'owner', createdAt, updatedAt, deletedAt: null },
          { id: 'er-2', entityType: 'person', entityId: person.id, userId: 'u-2', roleType: 'sdr', createdAt, updatedAt, deletedAt },
        ]
      }
      return []
    })

    const removed = await removeCustomerDeleteDependencies(asEm, person)

    expect(mockFindWithDecryption).toHaveBeenCalledWith(
      asEm,
      CustomerEntityRole,
      { entityType: 'person', entityId: person.id, ...SCOPE },
      { lockMode: LockMode.PESSIMISTIC_WRITE },
      SCOPE,
    )
    expect(em.nativeDelete).toHaveBeenCalledWith(CustomerEntityRole, { id: { $in: ['er-1', 'er-2'] }, ...SCOPE })
    expect(removed).toEqual({
      roles: [],
      entityRoles: [
        { id: 'er-1', entityType: 'person', entityId: person.id, userId: 'u-1', roleType: 'owner', createdAt, updatedAt, deletedAt: null },
        { id: 'er-2', entityType: 'person', entityId: person.id, userId: 'u-2', roleType: 'sdr', createdAt, updatedAt, deletedAt },
      ],
    })
    expect(entityRoleDependencyIndexEntries(person, removed)).toEqual([
      { entityType: 'customers:entity_role', recordId: 'er-1', ...SCOPE },
      { entityType: 'customers:entity_role', recordId: 'er-2', ...SCOPE },
    ])
    expect(entityRoleDependencyIndexEntries(person, removed, { activeOnly: true })).toEqual([
      { entityType: 'customers:entity_role', recordId: 'er-1', ...SCOPE },
    ])
  })

  it('restores entityRoles without duplicating existing IDs or conflicting with an active roleType', async () => {
    const { em, created, asEm } = makeEm()
    const person = makeEntity('person')
    mockFindWithDecryption.mockImplementation(async (_em: unknown, ctor: unknown) => {
      if (ctor === CustomerEntityRole) {
        return [{ id: 'er-existing', entityType: 'person', entityId: person.id, userId: 'u-x', roleType: 'owner', deletedAt: null }]
      }
      return []
    })

    await restoreCustomerDeleteDependencies(asEm, person, {
      roles: [],
      entityRoles: [
        {
          id: 'er-conflict',
          entityType: 'person',
          entityId: person.id,
          userId: 'u-1',
          roleType: 'owner',
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-02T00:00:00.000Z',
          deletedAt: null,
        },
        {
          id: 'er-ok',
          entityType: 'person',
          entityId: person.id,
          userId: 'u-2',
          roleType: 'csm',
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-02T00:00:00.000Z',
          deletedAt: null,
        },
        {
          id: 'er-soft-deleted',
          entityType: 'person',
          entityId: person.id,
          userId: 'u-3',
          roleType: 'owner',
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-02T00:00:00.000Z',
          deletedAt: '2026-01-03T00:00:00.000Z',
        },
      ],
    })

    expect(em.persist).toHaveBeenCalledTimes(2)
    expect(created).toEqual([
      {
        entityClass: CustomerEntityRole,
        data: {
          id: 'er-ok',
          ...SCOPE,
          entityType: 'person',
          entityId: person.id,
          userId: 'u-2',
          roleType: 'csm',
          createdAt: new Date('2026-01-01T00:00:00.000Z'),
          updatedAt: new Date('2026-01-02T00:00:00.000Z'),
          deletedAt: null,
        },
      },
      {
        entityClass: CustomerEntityRole,
        data: {
          id: 'er-soft-deleted',
          ...SCOPE,
          entityType: 'person',
          entityId: person.id,
          userId: 'u-3',
          roleType: 'owner',
          createdAt: new Date('2026-01-01T00:00:00.000Z'),
          updatedAt: new Date('2026-01-02T00:00:00.000Z'),
          deletedAt: new Date('2026-01-03T00:00:00.000Z'),
        },
      },
    ])
  })

  it('returns undefined when no roles, entityRoles, or billing exist', async () => {
    const { em, asEm } = makeEm()
    mockFindWithDecryption.mockResolvedValue([])
    mockFindOneWithDecryption.mockResolvedValue(null)

    expect(await removeCustomerDeleteDependencies(asEm, makeEntity('company'))).toBeUndefined()
    expect(em.nativeDelete).not.toHaveBeenCalled()
    expect(mockFindOneWithDecryption).toHaveBeenCalledWith(
      asEm,
      CustomerCompanyBilling,
      expect.objectContaining(SCOPE),
      { lockMode: LockMode.PESSIMISTIC_WRITE },
      SCOPE,
    )
  })
})
