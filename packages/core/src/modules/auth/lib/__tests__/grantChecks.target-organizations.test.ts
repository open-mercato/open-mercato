/** @jest-environment node */

import type { EntityManager } from '@mikro-orm/postgresql'
import { createMemoryStrategy } from '@open-mercato/cache'
import { Organization } from '@open-mercato/core/modules/directory/data/entities'
import { ApiKey } from '@open-mercato/core/modules/api_keys/data/entities'
import { Role, RoleAcl, User, UserAcl, UserRole } from '@open-mercato/core/modules/auth/data/entities'
import { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import {
  assertActorCanGrantAcl,
  assertActorCanGrantRoles,
  createCurrentGrantChecks,
} from '@open-mercato/core/modules/auth/lib/grantChecks'

type Row = Record<string, unknown>

const tenantId = 'tenant-one'
const homeOrgId = 'org-home'
const otherOrgId = 'org-other'
const childOrgId = 'org-other-child'
const actorId = 'actor-one'
const manageRates = 'currencies.fetch.manage'
const viewPeople = 'customers.people.view'

function matches(value: unknown, expected: unknown): boolean {
  if (expected === null) return value == null
  if (typeof expected !== 'object') {
    return value === expected || (typeof value === 'object' && value !== null && (value as Row).id === expected)
  }
  if ('$in' in expected && Array.isArray(expected.$in)) {
    if (!expected.$in.some((candidate: unknown) => matches(value, candidate))) return false
    const rest = Object.fromEntries(Object.entries(expected).filter(([key]) => key !== '$in'))
    return Object.keys(rest).length === 0 || matches(value, rest)
  }
  if (typeof value !== 'object' || value === null) return false
  return Object.entries(expected as Row).every(([key, nested]) => matches((value as Row)[key], nested))
}

type RoleGrant = { features: string[]; organizations: string[] | null; isSuperAdmin?: boolean }

function createFixture(actorRoles: RoleGrant[]) {
  const tables = new Map<unknown, Row[]>([
    [User, [{ id: actorId, tenantId, organizationId: homeOrgId, deletedAt: null }]],
    [Organization, [
      { id: homeOrgId, tenant: tenantId, ancestorIds: [], deletedAt: null },
      { id: otherOrgId, tenant: tenantId, ancestorIds: [], deletedAt: null },
      { id: childOrgId, tenant: tenantId, ancestorIds: [otherOrgId], deletedAt: null },
    ]],
    [UserAcl, []],
    [Role, []],
    [RoleAcl, []],
    [UserRole, []],
    [ApiKey, []],
  ])
  const rows = (entity: unknown) => tables.get(entity) ?? []
  const em = {
    find: jest.fn(async (entity: unknown, where: Row) => rows(entity).filter((row) => matches(row, where))),
    findOne: jest.fn(async (entity: unknown, where: Row) => rows(entity).find((row) => matches(row, where)) ?? null),
    fork: jest.fn(),
  }
  em.fork.mockReturnValue(em)

  const addRole = (grant: RoleGrant): Role => {
    const role = { id: `role-${rows(Role).length + 1}`, tenantId, deletedAt: null }
    rows(Role).push(role)
    rows(RoleAcl).push({
      role,
      tenantId,
      deletedAt: null,
      isSuperAdmin: grant.isSuperAdmin ?? false,
      featuresJson: grant.features,
      organizationsJson: grant.organizations,
    })
    return role as unknown as Role
  }
  const roles = actorRoles.map(addRole)
  for (const role of roles) rows(UserRole).push({ user: actorId, role, deletedAt: null })

  const context = {
    em: em as unknown as EntityManager,
    rbacService: new RbacService(em as unknown as EntityManager, createMemoryStrategy()),
    actorUserId: actorId,
    tenantId,
    organizationId: homeOrgId,
  }
  return { addRole, context, em, rows }
}

const forbidden = { status: 403 }

describe('grants are authorized in the organizations where they take effect', () => {
  const homeManagerWithOtherAccess: RoleGrant[] = [
    { features: [manageRates, viewPeople], organizations: [homeOrgId] },
    { features: [viewPeople], organizations: [otherOrgId] },
  ]

  test('allows a feature the actor holds in the target organization', async () => {
    const { context } = createFixture(homeManagerWithOtherAccess)
    await expect(assertActorCanGrantAcl({
      ...context, features: [manageRates], organizations: [homeOrgId],
    })).resolves.toBeUndefined()
    await expect(assertActorCanGrantAcl({
      ...context, features: [viewPeople], organizations: [homeOrgId, otherOrgId],
    })).resolves.toBeUndefined()
  })

  test.each([
    ['only the other organization', [otherOrgId]],
    ['one covered and one uncovered organization', [homeOrgId, otherOrgId]],
  ])('refuses a feature the actor lacks in %s', async (_label, organizations) => {
    const { context } = createFixture(homeManagerWithOtherAccess)
    for (const grantee of ['role', 'user'] as const) {
      await expect(assertActorCanGrantAcl({
        ...context, features: [manageRates], organizations, grantee,
      })).rejects.toMatchObject(forbidden)
    }
  })

  test('refuses a module wildcard the actor lacks in the target organization', async () => {
    const { context } = createFixture([
      { features: ['currencies.*'], organizations: [homeOrgId] },
      { features: [manageRates], organizations: [otherOrgId] },
    ])
    await expect(assertActorCanGrantAcl({
      ...context, features: ['currencies.*'], organizations: [otherOrgId],
    })).rejects.toMatchObject(forbidden)
  })

  test('applies the same rule to assigned roles', async () => {
    const { addRole, context } = createFixture(homeManagerWithOtherAccess)
    const homeRole = addRole({ features: [manageRates], organizations: [homeOrgId] })
    const otherRole = addRole({ features: [manageRates], organizations: [otherOrgId] })

    await expect(assertActorCanGrantRoles({ ...context, roles: [homeRole] })).resolves.toBeUndefined()
    await expect(assertActorCanGrantRoles({ ...context, roles: [homeRole, otherRole] })).rejects.toMatchObject(forbidden)
    await expect(createCurrentGrantChecks(context).assertRoles([otherRole])).rejects.toMatchObject(forbidden)
  })

  test.each([[null], [['__all__']]])(
    'requires tenant-wide features for a tenant-wide grant (%j)',
    async (organizations) => {
      const { context } = createFixture([
        { features: [viewPeople], organizations: null },
        { features: [manageRates], organizations: [homeOrgId] },
      ])
      await expect(assertActorCanGrantAcl({
        ...context, features: [viewPeople], organizations,
      })).resolves.toBeUndefined()
      await expect(assertActorCanGrantAcl({
        ...context, features: [manageRates], organizations,
      })).rejects.toMatchObject(forbidden)
      await expect(assertActorCanGrantAcl({
        ...context, features: [manageRates], organizations: [homeOrgId],
      })).resolves.toBeUndefined()
    },
  )

  test('treats an empty-organization deny-all role as effective nowhere', async () => {
    const { addRole, context } = createFixture(homeManagerWithOtherAccess)
    const heldRole = addRole({ features: [manageRates], organizations: [] })
    const unheldRole = addRole({ features: ['customers.companies.view'], organizations: [] })
    await expect(assertActorCanGrantRoles({ ...context, roles: [heldRole] })).resolves.toBeUndefined()
    await expect(assertActorCanGrantRoles({ ...context, roles: [unheldRole] })).rejects.toMatchObject(forbidden)
  })

  test('keeps a deny-all user override within reach of a restricted administrator', async () => {
    const { context } = createFixture(homeManagerWithOtherAccess)
    await expect(assertActorCanGrantAcl({
      ...context, features: [manageRates], organizations: [], grantee: 'user',
    })).resolves.toBeUndefined()
  })

  test('honours a grant inherited from the parent of the target organization', async () => {
    const { context } = createFixture([
      { features: [manageRates], organizations: [homeOrgId] },
      { features: [manageRates], organizations: [otherOrgId] },
      { features: [viewPeople], organizations: [childOrgId] },
    ])
    await expect(assertActorCanGrantAcl({
      ...context, features: [manageRates], organizations: [childOrgId],
    })).resolves.toBeUndefined()
  })

  test('does not count a per-user override outside its organizations', async () => {
    const { context, rows } = createFixture([])
    rows(UserAcl).push({
      id: 'acl-one', user: actorId, tenantId, deletedAt: null, isSuperAdmin: false,
      featuresJson: [manageRates], organizationsJson: [homeOrgId],
    })
    await expect(assertActorCanGrantAcl({
      ...context, features: [manageRates], organizations: [homeOrgId],
    })).resolves.toBeUndefined()
    await expect(assertActorCanGrantAcl({
      ...context, features: [manageRates], organizations: [otherOrgId],
    })).rejects.toMatchObject(forbidden)
    await expect(assertActorCanGrantAcl({
      ...context, features: [manageRates], organizations: null,
    })).rejects.toMatchObject(forbidden)
  })

  test('compares grants for a deleted organization instead of refusing them', async () => {
    const { addRole, context, rows } = createFixture([
      { features: [viewPeople], organizations: [homeOrgId, otherOrgId] },
      { features: [manageRates], organizations: [homeOrgId] },
    ])
    for (const row of rows(Organization)) if (row.id === otherOrgId) row.deletedAt = new Date()
    const held = addRole({ features: [viewPeople], organizations: [homeOrgId, otherOrgId] })
    const notHeld = addRole({ features: [manageRates], organizations: [homeOrgId, otherOrgId] })

    await expect(assertActorCanGrantRoles({ ...context, roles: [held] })).resolves.toBeUndefined()
    await expect(assertActorCanGrantRoles({ ...context, roles: [notHeld] })).rejects.toMatchObject(forbidden)
    await expect(context.rbacService.loadAclWithEntityManager(context.em, actorId, {
      tenantId, organizationId: otherOrgId,
    })).resolves.toMatchObject({ features: [] })
  })

  test('applies to API-key actors', async () => {
    const { context, rows } = createFixture(homeManagerWithOtherAccess)
    rows(ApiKey).push({
      id: 'key-one', tenantId, organizationId: null, deletedAt: null, expiresAt: null,
      rolesJson: ['role-1', 'role-2'],
    })
    const keyContext = { ...context, actorUserId: 'api_key:key-one' }
    await expect(assertActorCanGrantAcl({
      ...keyContext, features: [manageRates], organizations: [homeOrgId],
    })).resolves.toBeUndefined()
    await expect(assertActorCanGrantAcl({
      ...keyContext, features: [manageRates], organizations: [otherOrgId],
    })).rejects.toMatchObject(forbidden)
  })

  test('keeps global super administrators unrestricted', async () => {
    const { context } = createFixture([{ features: [], organizations: null, isSuperAdmin: true }])
    await expect(assertActorCanGrantAcl({
      ...context, features: [manageRates], organizations: null,
    })).resolves.toBeUndefined()
  })

  test('does not let a non-superadmin global wildcard satisfy target-organization grants', async () => {
    const { context } = createFixture([
      { features: [manageRates], organizations: [homeOrgId] },
      { features: ['*'], organizations: null },
    ])
    await expect(assertActorCanGrantAcl({
      ...context, features: [manageRates], organizations: null,
    })).rejects.toMatchObject(forbidden)
    await expect(assertActorCanGrantAcl({
      ...context, features: [manageRates], organizations: [otherOrgId],
    })).rejects.toMatchObject(forbidden)
  })
})

describe('RbacService tenant-wide ACL projection', () => {
  const grants: RoleGrant[] = [
    { features: [viewPeople], organizations: null },
    { features: [manageRates], organizations: [homeOrgId] },
  ]

  test.each(['loadAcl', 'loadAclWithEntityManager'] as const)(
    '%s excludes organization-limited roles',
    async (method) => {
      const { context } = createFixture(grants)
      const scope = { tenantId, organizationId: null, tenantWide: true }
      const acl = method === 'loadAcl'
        ? await context.rbacService.loadAcl(actorId, scope)
        : await context.rbacService.loadAclWithEntityManager(context.em, actorId, scope)
      expect(acl).toEqual({ isSuperAdmin: false, features: [viewPeople], organizations: null })

      const merged = await context.rbacService.loadAcl(actorId, { tenantId, organizationId: null })
      expect(merged.features).toEqual([viewPeople, manageRates])
    },
  )

  test('limits API keys to their unrestricted roles', async () => {
    const { context, rows } = createFixture(grants)
    rows(ApiKey).push({
      id: 'key-one', tenantId, organizationId: null, deletedAt: null, expiresAt: null,
      rolesJson: ['role-1', 'role-2'],
    })
    await expect(context.rbacService.loadAcl('api_key:key-one', {
      tenantId, organizationId: null, tenantWide: true,
    })).resolves.toMatchObject({ isSuperAdmin: false, features: [viewPeople] })
  })

  test('excludes organization-bound API keys and per-user overrides', async () => {
    const { context, rows } = createFixture(grants)
    rows(ApiKey).push({
      id: 'key-org', tenantId, organizationId: homeOrgId, deletedAt: null, expiresAt: null,
      rolesJson: ['role-1', 'role-2'],
    })
    await expect(context.rbacService.loadAcl('api_key:key-org', {
      tenantId, organizationId: null, tenantWide: true,
    })).resolves.toEqual({ isSuperAdmin: false, features: [], organizations: [homeOrgId] })

    rows(UserAcl).push({
      id: 'uacl-org', user: actorId, tenantId, deletedAt: null, isSuperAdmin: false,
      featuresJson: [manageRates], organizationsJson: [homeOrgId],
    })
    await expect(context.rbacService.loadAcl(actorId, {
      tenantId, organizationId: null, tenantWide: true,
    })).resolves.toEqual({ isSuperAdmin: false, features: [], organizations: [homeOrgId] })
  })
})

describe('batched target-organization ACL projection', () => {
  test('projects wildcard feature decisions across organizations in one ACL read', async () => {
    const { context, em } = createFixture([
      { features: ['staff.timesheets.*'], organizations: [homeOrgId] },
      { features: [viewPeople], organizations: [otherOrgId] },
    ])
    const required = ['staff.timesheets.projects.manage', viewPeople]
    const organizationIds = [homeOrgId, otherOrgId, childOrgId, ...Array.from({ length: 47 }, (_, index) => 'missing-' + index)]
    em.find.mockClear()
    em.findOne.mockClear()
    const decisions = await context.rbacService.getFeatureDecisionsForOrganizations(context.em, actorId, required, { tenantId, organizationIds })
    expect(decisions.get(homeOrgId)).toEqual(new Set([required[0]]))
    expect(decisions.get(otherOrgId)).toEqual(new Set([viewPeople]))
    expect(decisions.get('missing-1')).toEqual(new Set())
    expect(em.find.mock.calls.length + em.findOne.mock.calls.length).toBeLessThanOrEqual(10)
  })

  test('checks 50 target organizations in constant query count for assertActorCanGrantAcl and assertActorCanGrantRoles', async () => {
    const orgIds = Array.from({ length: 50 }, (_, index) => `org-${index + 1}`)
    const { addRole, context, em, rows } = createFixture([
      { features: [viewPeople], organizations: [homeOrgId, ...orgIds] },
    ])
    for (const orgId of orgIds) {
      rows(Organization).push({ id: orgId, tenant: tenantId, ancestorIds: [], deletedAt: null })
    }
    const wideRole = addRole({ features: [viewPeople], organizations: orgIds })

    em.find.mockClear()
    em.findOne.mockClear()
    await expect(assertActorCanGrantAcl({
      ...context, features: [viewPeople], organizations: orgIds,
    })).resolves.toBeUndefined()
    const aclQueries = em.find.mock.calls.length + em.findOne.mock.calls.length
    expect(aclQueries).toBeLessThanOrEqual(20)

    em.find.mockClear()
    em.findOne.mockClear()
    await expect(assertActorCanGrantRoles({
      ...context, roles: [wideRole],
    })).resolves.toBeUndefined()
    const roleQueries = em.find.mock.calls.length + em.findOne.mock.calls.length
    expect(roleQueries).toBeLessThanOrEqual(20)

    em.find.mockClear()
    em.findOne.mockClear()
    const shared = createCurrentGrantChecks(context)
    await expect(shared.assertRoles([wideRole])).resolves.toBeUndefined()
    const afterFirstCall = em.find.mock.calls.length + em.findOne.mock.calls.length
    await expect(shared.assertAcl({
      tenantId, features: [viewPeople], organizations: orgIds, grantee: 'user',
    })).resolves.toBeUndefined()
    const afterSecondCall = em.find.mock.calls.length + em.findOne.mock.calls.length
    expect(afterSecondCall).toBe(afterFirstCall)
  })

  test('loadAclsForOrganizationsWithEntityManager matches loadAclWithEntityManager for users, overrides, and delegated API keys', async () => {
    const { context, rows } = createFixture([
      { features: [manageRates], organizations: [homeOrgId] },
      { features: [viewPeople], organizations: [otherOrgId] },
    ])
    const targets: Array<string | null> = [null, homeOrgId, otherOrgId, childOrgId, 'org-missing']

    const batchedRoles = await context.rbacService.loadAclsForOrganizationsWithEntityManager(
      context.em, actorId, { tenantId, organizationIds: targets, includeDeletedOrganization: true },
    )
    for (const target of targets) {
      const single = await context.rbacService.loadAclWithEntityManager(context.em, actorId, {
        tenantId,
        organizationId: target,
        tenantWide: target === null,
        includeDeletedOrganization: true,
      })
      expect(batchedRoles.get(target)).toEqual(single)
    }

    rows(ApiKey).push({
      id: 'key-delegated',
      tenantId,
      organizationId: null,
      sessionUserId: actorId,
      deletedAt: null,
      expiresAt: null,
      rolesJson: ['role-1', 'role-2'],
    })
    const batchedKey = await context.rbacService.loadAclsForOrganizationsWithEntityManager(
      context.em, 'api_key:key-delegated', { tenantId, organizationIds: targets, includeDeletedOrganization: true },
    )
    for (const target of targets) {
      const single = await context.rbacService.loadAclWithEntityManager(context.em, 'api_key:key-delegated', {
        tenantId,
        organizationId: target,
        tenantWide: target === null,
        includeDeletedOrganization: true,
      })
      expect(batchedKey.get(target)).toEqual(single)
    }

    rows(UserAcl).push({
      id: 'uacl-1', user: actorId, tenantId, deletedAt: null, isSuperAdmin: false,
      featuresJson: [manageRates], organizationsJson: [otherOrgId],
    })
    const batchedOverride = await context.rbacService.loadAclsForOrganizationsWithEntityManager(
      context.em, actorId, { tenantId, organizationIds: targets, includeDeletedOrganization: true },
    )
    for (const target of targets) {
      const single = await context.rbacService.loadAclWithEntityManager(context.em, actorId, {
        tenantId,
        organizationId: target,
        tenantWide: target === null,
        includeDeletedOrganization: true,
      })
      expect(batchedOverride.get(target)).toEqual(single)
    }
  })
})
