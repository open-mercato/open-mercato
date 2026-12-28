/** @jest-environment node */
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import {
  CONTENT_LEGAL_DOCUMENTS_MANAGE_FEATURE,
  requirePublicAccessOperator,
  requireTenantWideLegalDocumentWriteAccess,
  resolveContentActorScope,
  resolveIsSuperAdminActor,
} from '../scope'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  })),
}))

const TENANT_A = '11111111-1111-4111-8111-111111111111'
const TENANT_B = '22222222-2222-4222-8222-222222222222'
const ORG_A = '33333333-3333-4333-8333-333333333333'
const ORG_B = '44444444-4444-4444-8444-444444444444'

describe('content legal-document scope helpers', () => {
  describe('resolveIsSuperAdminActor', () => {
    it('verifies live RBAC even when auth.isSuperAdmin is true (rejects revoked superadmin)', async () => {
      const loadAcl = jest.fn(async () => ({ isSuperAdmin: false }))
      const container = {
        resolve: jest.fn((name: string) => {
          if (name === 'rbacService') return { loadAcl }
          throw new Error(`missing ${name}`)
        }),
      }

      const result = await resolveIsSuperAdminActor(container, {
        sub: 'revoked-super',
        tenantId: TENANT_A,
        orgId: ORG_A,
        isSuperAdmin: true,
      })

      expect(result).toBe(false)
      expect(loadAcl).toHaveBeenCalledWith('revoked-super', {
        tenantId: TENANT_A,
        organizationId: null,
      })
    })

    it('uses actorTenantId when present and always passes organizationId: null to rbac.loadAcl', async () => {
      const loadAcl = jest.fn(async () => ({ isSuperAdmin: true }))
      const container = {
        resolve: jest.fn((name: string) => {
          if (name === 'rbacService') return { loadAcl }
          throw new Error(`missing ${name}`)
        }),
      }

      const result = await resolveIsSuperAdminActor(container, {
        sub: 'super-1',
        tenantId: TENANT_B,
        orgId: ORG_B,
        actorTenantId: TENANT_A,
        actorOrgId: ORG_A,
        isSuperAdmin: true,
      })

      expect(result).toBe(true)
      expect(loadAcl).toHaveBeenCalledWith('super-1', {
        tenantId: TENANT_A,
        organizationId: null,
      })
    })

    it('fails closed when rbacService is unavailable even if auth.isSuperAdmin is true', async () => {
      const container = {
        resolve: jest.fn(() => {
          throw new Error('missing rbacService')
        }),
      }

      const result = await resolveIsSuperAdminActor(container, {
        sub: 'super-1',
        tenantId: null,
        orgId: null,
        isSuperAdmin: true,
      })

      expect(result).toBe(false)
    })
  })

  describe('requirePublicAccessOperator', () => {
    it('rejects revoked superadmin (403) when live RBAC returns isSuperAdmin: false', async () => {
      const container = {
        resolve: jest.fn((name: string) => {
          if (name === 'rbacService') return { loadAcl: jest.fn(async () => ({ isSuperAdmin: false })) }
          throw new Error(`missing ${name}`)
        }),
      }

      await expect(
        requirePublicAccessOperator(container, {
          sub: 'revoked-super',
          tenantId: TENANT_A,
          orgId: ORG_A,
          isSuperAdmin: true,
        }),
      ).rejects.toMatchObject({ status: 403 } satisfies Partial<CrudHttpError>)
    })
  })

  describe('requireTenantWideLegalDocumentWriteAccess', () => {
    it('allows tenant-scoped writes when caller holds unrestricted content.legal_documents.manage access', async () => {
      const resolveFeatureOrganizationAccess = jest.fn(async () => ({
        unrestricted: true,
        filterOrganizationIds: () => [],
      }))
      const container = {
        resolve: jest.fn((name: string) => {
          if (name === 'rbacService') {
            return {
              loadAcl: jest.fn(async () => ({ isSuperAdmin: false })),
              resolveFeatureOrganizationAccess,
            }
          }
          throw new Error(`missing ${name}`)
        }),
      }

      const auth = { sub: 'admin-1', tenantId: TENANT_A, orgId: ORG_A, isSuperAdmin: false }
      const scope = await resolveContentActorScope(container, auth)

      await expect(
        requireTenantWideLegalDocumentWriteAccess(container, auth, scope),
      ).resolves.toBeUndefined()
      expect(resolveFeatureOrganizationAccess).toHaveBeenCalledWith(
        'admin-1',
        [CONTENT_LEGAL_DOCUMENTS_MANAGE_FEATURE],
        { tenantId: TENANT_A },
      )
    })

    it('rejects org-restricted admin with 403 on tenant-scoped writes', async () => {
      const resolveFeatureOrganizationAccess = jest.fn(async () => ({
        unrestricted: false,
        filterOrganizationIds: () => [ORG_B],
      }))
      const container = {
        resolve: jest.fn((name: string) => {
          if (name === 'rbacService') {
            return {
              loadAcl: jest.fn(async () => ({ isSuperAdmin: false })),
              resolveFeatureOrganizationAccess,
            }
          }
          throw new Error(`missing ${name}`)
        }),
      }

      const auth = { sub: 'limited-admin', tenantId: TENANT_A, orgId: ORG_B, isSuperAdmin: false }
      const scope = await resolveContentActorScope(container, auth)

      await expect(
        requireTenantWideLegalDocumentWriteAccess(container, auth, scope),
      ).rejects.toMatchObject({ status: 403 } satisfies Partial<CrudHttpError>)
    })

    it('preserves instance-scope writes for verified superadmins without requiring a tenantId', async () => {
      const resolveFeatureOrganizationAccess = jest.fn()
      const container = {
        resolve: jest.fn((name: string) => {
          if (name === 'rbacService') {
            return {
              loadAcl: jest.fn(async () => ({ isSuperAdmin: true })),
              resolveFeatureOrganizationAccess,
            }
          }
          throw new Error(`missing ${name}`)
        }),
      }

      const auth = { sub: 'super-1', tenantId: null, orgId: null, isSuperAdmin: true }
      const scope = await resolveContentActorScope(container, auth, { requestedScope: 'instance' })

      await expect(
        requireTenantWideLegalDocumentWriteAccess(container, auth, scope),
      ).resolves.toBeUndefined()
      expect(resolveFeatureOrganizationAccess).not.toHaveBeenCalled()
    })

    it('rejects instance-scope write when scope.isSuperAdmin is false', async () => {
      const container = { resolve: jest.fn() }
      await expect(
        requireTenantWideLegalDocumentWriteAccess(
          container,
          { sub: 'admin-1', tenantId: TENANT_A, orgId: ORG_A },
          { tenantId: null, isSuperAdmin: false, isInstanceScope: true, canManagePublicAccess: false },
        ),
      ).rejects.toMatchObject({ status: 403 } satisfies Partial<CrudHttpError>)
    })
  })
})
