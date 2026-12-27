import { LockMode } from '@mikro-orm/core'
import type { EntityManager, EntityName, FilterQuery, FindOptions } from '@mikro-orm/postgresql'
import { ApiKey } from '@open-mercato/core/modules/api_keys/data/entities'
import { Role, RoleAcl, User, UserAcl, UserRole } from '@open-mercato/core/modules/auth/data/entities'
import { lockOrganizationHierarchyForTenant } from '@open-mercato/core/modules/directory/lib/hierarchy'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { getEntityIds } from '@open-mercato/shared/lib/encryption/entityIds'
import {
  getTransactionLifetime,
  onTransactionLifetimeComplete,
} from '@open-mercato/shared/lib/commands/transaction-lifetime'

/**
 * `api_keys` is an optional module (see module-decoupling.test.ts): its entity
 * metadata is only registered with the ORM when the module is enabled, so this
 * lookup must be skipped rather than attempted when it is disabled. Mirrors the
 * same guard in `audit_logs/api/audit-logs/display.ts`.
 */
function isApiKeysModuleEnabled(): boolean {
  return Boolean(getEntityIds(false).api_keys?.api_key)
}

function uniqueSortedIds(values: readonly string[]): string[] {
  return Array.from(new Set(values.filter((value) => value.length > 0))).sort((left, right) => left.localeCompare(right))
}

function relationId(value: unknown): string | null {
  if (typeof value === 'string' && value.length > 0) return value
  if (!value || typeof value !== 'object') return null
  const id = (value as { id?: unknown }).id
  return typeof id === 'string' && id.length > 0 ? id : null
}

export type AuthorizationStateLockTargets = {
  apiKeyIds?: readonly string[]
  userIds?: readonly string[]
  roleIds?: readonly string[]
  tenantIds?: readonly string[]
}

type AuthorizationStateLockLease = {
  apiKeyIds: ReadonlySet<string>
  userIds: ReadonlySet<string>
  roleIds: ReadonlySet<string>
  tenantIds: ReadonlySet<string>
}

const replayLockLeases = new WeakMap<object, AuthorizationStateLockLease>()

function assertLeaseContains(
  lease: AuthorizationStateLockLease,
  targets: AuthorizationStateLockTargets,
): void {
  const requested = {
    apiKeyIds: uniqueSortedIds(targets.apiKeyIds ?? []),
    userIds: uniqueSortedIds(targets.userIds ?? []),
    roleIds: uniqueSortedIds(targets.roleIds ?? []),
    tenantIds: uniqueSortedIds(targets.tenantIds ?? []),
  }
  for (const [kind, ids] of Object.entries(requested) as Array<
    [keyof AuthorizationStateLockLease, string[]]
  >) {
    for (const id of ids) {
      if (!lease[kind].has(id)) {
        throw new Error(`[internal] Authorization-state lock footprint was extended after it was sealed (${kind}:${id})`)
      }
    }
  }
}

function userRoleIdentity(link: UserRole): string | null {
  const userId = relationId(link.user)
  const roleId = relationId(link.role)
  return userId && roleId ? `${userId}:${roleId}` : null
}

function sameIds(left: readonly string[], right: readonly string[]): boolean {
  const canonicalLeft = uniqueSortedIds(left)
  const canonicalRight = uniqueSortedIds(right)
  return canonicalLeft.length === canonicalRight.length
    && canonicalLeft.every((value, index) => value === canonicalRight[index])
}

function unexpectedIds(expected: readonly string[], observed: readonly string[]): string[] {
  const expectedIds = new Set(expected)
  return observed.filter((id) => !expectedIds.has(id))
}

function authorizationStateDrift(): CrudHttpError {
  return new CrudHttpError(409, {
    error: '[internal] Authorization state changed while acquiring its lock footprint',
  })
}

async function lockRowsInIdOrder<T extends object>(
  em: EntityManager,
  entity: EntityName<T>,
  ids: readonly string[],
  lockMode: LockMode = LockMode.PESSIMISTIC_WRITE,
): Promise<T[]> {
  const sortedIds = uniqueSortedIds(ids)
  if (!sortedIds.length) return []
  return findWithDecryption(
    em,
    entity,
    { id: { $in: sortedIds } as unknown } as FilterQuery<T>,
    { lockMode, orderBy: { id: 'ASC' }, refresh: true } as FindOptions<T>,
    { tenantId: null, organizationId: null },
  )
}

export async function lockAuthorizationApiKeyRows(
  em: EntityManager,
  apiKeyIds: readonly string[],
): Promise<ApiKey[]> {
  return lockRowsInIdOrder(em, ApiKey, apiKeyIds)
}

function buildReferencingApiKeyWhere(roleIds: readonly string[]): FilterQuery<ApiKey> {
  return {
    deletedAt: null,
    $and: [
      { $or: roleIds.map((roleId) => ({ rolesJson: { $contains: [roleId] } })) },
      { $or: [{ expiresAt: null }, { expiresAt: { $gt: new Date() } }] },
    ],
  } as FilterQuery<ApiKey>
}

export async function findApiKeyIdsReferencingRoles(
  em: EntityManager,
  roleIds: readonly string[],
): Promise<string[]> {
  const ids = uniqueSortedIds(roleIds)
  if (!ids.length) return []
  if (!isApiKeysModuleEnabled()) return []
  const apiKeys = await em.find(
    ApiKey,
    buildReferencingApiKeyWhere(ids),
    { orderBy: { id: 'ASC' } },
  )
  return uniqueSortedIds(apiKeys.map((apiKey) => String(apiKey.id)))
}

async function findPreLockApiKeyIds(
  em: EntityManager,
  roleIds: readonly string[],
  userIds: readonly string[],
): Promise<string[]> {
  const uniqueRoleIds = uniqueSortedIds(roleIds)
  const uniqueUserIds = uniqueSortedIds(userIds)
  if (!uniqueRoleIds.length && !uniqueUserIds.length) return []
  if (!isApiKeysModuleEnabled()) return []
  const where: FilterQuery<ApiKey> = uniqueRoleIds.length && uniqueUserIds.length
    ? {
        $or: [
          buildReferencingApiKeyWhere(uniqueRoleIds),
          { sessionUserId: { $in: uniqueUserIds } },
        ],
      } as FilterQuery<ApiKey>
    : uniqueRoleIds.length
      ? buildReferencingApiKeyWhere(uniqueRoleIds)
      : { sessionUserId: { $in: uniqueUserIds } } as FilterQuery<ApiKey>
  const apiKeys = await em.find(ApiKey, where, { orderBy: { id: 'ASC' } })
  return uniqueSortedIds(apiKeys.map((apiKey) => String(apiKey.id)))
}

export async function lockApiKeysReferencingRoles(
  em: EntityManager,
  roleIds: readonly string[],
): Promise<ApiKey[]> {
  const apiKeyIds = await findApiKeyIdsReferencingRoles(em, roleIds)
  return lockAuthorizationApiKeyRows(em, apiKeyIds)
}

export async function lockAuthorizationRoleRows(
  em: EntityManager,
  roleIds: readonly string[],
): Promise<void> {
  await lockRowsInIdOrder(em, Role, roleIds)
}

export async function lockAuthorizationUserRows(
  em: EntityManager,
  userIds: readonly string[],
): Promise<void> {
  await lockRowsInIdOrder(em, User, userIds)
}

export async function lockLateAuthorizationApiKeyRows(
  em: EntityManager,
  apiKeyIds: readonly string[],
): Promise<void> {
  const requested = uniqueSortedIds(apiKeyIds)
  if (!requested.length) return
  const locked = await lockRowsInIdOrder(em, ApiKey, requested, LockMode.PESSIMISTIC_PARTIAL_WRITE)
  const lockedIds = new Set(locked.map((apiKey) => String(apiKey.id)))
  if (requested.some((id) => !lockedIds.has(id))) {
    throw authorizationStateDrift()
  }
}

export async function lockRoleWriterAuthorizationState(
  em: EntityManager,
  roleIds: readonly string[],
): Promise<void> {
  await lockRoleAclWriterAuthorizationState(em, roleIds)
}

export async function lockAuthorizationState(
  em: EntityManager,
  targets: AuthorizationStateLockTargets,
  options: { sealReplayFootprint?: boolean } = {},
): Promise<void> {
  const transactionLifetime = getTransactionLifetime(em)
  const existingLease = transactionLifetime
    ? replayLockLeases.get(transactionLifetime)
    : undefined
  if (existingLease) {
    assertLeaseContains(existingLease, targets)
    return
  }

  const apiKeyIds = uniqueSortedIds(targets.apiKeyIds ?? [])
  const explicitRoleIds = uniqueSortedIds(targets.roleIds ?? [])
  const tenantIds = uniqueSortedIds(targets.tenantIds ?? [])
  const explicitApiKeys = apiKeyIds.length
    ? await findWithDecryption(
        em,
        ApiKey,
        { id: { $in: apiKeyIds } as unknown } as FilterQuery<ApiKey>,
        { orderBy: { id: 'ASC' } },
        { tenantId: null, organizationId: null },
      )
    : []
  const explicitApiKeySnapshots = new Map(explicitApiKeys.map((apiKey) => [String(apiKey.id), {
    sessionUserId: apiKey.sessionUserId ?? null,
    actingUserId: apiKey.actingUserId ?? null,
    roles: Array.isArray(apiKey.rolesJson) ? [...apiKey.rolesJson] : [],
  }]))
  const apiKeySnapshots = [...explicitApiKeySnapshots.values()]
  const userIds = uniqueSortedIds([
    ...(targets.userIds ?? []),
    ...apiKeySnapshots.flatMap((apiKey) => [
      ...(apiKey.sessionUserId ? [apiKey.sessionUserId] : []),
      ...(apiKey.actingUserId ? [apiKey.actingUserId] : []),
    ]),
  ])
  const explicitApiKeyRoleIds = uniqueSortedIds(apiKeySnapshots.flatMap((apiKey) => apiKey.roles))
  const discoveredBeforeLocks = userIds.length
    ? await findWithDecryption(
        em,
        UserRole,
        { user: { $in: userIds } as unknown } as FilterQuery<UserRole>,
        { orderBy: { id: 'ASC' } },
        { tenantId: null, organizationId: null },
      )
    : []
  const roleIdsBeforeLocks = uniqueSortedIds([
    ...explicitRoleIds,
    ...explicitApiKeyRoleIds,
    ...discoveredBeforeLocks.flatMap((link) => {
      const id = relationId(link.role)
      return id ? [id] : []
    }),
  ])
  const preLockApiKeyIds = await findPreLockApiKeyIds(em, roleIdsBeforeLocks, userIds)
  const lockedApiKeys = await lockAuthorizationApiKeyRows(em, [
    ...apiKeyIds,
    ...preLockApiKeyIds,
  ])

  for (const apiKey of lockedApiKeys) {
    const id = String(apiKey.id)
    if (!apiKeyIds.includes(id)) continue
    const before = explicitApiKeySnapshots.get(id)
    const beforeRoles = before?.roles ?? []
    const lockedRoles = Array.isArray(apiKey.rolesJson) ? apiKey.rolesJson : []
    if (
      !sameIds(beforeRoles, lockedRoles)
      || (before?.sessionUserId ?? null) !== (apiKey.sessionUserId ?? null)
      || (before?.actingUserId ?? null) !== (apiKey.actingUserId ?? null)
    ) {
      throw authorizationStateDrift()
    }
  }

  await lockAuthorizationUserRows(em, userIds)

  const stableUserRoles = userIds.length
    ? await findWithDecryption(
        em,
        UserRole,
        { user: { $in: userIds } as unknown } as FilterQuery<UserRole>,
        { orderBy: { id: 'ASC' }, refresh: true },
        { tenantId: null, organizationId: null },
      )
    : []
  const discoveredIdentities = discoveredBeforeLocks
    .map(userRoleIdentity)
    .filter((value): value is string => value !== null)
  const stableIdentities = stableUserRoles
    .map(userRoleIdentity)
    .filter((value): value is string => value !== null)
  if (!sameIds(discoveredIdentities, stableIdentities)) {
    throw authorizationStateDrift()
  }
  const roleIds = uniqueSortedIds([
    ...roleIdsBeforeLocks,
    ...stableUserRoles.flatMap((link) => {
      const id = relationId(link.role)
      return id ? [id] : []
    }),
  ])

  await lockAuthorizationRoleRows(em, roleIds)

  const stableReferencingApiKeyIds = await findApiKeyIdsReferencingRoles(em, roleIds)
  const lateReferencingApiKeyIds = unexpectedIds(
    [...apiKeyIds, ...preLockApiKeyIds],
    stableReferencingApiKeyIds,
  )
  if (options.sealReplayFootprint && lateReferencingApiKeyIds.length) {
    throw authorizationStateDrift()
  }
  await lockLateAuthorizationApiKeyRows(em, lateReferencingApiKeyIds)

  for (const tenantId of tenantIds) {
    await lockOrganizationHierarchyForTenant(em, tenantId)
  }

  if (userIds.length) {
    await findWithDecryption(
      em,
      UserRole,
      { user: { $in: userIds } as unknown } as FilterQuery<UserRole>,
      { lockMode: LockMode.PESSIMISTIC_WRITE, orderBy: { id: 'ASC' }, refresh: true },
      { tenantId: null, organizationId: null },
    )
  }

  if (userIds.length) {
    await findWithDecryption(
      em,
      UserAcl,
      { user: { $in: userIds } as unknown } as FilterQuery<UserAcl>,
      { lockMode: LockMode.PESSIMISTIC_WRITE, orderBy: { id: 'ASC' }, refresh: true },
      { tenantId: null, organizationId: null },
    )
  }
  if (roleIds.length) {
    await findWithDecryption(
      em,
      RoleAcl,
      { role: { $in: roleIds } as unknown } as FilterQuery<RoleAcl>,
      { lockMode: LockMode.PESSIMISTIC_WRITE, orderBy: { id: 'ASC' }, refresh: true },
      { tenantId: null, organizationId: null },
    )
  }

  if (options.sealReplayFootprint) {
    if (!transactionLifetime) {
      throw new Error('[internal] Replay authorization locks require an explicit transaction lifetime')
    }
    replayLockLeases.set(transactionLifetime, {
      apiKeyIds: new Set(apiKeyIds),
      userIds: new Set(userIds),
      roleIds: new Set(roleIds),
      tenantIds: new Set(tenantIds),
    })
    onTransactionLifetimeComplete(em, () => {
      replayLockLeases.delete(transactionLifetime)
    })
  }
}

export async function lockUserRoleWriterAuthorizationState(
  em: EntityManager,
  targets: { userIds: readonly string[]; roleIds: readonly string[] },
): Promise<void> {
  await lockAuthorizationState(em, targets)
}

export async function lockUserAclWriterAuthorizationState(
  em: EntityManager,
  userIds: readonly string[],
): Promise<void> {
  await lockAuthorizationState(em, { userIds })
}

export async function lockRoleAclWriterAuthorizationState(
  em: EntityManager,
  roleIds: readonly string[],
): Promise<void> {
  await lockAuthorizationState(em, { roleIds })
}
