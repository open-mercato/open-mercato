/** @jest-environment node */

import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { Role, RoleAcl, User, UserRole } from '@open-mercato/core/modules/auth/data/entities'
import { Organization } from '@open-mercato/core/modules/directory/data/entities'
import { resolveFeatureCheckContext } from '@open-mercato/core/modules/directory/utils/organizationScope'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_A_ID = '22222222-2222-4222-8222-2222222222a1'
const ORG_B_ID = '22222222-2222-4222-8222-2222222222b2'
const ORG_OUTSIDE_ID = '22222222-2222-4222-8222-2222222222c3'
const USER_ID = '33333333-3333-4333-8333-333333333333'
const PERSPECTIVE_ID = '44444444-4444-4444-8444-444444444444'
const TARGET_ROLE_ID = '55555555-5555-4555-8555-555555555555'
const USE_ROLE_ID = '55555555-5555-4555-8555-555555555501'
const ORG_B_DEFAULTS_ROLE_ID = '55555555-5555-4555-8555-555555555502'
const TABLE_ID = 'customers.deals'

const ORGANIZATIONS = [
  { id: ORG_A_ID, descendantIds: [] as string[], ancestorIds: [] as string[] },
  { id: ORG_B_ID, descendantIds: [] as string[], ancestorIds: [] as string[] },
  { id: ORG_OUTSIDE_ID, descendantIds: [] as string[], ancestorIds: [] as string[] },
]

let currentAuth: AuthContext = null
let currentContainer: AwilixContainer

const mutationGuard = {
  validateMutation: jest.fn(),
  afterMutationSuccess: jest.fn(),
}

const loadPerspectivesStateMock = jest.fn()
const saveUserPerspectiveMock = jest.fn()
const saveRolePerspectivesMock = jest.fn()
const clearRolePerspectivesMock = jest.fn()
const deleteUserPerspectiveMock = jest.fn()

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(async () => currentAuth),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => currentContainer),
}))

jest.mock('@open-mercato/shared/lib/commands/flush', () => ({
  withAtomicFlush: jest.fn(async (_em: unknown, phases: Array<() => unknown>) => {
    for (const phase of phases) await phase()
  }),
}))

const translateMock = jest.fn((key: string, fallback?: string) => fallback ?? key)

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (key: string, fallback?: string) => translateMock(key, fallback),
  })),
}))

jest.mock('@open-mercato/core/modules/perspectives/services/perspectiveService', () => ({
  loadPerspectivesState: (...args: unknown[]) => loadPerspectivesStateMock(...args),
  saveUserPerspective: (...args: unknown[]) => saveUserPerspectiveMock(...args),
  saveRolePerspectives: (...args: unknown[]) => saveRolePerspectivesMock(...args),
  clearRolePerspectives: (...args: unknown[]) => clearRolePerspectivesMock(...args),
  deleteUserPerspective: (...args: unknown[]) => deleteUserPerspectiveMock(...args),
}))

import { GET, POST } from '../[tableId]/route'
import { DELETE as DELETE_PERSONAL } from '../[tableId]/[perspectiveId]/route'
import { DELETE as DELETE_ROLE } from '../[tableId]/roles/[roleId]/route'
import { resolveAuthorizedPerspectiveOrganizationId } from '../../lib/authorizedScope'

type RoleGrant = {
  role: { id: string; name: string; tenantId: string; deletedAt: null }
  features: string[]
  organizations: string[] | null
  isSuperAdmin?: boolean
}

function createRbacContainer(grants: RoleGrant[], options?: { userOrganizationId?: string | null }) {
  const user = {
    id: USER_ID,
    tenantId: TENANT_ID,
    organizationId: options && 'userOrganizationId' in options ? options.userOrganizationId : ORG_A_ID,
  }
  const targetRole = { id: TARGET_ROLE_ID, name: 'Sales', tenantId: TENANT_ID, deletedAt: null }
  const allRoles = [targetRole, ...grants.map((grant) => grant.role)]
  const roleAcls = grants.map((grant) => ({
    role: grant.role,
    isSuperAdmin: grant.isSuperAdmin === true,
    featuresJson: grant.features,
    organizationsJson: grant.organizations,
  }))

  const em = {
    fork() {
      return em
    },
    findOne: jest.fn(async (entity: unknown, where?: Record<string, unknown>) => {
      if (entity === User) return user
      if (entity === Role) {
        const id = where?.id
        return allRoles.find((role) => role.id === id) ?? null
      }
      return null
    }),
    find: jest.fn(async (entity: unknown, where?: Record<string, unknown>) => {
      if (entity === UserRole) return grants.map((grant) => ({ role: grant.role }))
      if (entity === RoleAcl) return roleAcls
      if (entity === Organization) {
        const requestedIds = (where?.id as { $in?: string[] } | undefined)?.$in
        return requestedIds
          ? ORGANIZATIONS.filter((org) => requestedIds.includes(org.id))
          : ORGANIZATIONS
      }
      if (entity === Role) {
        const requestedIds = (where?.id as { $in?: string[] } | undefined)?.$in
        const requestedNames = (where?.name as { $in?: string[] } | undefined)?.$in
        return allRoles.filter((role) => {
          if (requestedIds && !requestedIds.includes(role.id)) return false
          if (requestedNames && !requestedNames.includes(role.name)) return false
          return true
        })
      }
      return []
    }),
  }

  const rbac = new RbacService(em as unknown as EntityManager)
  const container = {
    resolve: jest.fn((token: string) => {
      if (token === 'em') return em
      if (token === 'rbacService') return rbac
      if (token === 'crudMutationGuardService') return mutationGuard
      if (token === 'cache') return null
      throw new Error(`Unexpected container token: ${token}`)
    }),
  } as unknown as AwilixContainer

  return { container, em, rbac }
}

function makeRequest(
  path: string,
  options: { method?: string; selectedOrgId?: string | null; body?: unknown } = {},
) {
  const headers: Record<string, string> = {}
  if (options.selectedOrgId) {
    headers.cookie = `om_selected_org=${options.selectedOrgId}`
  }
  if (options.body !== undefined) {
    headers['content-type'] = 'application/json'
  }
  return new Request(`http://localhost${path}`, {
    method: options.method ?? 'GET',
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  })
}

const SPLIT_GRANTS: RoleGrant[] = [
  {
    role: { id: USE_ROLE_ID, name: 'UseBoth', tenantId: TENANT_ID, deletedAt: null },
    features: ['perspectives.use'],
    organizations: [ORG_A_ID, ORG_B_ID],
  },
  {
    role: { id: ORG_B_DEFAULTS_ROLE_ID, name: 'DefaultsOrgB', tenantId: TENANT_ID, deletedAt: null },
    features: ['perspectives.role_defaults', 'auth.roles.list'],
    organizations: [ORG_B_ID],
  },
]

describe('perspectives API routes authorized organization scoping', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mutationGuard.validateMutation.mockResolvedValue({
      ok: true,
      shouldRunAfterSuccess: true,
      metadata: { token: 'guard' },
    })
    mutationGuard.afterMutationSuccess.mockResolvedValue(undefined)
    loadPerspectivesStateMock.mockResolvedValue({
      tableId: TABLE_ID,
      personal: [],
      personalDefaultId: null,
      rolePerspectives: [],
    })
    saveUserPerspectiveMock.mockResolvedValue({
      id: PERSPECTIVE_ID,
      tableId: TABLE_ID,
      name: 'Pipeline',
      settings: {},
      isDefault: false,
      createdAt: '2026-12-28T00:00:00.000Z',
      updatedAt: '2026-12-28T00:00:00.000Z',
    })
    saveRolePerspectivesMock.mockResolvedValue([])
    clearRolePerspectivesMock.mockResolvedValue(1)
    deleteUserPerspectiveMock.mockResolvedValue(true)

    currentAuth = {
      sub: USER_ID,
      tenantId: TENANT_ID,
      orgId: ORG_A_ID,
      roles: ['UseBoth', 'DefaultsOrgB'],
      isSuperAdmin: false,
    }
    currentContainer = createRbacContainer(SPLIT_GRANTS).container
  })

  it('scopes DELETE /api/perspectives/[tableId]/roles/[roleId] to selected org B instead of home org A', async () => {
    const { container, rbac } = createRbacContainer(SPLIT_GRANTS)
    currentContainer = container
    const req = makeRequest(`/api/perspectives/${encodeURIComponent(TABLE_ID)}/roles/${TARGET_ROLE_ID}`, {
      method: 'DELETE',
      selectedOrgId: ORG_B_ID,
    })

    // Simulate central API dispatcher authorizing perspectives.role_defaults against org B.
    const dispatcherCtx = await resolveFeatureCheckContext({
      container,
      auth: currentAuth,
      request: req,
      requiredFeatures: ['perspectives.role_defaults'],
    })
    expect(dispatcherCtx.organizationId).toBe(ORG_B_ID)
    await expect(
      rbac.userHasAllFeatures(USER_ID, ['perspectives.role_defaults'], {
        tenantId: TENANT_ID,
        organizationId: ORG_B_ID,
      }),
    ).resolves.toBe(true)
    await expect(
      rbac.userHasAllFeatures(USER_ID, ['perspectives.role_defaults'], {
        tenantId: TENANT_ID,
        organizationId: ORG_A_ID,
      }),
    ).resolves.toBe(false)

    const response = await DELETE_ROLE(req, { params: { tableId: TABLE_ID, roleId: TARGET_ROLE_ID } })
    expect(response.status).toBe(200)
    expect(mutationGuard.validateMutation).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: TENANT_ID,
        organizationId: ORG_B_ID,
        resourceKind: 'perspectives.role_perspective',
        resourceId: TARGET_ROLE_ID,
      }),
    )
    expect(clearRolePerspectivesMock).toHaveBeenCalledWith(
      expect.anything(),
      null,
      expect.objectContaining({
        tableId: TABLE_ID,
        tenantId: TENANT_ID,
        organizationId: ORG_B_ID,
        roleIds: [TARGET_ROLE_ID],
      }),
    )
    expect(clearRolePerspectivesMock.mock.calls[0][2].organizationId).not.toBe(ORG_A_ID)
  })

  it('scopes POST role operations and personal saves to selected org B and blocks role ops in home org A', async () => {
    const reqOrgB = makeRequest(`/api/perspectives/${encodeURIComponent(TABLE_ID)}`, {
      method: 'POST',
      selectedOrgId: ORG_B_ID,
      body: {
        name: 'Org B View',
        settings: {},
        applyToRoles: [TARGET_ROLE_ID],
        clearRoleIds: [TARGET_ROLE_ID],
        setRoleDefault: true,
      },
    })

    const resOrgB = await POST(reqOrgB, { params: { tableId: TABLE_ID } })
    expect(resOrgB.status).toBe(200)
    expect(saveUserPerspectiveMock).toHaveBeenCalledWith(
      expect.anything(),
      null,
      expect.objectContaining({
        scope: expect.objectContaining({ userId: USER_ID, tenantId: TENANT_ID, organizationId: ORG_B_ID }),
      }),
    )
    expect(saveRolePerspectivesMock).toHaveBeenCalledWith(
      expect.anything(),
      null,
      expect.objectContaining({ tenantId: TENANT_ID, organizationId: ORG_B_ID }),
    )
    expect(clearRolePerspectivesMock).toHaveBeenCalledWith(
      expect.anything(),
      null,
      expect.objectContaining({ tenantId: TENANT_ID, organizationId: ORG_B_ID }),
    )
    expect(mutationGuard.validateMutation).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ organizationId: ORG_B_ID, resourceKind: 'perspectives.perspective' }),
    )
    expect(mutationGuard.validateMutation).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ organizationId: ORG_B_ID, resourceKind: 'perspectives.role_perspective' }),
    )

    jest.clearAllMocks()

    const reqOrgA = makeRequest(`/api/perspectives/${encodeURIComponent(TABLE_ID)}`, {
      method: 'POST',
      selectedOrgId: ORG_A_ID,
      body: {
        name: 'Org A Attempt',
        settings: {},
        applyToRoles: [TARGET_ROLE_ID],
      },
    })
    const resOrgA = await POST(reqOrgA, { params: { tableId: TABLE_ID } })
    expect(resOrgA.status).toBe(403)
    await expect(resOrgA.json()).resolves.toEqual({
      error: 'Forbidden',
      requiredFeatures: ['perspectives.role_defaults'],
    })
    expect(translateMock).toHaveBeenCalledWith('api.errors.forbidden', 'Forbidden')
    expect(saveUserPerspectiveMock).not.toHaveBeenCalled()
    expect(saveRolePerspectivesMock).not.toHaveBeenCalled()
    expect(clearRolePerspectivesMock).not.toHaveBeenCalled()

    const reqClearOrgA = makeRequest(`/api/perspectives/${encodeURIComponent(TABLE_ID)}`, {
      method: 'POST',
      selectedOrgId: ORG_A_ID,
      body: {
        name: 'Org A Clear Attempt',
        settings: {},
        clearRoleIds: [TARGET_ROLE_ID],
      },
    })
    const resClearOrgA = await POST(reqClearOrgA, { params: { tableId: TABLE_ID } })
    expect(resClearOrgA.status).toBe(403)
    expect(clearRolePerspectivesMock).not.toHaveBeenCalled()

    const reqPersonalOrgA = makeRequest(`/api/perspectives/${encodeURIComponent(TABLE_ID)}`, {
      method: 'POST',
      selectedOrgId: ORG_A_ID,
      body: {
        name: 'Org A Personal View',
        settings: {},
      },
    })
    const resPersonalOrgA = await POST(reqPersonalOrgA, { params: { tableId: TABLE_ID } })
    expect(resPersonalOrgA.status).toBe(200)
    expect(saveUserPerspectiveMock).toHaveBeenCalledWith(
      expect.anything(),
      null,
      expect.objectContaining({
        scope: expect.objectContaining({ userId: USER_ID, tenantId: TENANT_ID, organizationId: ORG_A_ID }),
      }),
    )
    expect(mutationGuard.validateMutation).toHaveBeenCalledWith(
      expect.objectContaining({ organizationId: ORG_A_ID, resourceKind: 'perspectives.perspective' }),
    )
  })

  it('scopes GET role_defaults capability and state loads to the selected organization', async () => {
    const resOrgB = await GET(
      makeRequest(`/api/perspectives/${encodeURIComponent(TABLE_ID)}`, { selectedOrgId: ORG_B_ID }),
      { params: { tableId: TABLE_ID } },
    )
    expect(resOrgB.status).toBe(200)
    await expect(resOrgB.json()).resolves.toMatchObject({ canApplyToRoles: true })
    expect(loadPerspectivesStateMock).toHaveBeenCalledWith(
      expect.anything(),
      null,
      expect.objectContaining({
        scope: expect.objectContaining({ userId: USER_ID, tenantId: TENANT_ID, organizationId: ORG_B_ID }),
      }),
    )

    loadPerspectivesStateMock.mockClear()

    const resOrgA = await GET(
      makeRequest(`/api/perspectives/${encodeURIComponent(TABLE_ID)}`, { selectedOrgId: ORG_A_ID }),
      { params: { tableId: TABLE_ID } },
    )
    expect(resOrgA.status).toBe(200)
    await expect(resOrgA.json()).resolves.toMatchObject({ canApplyToRoles: false })
    expect(loadPerspectivesStateMock).toHaveBeenCalledWith(
      expect.anything(),
      null,
      expect.objectContaining({
        scope: expect.objectContaining({ userId: USER_ID, tenantId: TENANT_ID, organizationId: ORG_A_ID }),
      }),
    )
  })

  it('scopes DELETE /api/perspectives/[tableId]/[perspectiveId] to the selected organization', async () => {
    const req = makeRequest(
      `/api/perspectives/${encodeURIComponent(TABLE_ID)}/${PERSPECTIVE_ID}`,
      { method: 'DELETE', selectedOrgId: ORG_B_ID },
    )
    const res = await DELETE_PERSONAL(req, { params: { tableId: TABLE_ID, perspectiveId: PERSPECTIVE_ID } })
    expect(res.status).toBe(200)
    expect(mutationGuard.validateMutation).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: TENANT_ID,
        organizationId: ORG_B_ID,
        resourceKind: 'perspectives.perspective',
        resourceId: PERSPECTIVE_ID,
      }),
    )
    expect(deleteUserPerspectiveMock).toHaveBeenCalledWith(
      expect.anything(),
      null,
      expect.objectContaining({
        scope: { userId: USER_ID, tenantId: TENANT_ID, organizationId: ORG_B_ID },
        tableId: TABLE_ID,
        perspectiveId: PERSPECTIVE_ID,
      }),
    )
  })

  it('uses the first allowed organization when home org A is outside the allowed set', async () => {
    const orgBOnlyGrants: RoleGrant[] = [
      {
        role: { id: ORG_B_DEFAULTS_ROLE_ID, name: 'OrgBOnly', tenantId: TENANT_ID, deletedAt: null },
        features: ['perspectives.use', 'perspectives.role_defaults'],
        organizations: [ORG_B_ID],
      },
    ]
    currentContainer = createRbacContainer(orgBOnlyGrants).container

    const getRes = await GET(makeRequest(`/api/perspectives/${encodeURIComponent(TABLE_ID)}`), {
      params: { tableId: TABLE_ID },
    })
    expect(getRes.status).toBe(200)
    expect(loadPerspectivesStateMock).toHaveBeenCalledWith(
      expect.anything(),
      null,
      expect.objectContaining({
        scope: expect.objectContaining({ organizationId: ORG_B_ID }),
      }),
    )

    const delRoleRes = await DELETE_ROLE(
      makeRequest(`/api/perspectives/${encodeURIComponent(TABLE_ID)}/roles/${TARGET_ROLE_ID}`, {
        method: 'DELETE',
      }),
      { params: { tableId: TABLE_ID, roleId: TARGET_ROLE_ID } },
    )
    expect(delRoleRes.status).toBe(200)
    expect(clearRolePerspectivesMock).toHaveBeenCalledWith(
      expect.anything(),
      null,
      expect.objectContaining({ organizationId: ORG_B_ID }),
    )
  })

  it('fails closed with 422 on outside-scope organization selection and clears the stale cookie only on GET', async () => {
    const getRes = await GET(
      makeRequest(`/api/perspectives/${encodeURIComponent(TABLE_ID)}`, { selectedOrgId: ORG_OUTSIDE_ID }),
      { params: { tableId: TABLE_ID } },
    )
    expect(getRes.status).toBe(422)
    await expect(getRes.json()).resolves.toMatchObject({ code: 'organization_selection_invalid' })
    expect(getRes.headers.get('set-cookie')).toBe('om_selected_org=; Path=/; Max-Age=0; SameSite=Lax')
    expect(loadPerspectivesStateMock).not.toHaveBeenCalled()

    const postRes = await POST(
      makeRequest(`/api/perspectives/${encodeURIComponent(TABLE_ID)}`, {
        method: 'POST',
        selectedOrgId: ORG_OUTSIDE_ID,
        body: { name: 'Blocked', settings: {} },
      }),
      { params: { tableId: TABLE_ID } },
    )
    expect(postRes.status).toBe(422)
    await expect(postRes.json()).resolves.toMatchObject({ code: 'organization_selection_invalid' })
    expect(postRes.headers.get('set-cookie')).toBeNull()
    expect(saveUserPerspectiveMock).not.toHaveBeenCalled()

    const delPersonalRes = await DELETE_PERSONAL(
      makeRequest(`/api/perspectives/${encodeURIComponent(TABLE_ID)}/${PERSPECTIVE_ID}`, {
        method: 'DELETE',
        selectedOrgId: ORG_OUTSIDE_ID,
      }),
      { params: { tableId: TABLE_ID, perspectiveId: PERSPECTIVE_ID } },
    )
    expect(delPersonalRes.status).toBe(422)
    expect(delPersonalRes.headers.get('set-cookie')).toBeNull()
    expect(deleteUserPerspectiveMock).not.toHaveBeenCalled()

    const delRoleRes = await DELETE_ROLE(
      makeRequest(`/api/perspectives/${encodeURIComponent(TABLE_ID)}/roles/${TARGET_ROLE_ID}`, {
        method: 'DELETE',
        selectedOrgId: ORG_OUTSIDE_ID,
      }),
      { params: { tableId: TABLE_ID, roleId: TARGET_ROLE_ID } },
    )
    expect(delRoleRes.status).toBe(422)
    expect(delRoleRes.headers.get('set-cookie')).toBeNull()
    expect(clearRolePerspectivesMock).not.toHaveBeenCalled()
    expect(mutationGuard.validateMutation).not.toHaveBeenCalled()

    const malformedRes = await DELETE_ROLE(
      makeRequest(`/api/perspectives/${encodeURIComponent(TABLE_ID)}/roles/${TARGET_ROLE_ID}`, {
        method: 'DELETE',
        selectedOrgId: 'not-a-uuid',
      }),
      { params: { tableId: TABLE_ID, roleId: TARGET_ROLE_ID } },
    )
    expect(malformedRes.status).toBe(422)
    expect(clearRolePerspectivesMock).not.toHaveBeenCalled()
  })

  it('fails closed with 403 across all handlers when the caller has an explicitly empty organization scope', async () => {
    const emptyOrgGrants: RoleGrant[] = [
      {
        role: { id: USE_ROLE_ID, name: 'EmptyOrg', tenantId: TENANT_ID, deletedAt: null },
        features: ['perspectives.use', 'perspectives.role_defaults'],
        organizations: [],
      },
    ]
    currentContainer = createRbacContainer(emptyOrgGrants).container

    const getRes = await GET(makeRequest(`/api/perspectives/${encodeURIComponent(TABLE_ID)}`), {
      params: { tableId: TABLE_ID },
    })
    expect(getRes.status).toBe(403)

    const postRes = await POST(
      makeRequest(`/api/perspectives/${encodeURIComponent(TABLE_ID)}`, {
        method: 'POST',
        body: { name: 'Blocked', settings: {} },
      }),
      { params: { tableId: TABLE_ID } },
    )
    expect(postRes.status).toBe(403)

    const delPersonalRes = await DELETE_PERSONAL(
      makeRequest(`/api/perspectives/${encodeURIComponent(TABLE_ID)}/${PERSPECTIVE_ID}`, { method: 'DELETE' }),
      { params: { tableId: TABLE_ID, perspectiveId: PERSPECTIVE_ID } },
    )
    expect(delPersonalRes.status).toBe(403)

    const delRoleRes = await DELETE_ROLE(
      makeRequest(`/api/perspectives/${encodeURIComponent(TABLE_ID)}/roles/${TARGET_ROLE_ID}`, { method: 'DELETE' }),
      { params: { tableId: TABLE_ID, roleId: TARGET_ROLE_ID } },
    )
    expect(delRoleRes.status).toBe(403)

    expect(loadPerspectivesStateMock).not.toHaveBeenCalled()
    expect(saveUserPerspectiveMock).not.toHaveBeenCalled()
    expect(deleteUserPerspectiveMock).not.toHaveBeenCalled()
    expect(clearRolePerspectivesMock).not.toHaveBeenCalled()
  })

  it('blocks tenant-wide (organizationId: null) role_defaults operations for non-superadmin with org-restricted role_defaults', async () => {
    const nullHomeOrgGrants: RoleGrant[] = [
      {
        role: { id: USE_ROLE_ID, name: 'TenantWideUse', tenantId: TENANT_ID, deletedAt: null },
        features: ['perspectives.use'],
        organizations: null,
      },
      {
        role: { id: ORG_B_DEFAULTS_ROLE_ID, name: 'OrgBDefaultsOnly', tenantId: TENANT_ID, deletedAt: null },
        features: ['perspectives.role_defaults', 'auth.roles.list'],
        organizations: [ORG_B_ID],
      },
    ]
    currentAuth = {
      sub: USER_ID,
      tenantId: TENANT_ID,
      orgId: null,
      roles: ['TenantWideUse', 'OrgBDefaultsOnly'],
      isSuperAdmin: false,
    }
    currentContainer = createRbacContainer(nullHomeOrgGrants, { userOrganizationId: null }).container

    for (const selectedOrgId of [null, '__all__']) {
      const getRes = await GET(
        makeRequest(`/api/perspectives/${encodeURIComponent(TABLE_ID)}`, { selectedOrgId }),
        { params: { tableId: TABLE_ID } },
      )
      expect(getRes.status).toBe(200)
      await expect(getRes.json()).resolves.toMatchObject({ canApplyToRoles: false })

      const postApplyRes = await POST(
        makeRequest(`/api/perspectives/${encodeURIComponent(TABLE_ID)}`, {
          method: 'POST',
          selectedOrgId,
          body: { name: 'Tenant Wide Escalation', settings: {}, applyToRoles: [TARGET_ROLE_ID] },
        }),
        { params: { tableId: TABLE_ID } },
      )
      expect(postApplyRes.status).toBe(403)
      await expect(postApplyRes.json()).resolves.toEqual({
        error: 'Forbidden',
        requiredFeatures: ['perspectives.role_defaults'],
      })

      const postClearRes = await POST(
        makeRequest(`/api/perspectives/${encodeURIComponent(TABLE_ID)}`, {
          method: 'POST',
          selectedOrgId,
          body: { name: 'Tenant Wide Clear Escalation', settings: {}, clearRoleIds: [TARGET_ROLE_ID] },
        }),
        { params: { tableId: TABLE_ID } },
      )
      expect(postClearRes.status).toBe(403)

      const delRoleRes = await DELETE_ROLE(
        makeRequest(`/api/perspectives/${encodeURIComponent(TABLE_ID)}/roles/${TARGET_ROLE_ID}`, {
          method: 'DELETE',
          selectedOrgId,
        }),
        { params: { tableId: TABLE_ID, roleId: TARGET_ROLE_ID } },
      )
      expect(delRoleRes.status).toBe(403)
      await expect(delRoleRes.json()).resolves.toEqual({
        error: 'Forbidden',
        requiredFeatures: ['perspectives.role_defaults'],
      })
      expect(translateMock).toHaveBeenCalledWith('api.errors.forbidden', 'Forbidden')
    }

    expect(saveUserPerspectiveMock).not.toHaveBeenCalled()
    expect(saveRolePerspectivesMock).not.toHaveBeenCalled()
    expect(clearRolePerspectivesMock).not.toHaveBeenCalled()

    // Selecting Org B explicitly is still authorized and strictly scoped to Org B.
    const postOrgBRes = await POST(
      makeRequest(`/api/perspectives/${encodeURIComponent(TABLE_ID)}`, {
        method: 'POST',
        selectedOrgId: ORG_B_ID,
        body: { name: 'Allowed Org B', settings: {}, applyToRoles: [TARGET_ROLE_ID] },
      }),
      { params: { tableId: TABLE_ID } },
    )
    expect(postOrgBRes.status).toBe(200)
    expect(saveRolePerspectivesMock).toHaveBeenCalledWith(
      expect.anything(),
      null,
      expect.objectContaining({ organizationId: ORG_B_ID }),
    )
  })

  it('allows tenant-wide (organizationId: null) role_defaults operations for non-superadmin with unrestricted role_defaults', async () => {
    const tenantWideGrants: RoleGrant[] = [
      {
        role: { id: USE_ROLE_ID, name: 'TenantAdmin', tenantId: TENANT_ID, deletedAt: null },
        features: ['perspectives.use', 'perspectives.role_defaults', 'auth.roles.list'],
        organizations: null,
      },
    ]
    currentAuth = {
      sub: USER_ID,
      tenantId: TENANT_ID,
      orgId: null,
      roles: ['TenantAdmin'],
      isSuperAdmin: false,
    }
    currentContainer = createRbacContainer(tenantWideGrants, { userOrganizationId: null }).container

    const getRes = await GET(makeRequest(`/api/perspectives/${encodeURIComponent(TABLE_ID)}`), {
      params: { tableId: TABLE_ID },
    })
    expect(getRes.status).toBe(200)
    await expect(getRes.json()).resolves.toMatchObject({ canApplyToRoles: true })

    const postRes = await POST(
      makeRequest(`/api/perspectives/${encodeURIComponent(TABLE_ID)}`, {
        method: 'POST',
        body: { name: 'Tenant Wide Default', settings: {}, applyToRoles: [TARGET_ROLE_ID] },
      }),
      { params: { tableId: TABLE_ID } },
    )
    expect(postRes.status).toBe(200)
    expect(saveRolePerspectivesMock).toHaveBeenCalledWith(
      expect.anything(),
      null,
      expect.objectContaining({ organizationId: null }),
    )
  })

  it('preserves superadmin all-organizations (null) and selected-organization behavior', async () => {
    const superadminGrants: RoleGrant[] = [
      {
        role: { id: USE_ROLE_ID, name: 'superadmin', tenantId: TENANT_ID, deletedAt: null },
        features: ['*'],
        organizations: null,
        isSuperAdmin: true,
      },
    ]
    currentContainer = createRbacContainer(superadminGrants).container
    currentAuth = {
      sub: USER_ID,
      tenantId: TENANT_ID,
      orgId: null,
      actorOrgId: ORG_A_ID,
      actorTenantId: TENANT_ID,
      roles: ['superadmin'],
      isSuperAdmin: true,
    }

    const getAllRes = await GET(makeRequest(`/api/perspectives/${encodeURIComponent(TABLE_ID)}`), {
      params: { tableId: TABLE_ID },
    })
    expect(getAllRes.status).toBe(200)
    expect(loadPerspectivesStateMock).toHaveBeenCalledWith(
      expect.anything(),
      null,
      expect.objectContaining({
        scope: expect.objectContaining({ organizationId: null }),
      }),
    )

    const delRoleAllRes = await DELETE_ROLE(
      makeRequest(`/api/perspectives/${encodeURIComponent(TABLE_ID)}/roles/${TARGET_ROLE_ID}`, { method: 'DELETE' }),
      { params: { tableId: TABLE_ID, roleId: TARGET_ROLE_ID } },
    )
    expect(delRoleAllRes.status).toBe(200)
    expect(clearRolePerspectivesMock).toHaveBeenCalledWith(
      expect.anything(),
      null,
      expect.objectContaining({ organizationId: null }),
    )

    clearRolePerspectivesMock.mockClear()
    currentAuth = {
      ...currentAuth,
      orgId: ORG_B_ID,
    }

    const delRoleSelectedRes = await DELETE_ROLE(
      makeRequest(`/api/perspectives/${encodeURIComponent(TABLE_ID)}/roles/${TARGET_ROLE_ID}`, {
        method: 'DELETE',
        selectedOrgId: ORG_B_ID,
      }),
      { params: { tableId: TABLE_ID, roleId: TARGET_ROLE_ID } },
    )
    expect(delRoleSelectedRes.status).toBe(200)
    expect(clearRolePerspectivesMock).toHaveBeenCalledWith(
      expect.anything(),
      null,
      expect.objectContaining({ organizationId: ORG_B_ID }),
    )
  })

  it('rethrows unexpected non-CrudHttpError failures from scope resolution', async () => {
    const failingContainer = {
      resolve: jest.fn((token: string) => {
        if (token === 'em') {
          return {
            find: jest.fn(async () => {
              throw new Error('db connection lost')
            }),
          }
        }
        if (token === 'rbacService') {
          return {
            loadAcl: jest.fn(async () => ({
              isSuperAdmin: false,
              features: ['perspectives.use'],
              organizations: [ORG_A_ID],
            })),
          }
        }
        return null
      }),
    } as unknown as AwilixContainer

    await expect(
      resolveAuthorizedPerspectiveOrganizationId({
        container: failingContainer,
        auth: currentAuth!,
        request: makeRequest(`/api/perspectives/${encodeURIComponent(TABLE_ID)}`),
      }),
    ).rejects.toThrow('db connection lost')
  })
})
