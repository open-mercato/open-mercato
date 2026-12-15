import type { EntityManager } from '@mikro-orm/postgresql'
import { RoleAcl, User, UserAcl, UserRole } from '@open-mercato/core/modules/auth/data/entities'
import { Tenant } from '@open-mercato/core/modules/directory/data/entities'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import {
  authorizeDatabaseUsagePrincipal,
  buildDatabaseUsageAuthErrorResponse,
  DATABASE_USAGE_PRIVATE_NO_STORE_HEADERS,
} from '../authorization'

const USER_ID = '11111111-1111-4111-8111-111111111111'
const TENANT_ID = '22222222-2222-4222-8222-222222222222'

function createContainer(options: {
  isSuperAdminInDb: boolean
  hasRbacFeatures?: boolean
  grantedFeatures?: Record<string, string[]>
}): AppContainer {
  const fork = {
    findOne: jest.fn(async (entity: unknown) => {
      if (entity === User) return { id: USER_ID, tenantId: TENANT_ID, isConfirmed: true, kind: 'human' }
      if (entity === Tenant) return { id: TENANT_ID, isActive: true, deletedAt: null }
      if (entity === UserAcl) {
        return options.isSuperAdminInDb
          ? { isSuperAdmin: true, organizationsJson: null }
          : { isSuperAdmin: false, organizationsJson: null }
      }
      return null
    }),
    find: jest.fn(async (entity: unknown) => {
      if (entity === UserRole) return []
      if (entity === RoleAcl) return []
      return []
    }),
  }
  const em = { fork: jest.fn(() => fork) } as unknown as EntityManager
  const rbacService = {
    userHasAllFeatures: jest.fn(async (principalId: string, required: string[]) => {
      if (options.grantedFeatures) {
        const granted = options.grantedFeatures[principalId] ?? []
        return required.every((feature) => granted.includes(feature))
      }
      return options.hasRbacFeatures ?? true
    }),
  }
  return {
    resolve: jest.fn((token: string) => {
      if (token === 'em') return em
      if (token === 'rbacService') return rbacService
      throw new Error(`Unexpected token: ${token}`)
    }),
  } as unknown as AppContainer
}

const staffSuperAdmin: AuthContext = {
  sub: USER_ID,
  tenantId: TENANT_ID,
  actorTenantId: TENANT_ID,
  roles: ['superadmin'],
  isSuperAdmin: true,
}

describe('authorizeDatabaseUsagePrincipal', () => {
  it('returns 404 when enterprise modules flag is disabled', async () => {
    const container = createContainer({ isSuperAdminInDb: true })
    const result = await authorizeDatabaseUsagePrincipal({
      auth: staffSuperAdmin,
      container,
      env: { OM_ENABLE_ENTERPRISE_MODULES: 'false' },
    })

    expect(result).toEqual({ ok: false, status: 404, reason: 'disabled' })
    const response = buildDatabaseUsageAuthErrorResponse(result as Extract<typeof result, { ok: false }>)
    expect(response.status).toBe(404)
    expect(response.headers.get('Cache-Control')).toBe(DATABASE_USAGE_PRIVATE_NO_STORE_HEADERS['Cache-Control'])
  })

  it('returns 401 when unauthenticated', async () => {
    const container = createContainer({ isSuperAdminInDb: true })
    const result = await authorizeDatabaseUsagePrincipal({
      auth: null,
      container,
      env: { OM_ENABLE_ENTERPRISE_MODULES: 'true' },
    })
    expect(result).toEqual({ ok: false, status: 401, reason: 'unauthenticated' })
  })

  it('denies access immediately after privilege removal even when RBAC cache still grants features', async () => {
    const container = createContainer({ isSuperAdminInDb: false, hasRbacFeatures: true })
    const result = await authorizeDatabaseUsagePrincipal({
      auth: staffSuperAdmin,
      container,
      env: { OM_ENABLE_ENTERPRISE_MODULES: 'true' },
    })
    expect(result).toEqual({ ok: false, status: 403, reason: 'forbidden' })
  })

  it('denies access when RBAC feature override disables database_usage.view', async () => {
    const container = createContainer({ isSuperAdminInDb: true, hasRbacFeatures: false })
    const result = await authorizeDatabaseUsagePrincipal({
      auth: staffSuperAdmin,
      container,
      env: { OM_ENABLE_ENTERPRISE_MODULES: 'true' },
    })
    expect(result).toEqual({ ok: false, status: 403, reason: 'forbidden' })
  })

  it('allows interactive installation superadmin when flag is enabled and live DB + RBAC pass', async () => {
    const container = createContainer({ isSuperAdminInDb: true, hasRbacFeatures: true })
    const result = await authorizeDatabaseUsagePrincipal({
      auth: staffSuperAdmin,
      container,
      env: { OM_ENABLE_ENTERPRISE_MODULES: 'true' },
    })
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.ownerTenantId).toBe(TENANT_ID)
    }
  })

  it('reports the interactive principal kind and does not require the automation feature', async () => {
    const container = createContainer({
      isSuperAdminInDb: true,
      grantedFeatures: { [USER_ID]: ['database_usage.view'] },
    })
    const result = await authorizeDatabaseUsagePrincipal({
      auth: staffSuperAdmin,
      container,
      env: { OM_ENABLE_ENTERPRISE_MODULES: 'true' },
    })
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.principalKind).toBe('interactive')
  })

  it('requires the automation feature for interactive principals when requested (MCP user context)', async () => {
    const container = createContainer({
      isSuperAdminInDb: true,
      grantedFeatures: { [USER_ID]: ['database_usage.view'] },
    })
    const result = await authorizeDatabaseUsagePrincipal({
      auth: staffSuperAdmin,
      container,
      requireAutomation: true,
      env: { OM_ENABLE_ENTERPRISE_MODULES: 'true' },
    })
    expect(result).toEqual({ ok: false, status: 403, reason: 'forbidden' })
  })

  it('denies portal and impersonated sessions', async () => {
    const container = createContainer({ isSuperAdminInDb: true, hasRbacFeatures: true })
    const portal = await authorizeDatabaseUsagePrincipal({
      auth: { ...staffSuperAdmin, sub: `customer:${USER_ID}`, type: 'customer' },
      container,
      env: { OM_ENABLE_ENTERPRISE_MODULES: 'true' },
    })
    expect(portal).toEqual({ ok: false, status: 403, reason: 'forbidden' })
    const impersonated = await authorizeDatabaseUsagePrincipal({
      auth: { ...staffSuperAdmin, isImpersonating: true },
      container,
      env: { OM_ENABLE_ENTERPRISE_MODULES: 'true' },
    })
    expect(impersonated).toEqual({ ok: false, status: 403, reason: 'forbidden' })
  })
})

describe('authorizeDatabaseUsagePrincipal — API keys', () => {
  const KEY_ID = '33333333-3333-4333-8333-333333333333'
  const ORG_ID = '44444444-4444-4444-8444-444444444444'
  const env = { OM_ENABLE_ENTERPRISE_MODULES: 'true' }
  const fullGrant = ['database_usage.view', 'database_usage.refresh', 'database_usage.automation']

  const boundKey: AuthContext = {
    sub: `api_key:${KEY_ID}`,
    tenantId: TENANT_ID,
    orgId: null,
    isApiKey: true,
    keyId: KEY_ID,
    userId: USER_ID,
    roles: ['maintenance'],
  }

  it('allows a key bound to a live installation superadmin when key and user hold view + automation', async () => {
    const container = createContainer({
      isSuperAdminInDb: true,
      grantedFeatures: { [`api_key:${KEY_ID}`]: fullGrant, [USER_ID]: fullGrant },
    })
    const result = await authorizeDatabaseUsagePrincipal({ auth: boundKey, container, env })
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.principalKind).toBe('api_key')
      expect(result.ownerTenantId).toBe(TENANT_ID)
    }
  })

  it('denies the key when it lacks the automation feature', async () => {
    const container = createContainer({
      isSuperAdminInDb: true,
      grantedFeatures: { [`api_key:${KEY_ID}`]: ['database_usage.view'], [USER_ID]: fullGrant },
    })
    const result = await authorizeDatabaseUsagePrincipal({ auth: boundKey, container, env })
    expect(result).toEqual({ ok: false, status: 403, reason: 'forbidden' })
  })

  it('denies the key when the bound user lacks the automation feature', async () => {
    const container = createContainer({
      isSuperAdminInDb: true,
      grantedFeatures: { [`api_key:${KEY_ID}`]: fullGrant, [USER_ID]: ['database_usage.view'] },
    })
    const result = await authorizeDatabaseUsagePrincipal({ auth: boundKey, container, env })
    expect(result).toEqual({ ok: false, status: 403, reason: 'forbidden' })
  })

  it('denies refresh when the key lacks database_usage.refresh', async () => {
    const container = createContainer({
      isSuperAdminInDb: true,
      grantedFeatures: {
        [`api_key:${KEY_ID}`]: ['database_usage.view', 'database_usage.automation'],
        [USER_ID]: fullGrant,
      },
    })
    const result = await authorizeDatabaseUsagePrincipal({
      auth: boundKey,
      container,
      requiredFeatures: ['database_usage.refresh'],
      env,
    })
    expect(result).toEqual({ ok: false, status: 403, reason: 'forbidden' })
  })

  it('denies a key whose bound user is not a live installation superadmin (tenant admin)', async () => {
    const container = createContainer({
      isSuperAdminInDb: false,
      grantedFeatures: { [`api_key:${KEY_ID}`]: fullGrant, [USER_ID]: fullGrant },
    })
    const result = await authorizeDatabaseUsagePrincipal({ auth: boundKey, container, env })
    expect(result).toEqual({ ok: false, status: 403, reason: 'forbidden' })
  })

  it('denies unbound machine keys', async () => {
    const container = createContainer({ isSuperAdminInDb: true, hasRbacFeatures: true })
    const result = await authorizeDatabaseUsagePrincipal({
      auth: { ...boundKey, userId: undefined },
      container,
      env,
    })
    expect(result).toEqual({ ok: false, status: 403, reason: 'forbidden' })
  })

  it('denies organization-restricted keys', async () => {
    const container = createContainer({ isSuperAdminInDb: true, hasRbacFeatures: true })
    const result = await authorizeDatabaseUsagePrincipal({
      auth: { ...boundKey, orgId: ORG_ID },
      container,
      env,
    })
    expect(result).toEqual({ ok: false, status: 403, reason: 'forbidden' })
  })

  it('strictly denies a fully granted superadmin-bound key that carries an organization, including session keys with a selected organization', async () => {
    const container = createContainer({
      isSuperAdminInDb: true,
      grantedFeatures: { [`api_key:${KEY_ID}`]: fullGrant, [USER_ID]: fullGrant },
    })
    const organizationScopedKey: AuthContext = { ...boundKey, orgId: ORG_ID }
    for (const requiredFeatures of [['database_usage.view'], ['database_usage.refresh']]) {
      const result = await authorizeDatabaseUsagePrincipal({
        auth: organizationScopedKey,
        container,
        requiredFeatures,
        env,
      })
      expect(result).toEqual({ ok: false, status: 403, reason: 'forbidden' })
    }
    const unscoped = await authorizeDatabaseUsagePrincipal({ auth: boundKey, container, env })
    expect(unscoped.ok).toBe(true)
  })

  it('denies keys whose tenant differs from the bound user tenant', async () => {
    const container = createContainer({ isSuperAdminInDb: true, hasRbacFeatures: true })
    const result = await authorizeDatabaseUsagePrincipal({
      auth: { ...boundKey, tenantId: '55555555-5555-4555-8555-555555555555' },
      container,
      env,
    })
    expect(result).toEqual({ ok: false, status: 403, reason: 'forbidden' })
  })

  it('denies keys carrying impersonation markers', async () => {
    const container = createContainer({ isSuperAdminInDb: true, hasRbacFeatures: true })
    const result = await authorizeDatabaseUsagePrincipal({
      auth: { ...boundKey, isImpersonating: true },
      container,
      env,
    })
    expect(result).toEqual({ ok: false, status: 403, reason: 'forbidden' })
  })
})
