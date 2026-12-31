import { Organization } from '@open-mercato/core/modules/directory/data/entities'
import {
  canAccessFeatureOrganization,
  hasAnyFeatureOrganizationAccess,
  hasUnrestrictedFeatureOrganizationAccess,
  resolveAllowedFeatureOrganizationIds,
} from '../feature-organization-scope'

const tenantId = '11111111-1111-4111-8111-111111111111'
const orgA = '22222222-2222-4222-8222-222222222222'
const orgB = '33333333-3333-4333-8333-333333333333'
const orgBChild = '44444444-4444-4444-8444-444444444444'

describe('feature-organization-scope', () => {
  test('fails closed when resolveFeatureOrganizationAccess is unavailable or tenantId is missing', async () => {
    const container = {
      resolve: (name: string) => {
        if (name === 'rbacService') return {}
        throw new Error(`Unexpected dependency: ${name}`)
      },
    }

    await expect(
      hasUnrestrictedFeatureOrganizationAccess(container, 'user-1', tenantId, [['security.admin.manage']]),
    ).resolves.toBe(false)
    await expect(
      canAccessFeatureOrganization(container, 'user-1', tenantId, orgB, [['security.admin.manage']]),
    ).resolves.toBe(false)
    await expect(
      resolveAllowedFeatureOrganizationIds(container, 'user-1', tenantId, [['security.admin.manage']]),
    ).resolves.toEqual([])
    await expect(
      resolveAllowedFeatureOrganizationIds(container, 'user-1', null, [['security.admin.manage']]),
    ).resolves.toEqual([])
  })

  test('returns false when target organization does not exist in tenant', async () => {
    const em = {
      findOne: jest.fn(async () => null),
    }
    const rbacService = {
      resolveFeatureOrganizationAccess: jest.fn(async () => ({
        unrestricted: false,
        filterOrganizationIds: (candidates: readonly { id: string }[]) => candidates.map((candidate) => candidate.id),
      })),
    }
    const container = {
      resolve: (name: string) => {
        if (name === 'rbacService') return rbacService
        if (name === 'em') return em
        throw new Error(`Unexpected dependency: ${name}`)
      },
    }

    await expect(
      canAccessFeatureOrganization(container, 'user-1', tenantId, orgB, [['security.admin.manage']]),
    ).resolves.toBe(false)
    expect(em.findOne).toHaveBeenCalledWith(
      Organization,
      { id: orgB, tenant: tenantId, deletedAt: null },
      { fields: ['id', 'ancestorIds'] },
    )
  })

  test('supports descendant organizations and OR semantics across alternative feature sets', async () => {
    const em = {
      find: jest.fn(async () => [
        { id: orgA, ancestorIds: [] },
        { id: orgB, ancestorIds: [] },
        { id: orgBChild, ancestorIds: [orgB] },
      ]),
      findOne: jest.fn(async (_entity: unknown, where: { id: string }) => {
        if (where.id === orgBChild) return { id: orgBChild, ancestorIds: [orgB] }
        if (where.id === orgA) return { id: orgA, ancestorIds: [] }
        return null
      }),
    }
    const rbacService = {
      resolveFeatureOrganizationAccess: jest.fn(async (_userId: string, required: readonly string[]) => {
        if (required[0] === 'security.portal_mfa.manage') {
          return {
            unrestricted: false,
            filterOrganizationIds: (candidates: readonly { id: string; ancestorIds?: readonly string[] | null }[]) =>
              candidates
                .filter((candidate) => [candidate.id, ...(candidate.ancestorIds ?? [])].includes(orgB))
                .map((candidate) => candidate.id),
          }
        }
        return { unrestricted: false, filterOrganizationIds: () => [] }
      }),
    }
    const container = {
      resolve: (name: string) => {
        if (name === 'rbacService') return rbacService
        if (name === 'em') return em
        throw new Error(`Unexpected dependency: ${name}`)
      },
    }

    const sets = [['security.admin.manage'], ['security.portal_mfa.manage']] as const
    await expect(canAccessFeatureOrganization(container, 'user-1', tenantId, orgBChild, sets)).resolves.toBe(true)
    await expect(canAccessFeatureOrganization(container, 'user-1', tenantId, orgA, sets)).resolves.toBe(false)
    await expect(resolveAllowedFeatureOrganizationIds(container, 'user-1', tenantId, sets)).resolves.toEqual([
      orgB,
      orgBChild,
    ])
    await expect(hasAnyFeatureOrganizationAccess(container, 'user-1', tenantId, sets)).resolves.toBe(true)
    await expect(hasAnyFeatureOrganizationAccess(container, 'user-1', tenantId, [['security.admin.manage']])).resolves.toBe(false)
  })

  test('verifies tenant ownership of non-null organizationId even for unrestricted callers while allowing orgless targets', async () => {
    const em = {
      findOne: jest.fn(async (_entity: unknown, where: { id: string; tenant: string }) => {
        if (where.tenant === tenantId && where.id === orgA) return { id: orgA, ancestorIds: [] }
        return null
      }),
    }
    const rbacService = {
      resolveFeatureOrganizationAccess: jest.fn(async () => ({
        unrestricted: true,
        filterOrganizationIds: (candidates: readonly { id: string }[]) => candidates.map((candidate) => candidate.id),
      })),
    }
    const container = {
      resolve: (name: string) => {
        if (name === 'rbacService') return rbacService
        if (name === 'em') return em
        throw new Error(`Unexpected dependency: ${name}`)
      },
    }

    await expect(
      canAccessFeatureOrganization(container, 'user-1', tenantId, orgA, [['security.admin.manage']]),
    ).resolves.toBe(true)
    await expect(
      canAccessFeatureOrganization(container, 'user-1', tenantId, orgB, [['security.admin.manage']]),
    ).resolves.toBe(false)
    await expect(
      canAccessFeatureOrganization(container, 'user-1', tenantId, null, [['security.admin.manage']]),
    ).resolves.toBe(true)
  })
})
