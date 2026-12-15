import type { EntityManager } from '@mikro-orm/postgresql'
import { RoleAcl, User, UserAcl, UserRole } from '@open-mercato/core/modules/auth/data/entities'
import { Tenant } from '@open-mercato/core/modules/directory/data/entities'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { isLiveInstallationSuperAdmin } from '../installationSuperAdmin'

type MockDbState = {
  user: Record<string, unknown> | null
  tenant: Record<string, unknown> | null
  userAcl: Record<string, unknown> | null
  userRoles: Array<{ role?: { id?: string } }>
  roleAcls: Array<Record<string, unknown>>
}

function createMockEm(state: MockDbState): EntityManager {
  const fork = {
    findOne: jest.fn(async (entity: unknown) => {
      if (entity === User) return state.user
      if (entity === Tenant) return state.tenant
      if (entity === UserAcl) return state.userAcl
      return null
    }),
    find: jest.fn(async (entity: unknown) => {
      if (entity === UserRole) return state.userRoles
      if (entity === RoleAcl) return state.roleAcls
      return []
    }),
  }
  return {
    fork: jest.fn(() => fork),
  } as unknown as EntityManager
}

const USER_ID = '11111111-1111-4111-8111-111111111111'
const TENANT_ID = '22222222-2222-4222-8222-222222222222'
const OTHER_TENANT_ID = '33333333-3333-4333-8333-333333333333'

const baseAuth: AuthContext = {
  sub: USER_ID,
  tenantId: TENANT_ID,
  actorTenantId: TENANT_ID,
  orgId: '44444444-4444-4444-8444-444444444444',
  roles: ['superadmin'],
  isSuperAdmin: true,
}

describe('isLiveInstallationSuperAdmin', () => {
  it('allows an active interactive user with unrestricted role superadmin grant', async () => {
    const em = createMockEm({
      user: { id: USER_ID, tenantId: TENANT_ID, isConfirmed: true, kind: 'human' },
      tenant: { id: TENANT_ID, isActive: true, deletedAt: null },
      userAcl: null,
      userRoles: [{ role: { id: 'role-1' } }],
      roleAcls: [{ isSuperAdmin: true, organizationsJson: null }],
    })

    await expect(isLiveInstallationSuperAdmin(em, baseAuth)).resolves.toBe(true)
  })

  it('allows installation superadmin even when viewing another selected tenant/org', async () => {
    const em = createMockEm({
      user: { id: USER_ID, tenantId: TENANT_ID, isConfirmed: true, kind: 'human' },
      tenant: { id: TENANT_ID, isActive: true, deletedAt: null },
      userAcl: { isSuperAdmin: true, organizationsJson: ['__all__'] },
      userRoles: [],
      roleAcls: [],
    })

    await expect(
      isLiveInstallationSuperAdmin(em, { ...baseAuth, tenantId: OTHER_TENANT_ID, orgId: 'org-9' }),
    ).resolves.toBe(true)
  })

  it('rejects API keys, portal principals, impersonated sessions, non-human User.kind, and non-UUID subs', async () => {
    const em = createMockEm({
      user: { id: USER_ID, tenantId: TENANT_ID, isConfirmed: true, kind: 'human' },
      tenant: { id: TENANT_ID, isActive: true, deletedAt: null },
      userAcl: { isSuperAdmin: true, organizationsJson: null },
      userRoles: [],
      roleAcls: [],
    })

    await expect(isLiveInstallationSuperAdmin(em, { ...baseAuth, isApiKey: true, keyId: 'k-1' })).resolves.toBe(false)
    await expect(isLiveInstallationSuperAdmin(em, { ...baseAuth, sub: 'api_key:k-1' })).resolves.toBe(false)
    await expect(isLiveInstallationSuperAdmin(em, { ...baseAuth, sub: 'not-a-uuid' })).resolves.toBe(false)
    await expect(
      isLiveInstallationSuperAdmin(em, { ...baseAuth, type: 'customer' } as unknown as AuthContext),
    ).resolves.toBe(false)
    await expect(
      isLiveInstallationSuperAdmin(em, { ...baseAuth, isImpersonating: true } as unknown as AuthContext),
    ).resolves.toBe(false)
    await expect(
      isLiveInstallationSuperAdmin(em, { ...baseAuth, actorUserId: 'admin-other' }),
    ).resolves.toBe(false)

    const agentEm = createMockEm({
      user: { id: USER_ID, tenantId: TENANT_ID, isConfirmed: true, kind: 'agent' },
      tenant: { id: TENANT_ID, isActive: true, deletedAt: null },
      userAcl: { isSuperAdmin: true, organizationsJson: null },
      userRoles: [],
      roleAcls: [],
    })
    const serviceEm = createMockEm({
      user: { id: USER_ID, tenantId: TENANT_ID, isConfirmed: true, kind: 'service' },
      tenant: { id: TENANT_ID, isActive: true, deletedAt: null },
      userAcl: { isSuperAdmin: true, organizationsJson: null },
      userRoles: [],
      roleAcls: [],
    })
    await expect(isLiveInstallationSuperAdmin(agentEm, baseAuth)).resolves.toBe(false)
    await expect(isLiveInstallationSuperAdmin(serviceEm, baseAuth)).resolves.toBe(false)
  })

  it('rejects spoofed role names and non-superadmin tenant admins with wildcard features', async () => {
    const em = createMockEm({
      user: { id: USER_ID, tenantId: TENANT_ID, isConfirmed: true, kind: 'human' },
      tenant: { id: TENANT_ID, isActive: true, deletedAt: null },
      userAcl: null,
      userRoles: [{ role: { id: 'role-spoof' } }],
      roleAcls: [{ isSuperAdmin: false, featuresJson: ['*'], organizationsJson: null }],
    })

    await expect(isLiveInstallationSuperAdmin(em, baseAuth)).resolves.toBe(false)
  })

  it('rejects org-restricted or empty-org superadmin role grants', async () => {
    const restrictedEm = createMockEm({
      user: { id: USER_ID, tenantId: TENANT_ID, isConfirmed: true, kind: 'human' },
      tenant: { id: TENANT_ID, isActive: true, deletedAt: null },
      userAcl: null,
      userRoles: [{ role: { id: 'role-1' } }],
      roleAcls: [{ isSuperAdmin: true, organizationsJson: ['org-1'] }],
    })
    const emptyOrgEm = createMockEm({
      user: { id: USER_ID, tenantId: TENANT_ID, isConfirmed: true, kind: 'human' },
      tenant: { id: TENANT_ID, isActive: true, deletedAt: null },
      userAcl: null,
      userRoles: [{ role: { id: 'role-1' } }],
      roleAcls: [{ isSuperAdmin: true, organizationsJson: [] }],
    })

    await expect(isLiveInstallationSuperAdmin(restrictedEm, baseAuth)).resolves.toBe(false)
    await expect(isLiveInstallationSuperAdmin(emptyOrgEm, baseAuth)).resolves.toBe(false)
  })

  it('honors per-user ACL downgrade over role superadmin grant', async () => {
    const em = createMockEm({
      user: { id: USER_ID, tenantId: TENANT_ID, isConfirmed: true, kind: 'human' },
      tenant: { id: TENANT_ID, isActive: true, deletedAt: null },
      userAcl: { isSuperAdmin: false, organizationsJson: null },
      userRoles: [{ role: { id: 'role-1' } }],
      roleAcls: [{ isSuperAdmin: true, organizationsJson: null }],
    })

    await expect(isLiveInstallationSuperAdmin(em, baseAuth)).resolves.toBe(false)
  })

  it('rejects unconfirmed/suspended users and inactive tenants', async () => {
    const unconfirmedEm = createMockEm({
      user: { id: USER_ID, tenantId: TENANT_ID, isConfirmed: false, kind: 'human' },
      tenant: { id: TENANT_ID, isActive: true, deletedAt: null },
      userAcl: { isSuperAdmin: true, organizationsJson: null },
      userRoles: [],
      roleAcls: [],
    })
    const inactiveTenantEm = createMockEm({
      user: { id: USER_ID, tenantId: TENANT_ID, isConfirmed: true, kind: 'human' },
      tenant: null,
      userAcl: { isSuperAdmin: true, organizationsJson: null },
      userRoles: [],
      roleAcls: [],
    })

    await expect(isLiveInstallationSuperAdmin(unconfirmedEm, baseAuth)).resolves.toBe(false)
    await expect(isLiveInstallationSuperAdmin(inactiveTenantEm, baseAuth)).resolves.toBe(false)
  })
})
