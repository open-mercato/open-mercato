import type { EntityManager } from '@mikro-orm/postgresql'
import { User, UserAcl, UserRole, RoleAcl } from '../../data/entities'
import { Organization } from '@open-mercato/core/modules/directory/data/entities'
import { RbacService } from '../rbacService'
import { applyAclFeatureOverrides, resetModuleContractOverridesForTests } from '@open-mercato/shared/modules/overrides'
import { authorizeFeatures } from '@open-mercato/shared/security/featurePolicy'

type Row = Record<string, unknown>

function matches(value: unknown, filter: unknown): boolean {
  if (filter === null || typeof filter !== 'object') {
    return (typeof value === 'object' && value !== null && typeof filter === 'string' ? (value as Row).id : value) === filter
  }
  const conditions = filter as Row
  if ('$in' in conditions && !(conditions.$in as unknown[]).includes(typeof value === 'object' && value !== null ? (value as Row).id : value)) return false
  return Object.entries(conditions).filter(([key]) => key !== '$in').every(([key, expected]) => (
    matches(typeof value === 'object' && value !== null ? (value as Row)[key] : undefined, expected)
  ))
}

function fixture(count = 8) {
  const tenantId = 'tenant-a'
  const organizationId = 'org-a'
  const users = Array.from({ length: count }, (_, index) => ({
    id: `user-${index}`, tenantId, organizationId, deletedAt: null,
  }))
  const roles = users.map((user, index) => ({ id: `role-${index}`, tenantId, deletedAt: null }))
  const roleAcls = roles.map((role, index) => ({
    role, tenantId, deletedAt: null, isSuperAdmin: index === 4 || index === 5,
    featuresJson: index === 3 ? [] : ['record_locks.view', 'customers.*'],
    organizationsJson: index === 5 ? null : index === 6 ? [] : [organizationId],
  }))
  const rows = new Map<unknown, Row[]>([
    [User, [...users, { id: 'foreign-user', tenantId: 'tenant-b', deletedAt: null }]],
    [UserRole, users.map((user, index) => ({ user, role: roles[index], deletedAt: null }))],
    [RoleAcl, roleAcls],
    [UserAcl, [
      { user: users[1], tenantId, deletedAt: null, isSuperAdmin: false, featuresJson: [], organizationsJson: [organizationId] },
      { user: users[2], tenantId, deletedAt: null, isSuperAdmin: false, featuresJson: ['*'], organizationsJson: [] },
    ]],
    [Organization, [{ id: organizationId, tenant: tenantId, deletedAt: null, ancestorIds: [], descendantIds: [] }]],
  ])
  const find = jest.fn(async (entity: unknown, where: unknown) => (rows.get(entity) ?? []).filter((row) => matches(row, where)))
  const findOne = jest.fn(async (entity: unknown, where: unknown) => (await find(entity, where))[0] ?? null)
  const em = { find, findOne, fork: () => em } as unknown as EntityManager
  const service = new RbacService(em)
  return { em, service, users, rows, find, findOne, tenantId, organizationId }
}

test.each([null, 'org-a', 'org-denied'])('batch snapshots match canonical single-user ACLs in scope %s', async (organizationId) => {
  const { em, service, users, tenantId } = fixture()
  const scope = { tenantId, organizationId }
  const batch = await service.loadAclsForUsersWithEntityManager(em, users.map((user) => user.id), scope)
  for (const user of users) {
    expect(batch.get(user.id)).toEqual(await service.loadAclWithEntityManager(em, user.id, scope))
  }
  expect(batch.get('user-1')?.features).toEqual([])
  expect(batch.get('user-5')?.isSuperAdmin).toBe(true)
})

test('nullable feature filtering preserves scoped wildcard, direct override and deny-all semantics', async () => {
  const { em, service, users, tenantId } = fixture()
  const scope = { tenantId, organizationId: null }
  const ids = users.map((user) => user.id)
  const canonical: string[] = []
  for (const id of ids) {
    if (await service.userHasAllFeaturesWithEntityManager(em, id, ['customers.people.view'], scope)) canonical.push(id)
  }
  expect(await service.filterUsersByOrganizationFeatures(ids, scope, ['customers.people.view'])).toEqual(canonical)
  expect(canonical).not.toContain('user-1')
  expect(canonical).not.toContain('user-2')
  expect(canonical).not.toContain('user-6')
})

test('tenant-scoped batch rejects foreign principals and uses a constant number of statements', async () => {
  const { em, service, users, find, findOne, tenantId, organizationId } = fixture(12)
  const scope = { tenantId, organizationId }
  await service.loadAclsForUsersWithEntityManager(em, [users[0].id], scope)
  const singleStatements = find.mock.calls.length
  find.mockClear()
  findOne.mockClear()
  const batch = await service.loadAclsForUsersWithEntityManager(em, [...users.map((user) => user.id), 'foreign-user'], scope)
  expect(batch.size).toBe(12)
  expect(batch.has('foreign-user')).toBe(false)
  expect(find.mock.calls.length).toBe(singleStatements)
  expect(find.mock.calls.length).toBe(5)
  expect(findOne.mock.calls.length).toBe(1)
})

test('feature matching remains canonical after batched snapshots', async () => {
  const { em, service, users, tenantId, organizationId } = fixture()
  const acls = await service.loadAclsForUsersWithEntityManager(em, users.map((user) => user.id), { tenantId, organizationId })
  const acl = acls.get(users[0].id)!
  expect(authorizeFeatures(['customers.people.view'], { grantedFeatures: acl.features })).toBe(true)
  expect(authorizeFeatures(['sales.orders.view'], { grantedFeatures: acl.features })).toBe(false)
})


test('nullable batch decisions reject nulled features before wildcard and superadmin grants', async () => {
  const { service, users, tenantId } = fixture()
  try {
    applyAclFeatureOverrides({ 'customers.people.view': null })
    expect(await service.filterUsersByOrganizationFeatures(users.map((user) => user.id),
      { tenantId, organizationId: null }, ['customers.people.view'])).toEqual([])
  } finally {
    resetModuleContractOverridesForTests()
  }
})

test('nullable feature filtering with empty requiredFeatures rejects deny-all and role-less users', async () => {
  const { service, users, rows, tenantId } = fixture()
  const roleless = { id: 'user-roleless', tenantId, organizationId: 'org-a', deletedAt: null }
  rows.get(User)!.push(roleless)
  const ids = [...users.map((user) => user.id), roleless.id]

  const allowed = await service.filterUsersByOrganizationFeatures(ids, { tenantId, organizationId: null }, [])

  expect(allowed).toContain('user-0')
  expect(allowed).toContain('user-5')
  expect(allowed).not.toContain('user-2')
  expect(allowed).not.toContain('user-6')
  expect(allowed).not.toContain('user-roleless')
})

test('nullable feature filtering short-circuits on empty userIds without forking em', async () => {
  const { em, service, tenantId } = fixture()
  const fork = jest.spyOn(em, 'fork')

  await expect(service.filterUsersByOrganizationFeatures([], { tenantId, organizationId: null }, [])).resolves.toEqual([])
  expect(fork).not.toHaveBeenCalled()
})

test('unsupported non-user subjects produce no batch query or grants', async () => {
  const { em, service, find, tenantId } = fixture()
  expect(await service.loadAclsForUsersWithEntityManager(em, ['api_key:example', 'portal:user'],
    { tenantId, organizationId: null })).toEqual(new Map())
  expect(find).not.toHaveBeenCalled()
})
