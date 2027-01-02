/** @jest-environment node */

import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import { Role, RoleAcl, User, UserRole } from '@open-mercato/core/modules/auth/data/entities'
import { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { Organization } from '@open-mercato/core/modules/directory/data/entities'
import { resolveFeatureCheckContext } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import '@open-mercato/core/modules/auth/commands/acl'
import { GET, PUT } from '../route'
import { createTransactionalEntityManagerDouble } from '../../../../../../test-utils/transactionalEntityManagerDouble'

const TENANT_ID = '00000000-0000-4000-8000-000000000001'
const FOREIGN_TENANT_ID = '00000000-0000-4000-8000-000000000002'
const THIRD_TENANT_ID = '00000000-0000-4000-8000-000000000003'
const ORG_A_ID = '00000000-0000-4000-8000-0000000000a1'
const ORG_B_ID = '00000000-0000-4000-8000-0000000000b2'
const ORG_C_ID = '00000000-0000-4000-8000-0000000000c3'
const ORG_FOREIGN_ID = '00000000-0000-4000-8000-0000000000f1'
const ORG_DELETED_ID = '00000000-0000-4000-8000-0000000000d9'
const ROLE_HOME_ID = '00000000-0000-4000-8000-000000000101'
const ROLE_ORG_B_ADMIN_ID = '00000000-0000-4000-8000-000000000102'
const ROLE_TENANT_WIDE_ID = '00000000-0000-4000-8000-000000000103'
const ROLE_TARGET_ID = '00000000-0000-4000-8000-000000000201'
const ROLE_ORG_A_TARGET_ID = '00000000-0000-4000-8000-000000000202'
const ROLE_FOREIGN_ID = '00000000-0000-4000-8000-000000000203'
const ROLE_THIRD_ID = '00000000-0000-4000-8000-000000000204'
const ACTOR_USER_ID = '00000000-0000-4000-8000-000000000301'
const SUPERADMIN_USER_ID = '00000000-0000-4000-8000-000000000302'

const mockGetAuthFromRequest = jest.fn()
const mockCreateRequestContainer = jest.fn()
const mockLogCrudAccess = jest.fn()

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn((req: Request) => mockGetAuthFromRequest(req)),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(() => mockCreateRequestContainer()),
}))

jest.mock('@open-mercato/shared/lib/crud/factory', () => ({
  logCrudAccess: jest.fn((args: unknown) => mockLogCrudAccess(args)),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => {
    const format = (key: string, fallback?: string, params?: Record<string, string | number>) => {
      let text = fallback ?? key
      if (params) {
        for (const [paramKey, value] of Object.entries(params)) {
          text = text.replaceAll(`{${paramKey}}`, String(value))
        }
      }
      return text
    }
    return {
      locale: 'en',
      dict: {},
      translate: format,
      t: format,
    }
  }),
}))

type RoleFixture = {
  id: string
  name: string
  tenantId: string | null
  deletedAt?: Date | null
}

type RoleAclFixture = {
  id: string
  role: { id: string }
  tenantId: string
  isSuperAdmin: boolean
  featuresJson: string[]
  organizationsJson: string[] | null
  deletedAt?: Date | null
  updatedAt?: Date
}

type HarnessOptions = {
  userId?: string
  userTenantId?: string | null
  userOrgId?: string | null
  actorRoleIds: string[]
  roles?: RoleFixture[]
  roleAcls: RoleAclFixture[]
  organizations?: Array<{ id: string; tenant: string; descendantIds: string[]; ancestorIds: string[] }>
  executeRealCommand?: boolean
}

function createHarness(options: HarnessOptions) {
  const userId = options.userId ?? ACTOR_USER_ID
  const user = {
    id: userId,
    tenantId: options.userTenantId ?? TENANT_ID,
    organizationId: options.userOrgId === undefined ? ORG_A_ID : options.userOrgId,
  }
  const roles: RoleFixture[] = options.roles ?? [
    { id: ROLE_HOME_ID, name: 'home-viewer', tenantId: TENANT_ID, deletedAt: null },
    { id: ROLE_ORG_B_ADMIN_ID, name: 'org-b-acl-admin', tenantId: TENANT_ID, deletedAt: null },
    { id: ROLE_TENANT_WIDE_ID, name: 'tenant-wide-acl-admin', tenantId: TENANT_ID, deletedAt: null },
    { id: ROLE_TARGET_ID, name: 'target-role', tenantId: TENANT_ID, deletedAt: null },
    { id: ROLE_ORG_A_TARGET_ID, name: 'org-a-target-role', tenantId: TENANT_ID, deletedAt: null },
    { id: ROLE_FOREIGN_ID, name: 'foreign-role', tenantId: FOREIGN_TENANT_ID, deletedAt: null },
    { id: ROLE_THIRD_ID, name: 'third-role', tenantId: THIRD_TENANT_ID, deletedAt: null },
  ]
  const organizations = options.organizations ?? [
    { id: ORG_A_ID, tenant: TENANT_ID, descendantIds: [], ancestorIds: [] },
    { id: ORG_B_ID, tenant: TENANT_ID, descendantIds: [], ancestorIds: [] },
    { id: ORG_C_ID, tenant: TENANT_ID, descendantIds: [], ancestorIds: [] },
    { id: ORG_FOREIGN_ID, tenant: FOREIGN_TENANT_ID, descendantIds: [], ancestorIds: [] },
  ]
  const roleAcls = [...options.roleAcls]

  const matchRoleId = (value: unknown): string | null => {
    if (typeof value === 'string') return value
    if (value && typeof value === 'object' && 'id' in value) {
      return String((value as { id?: unknown }).id ?? '')
    }
    return null
  }

  const findOneImpl = jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
    if (entity === User) {
      if (where.id && where.id !== user.id) return null
      return user
    }
    if (entity === Role) {
      return roles.find((role) => {
        if (where.id && role.id !== where.id) return false
        if (Array.isArray(where.$or)) {
          const matchesTenant = where.$or.some((clause: Record<string, unknown>) =>
            clause.tenantId === null ? role.tenantId === null : role.tenantId === clause.tenantId,
          )
          if (!matchesTenant) return false
        }
        return true
      }) ?? null
    }
    if (entity === RoleAcl) {
      return roleAcls.find((acl) => {
        if (where.deletedAt === null && acl.deletedAt != null) return false
        if (where.tenantId !== undefined && acl.tenantId !== where.tenantId) return false
        if (where.isSuperAdmin !== undefined && acl.isSuperAdmin !== where.isSuperAdmin) return false
        const targetRole = where.role
        if (targetRole !== undefined) {
          if (typeof targetRole === 'object' && targetRole !== null && '$in' in targetRole) {
            const ids = (targetRole as { $in: string[] }).$in
            if (!ids.includes(acl.role.id)) return false
          } else {
            const id = matchRoleId(targetRole)
            if (id && acl.role.id !== id) return false
          }
        }
        return true
      }) ?? null
    }
    if (entity === Organization) {
      return organizations.find((org) => org.id === where.id && (!where.tenant || org.tenant === where.tenant)) ?? null
    }
    return null
  })

  const findImpl = jest.fn(async (entity: unknown, where?: Record<string, unknown>) => {
    if (entity === UserRole) {
      return options.actorRoleIds.map((roleId) => ({
        user: { id: user.id },
        role: roles.find((r) => r.id === roleId) ?? { id: roleId, tenantId: TENANT_ID },
        deletedAt: null,
      }))
    }
    if (entity === RoleAcl) {
      return roleAcls.filter((acl) => {
        if (where?.deletedAt === null && acl.deletedAt != null) return false
        if (where?.tenantId !== undefined && acl.tenantId !== where.tenantId) return false
        const roleFilter = where?.role
        if (roleFilter && typeof roleFilter === 'object' && '$in' in roleFilter) {
          const ids = (roleFilter as { $in: string[] }).$in
          if (!ids.includes(acl.role.id)) return false
        }
        return true
      })
    }
    if (entity === Role) {
      const idFilter = where?.id
      if (idFilter && typeof idFilter === 'object' && '$in' in idFilter) {
        const ids = (idFilter as { $in: string[] }).$in
        return roles.filter((role) => ids.includes(role.id))
      }
      return roles
    }
    if (entity === Organization) {
      const idFilter = where?.id
      const tenantFilter = where?.tenant
      return organizations.filter((org) => {
        if (tenantFilter && org.tenant !== tenantFilter) return false
        if (idFilter && typeof idFilter === 'object' && '$in' in idFilter) {
          return (idFilter as { $in: string[] }).$in.includes(org.id)
        }
        return true
      })
    }
    return []
  })

  const em = createTransactionalEntityManagerDouble({
    find: findImpl,
    findOne: findOneImpl,
    create: jest.fn((_entity: unknown, data: Record<string, unknown>) => ({ ...data })),
    persist: jest.fn().mockReturnThis(),
    flush: jest.fn(async () => undefined),
    getReference: jest.fn((_entity: unknown, id: string) => ({ id })),
  })

  const rbacService = new RbacService(em as unknown as EntityManager)

  const commandBus = {
    execute: jest.fn(async (commandId: string, opts: { input: unknown; ctx: CommandRuntimeContext }) => {
      if (options.executeRealCommand) {
        const handler = commandRegistry.get(commandId) as CommandHandler<unknown, unknown> | undefined
        if (!handler) throw new Error(`[internal] Unregistered command: ${commandId}`)
        return { result: await handler.execute(opts.input, opts.ctx), logEntry: null }
      }
      return { result: null, logEntry: null }
    }),
  }

  const container = {
    resolve: jest.fn((token: string) => {
      if (token === 'em') return em
      if (token === 'rbacService') return rbacService
      if (token === 'commandBus') return commandBus
      if (token === 'cache') return {}
      return null
    }),
  } as unknown as AwilixContainer

  return { em, rbacService, commandBus, container }
}

function requestWithSelectedOrg(
  url: string,
  init: { method?: string; selectedOrgId?: string | null; body?: Record<string, unknown> } = {},
) {
  const headers: Record<string, string> = {}
  if (init.body) headers['content-type'] = 'application/json'
  if (init.selectedOrgId) headers.cookie = `om_selected_org=${init.selectedOrgId}`
  return new Request(url, {
    method: init.method ?? 'GET',
    headers,
    ...(init.body ? { body: JSON.stringify(init.body) } : {}),
  })
}

describe('role ACL authorized organization scope', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockLogCrudAccess.mockResolvedValue(undefined)
  })

  it('evaluates PUT grant checks and stamps command context against authorized selected org B instead of home org A', async () => {
    const harness = createHarness({
      actorRoleIds: [ROLE_HOME_ID, ROLE_ORG_B_ADMIN_ID],
      roleAcls: [
        {
          id: 'acl-home',
          role: { id: ROLE_HOME_ID },
          tenantId: TENANT_ID,
          isSuperAdmin: false,
          featuresJson: ['sales.orders.view'],
          organizationsJson: [ORG_A_ID],
        },
        {
          id: 'acl-org-b',
          role: { id: ROLE_ORG_B_ADMIN_ID },
          tenantId: TENANT_ID,
          isSuperAdmin: false,
          featuresJson: ['auth.acl.manage', 'catalog.products.view'],
          organizationsJson: [ORG_B_ID],
        },
      ],
    })
    const auth: AuthContext = {
      sub: ACTOR_USER_ID,
      tenantId: TENANT_ID,
      orgId: ORG_A_ID,
      isSuperAdmin: false,
    } as AuthContext
    mockGetAuthFromRequest.mockResolvedValue(auth)
    mockCreateRequestContainer.mockResolvedValue(harness.container)

    const allowedReq = requestWithSelectedOrg('http://localhost/api/auth/roles/acl', {
      method: 'PUT',
      selectedOrgId: ORG_B_ID,
      body: {
        roleId: ROLE_TARGET_ID,
        features: ['catalog.products.view'],
        organizations: [ORG_B_ID],
      },
    })
    await resolveFeatureCheckContext({
      container: harness.container,
      auth,
      request: allowedReq,
      requiredFeatures: ['auth.acl.manage'],
    })

    const allowedRes = await PUT(allowedReq)
    expect(allowedRes.status).toBe(200)
    expect(harness.commandBus.execute).toHaveBeenCalledTimes(1)
    const ctx = harness.commandBus.execute.mock.calls[0][1].ctx as CommandRuntimeContext
    expect(ctx.selectedOrganizationId).toBe(ORG_B_ID)
    expect(ctx.organizationIds).toEqual([ORG_B_ID])
    expect(ctx.auth?.orgId).toBe(ORG_B_ID)

    // Cross-org escalation: actor holds sales.orders.view ONLY in home org A (without auth.acl.manage in org A).
    // Evaluating against authorized selected org B must reject granting sales.orders.view to org A.
    const escalationReq = requestWithSelectedOrg('http://localhost/api/auth/roles/acl', {
      method: 'PUT',
      selectedOrgId: ORG_B_ID,
      body: {
        roleId: ROLE_TARGET_ID,
        features: ['sales.orders.view'],
        organizations: [ORG_A_ID],
      },
    })
    await resolveFeatureCheckContext({
      container: harness.container,
      auth,
      request: escalationReq,
      requiredFeatures: ['auth.acl.manage'],
    })

    const escalationRes = await PUT(escalationReq)
    expect(escalationRes.status).toBe(403)
    expect(harness.commandBus.execute).toHaveBeenCalledTimes(1)
  })

  it('evaluates transactional existing-ACL grant ceiling in authorized selected org B, blocking overwrites of home-org-A roles', async () => {
    const harness = createHarness({
      executeRealCommand: true,
      actorRoleIds: [ROLE_HOME_ID, ROLE_ORG_B_ADMIN_ID],
      roleAcls: [
        {
          id: 'acl-home',
          role: { id: ROLE_HOME_ID },
          tenantId: TENANT_ID,
          isSuperAdmin: false,
          featuresJson: ['sales.orders.view'],
          organizationsJson: [ORG_A_ID],
        },
        {
          id: 'acl-org-b',
          role: { id: ROLE_ORG_B_ADMIN_ID },
          tenantId: TENANT_ID,
          isSuperAdmin: false,
          featuresJson: ['auth.acl.manage', 'catalog.products.view'],
          organizationsJson: [ORG_B_ID],
        },
        {
          id: 'acl-org-a-target',
          role: { id: ROLE_ORG_A_TARGET_ID },
          tenantId: TENANT_ID,
          isSuperAdmin: false,
          featuresJson: ['sales.orders.view'],
          organizationsJson: [ORG_A_ID],
        },
      ],
    })
    const auth: AuthContext = {
      sub: ACTOR_USER_ID,
      tenantId: TENANT_ID,
      orgId: ORG_A_ID,
      isSuperAdmin: false,
    } as AuthContext
    mockGetAuthFromRequest.mockResolvedValue(auth)
    mockCreateRequestContainer.mockResolvedValue(harness.container)

    const req = requestWithSelectedOrg('http://localhost/api/auth/roles/acl', {
      method: 'PUT',
      selectedOrgId: ORG_B_ID,
      body: {
        roleId: ROLE_ORG_A_TARGET_ID,
        features: ['catalog.products.view'],
        organizations: [ORG_B_ID],
      },
    })
    await resolveFeatureCheckContext({
      container: harness.container,
      auth,
      request: req,
      requiredFeatures: ['auth.acl.manage'],
    })

    await expect(PUT(req)).rejects.toMatchObject({
      status: 403,
      body: {
        error: expect.stringContaining('Cannot grant feature sales.orders.view'),
      },
    })
  })

  it('stamps GET access logs with authorized selected org B instead of home org A', async () => {
    const harness = createHarness({
      actorRoleIds: [ROLE_HOME_ID, ROLE_ORG_B_ADMIN_ID],
      roleAcls: [
        {
          id: 'acl-home',
          role: { id: ROLE_HOME_ID },
          tenantId: TENANT_ID,
          isSuperAdmin: false,
          featuresJson: ['sales.orders.view'],
          organizationsJson: [ORG_A_ID],
        },
        {
          id: 'acl-org-b',
          role: { id: ROLE_ORG_B_ADMIN_ID },
          tenantId: TENANT_ID,
          isSuperAdmin: false,
          featuresJson: ['auth.acl.manage', 'catalog.products.view'],
          organizationsJson: [ORG_B_ID],
        },
      ],
    })
    const auth: AuthContext = {
      sub: ACTOR_USER_ID,
      tenantId: TENANT_ID,
      orgId: ORG_A_ID,
      isSuperAdmin: false,
    } as AuthContext
    mockGetAuthFromRequest.mockResolvedValue(auth)
    mockCreateRequestContainer.mockResolvedValue(harness.container)

    const req = requestWithSelectedOrg(`http://localhost/api/auth/roles/acl?roleId=${ROLE_TARGET_ID}`, {
      method: 'GET',
      selectedOrgId: ORG_B_ID,
    })
    await resolveFeatureCheckContext({
      container: harness.container,
      auth,
      request: req,
      requiredFeatures: ['auth.acl.manage'],
    })

    const res = await GET(req)
    expect(res.status).toBe(200)
    expect(mockLogCrudAccess).toHaveBeenCalledWith(expect.objectContaining({
      organizationId: ORG_B_ID,
      tenantId: TENANT_ID,
      auth: expect.objectContaining({ orgId: ORG_B_ID }),
    }))
  })

  it('resolves first allowed org B when home org A is outside actor scope and no selection cookie is sent', async () => {
    const harness = createHarness({
      actorRoleIds: [ROLE_ORG_B_ADMIN_ID],
      roleAcls: [
        {
          id: 'acl-org-b',
          role: { id: ROLE_ORG_B_ADMIN_ID },
          tenantId: TENANT_ID,
          isSuperAdmin: false,
          featuresJson: ['auth.acl.manage', 'catalog.products.view'],
          organizationsJson: [ORG_B_ID],
        },
      ],
    })
    const auth: AuthContext = {
      sub: ACTOR_USER_ID,
      tenantId: TENANT_ID,
      orgId: ORG_A_ID,
      isSuperAdmin: false,
    } as AuthContext
    mockGetAuthFromRequest.mockResolvedValue(auth)
    mockCreateRequestContainer.mockResolvedValue(harness.container)

    const putReq = requestWithSelectedOrg('http://localhost/api/auth/roles/acl', {
      method: 'PUT',
      body: {
        roleId: ROLE_TARGET_ID,
        features: ['catalog.products.view'],
        organizations: [ORG_B_ID],
      },
    })
    const putRes = await PUT(putReq)
    expect(putRes.status).toBe(200)
    const ctx = harness.commandBus.execute.mock.calls[0][1].ctx as CommandRuntimeContext
    expect(ctx.selectedOrganizationId).toBe(ORG_B_ID)
    expect(ctx.auth?.orgId).toBe(ORG_B_ID)
  })

  it('fails closed with 422 on unauthorized selected organization for both GET and PUT without mutating', async () => {
    const harness = createHarness({
      actorRoleIds: [ROLE_ORG_B_ADMIN_ID],
      roleAcls: [
        {
          id: 'acl-org-b',
          role: { id: ROLE_ORG_B_ADMIN_ID },
          tenantId: TENANT_ID,
          isSuperAdmin: false,
          featuresJson: ['auth.acl.manage', 'catalog.products.view'],
          organizationsJson: [ORG_B_ID],
        },
      ],
    })
    const auth: AuthContext = {
      sub: ACTOR_USER_ID,
      tenantId: TENANT_ID,
      orgId: ORG_A_ID,
      isSuperAdmin: false,
    } as AuthContext
    mockGetAuthFromRequest.mockResolvedValue(auth)
    mockCreateRequestContainer.mockResolvedValue(harness.container)

    const getReq = requestWithSelectedOrg(`http://localhost/api/auth/roles/acl?roleId=${ROLE_TARGET_ID}`, {
      method: 'GET',
      selectedOrgId: ORG_C_ID,
    })
    const getRes = await GET(getReq)
    expect(getRes.status).toBe(422)
    expect(await getRes.json()).toMatchObject({ code: 'organization_selection_invalid' })
    expect(getRes.headers.get('set-cookie')).toContain('om_selected_org=;')
    expect(mockLogCrudAccess).not.toHaveBeenCalled()

    const putReq = requestWithSelectedOrg('http://localhost/api/auth/roles/acl', {
      method: 'PUT',
      selectedOrgId: ORG_C_ID,
      body: {
        roleId: ROLE_TARGET_ID,
        features: ['catalog.products.view'],
        organizations: [ORG_B_ID],
      },
    })
    const putRes = await PUT(putReq)
    expect(putRes.status).toBe(422)
    expect(await putRes.json()).toMatchObject({ code: 'organization_selection_invalid' })
    expect(putRes.headers.get('set-cookie')).toBeNull()
    expect(harness.commandBus.execute).not.toHaveBeenCalled()
  })

  it('fails closed with 403 when actor has an explicitly empty organization scope', async () => {
    const harness = createHarness({
      actorRoleIds: [ROLE_ORG_B_ADMIN_ID],
      roleAcls: [
        {
          id: 'acl-empty',
          role: { id: ROLE_ORG_B_ADMIN_ID },
          tenantId: TENANT_ID,
          isSuperAdmin: false,
          featuresJson: ['auth.acl.manage', 'catalog.products.view'],
          organizationsJson: [],
        },
      ],
    })
    const auth: AuthContext = {
      sub: ACTOR_USER_ID,
      tenantId: TENANT_ID,
      orgId: ORG_A_ID,
      isSuperAdmin: false,
    } as AuthContext
    mockGetAuthFromRequest.mockResolvedValue(auth)
    mockCreateRequestContainer.mockResolvedValue(harness.container)

    const getRes = await GET(requestWithSelectedOrg(`http://localhost/api/auth/roles/acl?roleId=${ROLE_TARGET_ID}`))
    expect(getRes.status).toBe(403)

    const putRes = await PUT(requestWithSelectedOrg('http://localhost/api/auth/roles/acl', {
      method: 'PUT',
      body: {
        roleId: ROLE_TARGET_ID,
        features: ['catalog.products.view'],
        organizations: [ORG_B_ID],
      },
    }))
    expect(putRes.status).toBe(403)
    expect(harness.commandBus.execute).not.toHaveBeenCalled()
  })

  it('rejects non-superadmin GET with foreign tenantId query parameter', async () => {
    const harness = createHarness({
      actorRoleIds: [ROLE_TENANT_WIDE_ID],
      roleAcls: [
        {
          id: 'acl-tenant-wide',
          role: { id: ROLE_TENANT_WIDE_ID },
          tenantId: TENANT_ID,
          isSuperAdmin: false,
          featuresJson: ['auth.acl.manage', 'customers.people.view'],
          organizationsJson: null,
        },
      ],
    })
    const auth: AuthContext = {
      sub: ACTOR_USER_ID,
      tenantId: TENANT_ID,
      orgId: ORG_A_ID,
      isSuperAdmin: false,
    } as AuthContext
    mockGetAuthFromRequest.mockResolvedValue(auth)
    mockCreateRequestContainer.mockResolvedValue(harness.container)

    const res = await GET(
      requestWithSelectedOrg(
        `http://localhost/api/auth/roles/acl?roleId=${ROLE_TARGET_ID}&tenantId=${FOREIGN_TENANT_ID}`,
      ),
    )
    expect(res.status).toBe(403)
    expect(mockLogCrudAccess).not.toHaveBeenCalled()
  })

  it('preserves tenant-wide role ACL management under All Organizations for an authorized tenant-wide role', async () => {
    const harness = createHarness({
      actorRoleIds: [ROLE_TENANT_WIDE_ID],
      roleAcls: [
        {
          id: 'acl-tenant-wide',
          role: { id: ROLE_TENANT_WIDE_ID },
          tenantId: TENANT_ID,
          isSuperAdmin: false,
          featuresJson: ['auth.acl.manage', 'customers.people.view'],
          organizationsJson: null,
        },
      ],
    })
    const auth: AuthContext = {
      sub: ACTOR_USER_ID,
      tenantId: TENANT_ID,
      orgId: null,
      isSuperAdmin: false,
    } as AuthContext
    mockGetAuthFromRequest.mockResolvedValue(auth)
    mockCreateRequestContainer.mockResolvedValue(harness.container)

    const req = requestWithSelectedOrg('http://localhost/api/auth/roles/acl', {
      method: 'PUT',
      selectedOrgId: '__all__',
      body: {
        roleId: ROLE_TARGET_ID,
        features: ['customers.people.view'],
        organizations: null,
      },
    })
    const res = await PUT(req)
    expect(res.status).toBe(200)
    const ctx = harness.commandBus.execute.mock.calls[0][1].ctx as CommandRuntimeContext
    expect(ctx.selectedOrganizationId).toBeNull()
    expect(ctx.organizationIds).toBeNull()
    expect(ctx.auth?.orgId).toBeNull()
  })

  it('preserves superadmin cross-tenant behavior (actorOrgId = null) and All Organizations same-tenant behavior', async () => {
    const harness = createHarness({
      userId: SUPERADMIN_USER_ID,
      actorRoleIds: [ROLE_TENANT_WIDE_ID],
      roleAcls: [
        {
          id: 'acl-sa',
          role: { id: ROLE_TENANT_WIDE_ID },
          tenantId: TENANT_ID,
          isSuperAdmin: true,
          featuresJson: ['*'],
          organizationsJson: null,
        },
      ],
    })
    const superAdminSameTenantAllOrgs: AuthContext = {
      sub: SUPERADMIN_USER_ID,
      tenantId: TENANT_ID,
      orgId: null,
      actorOrgId: ORG_A_ID,
      actorTenantId: TENANT_ID,
      isSuperAdmin: true,
    } as AuthContext
    mockGetAuthFromRequest.mockResolvedValue(superAdminSameTenantAllOrgs)
    mockCreateRequestContainer.mockResolvedValue(harness.container)

    const allOrgsRes = await PUT(requestWithSelectedOrg('http://localhost/api/auth/roles/acl', {
      method: 'PUT',
      selectedOrgId: '__all__',
      body: {
        roleId: ROLE_TARGET_ID,
        features: ['customers.people.view'],
        organizations: null,
      },
    }))
    expect(allOrgsRes.status).toBe(200)
    const allOrgsCtx = harness.commandBus.execute.mock.calls[0][1].ctx as CommandRuntimeContext
    expect(allOrgsCtx.selectedOrganizationId).toBeNull()
    expect(allOrgsCtx.auth?.orgId).toBeNull()

    const superAdminWithOrg: AuthContext = {
      sub: SUPERADMIN_USER_ID,
      tenantId: TENANT_ID,
      orgId: ORG_B_ID,
      isSuperAdmin: true,
    } as AuthContext
    mockGetAuthFromRequest.mockResolvedValue(superAdminWithOrg)

    const foreignGetRes = await GET(
      requestWithSelectedOrg(
        `http://localhost/api/auth/roles/acl?roleId=${ROLE_FOREIGN_ID}&tenantId=${FOREIGN_TENANT_ID}`,
      ),
    )
    expect(foreignGetRes.status).toBe(200)
    expect(mockLogCrudAccess).toHaveBeenCalledWith(expect.objectContaining({
      organizationId: null,
      tenantId: FOREIGN_TENANT_ID,
      auth: expect.objectContaining({ orgId: null }),
    }))

    const foreignPutRes = await PUT(requestWithSelectedOrg('http://localhost/api/auth/roles/acl', {
      method: 'PUT',
      body: {
        roleId: ROLE_FOREIGN_ID,
        tenantId: FOREIGN_TENANT_ID,
        features: ['catalog.products.view'],
        organizations: null,
      },
    }))
    expect(foreignPutRes.status).toBe(200)
    const foreignCtx = harness.commandBus.execute.mock.calls[1][1].ctx as CommandRuntimeContext
    expect(foreignCtx.selectedOrganizationId).toBeNull()
    expect(foreignCtx.organizationIds).toBeNull()
    expect(foreignCtx.auth?.orgId).toBeNull()
  })

  it('prevents stale auth.isSuperAdmin=true from bypassing organization scope when live RBAC is non-superadmin', async () => {
    const harness = createHarness({
      actorRoleIds: [ROLE_ORG_B_ADMIN_ID],
      roleAcls: [
        {
          id: 'acl-org-b',
          role: { id: ROLE_ORG_B_ADMIN_ID },
          tenantId: TENANT_ID,
          isSuperAdmin: false,
          featuresJson: ['auth.acl.manage', 'catalog.products.view'],
          organizationsJson: [ORG_B_ID],
        },
      ],
    })
    // Simulates a cached auth context whose superadmin flag was revoked in DB after applySuperAdminScope
    // overwrote auth.orgId with an unauthorized selected org C.
    const staleSuperAdminAuth: AuthContext = {
      sub: ACTOR_USER_ID,
      tenantId: TENANT_ID,
      orgId: ORG_C_ID,
      actorTenantId: TENANT_ID,
      actorOrgId: ORG_A_ID,
      isSuperAdmin: true,
    } as AuthContext
    mockGetAuthFromRequest.mockResolvedValue(staleSuperAdminAuth)
    mockCreateRequestContainer.mockResolvedValue(harness.container)

    const getRes = await GET(requestWithSelectedOrg(`http://localhost/api/auth/roles/acl?roleId=${ROLE_TARGET_ID}`, {
      method: 'GET',
      selectedOrgId: ORG_C_ID,
    }))
    expect(getRes.status).toBe(422)
    expect(await getRes.json()).toMatchObject({ code: 'organization_selection_invalid' })

    const putRes = await PUT(requestWithSelectedOrg('http://localhost/api/auth/roles/acl', {
      method: 'PUT',
      selectedOrgId: ORG_C_ID,
      body: {
        roleId: ROLE_TARGET_ID,
        features: ['catalog.products.view'],
        organizations: [ORG_B_ID],
      },
    }))
    expect(putRes.status).toBe(422)
    expect(harness.commandBus.execute).not.toHaveBeenCalled()
  })

  it('honors __all__ as null organizationId when live RBAC is superadmin even if auth.isSuperAdmin is false', async () => {
    const harness = createHarness({
      userId: SUPERADMIN_USER_ID,
      actorRoleIds: [ROLE_TENANT_WIDE_ID],
      roleAcls: [
        {
          id: 'acl-sa',
          role: { id: ROLE_TENANT_WIDE_ID },
          tenantId: TENANT_ID,
          isSuperAdmin: true,
          featuresJson: ['*'],
          organizationsJson: null,
        },
      ],
    })
    const promotedSuperAdminAuth: AuthContext = {
      sub: SUPERADMIN_USER_ID,
      tenantId: TENANT_ID,
      orgId: ORG_A_ID,
      isSuperAdmin: false,
    } as AuthContext
    mockGetAuthFromRequest.mockResolvedValue(promotedSuperAdminAuth)
    mockCreateRequestContainer.mockResolvedValue(harness.container)

    const getRes = await GET(requestWithSelectedOrg(`http://localhost/api/auth/roles/acl?roleId=${ROLE_TARGET_ID}`, {
      method: 'GET',
      selectedOrgId: '__all__',
    }))
    expect(getRes.status).toBe(200)
    expect(mockLogCrudAccess).toHaveBeenCalledWith(expect.objectContaining({
      organizationId: null,
      auth: expect.objectContaining({ orgId: null }),
    }))

    const putRes = await PUT(requestWithSelectedOrg('http://localhost/api/auth/roles/acl', {
      method: 'PUT',
      selectedOrgId: '__all__',
      body: {
        roleId: ROLE_TARGET_ID,
        features: ['customers.people.view'],
        organizations: null,
      },
    }))
    expect(putRes.status).toBe(200)
    const ctx = harness.commandBus.execute.mock.calls[0][1].ctx as CommandRuntimeContext
    expect(ctx.selectedOrganizationId).toBeNull()
    expect(ctx.auth?.orgId).toBeNull()
  })

  it('strips home-tenant orgId when superadmin switched tenant via om_selected_tenant without om_selected_org', async () => {
    const harness = createHarness({
      userId: SUPERADMIN_USER_ID,
      userTenantId: TENANT_ID,
      actorRoleIds: [ROLE_TENANT_WIDE_ID],
      roleAcls: [
        {
          id: 'acl-sa',
          role: { id: ROLE_TENANT_WIDE_ID },
          tenantId: TENANT_ID,
          isSuperAdmin: true,
          featuresJson: ['*'],
          organizationsJson: null,
        },
      ],
    })
    // Matches applySuperAdminScope when om_selected_tenant=FOREIGN_TENANT_ID is set without om_selected_org:
    // actorTenantId is set, actorOrgId is NOT set, and orgId still points to the home tenant's ORG_A_ID.
    const switchedTenantOnlyAuth: AuthContext = {
      sub: SUPERADMIN_USER_ID,
      tenantId: FOREIGN_TENANT_ID,
      actorTenantId: TENANT_ID,
      orgId: ORG_A_ID,
      isSuperAdmin: true,
    } as AuthContext
    mockGetAuthFromRequest.mockResolvedValue(switchedTenantOnlyAuth)
    mockCreateRequestContainer.mockResolvedValue(harness.container)

    const getRes = await GET(requestWithSelectedOrg(`http://localhost/api/auth/roles/acl?roleId=${ROLE_FOREIGN_ID}`))
    expect(getRes.status).toBe(200)
    expect(mockLogCrudAccess).toHaveBeenCalledWith(expect.objectContaining({
      organizationId: null,
      tenantId: FOREIGN_TENANT_ID,
      auth: expect.objectContaining({ orgId: null }),
    }))

    const putRes = await PUT(requestWithSelectedOrg('http://localhost/api/auth/roles/acl', {
      method: 'PUT',
      body: {
        roleId: ROLE_FOREIGN_ID,
        features: ['catalog.products.view'],
        organizations: null,
      },
    }))
    expect(putRes.status).toBe(200)
    const ctx = harness.commandBus.execute.mock.calls[0][1].ctx as CommandRuntimeContext
    expect(ctx.selectedOrganizationId).toBeNull()
    expect(ctx.organizationIds).toBeNull()
    expect(ctx.auth?.orgId).toBeNull()
  })

  it('rejects malformed om_selected_org cookie values with 422 on both GET and PUT', async () => {
    const harness = createHarness({
      actorRoleIds: [ROLE_ORG_B_ADMIN_ID],
      roleAcls: [
        {
          id: 'acl-org-b',
          role: { id: ROLE_ORG_B_ADMIN_ID },
          tenantId: TENANT_ID,
          isSuperAdmin: false,
          featuresJson: ['auth.acl.manage', 'catalog.products.view'],
          organizationsJson: [ORG_B_ID],
        },
      ],
    })
    const auth: AuthContext = {
      sub: ACTOR_USER_ID,
      tenantId: TENANT_ID,
      orgId: ORG_A_ID,
      isSuperAdmin: false,
    } as AuthContext
    mockGetAuthFromRequest.mockResolvedValue(auth)
    mockCreateRequestContainer.mockResolvedValue(harness.container)

    const getRes = await GET(requestWithSelectedOrg(`http://localhost/api/auth/roles/acl?roleId=${ROLE_TARGET_ID}`, {
      method: 'GET',
      selectedOrgId: 'not-a-uuid',
    }))
    expect(getRes.status).toBe(422)
    expect(await getRes.json()).toMatchObject({ code: 'organization_selection_invalid' })

    const putRes = await PUT(requestWithSelectedOrg('http://localhost/api/auth/roles/acl', {
      method: 'PUT',
      selectedOrgId: 'not-a-uuid',
      body: {
        roleId: ROLE_TARGET_ID,
        features: ['catalog.products.view'],
        organizations: [ORG_B_ID],
      },
    }))
    expect(putRes.status).toBe(422)
    expect(harness.commandBus.execute).not.toHaveBeenCalled()
  })

  it('handles non-superadmin tenant-wide admin with a home org under __all__ and rejects cross-org escalation for org-B-only admin under __all__', async () => {
    const tenantWideHarness = createHarness({
      actorRoleIds: [ROLE_TENANT_WIDE_ID],
      roleAcls: [
        {
          id: 'acl-tenant-wide',
          role: { id: ROLE_TENANT_WIDE_ID },
          tenantId: TENANT_ID,
          isSuperAdmin: false,
          featuresJson: ['auth.acl.manage', 'customers.people.view'],
          organizationsJson: null,
        },
      ],
    })
    const homeOrgTenantWideAuth: AuthContext = {
      sub: ACTOR_USER_ID,
      tenantId: TENANT_ID,
      orgId: ORG_A_ID,
      isSuperAdmin: false,
    } as AuthContext
    mockGetAuthFromRequest.mockResolvedValue(homeOrgTenantWideAuth)
    mockCreateRequestContainer.mockResolvedValue(tenantWideHarness.container)

    const tenantWideRes = await PUT(requestWithSelectedOrg('http://localhost/api/auth/roles/acl', {
      method: 'PUT',
      selectedOrgId: '__all__',
      body: {
        roleId: ROLE_TARGET_ID,
        features: ['customers.people.view'],
        organizations: null,
      },
    }))
    expect(tenantWideRes.status).toBe(200)
    const tenantWideCtx = tenantWideHarness.commandBus.execute.mock.calls[0][1].ctx as CommandRuntimeContext
    expect(tenantWideCtx.selectedOrganizationId).toBe(ORG_A_ID)
    expect(tenantWideCtx.auth?.orgId).toBe(ORG_A_ID)

    // Non-superadmin with auth.acl.manage ONLY in org B sending __all__ resolves to org B and cannot grant org A
    const orgBOnlyHarness = createHarness({
      actorRoleIds: [ROLE_ORG_B_ADMIN_ID],
      roleAcls: [
        {
          id: 'acl-org-b',
          role: { id: ROLE_ORG_B_ADMIN_ID },
          tenantId: TENANT_ID,
          isSuperAdmin: false,
          featuresJson: ['auth.acl.manage', 'catalog.products.view'],
          organizationsJson: [ORG_B_ID],
        },
      ],
    })
    mockCreateRequestContainer.mockResolvedValue(orgBOnlyHarness.container)

    const orgBAllDeniedRes = await PUT(requestWithSelectedOrg('http://localhost/api/auth/roles/acl', {
      method: 'PUT',
      selectedOrgId: '__all__',
      body: {
        roleId: ROLE_TARGET_ID,
        features: ['catalog.products.view'],
        organizations: [ORG_A_ID],
      },
    }))
    expect(orgBAllDeniedRes.status).toBe(403)
    expect(orgBOnlyHarness.commandBus.execute).not.toHaveBeenCalled()
  })

  it('blocks non-superadmin in authorized org B from reading or modifying a superadmin role target', async () => {
    const harness = createHarness({
      actorRoleIds: [ROLE_ORG_B_ADMIN_ID],
      roleAcls: [
        {
          id: 'acl-org-b',
          role: { id: ROLE_ORG_B_ADMIN_ID },
          tenantId: TENANT_ID,
          isSuperAdmin: false,
          featuresJson: ['auth.acl.manage', 'catalog.products.view'],
          organizationsJson: [ORG_B_ID],
        },
        {
          id: 'acl-super-target',
          role: { id: ROLE_TARGET_ID },
          tenantId: TENANT_ID,
          isSuperAdmin: true,
          featuresJson: ['*'],
          organizationsJson: null,
        },
      ],
    })
    const auth: AuthContext = {
      sub: ACTOR_USER_ID,
      tenantId: TENANT_ID,
      orgId: ORG_A_ID,
      isSuperAdmin: false,
    } as AuthContext
    mockGetAuthFromRequest.mockResolvedValue(auth)
    mockCreateRequestContainer.mockResolvedValue(harness.container)

    const getRes = await GET(requestWithSelectedOrg(`http://localhost/api/auth/roles/acl?roleId=${ROLE_TARGET_ID}`, {
      method: 'GET',
      selectedOrgId: ORG_B_ID,
    }))
    expect(getRes.status).toBe(403)

    const putRes = await PUT(requestWithSelectedOrg('http://localhost/api/auth/roles/acl', {
      method: 'PUT',
      selectedOrgId: ORG_B_ID,
      body: {
        roleId: ROLE_TARGET_ID,
        features: ['catalog.products.view'],
        organizations: [ORG_B_ID],
      },
    }))
    expect(putRes.status).toBe(403)
    expect(harness.commandBus.execute).not.toHaveBeenCalled()
  })

  it('strips stale applySuperAdminScope tenant/org overrides when live RBAC is non-superadmin, blocking cross-tenant reads/writes and preserving org-scoped transactional ceiling', async () => {
    const harness = createHarness({
      executeRealCommand: true,
      actorRoleIds: [ROLE_HOME_ID, ROLE_ORG_B_ADMIN_ID],
      roleAcls: [
        {
          id: 'acl-home',
          role: { id: ROLE_HOME_ID },
          tenantId: TENANT_ID,
          isSuperAdmin: false,
          featuresJson: ['sales.orders.view'],
          organizationsJson: [ORG_A_ID],
        },
        {
          id: 'acl-org-b',
          role: { id: ROLE_ORG_B_ADMIN_ID },
          tenantId: TENANT_ID,
          isSuperAdmin: false,
          featuresJson: ['auth.acl.manage', 'catalog.products.view'],
          organizationsJson: [ORG_B_ID],
        },
        {
          id: 'acl-org-a-target',
          role: { id: ROLE_ORG_A_TARGET_ID },
          tenantId: TENANT_ID,
          isSuperAdmin: false,
          featuresJson: ['sales.orders.view'],
          organizationsJson: [ORG_A_ID],
        },
        {
          id: 'acl-foreign',
          role: { id: ROLE_FOREIGN_ID },
          tenantId: FOREIGN_TENANT_ID,
          isSuperAdmin: false,
          featuresJson: ['catalog.products.view'],
          organizationsJson: [ORG_FOREIGN_ID],
        },
      ],
    })
    // Simulates a cached API key whose superadmin grant was revoked after applySuperAdminScope
    // processed om_selected_tenant=FOREIGN_TENANT_ID and om_selected_org=ORG_B_ID.
    const staleSwitchedTenantAuth: AuthContext = {
      sub: ACTOR_USER_ID,
      tenantId: FOREIGN_TENANT_ID,
      actorTenantId: TENANT_ID,
      orgId: ORG_B_ID,
      actorOrgId: ORG_A_ID,
      isSuperAdmin: true,
    } as AuthContext
    mockGetAuthFromRequest.mockResolvedValue(staleSwitchedTenantAuth)
    mockCreateRequestContainer.mockResolvedValue(harness.container)

    // Foreign-tenant role GET must fail closed as 404 (not read foreign tenant RoleAcl)
    const foreignGetRes = await GET(requestWithSelectedOrg(
      `http://localhost/api/auth/roles/acl?roleId=${ROLE_FOREIGN_ID}`,
      { method: 'GET', selectedOrgId: ORG_B_ID },
    ))
    expect(foreignGetRes.status).toBe(404)
    expect(mockLogCrudAccess).not.toHaveBeenCalled()

    // Foreign-tenant role PUT with empty features/orgs must fail closed as 404 (not mutate foreign tenant)
    const foreignPutRes = await PUT(requestWithSelectedOrg('http://localhost/api/auth/roles/acl', {
      method: 'PUT',
      selectedOrgId: ORG_B_ID,
      body: {
        roleId: ROLE_FOREIGN_ID,
        features: [],
        organizations: [],
      },
    }))
    expect(foreignPutRes.status).toBe(404)
    expect(harness.commandBus.execute).not.toHaveBeenCalled()

    // Same-tenant PUT overwriting ROLE_ORG_A_TARGET_ID must still enforce the transactional
    // existing-ACL ceiling in ORG_B_ID (not fall back to organizationId: null because of stale tenantId: FOREIGN_TENANT_ID)
    await expect(PUT(requestWithSelectedOrg('http://localhost/api/auth/roles/acl', {
      method: 'PUT',
      selectedOrgId: ORG_B_ID,
      body: {
        roleId: ROLE_ORG_A_TARGET_ID,
        features: ['catalog.products.view'],
        organizations: [ORG_B_ID],
      },
    }))).rejects.toMatchObject({
      status: 403,
      body: { error: expect.stringContaining('Cannot grant feature sales.orders.view') },
    })

    // Legitimate same-tenant PUT in ORG_B_ID stamps normalized TENANT_ID and ORG_B_ID on commandCtx
    const allowedPutRes = await PUT(requestWithSelectedOrg('http://localhost/api/auth/roles/acl', {
      method: 'PUT',
      selectedOrgId: ORG_B_ID,
      body: {
        roleId: ROLE_TARGET_ID,
        features: ['catalog.products.view'],
        organizations: [ORG_B_ID],
      },
    }))
    expect(allowedPutRes.status).toBe(200)
    const lastCall = harness.commandBus.execute.mock.calls[harness.commandBus.execute.mock.calls.length - 1]
    const ctx = lastCall[1].ctx as CommandRuntimeContext
    expect(ctx.auth?.tenantId).toBe(TENANT_ID)
    expect(ctx.auth?.orgId).toBe(ORG_B_ID)
    expect(ctx.selectedOrganizationId).toBe(ORG_B_ID)
  })

  it('validates concrete om_selected_org cookies for live superadmins against target tenant, rejecting foreign, deleted, and malformed orgs with 422', async () => {
    const harness = createHarness({
      userId: SUPERADMIN_USER_ID,
      userTenantId: TENANT_ID,
      actorRoleIds: [ROLE_TENANT_WIDE_ID],
      roleAcls: [
        {
          id: 'acl-sa',
          role: { id: ROLE_TENANT_WIDE_ID },
          tenantId: TENANT_ID,
          isSuperAdmin: true,
          featuresJson: ['*'],
          organizationsJson: null,
        },
      ],
    })
    mockCreateRequestContainer.mockResolvedValue(harness.container)

    // 1. Superadmin switched to FOREIGN_TENANT_ID with stale home-tenant org cookie ORG_A_ID -> 422
    const staleForeignOrgAuth: AuthContext = {
      sub: SUPERADMIN_USER_ID,
      tenantId: FOREIGN_TENANT_ID,
      actorTenantId: TENANT_ID,
      orgId: ORG_A_ID,
      actorOrgId: ORG_A_ID,
      isSuperAdmin: true,
    } as AuthContext
    mockGetAuthFromRequest.mockResolvedValue(staleForeignOrgAuth)

    const staleOrgGet = await GET(requestWithSelectedOrg(
      `http://localhost/api/auth/roles/acl?roleId=${ROLE_FOREIGN_ID}`,
      { method: 'GET', selectedOrgId: ORG_A_ID },
    ))
    expect(staleOrgGet.status).toBe(422)
    expect(await staleOrgGet.json()).toMatchObject({ code: 'organization_selection_invalid' })
    expect(staleOrgGet.headers.get('set-cookie')).toContain('om_selected_org=;')

    const staleOrgPut = await PUT(requestWithSelectedOrg('http://localhost/api/auth/roles/acl', {
      method: 'PUT',
      selectedOrgId: ORG_A_ID,
      body: {
        roleId: ROLE_FOREIGN_ID,
        features: ['catalog.products.view'],
        organizations: null,
      },
    }))
    expect(staleOrgPut.status).toBe(422)
    expect(staleOrgPut.headers.get('set-cookie')).toBeNull()
    expect(harness.commandBus.execute).not.toHaveBeenCalled()

    // 2. Superadmin with malformed om_selected_org=not-a-uuid -> 422 (no committed-but-unaudited 500)
    const malformedOrgAuth: AuthContext = {
      sub: SUPERADMIN_USER_ID,
      tenantId: TENANT_ID,
      orgId: 'not-a-uuid',
      actorOrgId: ORG_A_ID,
      isSuperAdmin: true,
    } as AuthContext
    mockGetAuthFromRequest.mockResolvedValue(malformedOrgAuth)

    const malformedPut = await PUT(requestWithSelectedOrg('http://localhost/api/auth/roles/acl', {
      method: 'PUT',
      selectedOrgId: 'not-a-uuid',
      body: {
        roleId: ROLE_TARGET_ID,
        features: ['catalog.products.view'],
        organizations: null,
      },
    }))
    expect(malformedPut.status).toBe(422)
    expect(await malformedPut.json()).toMatchObject({ code: 'organization_selection_invalid' })
    expect(harness.commandBus.execute).not.toHaveBeenCalled()

    // 3. Superadmin with deleted/unknown org UUID -> 422
    const deletedOrgAuth: AuthContext = {
      sub: SUPERADMIN_USER_ID,
      tenantId: TENANT_ID,
      orgId: ORG_DELETED_ID,
      actorOrgId: ORG_A_ID,
      isSuperAdmin: true,
    } as AuthContext
    mockGetAuthFromRequest.mockResolvedValue(deletedOrgAuth)

    const deletedPut = await PUT(requestWithSelectedOrg('http://localhost/api/auth/roles/acl', {
      method: 'PUT',
      selectedOrgId: ORG_DELETED_ID,
      body: {
        roleId: ROLE_TARGET_ID,
        features: ['catalog.products.view'],
        organizations: null,
      },
    }))
    expect(deletedPut.status).toBe(422)
    expect(harness.commandBus.execute).not.toHaveBeenCalled()

    // 4. Superadmin switched to FOREIGN_TENANT_ID with valid ORG_FOREIGN_ID -> 200 stamped with ORG_FOREIGN_ID
    const validForeignOrgAuth: AuthContext = {
      sub: SUPERADMIN_USER_ID,
      tenantId: FOREIGN_TENANT_ID,
      actorTenantId: TENANT_ID,
      orgId: ORG_FOREIGN_ID,
      actorOrgId: ORG_A_ID,
      isSuperAdmin: true,
    } as AuthContext
    mockGetAuthFromRequest.mockResolvedValue(validForeignOrgAuth)

    const validForeignPut = await PUT(requestWithSelectedOrg('http://localhost/api/auth/roles/acl', {
      method: 'PUT',
      selectedOrgId: ORG_FOREIGN_ID,
      body: {
        roleId: ROLE_FOREIGN_ID,
        features: ['catalog.products.view'],
        organizations: null,
      },
    }))
    expect(validForeignPut.status).toBe(200)
    const validForeignCtx = harness.commandBus.execute.mock.calls[0][1].ctx as CommandRuntimeContext
    expect(validForeignCtx.selectedOrganizationId).toBe(ORG_FOREIGN_ID)
    expect(validForeignCtx.auth?.orgId).toBe(ORG_FOREIGN_ID)

    // 5. Same auth targeting THIRD_TENANT_ID explicitly -> 200 stamped with null
    const thirdTenantPut = await PUT(requestWithSelectedOrg('http://localhost/api/auth/roles/acl', {
      method: 'PUT',
      selectedOrgId: ORG_FOREIGN_ID,
      body: {
        roleId: ROLE_THIRD_ID,
        tenantId: THIRD_TENANT_ID,
        features: ['catalog.products.view'],
        organizations: null,
      },
    }))
    expect(thirdTenantPut.status).toBe(200)
    const thirdTenantCtx = harness.commandBus.execute.mock.calls[1][1].ctx as CommandRuntimeContext
    expect(thirdTenantCtx.selectedOrganizationId).toBeNull()
    expect(thirdTenantCtx.organizationIds).toBeNull()
    expect(thirdTenantCtx.auth?.orgId).toBeNull()
  })
})
