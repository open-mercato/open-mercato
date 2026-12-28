import {
  assertAllOrganizationsAccess,
  assertGroupMembershipsInScope,
  isDefaultGroupOrAncestor,
  organizationIdsFromScope,
  permittedOrganizationIds,
  resolvePermittedOrganizationIdsForFeature,
} from '../customerScope'
import type { CustomerGroup } from '../../data/entities'

const ORG_A = '11111111-1111-4111-8111-111111111111'
const ORG_B = '22222222-2222-4222-8222-222222222222'
const TENANT_ID = '33333333-3333-4333-8333-333333333333'
const GROUP_ROOT = '44444444-4444-4444-8444-444444444444'
const GROUP_MID = '55555555-5555-4555-8555-555555555555'
const GROUP_DEF = '66666666-6666-4666-8666-666666666666'
const GROUP_OTHER = '77777777-7777-4777-8777-777777777777'

const translate = (_key: string, fallback?: string) => fallback ?? _key

describe('organizationIdsFromScope', () => {
  it('falls back to the account organization when no scope was resolved', () => {
    expect(organizationIdsFromScope(null, ORG_A)).toEqual([ORG_A])
    expect(organizationIdsFromScope(null, null)).toBeNull()
  })

  it('is unrestricted for an all-organizations caller', () => {
    expect(
      organizationIdsFromScope({ selectedId: null, filterIds: null, allowedIds: null, tenantId: TENANT_ID }, null),
    ).toBeNull()
  })

  it('uses the scope filter ids, de-duplicated', () => {
    expect(
      organizationIdsFromScope(
        { selectedId: ORG_A, filterIds: [ORG_A, ORG_B, ORG_A], allowedIds: [ORG_A, ORG_B], tenantId: TENANT_ID },
        ORG_A,
      ),
    ).toEqual([ORG_A, ORG_B])
  })

  it('sees no organization when the filter is empty and the fallback is not allowed', () => {
    expect(
      organizationIdsFromScope({ selectedId: null, filterIds: [], allowedIds: [ORG_B], tenantId: TENANT_ID }, ORG_A),
    ).toEqual([])
    expect(
      organizationIdsFromScope({ selectedId: null, filterIds: [], allowedIds: [ORG_B], tenantId: TENANT_ID }, null),
    ).toEqual([])
  })

  it('keeps an allowed fallback organization when the filter is empty', () => {
    expect(
      organizationIdsFromScope({ selectedId: null, filterIds: [], allowedIds: [ORG_A], tenantId: TENANT_ID }, ORG_A),
    ).toEqual([ORG_A])
  })

  it('fails closed to an empty array when allowedIds is explicitly empty even with a fallback org', () => {
    expect(
      organizationIdsFromScope({ selectedId: null, filterIds: [], allowedIds: [], tenantId: TENANT_ID }, ORG_A),
    ).toEqual([])
    expect(
      organizationIdsFromScope({ selectedId: null, filterIds: null, allowedIds: [], tenantId: TENANT_ID }, ORG_A),
    ).toEqual([])
  })

  it('never widens to an out-of-scope fallback organization when filterIds is null (#13898)', () => {
    expect(
      organizationIdsFromScope({ selectedId: null, filterIds: null, allowedIds: [ORG_B], tenantId: TENANT_ID }, ORG_A),
    ).toEqual([ORG_B])
    expect(
      organizationIdsFromScope(
        { selectedId: null, filterIds: null, allowedIds: [ORG_A, ORG_B], tenantId: TENANT_ID },
        ORG_B,
      ),
    ).toEqual([ORG_B])
  })
})

describe('permittedOrganizationIds and resolvePermittedOrganizationIdsForFeature', () => {
  it('uses organizationScope.allowedIds rather than header-filtered organizationIds', () => {
    expect(
      permittedOrganizationIds({
        organizationScope: { selectedId: ORG_B, filterIds: [ORG_B], allowedIds: null, tenantId: TENANT_ID },
        organizationIds: [ORG_B],
      }),
    ).toBeNull()
    expect(
      permittedOrganizationIds({
        organizationScope: { selectedId: ORG_B, filterIds: [ORG_B], allowedIds: [ORG_B, ORG_B], tenantId: TENANT_ID },
        organizationIds: [ORG_B],
      }),
    ).toEqual([ORG_B])
    expect(permittedOrganizationIds({ organizationScope: null, organizationIds: [ORG_A] })).toEqual([ORG_A])
  })

  it('narrows an all-organizations view scope when the manage feature is org-restricted', async () => {
    const em = {
      find: jest.fn(async () => [
        { id: ORG_A, ancestorIds: [] },
        { id: ORG_B, ancestorIds: [] },
      ]),
    }
    const rbac = {
      resolveFeatureOrganizationAccess: jest.fn(async () => ({
        unrestricted: false,
        filterOrganizationIds: (candidates: Array<{ id: string }>) =>
          candidates.filter((entry) => entry.id === ORG_B).map((entry) => entry.id),
      })),
    }
    const ctx = {
      container: { resolve: (name: string) => (name === 'rbacService' ? rbac : undefined) },
      auth: { sub: 'user-1', tenantId: TENANT_ID, orgId: ORG_B },
      organizationScope: { selectedId: ORG_B, filterIds: [ORG_B], allowedIds: null, tenantId: TENANT_ID },
      organizationIds: [ORG_B],
    }

    await expect(
      resolvePermittedOrganizationIdsForFeature(ctx as never, em as never, 'customer_groups.groups.manage'),
    ).resolves.toEqual([ORG_B])
  })
})

describe('isDefaultGroupOrAncestor', () => {
  function makeEm(groups: Array<Pick<CustomerGroup, 'id' | 'parentId' | 'isDefault'>>) {
    return {
      findOne: jest.fn(async (_entity: unknown, where: Record<string, unknown>) => {
        if (where.isDefault === true) return groups.find((entry) => entry.isDefault) ?? null
        if (typeof where.id === 'string') return groups.find((entry) => entry.id === where.id) ?? null
        return null
      }),
    }
  }

  it('detects the default group and any ancestor in its chain', async () => {
    const em = makeEm([
      { id: GROUP_ROOT, parentId: null, isDefault: false },
      { id: GROUP_MID, parentId: GROUP_ROOT, isDefault: false },
      { id: GROUP_DEF, parentId: GROUP_MID, isDefault: true },
      { id: GROUP_OTHER, parentId: null, isDefault: false },
    ])

    await expect(isDefaultGroupOrAncestor(em as never, TENANT_ID, GROUP_DEF)).resolves.toBe(true)
    await expect(isDefaultGroupOrAncestor(em as never, TENANT_ID, GROUP_MID)).resolves.toBe(true)
    await expect(isDefaultGroupOrAncestor(em as never, TENANT_ID, GROUP_ROOT)).resolves.toBe(true)
    await expect(isDefaultGroupOrAncestor(em as never, TENANT_ID, GROUP_OTHER)).resolves.toBe(false)
  })
})

describe('assertGroupMembershipsInScope and assertAllOrganizationsAccess', () => {
  it('throws 409 with action-specific messages when members exist outside scope', async () => {
    const em = {
      getTransactionContext: () => undefined,
      getConnection: () => ({
        execute: jest.fn(async (sql: string) => (sql.includes('to_regclass') ? [{ present: true }] : [{ total: '2' }])),
      }),
    }

    await expect(
      assertGroupMembershipsInScope(em as never, TENANT_ID, GROUP_ROOT, [ORG_B], translate, 'delete'),
    ).rejects.toMatchObject({ status: 409, body: { error: expect.stringContaining('delete it') } })
    await expect(
      assertGroupMembershipsInScope(em as never, TENANT_ID, GROUP_ROOT, [ORG_B], translate, 'update'),
    ).rejects.toMatchObject({ status: 409, body: { error: expect.stringContaining('update it') } })
    await expect(
      assertGroupMembershipsInScope(em as never, TENANT_ID, GROUP_ROOT, [ORG_B], translate, 'terms'),
    ).rejects.toMatchObject({ status: 409, body: { error: expect.stringContaining('commercial terms') } })
    await expect(
      assertGroupMembershipsInScope(em as never, TENANT_ID, [GROUP_ROOT, GROUP_OTHER], [ORG_B], translate, 'reorder'),
    ).rejects.toMatchObject({ status: 409, body: { error: expect.stringContaining('reorder them') } })
  })

  it('throws 403 for org-restricted callers and passes for unrestricted callers', () => {
    expect(() => assertAllOrganizationsAccess(null, translate, 'defaultGroup')).not.toThrow()
    expect(() => assertAllOrganizationsAccess([ORG_B], translate, 'defaultGroup')).toThrow(
      expect.objectContaining({ status: 403 }),
    )
    expect(() => assertAllOrganizationsAccess([ORG_B], translate, 'priority')).toThrow(
      expect.objectContaining({ status: 403 }),
    )
    expect(() => assertAllOrganizationsAccess([ORG_B], translate, 'adopt')).toThrow(
      expect.objectContaining({ status: 403 }),
    )
  })
})
