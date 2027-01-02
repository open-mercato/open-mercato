/** @jest-environment node */

import { NextResponse } from 'next/server'
import type { EntityManager } from '@mikro-orm/postgresql'
import { createMemoryStrategy } from '@open-mercato/cache'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { Organization } from '@open-mercato/core/modules/directory/data/entities'
import { ApiKey } from '@open-mercato/core/modules/api_keys/data/entities'
import { Role, RoleAcl, User, UserAcl, UserRole } from '@open-mercato/core/modules/auth/data/entities'
import { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { resolveSecurityUsersContext } from '../api/users/_shared'
import { requireSudo } from '../lib/sudo-middleware'
import { POST } from '../api/users/[id]/mfa/reset/route'
import '../commands/resetUserMfa'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (_key: string, fallback: string, params?: Record<string, unknown>) => {
      if (!params) return fallback
      return Object.entries(params).reduce(
        (acc, [key, value]) => acc.replace(`{${key}}`, String(value)),
        fallback,
      )
    },
  })),
}))

jest.mock('../api/users/_shared', () => ({
  resolveSecurityUsersContext: jest.fn(),
  assertActorCanAccessSecurityUserTarget: jest.fn(async () => undefined),
  mapSecurityUsersError: jest.fn(async (error: unknown) => {
    if (error instanceof CrudHttpError) {
      return NextResponse.json(error.body, { status: error.status })
    }
    throw error
  }),
}))

jest.mock('../lib/sudo-middleware', () => ({
  requireSudo: jest.fn(async () => undefined),
}))

type Row = Record<string, unknown>

const tenantId = '11111111-1111-4111-8111-111111111111'
const otherTenantId = '99999999-9999-4999-8999-999999999999'
const orgAId = '22222222-2222-4222-8222-222222222222'
const orgBId = '33333333-3333-4333-8333-333333333333'
const otherTenantOrgId = '66666666-6666-4666-8666-666666666666'
const actorUserId = '44444444-4444-4444-8444-444444444444'
const targetUserId = '55555555-5555-4555-8555-555555555555'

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

type RoleGrant = {
  name?: string
  features: string[]
  organizations: string[] | null
  isSuperAdmin?: boolean
  deletedAt?: Date | null
  assignmentDeletedAt?: Date | null
  aclDeletedAt?: Date | null
  tenantId?: string
}

type DirectAclGrant = {
  features: string[] | null
  organizations: string[] | null
  isSuperAdmin?: boolean
  deletedAt?: Date | null
  tenantId?: string
}

function buildScenario(input: {
  actorRoles: RoleGrant[]
  targetRoles: RoleGrant[]
  targetUserAcls?: DirectAclGrant[]
  actorId?: string
  targetId?: string
  actorTenantId?: string
  targetTenantId?: string
  actorOrgId?: string
  targetOrgId?: string
}) {
  const actorId = input.actorId ?? actorUserId
  const targetId = input.targetId ?? targetUserId
  const actorTenantId = input.actorTenantId ?? tenantId
  const targetTenantId = input.targetTenantId ?? tenantId
  const actorOrgId = input.actorOrgId ?? orgAId
  const targetOrgId = input.targetOrgId ?? orgAId

  const users: Row[] = [{ id: actorId, tenantId: actorTenantId, organizationId: actorOrgId, deletedAt: null }]
  if (targetId !== actorId) {
    users.push({ id: targetId, tenantId: targetTenantId, organizationId: targetOrgId, deletedAt: null })
  }

  const tables = new Map<unknown, Row[]>([
    [User, users],
    [Organization, [
      { id: orgAId, tenant: tenantId, ancestorIds: [], deletedAt: null },
      { id: orgBId, tenant: tenantId, ancestorIds: [], deletedAt: null },
      { id: otherTenantOrgId, tenant: otherTenantId, ancestorIds: [], deletedAt: null },
    ]],
    [Role, []],
    [RoleAcl, []],
    [UserRole, []],
    [UserAcl, []],
    [ApiKey, []],
  ])

  const rows = (entity: unknown) => tables.get(entity) ?? []
  const em = {
    find: jest.fn(async (entity: unknown, where: Row = {}) =>
      rows(entity).filter((row) => matches(row, where))),
    findOne: jest.fn(async (entity: unknown, where: Row = {}) =>
      rows(entity).find((row) => matches(row, where)) ?? null),
    fork: jest.fn(),
  }
  em.fork.mockReturnValue(em)

  const assignRole = (userId: string, defaultTenantId: string, grant: RoleGrant) => {
    const grantTenantId = grant.tenantId ?? defaultTenantId
    const role = {
      id: `00000000-0000-4000-8000-${String(rows(Role).length + 1).padStart(12, '0')}`,
      name: grant.name ?? `role-${rows(Role).length + 1}`,
      tenantId: grantTenantId,
      deletedAt: grant.deletedAt ?? null,
    }
    rows(Role).push(role)
    rows(RoleAcl).push({
      role,
      tenantId: grantTenantId,
      isSuperAdmin: grant.isSuperAdmin ?? false,
      featuresJson: grant.features,
      organizationsJson: grant.organizations,
      deletedAt: grant.aclDeletedAt ?? null,
    })
    rows(UserRole).push({ user: userId, role, deletedAt: grant.assignmentDeletedAt ?? null })
  }

  for (const grant of input.actorRoles) assignRole(actorId, actorTenantId, grant)
  for (const grant of input.targetRoles) assignRole(targetId, targetTenantId, grant)
  for (const acl of input.targetUserAcls ?? []) {
    rows(UserAcl).push({
      user: targetId,
      tenantId: acl.tenantId ?? targetTenantId,
      isSuperAdmin: acl.isSuperAdmin ?? false,
      featuresJson: acl.features,
      organizationsJson: acl.organizations,
      deletedAt: acl.deletedAt ?? null,
    })
  }

  const rbacService = new RbacService(em as unknown as EntityManager, createMemoryStrategy())
  const resetUserMfa = jest.fn(async () => undefined)
  const execute = jest.fn(async () => ({ result: { ok: true } }))
  const dependencies = {
    em,
    rbacService,
    mfaAdminService: { resetUserMfa },
    commandBus: { execute },
  }
  const container = {
    resolve: (name: string) => dependencies[name as keyof typeof dependencies],
  }
  const auth = { sub: actorId, tenantId: actorTenantId, orgId: actorOrgId }
  const commandContext = { auth, container }
  jest.mocked(resolveSecurityUsersContext).mockResolvedValue({
    auth,
    container,
    organizationId: actorOrgId,
    organizationScope: { selectedId: actorOrgId, filterIds: [actorOrgId], allowedIds: [actorOrgId], tenantId: actorTenantId },
    commandContext,
    mfaAdminService: dependencies.mfaAdminService,
  } as never)

  const callCommand = () =>
    commandRegistry.get('security.admin.mfa.reset')!.execute(
      { userId: targetId, reason: 'issue 13953 privilege ceiling check' },
      commandContext as never,
    )

  const callRoute = () =>
    POST(
      new Request(`https://example.test/api/security/users/${targetId}/mfa/reset`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-sudo-token': 'valid-sudo-token' },
        body: JSON.stringify({ reason: 'issue 13953 privilege ceiling check' }),
      }),
      { params: Promise.resolve({ id: targetId }) },
    )

  return { callCommand, callRoute, resetUserMfa, execute }
}

describe('issue 13953: MFA reset enforces target-user privilege ceiling', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  test('denies a custom role with only security.admin.manage from resetting MFA of a tenant admin', async () => {
    const scenario = buildScenario({
      actorRoles: [{ name: 'helpdesk', features: ['security.admin.manage'], organizations: null }],
      targetRoles: [{ name: 'admin', features: ['auth.*', 'sales.*', 'security.*'], organizations: null }],
    })

    const routeRes = await scenario.callRoute()
    expect(routeRes.status).toBe(403)
    expect(requireSudo).not.toHaveBeenCalled()
    expect(scenario.execute).not.toHaveBeenCalled()

    await expect(scenario.callCommand()).rejects.toMatchObject({ status: 403 })
    expect(scenario.resetUserMfa).not.toHaveBeenCalled()
  })

  test('denies resetting MFA of a user holding extra features via direct UserAcl', async () => {
    const scenario = buildScenario({
      actorRoles: [{ name: 'helpdesk', features: ['security.admin.manage', 'customers.people.view'], organizations: [orgAId] }],
      targetRoles: [{ name: 'basic', features: ['customers.people.view'], organizations: [orgAId] }],
      targetUserAcls: [{ features: ['sales.orders.manage'], organizations: [orgAId] }],
    })

    const routeRes = await scenario.callRoute()
    expect(routeRes.status).toBe(403)
    expect(requireSudo).not.toHaveBeenCalled()
    expect(scenario.execute).not.toHaveBeenCalled()

    await expect(scenario.callCommand()).rejects.toMatchObject({ status: 403 })
    expect(scenario.resetUserMfa).not.toHaveBeenCalled()
  })

  test('denies an org-restricted actor from resetting MFA of a user with broader organization scope', async () => {
    const scenario = buildScenario({
      actorRoles: [{ name: 'org-a-helpdesk', features: ['security.admin.manage', 'customers.people.view'], organizations: [orgAId] }],
      targetRoles: [{ name: 'tenant-wide-viewer', features: ['customers.people.view'], organizations: null }],
    })

    const routeRes = await scenario.callRoute()
    expect(routeRes.status).toBe(403)
    expect(requireSudo).not.toHaveBeenCalled()

    await expect(scenario.callCommand()).rejects.toMatchObject({ status: 403 })
    expect(scenario.resetUserMfa).not.toHaveBeenCalled()
  })

  test('still protects superadmin targets from non-superadmin actors', async () => {
    const scenario = buildScenario({
      actorRoles: [{ name: 'admin', features: ['auth.*', 'security.*'], organizations: null }],
      targetRoles: [{ name: 'superadmin', features: ['*'], organizations: null, isSuperAdmin: true }],
    })

    const routeRes = await scenario.callRoute()
    expect(routeRes.status).toBe(403)
    expect(requireSudo).not.toHaveBeenCalled()

    await expect(scenario.callCommand()).rejects.toMatchObject({ status: 403 })
    expect(scenario.resetUserMfa).not.toHaveBeenCalled()
  })

  test('allows resetting MFA of a subordinate or peer whose permissions the actor holds', async () => {
    const scenario = buildScenario({
      actorRoles: [{ name: 'helpdesk', features: ['security.admin.manage', 'customers.people.view'], organizations: [orgAId] }],
      targetRoles: [{ name: 'staff', features: ['customers.people.view'], organizations: [orgAId] }],
    })

    const routeRes = await scenario.callRoute()
    expect(routeRes.status).toBe(200)
    expect(requireSudo).toHaveBeenCalledTimes(1)
    expect(scenario.execute).toHaveBeenCalledTimes(1)

    await expect(scenario.callCommand()).resolves.toEqual({ ok: true })
    expect(scenario.resetUserMfa).toHaveBeenCalledTimes(1)
  })

  test('allows a tenant admin to reset MFA of a peer tenant admin', async () => {
    const scenario = buildScenario({
      actorRoles: [{ name: 'admin', features: ['auth.*', 'sales.*', 'security.*'], organizations: null }],
      targetRoles: [{ name: 'admin', features: ['auth.*', 'sales.*', 'security.*'], organizations: null }],
    })

    const routeRes = await scenario.callRoute()
    expect(routeRes.status).toBe(200)
    await expect(scenario.callCommand()).resolves.toEqual({ ok: true })
    expect(scenario.resetUserMfa).toHaveBeenCalledTimes(1)
  })

  test('allows a superadmin to reset MFA of any privileged user including superadmins', async () => {
    const scenario = buildScenario({
      actorRoles: [{ name: 'superadmin', features: ['*'], organizations: null, isSuperAdmin: true }],
      targetRoles: [{ name: 'superadmin', features: ['*'], organizations: null, isSuperAdmin: true }],
    })

    const routeRes = await scenario.callRoute()
    expect(routeRes.status).toBe(200)
    await expect(scenario.callCommand()).resolves.toEqual({ ok: true })
    expect(scenario.resetUserMfa).toHaveBeenCalledTimes(1)
  })

  test('allows an actor with security.admin.manage to reset their own MFA', async () => {
    const scenario = buildScenario({
      actorId: actorUserId,
      targetId: actorUserId,
      actorRoles: [{ name: 'helpdesk', features: ['security.admin.manage'], organizations: [orgAId] }],
      targetRoles: [],
    })

    const routeRes = await scenario.callRoute()
    expect(routeRes.status).toBe(200)
    await expect(scenario.callCommand()).resolves.toEqual({ ok: true })
    expect(scenario.resetUserMfa).toHaveBeenCalledTimes(1)
  })

  test('denies a mixed-role multi-org actor when target holds a feature in an org where actor lacks that feature', async () => {
    const scenario = buildScenario({
      actorRoles: [
        { name: 'org-a-helpdesk', features: ['security.admin.manage', 'customers.people.view'], organizations: [orgAId] },
        { name: 'org-b-viewer', features: ['dashboards.view'], organizations: [orgBId] },
      ],
      targetRoles: [
        { name: 'org-b-customers', features: ['customers.people.view'], organizations: [orgBId] },
      ],
    })

    const routeRes = await scenario.callRoute()
    expect(routeRes.status).toBe(403)
    expect(requireSudo).not.toHaveBeenCalled()

    await expect(scenario.callCommand()).rejects.toMatchObject({ status: 403 })
    expect(scenario.resetUserMfa).not.toHaveBeenCalled()
  })

  test('ignores revoked/soft-deleted stronger grants on target so authorized resets remain possible', async () => {
    const revokedAt = new Date('2026-08-01T00:00:00Z')
    const scenario = buildScenario({
      actorRoles: [{ name: 'helpdesk', features: ['security.admin.manage', 'customers.people.view'], organizations: [orgAId] }],
      targetRoles: [
        { name: 'staff', features: ['customers.people.view'], organizations: [orgAId] },
        { name: 'revoked-admin-acl', features: ['auth.*', 'sales.*'], organizations: null, aclDeletedAt: revokedAt },
        { name: 'revoked-assignment', features: ['auth.*'], organizations: null, assignmentDeletedAt: revokedAt },
        { name: 'revoked-role', features: ['sales.*'], organizations: null, deletedAt: revokedAt },
      ],
      targetUserAcls: [
        { features: ['sales.orders.manage'], organizations: null, deletedAt: revokedAt },
      ],
    })

    const routeRes = await scenario.callRoute()
    expect(routeRes.status).toBe(200)
    await expect(scenario.callCommand()).resolves.toEqual({ ok: true })
    expect(scenario.resetUserMfa).toHaveBeenCalledTimes(1)
  })

  test('allows a global superadmin to reset MFA of a privileged user in another tenant', async () => {
    const scenario = buildScenario({
      actorTenantId: tenantId,
      targetTenantId: otherTenantId,
      actorOrgId: orgAId,
      targetOrgId: otherTenantOrgId,
      actorRoles: [{ name: 'superadmin', features: ['*'], organizations: null, isSuperAdmin: true }],
      targetRoles: [{ name: 'tenant-admin', features: ['auth.*', 'security.*'], organizations: null }],
    })

    const routeRes = await scenario.callRoute()
    expect(routeRes.status).toBe(200)
    await expect(scenario.callCommand()).resolves.toEqual({ ok: true })
    expect(scenario.resetUserMfa).toHaveBeenCalledTimes(1)
  })
})
