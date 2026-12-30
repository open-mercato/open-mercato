import { GET, PUT } from '../route'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import type { OrganizationScope } from '@open-mercato/shared/lib/auth/principal-service'

const mockCreateRequestContainer = jest.fn()
const mockRunRouteMutationGuards = jest.fn()
const mockEnforceCommandOptimisticLockWithGuards = jest.fn()
const mockResolveOrganizationScopeForRequest = jest.fn()
const mockIsSelectionRejectedByFeatureScope = jest.fn()

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: (...args: unknown[]) => mockCreateRequestContainer(...args),
}))

jest.mock('@open-mercato/shared/lib/crud/route-mutation-guard', () => ({
  runRouteMutationGuards: (...args: unknown[]) => mockRunRouteMutationGuards(...args),
}))

jest.mock('@open-mercato/shared/lib/crud/optimistic-lock-command', () => ({
  enforceCommandOptimisticLockWithGuards: (...args: unknown[]) => mockEnforceCommandOptimisticLockWithGuards(...args),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: (...args: unknown[]) => mockResolveOrganizationScopeForRequest(...args),
  isSelectionRejectedByFeatureScope: (...args: unknown[]) => mockIsSelectionRejectedByFeatureScope(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

describe('/api/directory/legal-entity route', () => {
  const tenantId = '11111111-1111-4111-8111-111111111111'
  const otherTenantId = '22222222-2222-4222-8222-222222222222'
  const homeOrgId = '33333333-3333-4333-8333-333333333333'
  const selectedOrgId = '44444444-4444-4444-8444-444444444444'
  const tenantContext = { auth: { sub: 'u1', tenantId, orgId: homeOrgId, isSuperAdmin: false } }
  let legalEntityService: { resolve: jest.Mock; save: jest.Mock }
  let rbacService: { loadAcl: jest.Mock; resolveFeatureOrganizationAccess: jest.Mock }
  let scopeOverride: OrganizationScope | null

  beforeEach(() => {
    jest.clearAllMocks()
    scopeOverride = null
    mockIsSelectionRejectedByFeatureScope.mockReturnValue(false)
    mockResolveOrganizationScopeForRequest.mockImplementation(
      async ({ auth }: { auth: { tenantId?: string | null; orgId?: string | null } | null }) => {
        if (scopeOverride) return scopeOverride
        const orgId = auth?.orgId ?? null
        return {
          tenantId: auth?.tenantId ?? null,
          selectedId: orgId,
          filterIds: orgId ? [orgId] : null,
          allowedIds: orgId ? [orgId] : null,
        }
      },
    )
    legalEntityService = {
      resolve: jest.fn(async ({ scope }: { scope?: { tenantId?: string | null } }) => ({
        identity: scope?.tenantId ? { name: 'Tenant Ltd.' } : { name: 'Instance Inc.' },
        source: scope?.tenantId ? 'tenant' : 'instance',
        updatedAt: '2026-12-10T10:00:00.000Z',
      })),
      save: jest.fn(async ({ scope, identity }: { scope?: { tenantId?: string | null }; identity: unknown }) => ({
        identity,
        source: scope?.tenantId ? 'tenant' : 'instance',
        updatedAt: '2026-12-12T10:00:00.000Z',
      })),
    }
    rbacService = {
      loadAcl: jest.fn(async () => ({ isSuperAdmin: false })),
      resolveFeatureOrganizationAccess: jest.fn(async () => ({ unrestricted: true, filterOrganizationIds: () => [] })),
    }
    mockCreateRequestContainer.mockResolvedValue({
      resolve: (key: string) => {
        if (key === 'legalEntityService') return legalEntityService
        if (key === 'rbacService') return rbacService
        throw new Error(`Unexpected key: ${key}`)
      },
    })
    mockRunRouteMutationGuards.mockResolvedValue({
      ok: true,
      modifiedPayload: null,
      runAfterSuccess: jest.fn(async () => undefined),
    })
  })

  it('rejects unauthenticated GET and PUT requests with 401', async () => {
    const getRes = await GET(new Request('http://localhost/api/directory/legal-entity'), { auth: null })
    expect(getRes.status).toBe(401)
    expect(mockCreateRequestContainer).not.toHaveBeenCalled()

    const putRes = await PUT(
      new Request('http://localhost/api/directory/legal-entity', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Blocked Co' }),
      }),
      { auth: null },
    )
    expect(putRes.status).toBe(401)
    expect(mockCreateRequestContainer).not.toHaveBeenCalled()
  })

  it('pins tenant admins to their own tenant and denies scope=instance with 403', async () => {
    const res = await GET(new Request('http://localhost/api/directory/legal-entity'), tenantContext)
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.scope).toBe('tenant')
    expect(body.canManageInstance).toBe(false)
    expect(legalEntityService.resolve).toHaveBeenCalledWith({ scope: { tenantId } })

    const forbidden = await GET(new Request('http://localhost/api/directory/legal-entity?scope=instance'), tenantContext)
    expect(forbidden.status).toBe(403)
  })

  it('allows super administrators without tenantId to read and write instance scope', async () => {
    const context = { auth: { sub: 'sa1', tenantId: null, orgId: null, isSuperAdmin: true } }
    rbacService.loadAcl.mockResolvedValue({ isSuperAdmin: true })

    const getRes = await GET(new Request('http://localhost/api/directory/legal-entity?scope=instance'), context)
    expect(getRes.status).toBe(200)
    const getBody = await getRes.json()
    expect(getBody.scope).toBe('instance')
    expect(getBody.canManageInstance).toBe(true)

    const putRes = await PUT(
      new Request('http://localhost/api/directory/legal-entity', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Platform Co', email: 'privacy@platform.example', scope: 'instance' }),
      }),
      context,
    )

    expect(putRes.status).toBe(200)
    expect(legalEntityService.save).toHaveBeenCalledWith({
      scope: { tenantId: null },
      identity: { name: 'Platform Co', email: 'privacy@platform.example' },
    })
    expect(mockRunRouteMutationGuards).toHaveBeenCalledWith(
      expect.objectContaining({
        auth: {
          tenantId: '',
          organizationId: null,
          organizationScope: null,
          userId: 'sa1',
        },
      }),
    )
  })

  it('returns 400 when super administrator with no tenant requests scope=tenant', async () => {
    const context = { auth: { sub: 'sa1', tenantId: null, orgId: null, isSuperAdmin: true } }
    rbacService.loadAcl.mockResolvedValueOnce({ isSuperAdmin: true })

    const res = await GET(new Request('http://localhost/api/directory/legal-entity?scope=tenant'), context)
    expect(res.status).toBe(400)
    expect(legalEntityService.resolve).not.toHaveBeenCalled()
  })

  it('returns 409 when optimistic lock check fails', async () => {
    mockEnforceCommandOptimisticLockWithGuards.mockImplementationOnce(() => {
      throw new CrudHttpError(409, { error: 'Conflict', code: 'RECORD_CONFLICT' })
    })

    const res = await PUT(
      new Request('http://localhost/api/directory/legal-entity', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Tenant Updated' }),
      }),
      tenantContext,
    )

    expect(res.status).toBe(409)
    expect(legalEntityService.save).not.toHaveBeenCalled()
  })

  it('returns 422 on schema validation failure', async () => {
    const res = await PUT(
      new Request('http://localhost/api/directory/legal-entity', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Acme', email: 'not-an-email' }),
      }),
      tenantContext,
    )
    expect(res.status).toBe(422)
    expect(legalEntityService.save).not.toHaveBeenCalled()
  })

  describe('authorized organization scope enforcement (GHSA-gc7f-6wj9-chc2)', () => {
    it('passes the resolved authorized organization (not raw auth.orgId) to loadAcl and runRouteMutationGuards', async () => {
      scopeOverride = {
        tenantId,
        selectedId: selectedOrgId,
        filterIds: [selectedOrgId],
        allowedIds: [homeOrgId, selectedOrgId],
      }

      const getRes = await GET(new Request('http://localhost/api/directory/legal-entity'), tenantContext)
      expect(getRes.status).toBe(200)
      expect(rbacService.loadAcl).toHaveBeenCalledWith('u1', {
        tenantId,
        organizationId: selectedOrgId,
      })

      rbacService.loadAcl.mockClear()

      const putRes = await PUT(
        new Request('http://localhost/api/directory/legal-entity', {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: 'Scoped Legal Entity' }),
        }),
        tenantContext,
      )
      expect(putRes.status).toBe(200)
      expect(rbacService.loadAcl).toHaveBeenCalledWith('u1', {
        tenantId,
        organizationId: selectedOrgId,
      })
      expect(mockRunRouteMutationGuards).toHaveBeenCalledWith(
        expect.objectContaining({
          auth: {
            tenantId,
            organizationId: selectedOrgId,
            organizationScope: scopeOverride,
            userId: 'u1',
          },
        }),
      )
    })

    it('passes null organizationId (never raw auth.orgId) under unrestricted all-organizations scope', async () => {
      scopeOverride = {
        tenantId,
        selectedId: null,
        filterIds: null,
        allowedIds: null,
      }

      const putRes = await PUT(
        new Request('http://localhost/api/directory/legal-entity', {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: 'All Orgs Legal Entity' }),
        }),
        tenantContext,
      )
      expect(putRes.status).toBe(200)
      expect(rbacService.loadAcl).toHaveBeenCalledWith('u1', {
        tenantId,
        organizationId: null,
      })
      expect(mockRunRouteMutationGuards).toHaveBeenCalledWith(
        expect.objectContaining({
          auth: {
            tenantId,
            organizationId: null,
            organizationScope: scopeOverride,
            userId: 'u1',
          },
        }),
      )
    })

    it('fails closed with 403 when organizationScope.tenantId is missing or mismatched for non-superadmin', async () => {
      for (const badTenant of [null, otherTenantId]) {
        scopeOverride = {
          tenantId: badTenant,
          selectedId: selectedOrgId,
          filterIds: [selectedOrgId],
          allowedIds: [selectedOrgId],
        }

        const getRes = await GET(new Request('http://localhost/api/directory/legal-entity'), tenantContext)
        expect(getRes.status).toBe(403)
        expect(getRes.headers.get('set-cookie')).toBeNull()

        const putRes = await PUT(
          new Request('http://localhost/api/directory/legal-entity', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ name: 'Blocked Tenant Mismatch' }),
          }),
          tenantContext,
        )
        expect(putRes.status).toBe(403)
        expect(putRes.headers.get('set-cookie')).toBeNull()
        expect(legalEntityService.resolve).not.toHaveBeenCalled()
        expect(legalEntityService.save).not.toHaveBeenCalled()
      }
    })

    it('fails closed with 403 on explicitly empty allowedIds even when selectionRejected is true', async () => {
      scopeOverride = {
        tenantId,
        selectedId: null,
        filterIds: [],
        allowedIds: [],
        selectionRejected: true,
      }

      const getRes = await GET(new Request('http://localhost/api/directory/legal-entity'), tenantContext)
      expect(getRes.status).toBe(403)
      expect(getRes.headers.get('set-cookie')).toBeNull()

      const putRes = await PUT(
        new Request('http://localhost/api/directory/legal-entity', {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: 'Blocked Empty Allowed' }),
        }),
        tenantContext,
      )
      expect(putRes.status).toBe(403)
      expect(putRes.headers.get('set-cookie')).toBeNull()
      expect(legalEntityService.resolve).not.toHaveBeenCalled()
      expect(legalEntityService.save).not.toHaveBeenCalled()
    })

    it('fails closed with 403 on explicitly empty filterIds', async () => {
      scopeOverride = {
        tenantId,
        selectedId: null,
        filterIds: [],
        allowedIds: [homeOrgId],
      }

      const getRes = await GET(new Request('http://localhost/api/directory/legal-entity'), tenantContext)
      expect(getRes.status).toBe(403)
      expect(getRes.headers.get('set-cookie')).toBeNull()

      const putRes = await PUT(
        new Request('http://localhost/api/directory/legal-entity', {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: 'Blocked Empty Filter' }),
        }),
        tenantContext,
      )
      expect(putRes.status).toBe(403)
      expect(putRes.headers.get('set-cookie')).toBeNull()
      expect(legalEntityService.save).not.toHaveBeenCalled()
    })

    it('fails closed with 403 without clearing cookie when selection is rejected by feature scope', async () => {
      scopeOverride = {
        tenantId,
        selectedId: null,
        filterIds: [],
        allowedIds: [homeOrgId],
        selectionRejected: true,
      }
      mockIsSelectionRejectedByFeatureScope.mockReturnValue(true)

      const getRes = await GET(new Request('http://localhost/api/directory/legal-entity'), tenantContext)
      expect(getRes.status).toBe(403)
      expect(getRes.headers.get('set-cookie')).toBeNull()

      const putRes = await PUT(
        new Request('http://localhost/api/directory/legal-entity', {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: 'Blocked Feature Scope' }),
        }),
        tenantContext,
      )
      expect(putRes.status).toBe(403)
      expect(putRes.headers.get('set-cookie')).toBeNull()
      expect(legalEntityService.save).not.toHaveBeenCalled()
    })

    it('returns 422 organization_selection_invalid and expires om_selected_org on GET only (preserves cookie on PUT)', async () => {
      scopeOverride = {
        tenantId,
        selectedId: null,
        filterIds: [homeOrgId],
        allowedIds: [homeOrgId],
        selectionRejected: true,
      }

      const getRes = await GET(new Request('http://localhost/api/directory/legal-entity'), tenantContext)
      expect(getRes.status).toBe(422)
      const getBody = await getRes.json()
      expect(getBody.code).toBe('organization_selection_invalid')
      expect(getRes.headers.get('set-cookie')).toContain('om_selected_org=;')
      expect(getRes.headers.get('set-cookie')).toContain('Max-Age=0')

      const putRes = await PUT(
        new Request('http://localhost/api/directory/legal-entity', {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: 'Blocked Rejected Org' }),
        }),
        tenantContext,
      )
      expect(putRes.status).toBe(422)
      const putBody = await putRes.json()
      expect(putBody.code).toBe('organization_selection_invalid')
      expect(putRes.headers.get('set-cookie')).toBeNull()
      expect(legalEntityService.resolve).not.toHaveBeenCalled()
      expect(legalEntityService.save).not.toHaveBeenCalled()
      expect(mockRunRouteMutationGuards).not.toHaveBeenCalled()
    })

    it('preserves superadmin instance scope even when tenant org selection is rejected, while enforcing rejected selection on tenant scope', async () => {
      const superadminContext = {
        auth: { sub: 'sa2', tenantId, orgId: homeOrgId, isSuperAdmin: true },
      }
      rbacService.loadAcl.mockResolvedValue({ isSuperAdmin: true })
      scopeOverride = {
        tenantId,
        selectedId: null,
        filterIds: [homeOrgId],
        allowedIds: null,
        selectionRejected: true,
      }

      const instanceGet = await GET(
        new Request('http://localhost/api/directory/legal-entity?scope=instance'),
        superadminContext,
      )
      expect(instanceGet.status).toBe(200)
      expect(await instanceGet.json()).toMatchObject({ scope: 'instance', canManageInstance: true })

      const instancePut = await PUT(
        new Request('http://localhost/api/directory/legal-entity', {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ scope: 'instance', name: 'Instance Platform Ltd.' }),
        }),
        superadminContext,
      )
      expect(instancePut.status).toBe(200)
      expect(mockRunRouteMutationGuards).toHaveBeenCalledWith(
        expect.objectContaining({
          auth: expect.objectContaining({
            organizationId: null,
            organizationScope: null,
            userId: 'sa2',
          }),
        }),
      )

      const tenantGet = await GET(
        new Request('http://localhost/api/directory/legal-entity'),
        superadminContext,
      )
      expect(tenantGet.status).toBe(422)
      expect(tenantGet.headers.get('set-cookie')).toContain('om_selected_org=;')
    })

    it('fails closed on loadAcl failure instead of trusting token isSuperAdmin flag', async () => {
      const forgedSuperadmin = {
        auth: { sub: 'u-forged', tenantId, orgId: homeOrgId, isSuperAdmin: true },
      }
      rbacService.loadAcl.mockRejectedValueOnce(new Error('DB unavailable'))

      const res = await GET(
        new Request('http://localhost/api/directory/legal-entity?scope=instance'),
        forgedSuperadmin,
      )
      expect(res.status).toBe(403)
      expect(legalEntityService.resolve).not.toHaveBeenCalled()
    })

    it('fails closed when rbacService cannot be resolved instead of trusting token isSuperAdmin flag', async () => {
      const forgedSuperadmin = {
        auth: { sub: 'u-forged-no-rbac', tenantId, orgId: homeOrgId, isSuperAdmin: true },
      }
      mockCreateRequestContainer.mockResolvedValueOnce({
        resolve: (key: string) => {
          if (key === 'legalEntityService') return legalEntityService
          throw new Error(`Missing registration: ${key}`)
        },
      })

      const res = await GET(
        new Request('http://localhost/api/directory/legal-entity?scope=instance'),
        forgedSuperadmin,
      )
      expect(res.status).toBe(403)
      expect(legalEntityService.resolve).not.toHaveBeenCalled()
    })

    it('fails closed with 403 without clearing cookie when derived selectedId is outside allowedIds or filterIds', async () => {
      const outsideOrgId = '55555555-5555-4555-8555-555555555555'
      scopeOverride = {
        tenantId,
        selectedId: outsideOrgId,
        filterIds: [homeOrgId],
        allowedIds: [homeOrgId],
      }

      const getRes = await GET(new Request('http://localhost/api/directory/legal-entity'), tenantContext)
      expect(getRes.status).toBe(403)
      expect(getRes.headers.get('set-cookie')).toBeNull()
      expect(rbacService.loadAcl).toHaveBeenCalledWith('u1', {
        tenantId,
        organizationId: null,
      })

      const putRes = await PUT(
        new Request('http://localhost/api/directory/legal-entity', {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: 'Blocked Outside Scope' }),
        }),
        tenantContext,
      )
      expect(putRes.status).toBe(403)
      expect(putRes.headers.get('set-cookie')).toBeNull()
      expect(legalEntityService.resolve).not.toHaveBeenCalled()
      expect(legalEntityService.save).not.toHaveBeenCalled()
      expect(mockRunRouteMutationGuards).not.toHaveBeenCalled()
    })
  })
})
