/** @jest-environment node */
import { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { User, UserRole, RoleAcl, UserAcl } from '@open-mercato/core/modules/auth/data/entities'
import { ApiKey } from '@open-mercato/core/modules/api_keys/data/entities'
import { Organization } from '@open-mercato/core/modules/directory/data/entities'
import {
  loadUserDisplayNames,
  resolveUserDisplayNameAccess,
} from '../lib/identity/userDisplayNames'

jest.mock('@open-mercato/shared/lib/encryption/entityIds', () => ({
  getEntityIds: () => ({ api_keys: { api_key: 'api_keys:api_key' } }),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (_key: string, fallback?: string, params?: Record<string, string>) =>
      (fallback ?? _key).replace('{name}', params?.name ?? ''),
  }),
}))

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const ORG_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const ORG_C = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const CALLER_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const USER_ORG_A = '11111111-2222-4333-8444-aaaaaaaaaaa1'
const USER_ORG_B = '11111111-2222-4333-8444-bbbbbbbbbbb1'
const USER_ORG_C = '11111111-2222-4333-8444-ccccccccccc1'
const KEY_ORG_A = '22222222-2222-4333-8444-aaaaaaaaaaa2'
const KEY_ORG_B = '22222222-2222-4333-8444-bbbbbbbbbbb2'
const ROLE_USERS_A = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1'
const ROLE_KEYS_B = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee2'
const ROLE_UNRESTRICTED = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee3'

const organizations = [
  { id: ORG_A, tenant: TENANT, ancestorIds: [], descendantIds: [] },
  { id: ORG_B, tenant: TENANT, ancestorIds: [], descendantIds: [] },
  { id: ORG_C, tenant: TENANT, ancestorIds: [], descendantIds: [] },
]

const directoryUsers = [
  { id: USER_ORG_A, tenantId: TENANT, organizationId: ORG_A, name: null, email: 'alice@org-a.test', deletedAt: null },
  { id: USER_ORG_B, tenantId: TENANT, organizationId: ORG_B, name: null, email: 'bob@org-b.test', deletedAt: null },
  { id: USER_ORG_C, tenantId: TENANT, organizationId: ORG_C, name: null, email: 'carol@org-c.test', deletedAt: null },
]

const directoryApiKeys = [
  { id: KEY_ORG_A, tenantId: TENANT, organizationId: ORG_A, name: 'Org A Runner', deletedAt: null },
  { id: KEY_ORG_B, tenantId: TENANT, organizationId: ORG_B, name: 'Org B Runner', deletedAt: null },
]

function matchesOrgFilter(rowOrgId: string | null, filter: unknown): boolean {
  if (filter === undefined) return true
  if (typeof filter === 'string') return rowOrgId === filter
  if (filter && typeof filter === 'object' && '$in' in (filter as Record<string, unknown>)) {
    const allowed = (filter as { $in: string[] }).$in
    return rowOrgId !== null && allowed.includes(rowOrgId)
  }
  return false
}

function createRealRbacHarness(roleAcls: Array<{ roleId: string; features: string[]; organizations: string[] | null; isSuperAdmin?: boolean }>) {
  const userQueries: Array<Record<string, unknown>> = []
  const apiKeyQueries: Array<Record<string, unknown>> = []

  const em = {
    fork: jest.fn(),
    findOne: jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
      if (entity === User && where?.id === CALLER_ID) {
        return { id: CALLER_ID, tenantId: TENANT, organizationId: ORG_A, deletedAt: null }
      }
      if (entity === UserAcl) return null
      return null
    }),
    find: jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
      if (entity === UserRole) {
        return roleAcls.map((entry) => ({ role: { id: entry.roleId }, user: { id: CALLER_ID } }))
      }
      if (entity === RoleAcl) {
        if (where.isSuperAdmin === true) return []
        return roleAcls.map((entry) => ({
          role: { id: entry.roleId },
          tenantId: TENANT,
          isSuperAdmin: entry.isSuperAdmin ?? false,
          featuresJson: entry.features,
          organizationsJson: entry.organizations,
        }))
      }
      if (entity === Organization) {
        const idFilter = (where.id as { $in?: string[] } | undefined)?.$in
        return organizations.filter((org) => !idFilter || idFilter.includes(org.id))
      }
      if (entity === User) {
        userQueries.push(where)
        const idFilter = (where.id as { $in?: string[] } | undefined)?.$in ?? []
        return directoryUsers.filter(
          (row) =>
            row.tenantId === where.tenantId &&
            idFilter.includes(row.id) &&
            matchesOrgFilter(row.organizationId, where.organizationId),
        )
      }
      if (entity === ApiKey) {
        apiKeyQueries.push(where)
        const idFilter = (where.id as { $in?: string[] } | undefined)?.$in ?? []
        return directoryApiKeys.filter(
          (row) =>
            row.tenantId === where.tenantId &&
            idFilter.includes(row.id) &&
            matchesOrgFilter(row.organizationId, where.organizationId),
        )
      }
      return []
    }),
  }
  em.fork.mockReturnValue(em)

  const hierarchy = {
    resolveAncestorIds: jest.fn(async ({ organizationId }: { organizationId: string }) =>
      organizations.some((org) => org.id === organizationId) ? [] : null,
    ),
  }
  const rbac = new RbacService(em as never, undefined, hierarchy as never)
  const container = {
    resolve: (token: string) => {
      if (token === 'em') return em
      if (token === 'rbacService') return rbac
      throw new Error(`Unexpected token: ${token}`)
    },
  }
  return { em, rbac, container, userQueries, apiKeyQueries }
}

describe('agent_orchestrator user display name RBAC boundary (real RbacService)', () => {
  const callerAuth = { sub: CALLER_ID, tenantId: TENANT, orgId: null, roles: [], isApiKey: false, isSuperAdmin: false }

  it('scopes multi-org directory lookups independently per feature and never queries unauthorized orgs', async () => {
    const { em, container, userQueries, apiKeyQueries } = createRealRbacHarness([
      { roleId: ROLE_USERS_A, features: ['auth.users.list'], organizations: [ORG_A] },
      { roleId: ROLE_KEYS_B, features: ['api_keys.view'], organizations: [ORG_B] },
    ])

    const access = await resolveUserDisplayNameAccess(container as never, callerAuth as never, {
      tenantId: TENANT,
      organizationId: null,
      organizationIds: [ORG_A, ORG_B],
    })
    expect(access).toEqual({
      includeUsers: true,
      includeApiKeys: true,
      userOrganizationIds: [ORG_A],
      apiKeyOrganizationIds: [ORG_B],
    })

    const names = await loadUserDisplayNames(
      em as never,
      { tenantId: TENANT, organizationId: null, organizationIds: [ORG_A, ORG_B] },
      [USER_ORG_A, USER_ORG_B, USER_ORG_C, KEY_ORG_A, KEY_ORG_B],
      access,
    )

    expect(names).toEqual({
      [USER_ORG_A]: 'alice@org-a.test',
      [KEY_ORG_B]: 'API key: Org B Runner',
    })
    expect(userQueries[0].organizationId).toBe(ORG_A)
    expect(apiKeyQueries[0].organizationId).toBe(ORG_B)
  })

  it('narrows tenant-wide reads to authorized organizations when grant is org-restricted, and allows tenant-wide only when unrestricted', async () => {
    const restricted = createRealRbacHarness([
      { roleId: ROLE_USERS_A, features: ['auth.users.list'], organizations: [ORG_A] },
    ])
    const restrictedAccess = await resolveUserDisplayNameAccess(restricted.container as never, callerAuth as never, {
      tenantId: TENANT,
      organizationId: null,
      organizationIds: null,
    })
    expect(restrictedAccess).toEqual({
      includeUsers: true,
      includeApiKeys: false,
      userOrganizationIds: [ORG_A],
      apiKeyOrganizationIds: [],
    })
    const restrictedNames = await loadUserDisplayNames(
      restricted.em as never,
      { tenantId: TENANT, organizationId: null },
      [USER_ORG_A, USER_ORG_B, USER_ORG_C],
      restrictedAccess,
    )
    expect(restrictedNames).toEqual({ [USER_ORG_A]: 'alice@org-a.test' })
    expect(restricted.userQueries[0].organizationId).toBe(ORG_A)

    const unrestricted = createRealRbacHarness([
      { roleId: ROLE_UNRESTRICTED, features: ['auth.users.list', 'api_keys.view'], organizations: null },
    ])
    const unrestrictedAccess = await resolveUserDisplayNameAccess(unrestricted.container as never, callerAuth as never, {
      tenantId: TENANT,
      organizationId: null,
      organizationIds: null,
    })
    expect(unrestrictedAccess).toEqual({
      includeUsers: true,
      includeApiKeys: true,
      userOrganizationIds: null,
      apiKeyOrganizationIds: null,
    })
    const unrestrictedNames = await loadUserDisplayNames(
      unrestricted.em as never,
      { tenantId: TENANT, organizationId: null },
      [USER_ORG_A, USER_ORG_B, USER_ORG_C, KEY_ORG_A, KEY_ORG_B],
      unrestrictedAccess,
    )
    expect(unrestrictedNames).toEqual({
      [USER_ORG_A]: 'alice@org-a.test',
      [USER_ORG_B]: 'bob@org-b.test',
      [USER_ORG_C]: 'carol@org-c.test',
      [KEY_ORG_A]: 'API key: Org A Runner',
      [KEY_ORG_B]: 'API key: Org B Runner',
    })
  })
})
