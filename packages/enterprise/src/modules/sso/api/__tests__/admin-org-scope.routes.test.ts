/** @jest-environment node */

import type { EntityManager } from '@mikro-orm/postgresql'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import { Organization } from '@open-mercato/core/modules/directory/data/entities'
import { SsoConfig, ScimToken, ScimProvisioningLog } from '../../data/entities'
import { SsoConfigError, SsoConfigService, type SsoAdminScope } from '../../services/ssoConfigService'
import { ScimTokenError, ScimTokenService } from '../../services/scimTokenService'
import { SsoAuthorizationService } from '../../services/ssoAuthorizationService'
import type { SsoProviderRegistry } from '../../lib/registry'
import { resolveSsoAdminContext } from '../admin-context'
import { GET as listConfigs } from '../config/route'
import { DELETE as deleteConfig } from '../config/[id]/route'
import { GET as listScimLogs } from '../scim/logs/route'
import { DELETE as revokeScimToken } from '../scim/tokens/[id]/route'
import { POST as releaseDomain } from '../domains/release/route'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_A = '22222222-2222-4222-8222-222222222222'
const ORG_B = '33333333-3333-4333-8333-333333333333'
const CONFIG_A_ID = '44444444-4444-4444-8444-444444444444'
const CONFIG_B_ID = '55555555-5555-4555-8555-555555555555'
const TOKEN_A_ID = '66666666-6666-4666-8666-666666666666'
const ACTOR_ID = '77777777-7777-4777-8777-777777777777'

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    locale: 'en',
    t: (_key: string, fallback?: string) => fallback ?? _key,
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  })),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (em: { findOne: (...args: unknown[]) => unknown }, entity: unknown, where: unknown) =>
    em.findOne(entity, where),
  findWithDecryption: (em: { find: (...args: unknown[]) => unknown }, entity: unknown, where: unknown) =>
    em.find(entity, where),
}))

jest.mock('../../events', () => ({
  emitSsoEvent: jest.fn(async () => undefined),
}))

describe('SSO admin routes & services org isolation (#13899: home org A, limited role on org B)', () => {
  const mockLoadAcl = jest.fn()
  const mockListConfigs = jest.fn()
  const mockDeleteConfig = jest.fn()
  const mockRevokeToken = jest.fn()
  const mockFind = jest.fn()
  const mockReleaseDomainClaim = jest.fn()

  const buildContainer = (aclOrganizations: string[] | null = [ORG_B], isSuperAdmin = false) => {
    mockLoadAcl.mockResolvedValue({
      isSuperAdmin,
      features: ['sso.config.view', 'sso.config.manage', 'sso.scim.manage'],
      organizations: aclOrganizations,
    })
    mockFind.mockImplementation(async (Entity: unknown) => {
      if (Entity === Organization || (Entity as { name?: string })?.name === 'Organization') {
        return [
          { id: ORG_A, isActive: true, descendantIds: [] },
          { id: ORG_B, isActive: true, descendantIds: [] },
        ]
      }
      return []
    })
    const em = {
      find: mockFind,
    }
    return {
      resolve: (name: string) => {
        if (name === 'em') return em
        if (name === 'rbacService') return { loadAcl: mockLoadAcl }
        if (name === 'ssoConfigService') {
          return {
            list: mockListConfigs,
            delete: mockDeleteConfig,
            releaseDomainClaim: mockReleaseDomainClaim,
          }
        }
        if (name === 'scimTokenService') return { revokeToken: mockRevokeToken }
        throw new Error(`Unexpected dependency: ${name}`)
      },
    }
  }

  beforeEach(() => {
    jest.clearAllMocks()
    jest.mocked(getAuthFromRequest).mockResolvedValue({
      sub: ACTOR_ID,
      tenantId: TENANT_ID,
      orgId: ORG_A,
      roles: ['org-b-sso-admin'],
      isSuperAdmin: false,
    })
    jest.mocked(createRequestContainer).mockResolvedValue(buildContainer([ORG_B]) as never)
  })

  it.each([
    ['org B selected', { Cookie: `om_selected_org=${ORG_B}` }],
    ['no organization selected', {}],
  ])('resolveSsoAdminContext resolves scope.organizationId to org B (%s), never home org A', async (_label, headers) => {
    const { scope } = await resolveSsoAdminContext(new Request('http://localhost/api/sso/config', { headers }))
    expect(scope).toEqual({
      actorUserId: ACTOR_ID,
      isSuperAdmin: false,
      organizationId: ORG_B,
      tenantId: TENANT_ID,
    })
  })

  it('GET /api/sso/config lists only org B configurations and rejects selecting home org A with 422', async () => {
    mockListConfigs.mockResolvedValue({ items: [], total: 0 })
    const okRes = await listConfigs(
      new Request('http://localhost/api/sso/config', { headers: { Cookie: `om_selected_org=${ORG_B}` } }),
    )
    expect(okRes.status).toBe(200)
    expect(mockListConfigs).toHaveBeenCalledWith(
      expect.objectContaining({ organizationId: ORG_B, tenantId: TENANT_ID, isSuperAdmin: false }),
      expect.anything(),
    )

    const rejectedRes = await listConfigs(
      new Request('http://localhost/api/sso/config', { headers: { Cookie: `om_selected_org=${ORG_A}` } }),
    )
    expect(rejectedRes.status).toBe(422)
    expect(rejectedRes.headers.get('set-cookie')).toContain('om_selected_org=;')
    expect(mockListConfigs).toHaveBeenCalledTimes(1)
  })

  it('DELETE /api/sso/config/[id] uses org B scope so org A config returns 404', async () => {
    mockDeleteConfig.mockRejectedValue(new SsoConfigError('Not found', 404, { key: 'sso.admin.error.notFound' }))

    const res = await deleteConfig(
      new Request(`http://localhost/api/sso/config/${CONFIG_A_ID}`, {
        method: 'DELETE',
        headers: { Cookie: `om_selected_org=${ORG_B}` },
      }),
      { params: Promise.resolve({ id: CONFIG_A_ID }) },
    )

    expect(res.status).toBe(404)
    expect(mockDeleteConfig).toHaveBeenCalledWith(
      expect.objectContaining({ organizationId: ORG_B, tenantId: TENANT_ID }),
      CONFIG_A_ID,
      expect.anything(),
    )
  })

  it('DELETE /api/sso/scim/tokens/[id] scopes revocation to org B, never home org A', async () => {
    mockRevokeToken.mockRejectedValue(new ScimTokenError('Not found', 404))

    const res = await revokeScimToken(
      new Request(`http://localhost/api/sso/scim/tokens/${TOKEN_A_ID}`, {
        method: 'DELETE',
        headers: { Cookie: `om_selected_org=${ORG_B}` },
      }),
      { params: Promise.resolve({ id: TOKEN_A_ID }) },
    )

    expect(res.status).toBe(404)
    expect(mockRevokeToken).toHaveBeenCalledWith(
      TOKEN_A_ID,
      expect.objectContaining({ organizationId: ORG_B, tenantId: TENANT_ID }),
    )
  })

  it('GET /api/sso/scim/logs filters strictly by resolved org B and rejects empty org scope with 403', async () => {
    const okRes = await listScimLogs(
      new Request(`http://localhost/api/sso/scim/logs?ssoConfigId=${CONFIG_B_ID}`, {
        headers: { Cookie: `om_selected_org=${ORG_B}` },
      }),
    )
    expect(okRes.status).toBe(200)
    expect(mockFind).toHaveBeenCalledWith(
      ScimProvisioningLog,
      expect.objectContaining({ ssoConfigId: CONFIG_B_ID, organizationId: ORG_B }),
    )

    jest.mocked(createRequestContainer).mockResolvedValueOnce(buildContainer([]) as never)
    const forbiddenRes = await listScimLogs(
      new Request(`http://localhost/api/sso/scim/logs?ssoConfigId=${CONFIG_A_ID}`),
    )
    expect(forbiddenRes.status).toBe(403)
  })

  it('POST /api/sso/domains/release passes resolved scope.organizationId to loadAcl and releaseDomainClaim', async () => {
    mockReleaseDomainClaim.mockRejectedValueOnce(new SsoConfigError('Forbidden', 403))
    const forbiddenRes = await releaseDomain(
      new Request('http://localhost/api/sso/domains/release', {
        method: 'POST',
        headers: { 'content-type': 'application/json', Cookie: `om_selected_org=${ORG_B}` },
        body: JSON.stringify({ domain: 'example.com', reason: 'Dispute investigation' }),
      }),
    )
    expect(forbiddenRes.status).toBe(403)
    expect(mockLoadAcl).toHaveBeenLastCalledWith(ACTOR_ID, {
      tenantId: TENANT_ID,
      organizationId: ORG_B,
    })

    jest.mocked(getAuthFromRequest).mockResolvedValueOnce({
      sub: ACTOR_ID,
      tenantId: TENANT_ID,
      orgId: ORG_A,
      isSuperAdmin: true,
    })
    jest.mocked(createRequestContainer).mockResolvedValueOnce(buildContainer(null, true) as never)
    mockReleaseDomainClaim.mockResolvedValueOnce({ domain: 'example.com', ssoConfigId: CONFIG_B_ID })

    const okRes = await releaseDomain(
      new Request(`http://localhost/api/sso/domains/release?organizationId=${ORG_B}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ domain: 'example.com', reason: 'Operator release' }),
      }),
    )
    expect(okRes.status).toBe(200)
    expect(mockReleaseDomainClaim).toHaveBeenLastCalledWith(
      expect.objectContaining({ isSuperAdmin: true, organizationId: ORG_B }),
      'example.com',
      'Operator release',
    )
  })

  describe('service-layer defense-in-depth (direct RBAC check on target org)', () => {
    function buildAuthzEm(recordEntity: unknown, record: unknown) {
      let inTx = false
      const em = {
        isInTransaction: jest.fn(() => inTx),
        execute: jest.fn(async () => []),
        findOne: jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
          if (entity === recordEntity) return record
          if (entity === Organization) return { id: where.id, tenant: TENANT_ID, deletedAt: null }
          if (entity === User) {
            return {
              id: ACTOR_ID,
              tenantId: TENANT_ID,
              organizationId: ORG_A,
              kind: 'human',
              isConfirmed: true,
              deletedAt: null,
            }
          }
          return null
        }),
        flush: jest.fn(),
        transactional: jest.fn(async (fn: (tx: EntityManager) => Promise<unknown>) => {
          inTx = true
          try {
            return await fn(em as unknown as EntityManager)
          } finally {
            inTx = false
          }
        }),
      }
      return em
    }

    it('SsoConfigService.delete refuses with 403 when actor lacks sso.config.manage on target organization', async () => {
      const configA = Object.assign(new SsoConfig(), {
        id: CONFIG_A_ID,
        tenantId: TENANT_ID,
        organizationId: ORG_A,
        name: 'Org A IdP',
        deletedAt: null,
      })
      const em = buildAuthzEm(SsoConfig, configA)
      const rbacService = {
        loadAclWithEntityManager: jest.fn(async () => ({ isSuperAdmin: false, organizations: [ORG_B] })),
        userHasAllFeaturesWithEntityManager: jest.fn(async (_tx, _uid, _features, opts: { organizationId: string }) =>
          opts.organizationId === ORG_B,
        ),
      }
      const authService = new SsoAuthorizationService(em as unknown as EntityManager, rbacService as never)
      const configService = new SsoConfigService(
        em as unknown as EntityManager,
        { resolve: jest.fn() } as unknown as SsoProviderRegistry,
        authService,
      )

      const forgedScope: SsoAdminScope = {
        actorUserId: ACTOR_ID,
        tenantId: TENANT_ID,
        organizationId: ORG_A,
        isSuperAdmin: false,
      }
      await expect(configService.delete(forgedScope, CONFIG_A_ID)).rejects.toMatchObject({
        status: 403,
      })
      expect(rbacService.userHasAllFeaturesWithEntityManager).toHaveBeenCalledWith(
        em,
        ACTOR_ID,
        ['sso.config.manage'],
        { tenantId: TENANT_ID, organizationId: ORG_A },
      )
      expect(configA.deletedAt).toBeNull()
    })

    it('ScimTokenService.revokeToken refuses with 403 when actor lacks sso.scim.manage on target organization', async () => {
      const tokenA = Object.assign(new ScimToken(), {
        id: TOKEN_A_ID,
        tenantId: TENANT_ID,
        organizationId: ORG_A,
        ssoConfigId: CONFIG_A_ID,
        tokenHash: 'hash-a',
        isActive: true,
        revokedAt: null,
      })
      const em = buildAuthzEm(ScimToken, tokenA)
      const rbacService = {
        loadAclWithEntityManager: jest.fn(async () => ({ isSuperAdmin: false, organizations: [ORG_B] })),
        userHasAllFeaturesWithEntityManager: jest.fn(async (_tx, _uid, _features, opts: { organizationId: string }) =>
          opts.organizationId === ORG_B,
        ),
      }
      const authService = new SsoAuthorizationService(em as unknown as EntityManager, rbacService as never)
      const tokenService = new ScimTokenService(em as unknown as EntityManager, null, authService)

      const forgedScope: SsoAdminScope = {
        actorUserId: ACTOR_ID,
        tenantId: TENANT_ID,
        organizationId: ORG_A,
        isSuperAdmin: false,
      }
      await expect(tokenService.revokeToken(TOKEN_A_ID, forgedScope)).rejects.toMatchObject({
        status: 403,
      })
      expect(rbacService.userHasAllFeaturesWithEntityManager).toHaveBeenCalledWith(
        em,
        ACTOR_ID,
        ['sso.scim.manage'],
        { tenantId: TENANT_ID, organizationId: ORG_A },
      )
      expect(tokenA.isActive).toBe(true)
    })
  })
})
