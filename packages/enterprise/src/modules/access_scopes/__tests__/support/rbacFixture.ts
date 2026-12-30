import type { EntityManager } from '@mikro-orm/postgresql'
import { RoleAcl, User, UserAcl, UserRole } from '@open-mercato/core/modules/auth/data/entities'
import { ApiKey } from '@open-mercato/core/modules/api_keys/data/entities'
import { Organization } from '@open-mercato/core/modules/directory/data/entities'
import { AccessScopeGrant } from '../../data/entities'

export const TENANT = '10000000-0000-4000-8000-000000000001'
export const ORG_A = '20000000-0000-4000-8000-00000000000a'
export const ORG_A_CHILD = '20000000-0000-4000-8000-00000000000b'
export const ORG_B = '20000000-0000-4000-8000-00000000000c'
export const ORG_C = '20000000-0000-4000-8000-00000000000d'
export const ORG_HOME = '20000000-0000-4000-8000-00000000000e'

export type UserRow = { id: string; tenantId: string; organizationId: string | null; deletedAt: null; email?: string; name?: string | null }
export type UserAclRow = { user: string; tenantId: string; isSuperAdmin: boolean; featuresJson: string[]; organizationsJson: string[] | null; deletedAt: null }
export type UserRoleRow = { id: string; user: string; role: { id: string; tenantId: string; name?: string }; deletedAt: null }
export type RoleAclRow = { role: { id: string }; tenantId: string; isSuperAdmin: boolean; featuresJson: string[]; organizationsJson: string[] | null; deletedAt: null }
export type OrganizationRow = { id: string; tenant: string; ancestorIds: string[]; name?: string; deletedAt?: Date | null }
export type ApiKeyRow = {
  id: string
  tenantId: string
  organizationId: string | null
  rolesJson: string[]
  sessionUserId: string | null
  actingUserId?: string | null
  expiresAt: Date | null
  deletedAt: Date | null
}
export type GrantRow = {
  id?: string
  tenantId: string
  subjectKind: 'role_assignment' | 'role' | 'user'
  subjectId: string
  roleId?: string | null
  featurePatterns: string[] | null
  organizationIds: string[] | null
  includeDescendants: boolean
  replacesGeneral: boolean
  restrictions: Record<string, string[]>
  deletedAt: null
}

export type Dataset = {
  users: UserRow[]
  userAcls: UserAclRow[]
  userRoles: UserRoleRow[]
  roleAcls: RoleAclRow[]
  organizations: OrganizationRow[]
  apiKeys: ApiKeyRow[]
  grants: GrantRow[]
}

export type Where = Record<string, unknown>

export function idOf(value: unknown): unknown {
  if (value && typeof value === 'object' && 'id' in (value as Where)) return (value as Where).id
  return value
}

export function matchesValue(expected: unknown, actual: unknown): boolean {
  if (expected === undefined) return true
  if (expected && typeof expected === 'object') {
    if ('$in' in (expected as Where)) {
      return ((expected as { $in: unknown[] }).$in).includes(actual)
    }
    if ('id' in (expected as Where)) {
      return (expected as Where).id === actual
    }
  }
  return expected === actual
}

export function createEm(data: Dataset): EntityManager {
  const findOne = async (entity: unknown, where: Where) => {
    if (entity === User) {
      return data.users.find((row) => row.id === idOf(where.id) && matchesValue(where.tenantId, row.tenantId)) ?? null
    }
    if (entity === UserAcl) {
      return data.userAcls.find((row) => (
        row.user === idOf(where.user)
        && row.tenantId === where.tenantId
        && matchesValue(where.isSuperAdmin, row.isSuperAdmin)
      )) ?? null
    }
    if (entity === ApiKey) return data.apiKeys.find((row) => row.id === where.id && (where.deletedAt === undefined || row.deletedAt === where.deletedAt)) ?? null
    if (entity === Organization) {
      return data.organizations.find((row) => (
        row.id === idOf(where.id)
        && matchesValue(where.tenant, row.tenant)
        && (where.deletedAt === undefined || (row.deletedAt ?? null) === where.deletedAt)
      )) ?? null
    }
    if (entity === AccessScopeGrant) {
      return data.grants.find((row) => (
        matchesValue(where.tenantId, row.tenantId)
        && (where.deletedAt === undefined || row.deletedAt === where.deletedAt)
      )) ?? null
    }
    return null
  }
  const find = async (entity: unknown, where: Where) => {
    if (entity === User) {
      return data.users.filter((row) => (
        matchesValue(where.id, row.id)
        && matchesValue(where.tenantId, row.tenantId)
        && (where.deletedAt === undefined || row.deletedAt === where.deletedAt)
      ))
    }
    if (entity === UserAcl) {
      return data.userAcls.filter((row) => (
        matchesValue(where.user, row.user)
        && matchesValue(where.tenantId, row.tenantId)
        && (where.deletedAt === undefined || row.deletedAt === where.deletedAt)
      )).map((row) => ({ ...row, user: { id: row.user } }))
    }
    if (entity === UserRole) {
      const roleFilter = (where.role ?? {}) as Where
      return data.userRoles.filter((row) => (
        matchesValue(where.user, row.user)
        && matchesValue(roleFilter.tenantId, row.role.tenantId)
        && matchesValue(roleFilter.id, row.role.id)
      )).map((row) => ({ ...row, user: { id: row.user } }))
    }
    if (entity === RoleAcl) {
      const roleFilter = (where.role ?? {}) as Where
      return data.roleAcls.filter((row) => (
        row.tenantId === where.tenantId
        && matchesValue(where.isSuperAdmin, row.isSuperAdmin)
        && matchesValue(roleFilter.$in ? roleFilter : undefined, row.role.id)
      ))
    }
    if (entity === Organization) {
      return data.organizations.filter((row) => (
        row.tenant === where.tenant
        && matchesValue(where.id, row.id)
        && (where.deletedAt === undefined || (row.deletedAt ?? null) === where.deletedAt)
      ))
    }
    if (entity === AccessScopeGrant) {
      const alternatives = (where.$or ?? []) as Where[]
      if (alternatives.length === 0) {
        return data.grants.filter((row) => (
          row.tenantId === where.tenantId
          && matchesValue(where.subjectKind, row.subjectKind)
          && matchesValue(where.subjectId, row.subjectId)
          && matchesValue(where.roleId, row.roleId ?? null)
        ))
      }
      return data.grants.filter((row) => (
        row.tenantId === where.tenantId
        && alternatives.some((alternative) => (
          alternative.subjectKind === row.subjectKind
          && matchesValue(alternative.subjectId, row.subjectId)
          && matchesValue(alternative.roleId, row.roleId ?? null)
        ))
      ))
    }
    return []
  }
  const em: Record<string, unknown> = { findOne, find }
  em.fork = () => em
  return em as unknown as EntityManager
}

export function createHierarchy(data: Dataset) {
  return {
    resolveAncestorIds: async ({ organizationId }: { tenantId: string; organizationId: string }) => (
      data.organizations.find((row) => row.id === organizationId)?.ancestorIds ?? null
    ),
  }
}

export function user(id: string, organizationId: string | null = ORG_A): UserRow {
  return { id, tenantId: TENANT, organizationId, deletedAt: null, email: `${id}@example.test`, name: null }
}

export function assignment(id: string, userId: string, roleId: string): UserRoleRow {
  return { id, user: userId, role: { id: roleId, tenantId: TENANT, name: `Role ${roleId}` }, deletedAt: null }
}

export function roleAcl(roleId: string, featuresJson: string[], organizationsJson: string[] | null, isSuperAdmin = false): RoleAclRow {
  return { role: { id: roleId }, tenantId: TENANT, isSuperAdmin, featuresJson, organizationsJson, deletedAt: null }
}

export function grant(input: Partial<GrantRow> & Pick<GrantRow, 'subjectKind' | 'subjectId'>): GrantRow {
  return {
    tenantId: TENANT,
    featurePatterns: null,
    organizationIds: null,
    includeDescendants: false,
    replacesGeneral: false,
    restrictions: {},
    deletedAt: null,
    ...input,
  }
}

export const organizations: OrganizationRow[] = [
  { id: ORG_A, name: 'North', tenant: TENANT, ancestorIds: [] },
  { id: ORG_A_CHILD, name: 'North Child', tenant: TENANT, ancestorIds: [ORG_A] },
  { id: ORG_B, name: 'South', tenant: TENANT, ancestorIds: [] },
  { id: ORG_C, name: 'East', tenant: TENANT, ancestorIds: [] },
  { id: ORG_HOME, name: 'Home', tenant: TENANT, ancestorIds: [] },
]

export function inertDataset(): Dataset {
  return {
    users: [
      user('u-global'), user('u-restricted'), user('u-two-roles'), user('u-acl'),
      user('u-super'), user('u-empty'), user('u-none'), user('u-other'),
    ],
    userAcls: [
      { user: 'u-acl', tenantId: TENANT, isSuperAdmin: false, featuresJson: ['sales.view'], organizationsJson: [ORG_B], deletedAt: null },
    ],
    userRoles: [
      assignment('ua-global', 'u-global', 'r-global'),
      assignment('ua-restricted', 'u-restricted', 'r-restricted'),
      assignment('ua-two-1', 'u-two-roles', 'r-sales-a'),
      assignment('ua-two-2', 'u-two-roles', 'r-catalog-b'),
      assignment('ua-super', 'u-super', 'r-super'),
      assignment('ua-empty', 'u-empty', 'r-empty'),
      assignment('ua-other', 'u-other', 'r-other'),
    ],
    roleAcls: [
      roleAcl('r-global', ['sales.*'], null),
      roleAcl('r-restricted', ['sales.view', 'catalog.*'], [ORG_A]),
      roleAcl('r-sales-a', ['sales.view'], [ORG_A]),
      roleAcl('r-catalog-b', ['catalog.view'], [ORG_B]),
      roleAcl('r-super', [], null, true),
      roleAcl('r-empty', ['sales.view'], []),
      roleAcl('r-other', ['sales.view'], [ORG_A]),
    ],
    organizations,
    apiKeys: [],
    grants: [grant({ subjectKind: 'user', subjectId: 'u-other', featurePatterns: ['sales.view'], organizationIds: [ORG_B] })],
  }
}

export function transportDataset(): Dataset {
  return {
    users: [user('u-coord', ORG_HOME), user('u-catalog', ORG_A), user('u-key-owner', ORG_A)],
    userAcls: [],
    userRoles: [
      assignment('ua-coord', 'u-coord', 'r-transport'),
      assignment('ua-catalog', 'u-catalog', 'r-catalog'),
      assignment('ua-key-owner', 'u-key-owner', 'r-key'),
    ],
    roleAcls: [
      roleAcl('r-transport', ['transport.*', 'sales.view'], [ORG_HOME]),
      roleAcl('r-catalog', ['catalog.*'], [ORG_A]),
      roleAcl('r-key', ['transport.*'], null),
    ],
    organizations,
    apiKeys: [
      { id: 'key-coord', tenantId: TENANT, organizationId: null, rolesJson: ['r-key'], sessionUserId: 'u-key-owner', expiresAt: null, deletedAt: null },
    ],
    grants: [
      grant({ subjectKind: 'role_assignment', subjectId: 'u-coord', roleId: 'r-transport', featurePatterns: ['transport.*'], organizationIds: [ORG_A, ORG_B], replacesGeneral: true }),
      grant({ subjectKind: 'role_assignment', subjectId: 'u-coord', roleId: 'r-transport', featurePatterns: ['transport.tours.view'], organizationIds: [ORG_C], replacesGeneral: true }),
      grant({ subjectKind: 'role_assignment', subjectId: 'u-coord', roleId: 'r-transport' }),
      grant({ subjectKind: 'role', subjectId: 'r-catalog' }),
      grant({ subjectKind: 'role_assignment', subjectId: 'u-key-owner', roleId: 'r-key', organizationIds: [ORG_A] }),
      grant({ subjectKind: 'role', subjectId: 'r-catalog', featurePatterns: ['catalog.products.view'], organizationIds: [ORG_B] }),
    ],
  }
}

export const featureMatrix = [
  ['sales.view'],
  ['catalog.view'],
  ['catalog.products.edit'],
  ['sales.view', 'catalog.view'],
  ['inventory.edit'],
]
export const organizationMatrix: (string | null)[] = [null, ORG_A, ORG_A_CHILD, ORG_B, ORG_C]
export const userMatrix = ['u-global', 'u-restricted', 'u-two-roles', 'u-acl', 'u-super', 'u-empty', 'u-none', 'u-missing']
export const candidates = organizations.map((row) => ({ id: row.id, ancestorIds: row.ancestorIds }))
