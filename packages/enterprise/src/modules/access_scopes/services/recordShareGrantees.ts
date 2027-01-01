import type { AwilixContainer } from 'awilix'
import type { Kysely } from 'kysely'
import type { EntityManager, FilterQuery } from '@mikro-orm/postgresql'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { escapeLikePattern } from '@open-mercato/shared/lib/db/escapeLikePattern'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveRegisteredEntityTableName } from '@open-mercato/shared/lib/query/engine'
import {
  findEntityIdsBySearchTokensCompat,
  type SearchTokenDatabase,
  type SearchTokenScope,
} from '@open-mercato/shared/lib/search/tokenLookup'
import { resolveSearchTokenKeyDepsFromContainer } from '@open-mercato/shared/lib/search/tokenKey'
import { Role, User } from '@open-mercato/core/modules/auth/data/entities'
import { listSuperAdminUserIds } from '@open-mercato/core/modules/auth/lib/grantChecks'
import type { AccessScopeShareGranteeItem, AccessScopeShareGranteeQuery } from '../data/validators'
import { compareCodeUnits } from '../lib/resolution'
import { tableHasColumn } from '../lib/tableColumns'

const USER_ENTITY_ID = 'auth:user'
const STAFF_TEAM_ENTITY_ID = 'staff:staff_team'

export type GranteeDirectoryScope = {
  tenantId: string
  organizationIds: readonly string[] | null
  /** Internal server-side label enrichment for already-verified shares only; never set on public HTTP requests. */
  bypassScopeForLabelResolution?: boolean
  /** When true, never fall back to a user's email address as the label. */
  omitEmailFallback?: boolean
}

export type GranteeTeamQuery = {
  tenantId: string
  organizationIds: readonly string[] | null
  ids: readonly string[] | null
  namePattern: string | null
  limit: number
}

export type GranteeDirectoryDeps = {
  findUsers(where: FilterQuery<User>, limit: number, tenantId: string): Promise<Array<Pick<User, 'id' | 'name' | 'email'>>>
  findRoles(where: FilterQuery<Role>, limit: number, tenantId: string): Promise<Array<Pick<Role, 'id' | 'name'>>>
  findTeams(query: GranteeTeamQuery): Promise<Array<{ id: string; name: string }>>
  searchUserIds(search: string, scope: SearchTokenScope): Promise<string[] | null>
  superAdminUserIds(tenantId: string): Promise<Set<string>>
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function likePattern(search: string | undefined): string | null {
  const trimmed = (search ?? '').trim()
  return trimmed.length > 0 ? `%${escapeLikePattern(trimmed)}%` : null
}

function byLabel(left: AccessScopeShareGranteeItem, right: AccessScopeShareGranteeItem): number {
  return compareCodeUnits(left.label.toLowerCase(), right.label.toLowerCase()) || compareCodeUnits(left.id, right.id)
}

function and<T>(filters: FilterQuery<T>[]): FilterQuery<T> {
  return (filters.length === 1 ? filters[0] : { $and: filters }) as FilterQuery<T>
}

function userItem(
  user: Pick<User, 'id' | 'name' | 'email'>,
  omitEmailFallback = false,
): AccessScopeShareGranteeItem {
  const name = text(user.name)
  const email = text(user.email)
  if (omitEmailFallback) {
    return { id: user.id, label: name, description: null }
  }
  return { id: user.id, label: name || email || user.id, description: name && email ? email : null }
}

async function listUserGrantees(
  deps: GranteeDirectoryDeps,
  scope: GranteeDirectoryScope,
  query: AccessScopeShareGranteeQuery,
): Promise<AccessScopeShareGranteeItem[]> {
  const filters: FilterQuery<User>[] = [{ tenantId: scope.tenantId }, { deletedAt: null }]
  if (!scope.bypassScopeForLabelResolution) {
    if (scope.organizationIds) filters.push({ organizationId: { $in: [...scope.organizationIds] } })
    const superAdmins = await deps.superAdminUserIds(scope.tenantId)
    if (superAdmins.size > 0) filters.push({ id: { $nin: Array.from(superAdmins).sort(compareCodeUnits) } })
  }
  if (query.ids.length > 0) {
    filters.push({ id: { $in: [...query.ids] } })
  } else {
    const search = (query.search ?? '').trim()
    if (search.length > 0) {
      const tokenScope: SearchTokenScope = scope.organizationIds
        ? { tenantId: scope.tenantId, organizationIds: [...scope.organizationIds] }
        : { tenantId: scope.tenantId }
      const matched = await deps.searchUserIds(search, tokenScope)
      if (!matched || matched.length === 0) return []
      filters.push({ id: { $in: Array.from(new Set(matched)).sort(compareCodeUnits) } })
    }
  }
  const users = await deps.findUsers(and(filters), query.ids.length > 0 ? query.ids.length : query.pageSize, scope.tenantId)
  return users.map((user) => userItem(user, scope.omitEmailFallback === true)).sort(byLabel)
}

async function listRoleGrantees(
  deps: GranteeDirectoryDeps,
  scope: GranteeDirectoryScope,
  query: AccessScopeShareGranteeQuery,
): Promise<AccessScopeShareGranteeItem[]> {
  const filters: FilterQuery<Role>[] = [{ tenantId: scope.tenantId }, { deletedAt: null }]
  if (query.ids.length > 0) {
    filters.push({ id: { $in: [...query.ids] } })
  } else {
    const pattern = likePattern(query.search)
    if (pattern) filters.push({ name: { $ilike: pattern } })
  }
  const roles = await deps.findRoles(and(filters), query.ids.length > 0 ? query.ids.length : query.pageSize, scope.tenantId)
  return roles.map((role) => ({ id: role.id, label: text(role.name) || role.id, description: null })).sort(byLabel)
}

async function listTeamGrantees(
  deps: GranteeDirectoryDeps,
  scope: GranteeDirectoryScope,
  query: AccessScopeShareGranteeQuery,
): Promise<AccessScopeShareGranteeItem[]> {
  const byIds = query.ids.length > 0
  const teams = await deps.findTeams({
    tenantId: scope.tenantId,
    organizationIds: scope.bypassScopeForLabelResolution ? null : scope.organizationIds,
    ids: byIds ? query.ids : null,
    namePattern: byIds ? null : likePattern(query.search),
    limit: byIds ? query.ids.length : query.pageSize,
  })
  return teams.map((team) => ({ id: team.id, label: text(team.name) || team.id, description: null })).sort(byLabel)
}

export async function listShareGrantees(
  deps: GranteeDirectoryDeps,
  scope: GranteeDirectoryScope,
  query: AccessScopeShareGranteeQuery,
): Promise<AccessScopeShareGranteeItem[]> {
  if (!scope.bypassScopeForLabelResolution && scope.organizationIds && scope.organizationIds.length === 0 && query.kind !== 'role') {
    return []
  }
  if (query.kind === 'user') return listUserGrantees(deps, scope, query)
  if (query.kind === 'team') return listTeamGrantees(deps, scope, query)
  return listRoleGrantees(deps, scope, query)
}

type TeamDatabase = Record<string, { id: string; name: string; tenant_id: string; organization_id: string; deleted_at: Date | null }>

export function createGranteeDirectoryDeps(container: AwilixContainer): GranteeDirectoryDeps {
  const em = () => {
    const resolved = tryResolve<EntityManager>(container, 'em')
    if (!resolved) throw new Error('[internal] access_scopes grantee directory requires an EntityManager')
    return resolved.fork()
  }
  return {
    async findUsers(where, limit, tenantId) {
      return findWithDecryption(em(), User, where, { limit, orderBy: { id: 'ASC' } }, { tenantId, organizationId: null })
    },
    async findRoles(where, limit, tenantId) {
      return findWithDecryption(em(), Role, where, { limit, orderBy: { name: 'ASC' } }, { tenantId, organizationId: null })
    },
    async findTeams(query) {
      const manager = em()
      const table = resolveRegisteredEntityTableName(manager, STAFF_TEAM_ENTITY_ID)
      if (!table) return []
      let builder = (manager.getKysely() as unknown as Kysely<TeamDatabase>)
        .selectFrom(table)
        .select(['id', 'name'])
        .where('tenant_id', '=', query.tenantId)
      if (tableHasColumn(manager, table, 'deleted_at')) builder = builder.where('deleted_at', 'is', null)
      if (query.ids) builder = builder.where('id', 'in', [...query.ids])
      if (query.organizationIds) builder = builder.where('organization_id', 'in', [...query.organizationIds])
      if (query.namePattern) builder = builder.where('name', 'ilike', query.namePattern)
      const rows = await builder.orderBy('name').orderBy('id').limit(query.limit).execute()
      return rows.filter((row) => typeof row.id === 'string').map((row) => ({ id: row.id, name: text(row.name) }))
    },
    searchUserIds(search, scope) {
      return findEntityIdsBySearchTokensCompat({
        db: em().getKysely<SearchTokenDatabase>(),
        entityType: USER_ENTITY_ID,
        query: search,
        scope,
        keyDeps: resolveSearchTokenKeyDepsFromContainer(container),
      })
    },
    superAdminUserIds(tenantId) {
      return listSuperAdminUserIds(em(), tenantId)
    },
  }
}
