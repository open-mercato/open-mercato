import type { Kysely } from 'kysely'
import { authorizeFeatures } from '@open-mercato/shared/security/featurePolicy'

interface AclRow {
  user_id: string
  features_json: unknown
  is_super_admin: boolean
}

function normalizeFeatures(features: unknown): string[] | undefined {
  if (!Array.isArray(features)) return undefined
  const normalized = features.filter((feature): feature is string => typeof feature === 'string')
  return normalized.length ? normalized : undefined
}

/**
 * Extract user IDs from ACL rows that have the required feature or are super admins.
 */
function collectUsersWithFeature(
  userIdsSet: Set<string>,
  rows: AclRow[],
  requiredFeature: string
): void {
  for (const row of rows) {
    const features = normalizeFeatures(row.features_json) ?? []
    if (authorizeFeatures([requiredFeature], {
      grantedFeatures: features,
      unrestricted: row.is_super_admin,
    })) {
      userIdsSet.add(row.user_id)
    }
  }
}

export type NotificationRecipientScopeResult = {
  /** Recipients that exist, are not deleted, and belong to the tenant/organization scope. */
  scopedUserIds: string[]
  /** Subset of `scopedUserIds` whose account is active (`is_confirmed = true`). */
  activeUserIds: string[]
}

/**
 * Resolve which explicit recipients are in scope and which of those have an active account.
 * Deactivated accounts (`is_confirmed = false`, the "Active" flag on the user form) stay in scope
 * so callers keep their "recipient not found" semantics, but they must never receive notifications.
 */
export async function resolveNotificationRecipientScope(
  db: Kysely<any>,
  tenantId: string,
  organizationId: string | null,
  recipientUserIds: string[],
): Promise<NotificationRecipientScopeResult> {
  if (recipientUserIds.length === 0) return { scopedUserIds: [], activeUserIds: [] }
  const builder: any = db
  let query = builder
    .selectFrom('users')
    .where('users.id', 'in', recipientUserIds)
    .where('users.deleted_at', 'is', null)
    .where('users.tenant_id', '=', tenantId)

  if (organizationId) {
    query = query.where('users.organization_id', '=', organizationId)
  }

  const users = await query
    .select(['users.id as user_id', 'users.is_confirmed as is_confirmed'])
    .execute() as Array<{ user_id: string; is_confirmed: boolean | null }>

  return {
    scopedUserIds: users.map((user) => user.user_id),
    activeUserIds: users.filter((user) => user.is_confirmed !== false).map((user) => user.user_id),
  }
}

/**
 * Explicit recipients that are in scope and can receive notifications (live, active account).
 */
export async function getScopedNotificationRecipientUserIds(
  db: Kysely<any>,
  tenantId: string,
  organizationId: string | null,
  recipientUserIds: string[],
): Promise<string[]> {
  const { activeUserIds } = await resolveNotificationRecipientScope(db, tenantId, organizationId, recipientUserIds)
  return activeUserIds
}

export async function getRecipientUserIdsForRole(
  db: Kysely<any>,
  tenantId: string,
  roleId: string
): Promise<string[]> {
  const builder: any = db
  const userRoles = await builder
    .selectFrom('user_roles')
    .innerJoin('roles', 'user_roles.role_id', 'roles.id')
    .innerJoin('users', 'user_roles.user_id', 'users.id')
    .where('user_roles.role_id', '=', roleId)
    .where('user_roles.deleted_at', 'is', null)
    .where('roles.deleted_at', 'is', null)
    .where('roles.tenant_id', '=', tenantId)
    .where('users.deleted_at', 'is', null)
    .where('users.is_confirmed', '=', true)
    .where('users.tenant_id', '=', tenantId)
    .select('users.id as user_id')
    .execute() as Array<{ user_id: string }>

  return userRoles.map((row) => row.user_id)
}

export async function getRecipientUserIdsForFeature(
  db: Kysely<any>,
  tenantId: string,
  requiredFeature: string
): Promise<string[]> {
  const userIdsSet = new Set<string>()
  const builder: any = db

  const userAcls = await builder
    .selectFrom('user_acls')
    .innerJoin('users', 'user_acls.user_id', 'users.id')
    .where('user_acls.tenant_id', '=', tenantId)
    .where('user_acls.deleted_at', 'is', null)
    .where('users.deleted_at', 'is', null)
    .where('users.is_confirmed', '=', true)
    .where('users.tenant_id', '=', tenantId)
    .select([
      'users.id as user_id',
      'user_acls.features_json',
      'user_acls.is_super_admin',
    ])
    .execute() as AclRow[]

  collectUsersWithFeature(userIdsSet, userAcls, requiredFeature)

  const roleAcls = await builder
    .selectFrom('role_acls')
    .innerJoin('roles', 'role_acls.role_id', 'roles.id')
    .innerJoin('user_roles', 'role_acls.role_id', 'user_roles.role_id')
    .innerJoin('users', 'user_roles.user_id', 'users.id')
    .where('role_acls.tenant_id', '=', tenantId)
    .where('role_acls.deleted_at', 'is', null)
    .where('roles.deleted_at', 'is', null)
    .where('roles.tenant_id', '=', tenantId)
    .where('user_roles.deleted_at', 'is', null)
    .where('users.deleted_at', 'is', null)
    .where('users.is_confirmed', '=', true)
    .where('users.tenant_id', '=', tenantId)
    .select([
      'users.id as user_id',
      'role_acls.features_json',
      'role_acls.is_super_admin',
    ])
    .execute() as AclRow[]

  collectUsersWithFeature(userIdsSet, roleAcls, requiredFeature)

  return Array.from(userIdsSet)
}
