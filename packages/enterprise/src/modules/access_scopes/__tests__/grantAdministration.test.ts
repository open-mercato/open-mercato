/** @jest-environment node */

import { describe, it, expect, jest } from '@jest/globals'
import type { EntityManager } from '@mikro-orm/postgresql'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (_key: string, fallback: string) => fallback }),
}))

const organizations = [
  { id: 'org-a', ancestorIds: [] as string[] },
  { id: 'org-a-child', ancestorIds: ['org-a'] },
  { id: 'org-b', ancestorIds: [] as string[] },
]

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(async () => organizations),
  findOneWithDecryption: jest.fn(async () => null),
}))

import { assertGrantWithinReach, invalidateGrantCaches, type GrantSubject } from '../services/grantAdministration'

const subject: GrantSubject = {
  kind: 'role_assignment',
  id: 'assignment-1',
  tenantId: 'tenant-1',
  userId: 'user-target',
  roleIds: ['role-1'],
  roleFeatures: ['transport.orders.view'],
}

function rbacFor(input: { features: string[]; organizations: string[] | null; isSuperAdmin?: boolean }) {
  return {
    loadAcl: jest.fn(async () => ({ isSuperAdmin: input.isSuperAdmin === true, features: input.features, organizations: input.organizations })),
    resolveFeatureOrganizationAccess: jest.fn(async () => ({
      unrestricted: input.organizations === null,
      filterOrganizationIds: (candidates: readonly { id: string }[]) =>
        candidates.map((candidate) => candidate.id).filter((id) => input.organizations?.includes(id)),
    })),
    resolveFeatureRestrictionScope: jest.fn(async () => ({})),
    invalidateUserCache: jest.fn(async () => undefined),
    invalidateTenantCache: jest.fn(async () => undefined),
  } as unknown as Pick<RbacService, 'loadAcl' | 'resolveFeatureOrganizationAccess' | 'invalidateUserCache' | 'invalidateTenantCache'>
}

const em = {} as EntityManager
const shape = { featurePatterns: null, organizationIds: ['org-b'], includeDescendants: false, restrictions: {} }

describe('assertGrantWithinReach', () => {
  it('rejects a company outside the grantor reach with ACCESS_SCOPE_ESCALATION', async () => {
    const rbacService = rbacFor({ features: ['transport.*'], organizations: ['org-a', 'org-a-child'] })
    const failure = await assertGrantWithinReach({ em, rbacService, actorUserId: 'grantor', subject, shapes: [shape] }).catch((error) => error)
    expect(failure).toBeInstanceOf(CrudHttpError)
    expect((failure as CrudHttpError).status).toBe(403)
    expect((failure as CrudHttpError).body).toMatchObject({ code: 'ACCESS_SCOPE_ESCALATION', reason: 'organization' })
  })

  it('accepts a grant within the grantor reach', async () => {
    const rbacService = rbacFor({ features: ['transport.*'], organizations: ['org-a', 'org-a-child'] })
    await expect(assertGrantWithinReach({
      em,
      rbacService,
      actorUserId: 'grantor',
      subject,
      shapes: [{ ...shape, organizationIds: ['org-a'], includeDescendants: true }],
    })).resolves.toBeUndefined()
  })

  it('rejects a feature the grantor does not hold, including the global wildcard', async () => {
    const rbacService = rbacFor({ features: ['*'], organizations: null })
    const failure = await assertGrantWithinReach({ em, rbacService, actorUserId: 'grantor', subject, shapes: [shape] }).catch((error) => error)
    expect((failure as CrudHttpError).body).toMatchObject({ code: 'ACCESS_SCOPE_ESCALATION', reason: 'feature' })
  })

  it('accepts anything from a super admin grantor', async () => {
    const rbacService = rbacFor({ features: [], organizations: [], isSuperAdmin: true })
    await expect(assertGrantWithinReach({
      em,
      rbacService,
      actorUserId: 'grantor',
      subject,
      shapes: [{ ...shape, organizationIds: ['__all__'] }],
    })).resolves.toBeUndefined()
  })

  it('rejects organizations from another tenant', async () => {
    const rbacService = rbacFor({ features: [], organizations: [], isSuperAdmin: true })
    const failure = await assertGrantWithinReach({
      em,
      rbacService,
      actorUserId: 'grantor',
      subject,
      shapes: [{ ...shape, organizationIds: ['org-foreign'] }],
    }).catch((error) => error)
    expect((failure as CrudHttpError).status).toBe(400)
  })
})

describe('invalidateGrantCaches', () => {
  function container() {
    const rbacService = {
      invalidateAccessScopeCache: jest.fn(async () => undefined),
      invalidateUserCache: jest.fn(async () => undefined),
      invalidateTenantCache: jest.fn(async () => undefined),
    }
    return { rbacService, resolver: { resolve: () => rbacService } }
  }

  it('invalidates the user tags and the OSS user cache when the subject user is known', async () => {
    const { rbacService, resolver } = container()
    await invalidateGrantCaches(resolver, { tenantId: 'tenant-1', userId: 'user-1' })
    expect(rbacService.invalidateAccessScopeCache).toHaveBeenCalledWith({ userId: 'user-1', tenantId: 'tenant-1' })
    expect(rbacService.invalidateUserCache).toHaveBeenCalledWith('user-1', 'tenant-1')
    expect(rbacService.invalidateTenantCache).not.toHaveBeenCalled()
  })

  it('invalidates the tenant tags and the OSS tenant cache for role grants', async () => {
    const { rbacService, resolver } = container()
    await invalidateGrantCaches(resolver, { tenantId: 'tenant-1', userId: null })
    expect(rbacService.invalidateAccessScopeCache).toHaveBeenCalledWith({ tenantId: 'tenant-1' })
    expect(rbacService.invalidateTenantCache).toHaveBeenCalledWith('tenant-1')
  })
})
