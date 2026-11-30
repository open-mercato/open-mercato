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
    userHasAllFeatures: jest.fn(async () => options.hasRbacFeatures ?? true),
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
})
