import { sql, type RawBuilder } from 'kysely'

declare const readScopeBrand: unique symbol

export type OrganizationReadScope =
  | { kind: 'all' }
  | { kind: 'some'; ids: readonly [string, ...string[]] }

export type ReadScopeData =
  | { kind: 'allTenants'; organizations: OrganizationReadScope }
  | { kind: 'tenant'; tenantId: string; organizations: OrganizationReadScope }
  | { kind: 'none' }

/**
 * The rows a read may return, decided once by `resolveReadScope` (request handlers) or
 * `systemScope` (workers, CLI). The brand keeps a plain object literal from passing as a
 * scope, so a read service that requires a `ReadScope` cannot be called with "no scope".
 */
export type ReadScope = ReadScopeData & { readonly [readScopeBrand]: true }

export type ReadScopeKyselyColumns = {
  tenantColumn: string
  organizationColumn: string
}

export type ReadScopeMikroFields = {
  tenantField: string
  organizationField: string
}

export type ReadScopeWhereable<Q> = {
  where(lhs: string, op: '=' | 'in', rhs: unknown): Q
  where(expression: RawBuilder<boolean>): Q
}

const NONE_SCOPE_DATA: ReadScopeData = { kind: 'none' }

function brand(data: ReadScopeData): ReadScope {
  return data as ReadScope
}

function normalizeId(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function normalizeOrganizations(organizations: OrganizationReadScope | null | undefined): OrganizationReadScope | null {
  if (!organizations || typeof organizations !== 'object') return null
  if (organizations.kind === 'all') return { kind: 'all' }
  if (organizations.kind !== 'some' || !Array.isArray(organizations.ids)) return null
  const ids = Array.from(
    new Set(organizations.ids.map(normalizeId).filter((id): id is string => id !== null)),
  )
  if (ids.length === 0) return null
  return { kind: 'some', ids: ids as [string, ...string[]] }
}

/**
 * Normalizes untrusted scope data so it fails closed: an empty or blank tenant id, or an
 * organization set with no usable id, becomes `none` instead of "no restriction".
 */
export function normalizeReadScopeData(data: ReadScopeData): ReadScopeData {
  if (!data || typeof data !== 'object' || data.kind === 'none') return NONE_SCOPE_DATA
  if (data.kind !== 'tenant' && data.kind !== 'allTenants') return NONE_SCOPE_DATA
  const organizations = normalizeOrganizations(data.organizations)
  if (!organizations) return NONE_SCOPE_DATA
  if (data.kind === 'allTenants') return { kind: 'allTenants', organizations }
  const tenantId = normalizeId(data.tenantId)
  if (!tenantId) return NONE_SCOPE_DATA
  return { kind: 'tenant', tenantId, organizations }
}

/**
 * Scope for code without a request principal (workers, CLI, subscribers). Request handlers
 * must use `resolveReadScope` from `@open-mercato/core/modules/directory/utils/readScope`;
 * a repo-wide guard keeps `systemScope` out of module `api/` directories.
 */
export function systemScope(input: { tenantId: string }): ReadScope {
  const tenantId = normalizeId(input?.tenantId)
  if (!tenantId) throw new Error('[internal] systemScope requires a non-empty tenantId')
  return brand({ kind: 'tenant', tenantId, organizations: { kind: 'all' } })
}

systemScope.allTenants = function allTenants(): ReadScope {
  return brand({ kind: 'allTenants', organizations: { kind: 'all' } })
}

/**
 * Scope for a read that follows a record the caller already authorized (a document's
 * history, a deal's stage log, a command's own scope). Takes the record's tenant and
 * organization: an explicit `null` organization reads the whole tenant, a blank tenant or a
 * blank organization id gives `none`. It never produces `allTenants`.
 */
export function recordReadScope(input: { tenantId: string | null; organizationId: string | null }): ReadScope {
  const tenantId = normalizeId(input?.tenantId)
  if (!tenantId) return brand(NONE_SCOPE_DATA)
  if (input.organizationId === null) return brand({ kind: 'tenant', tenantId, organizations: { kind: 'all' } })
  const organizationId = normalizeId(input.organizationId)
  if (!organizationId) return brand(NONE_SCOPE_DATA)
  return brand({ kind: 'tenant', tenantId, organizations: { kind: 'some', ids: [organizationId] } })
}

export function isNoneScope(scope: ReadScopeData): boolean {
  return normalizeReadScopeData(scope).kind === 'none'
}

/**
 * Adds the scope's WHERE predicate to a Kysely query. `none` adds `false`, so the query
 * returns no rows; callers may skip the query with `isNoneScope` instead.
 */
export function applyReadScopeToKysely<Q extends ReadScopeWhereable<Q>>(
  query: Q,
  scope: ReadScopeData,
  columns: ReadScopeKyselyColumns,
): Q {
  const data = normalizeReadScopeData(scope)
  if (data.kind === 'none') return query.where(sql<boolean>`false`)
  let current = query
  if (data.kind === 'tenant') current = current.where(columns.tenantColumn, '=', data.tenantId)
  if (data.organizations.kind === 'some') {
    const ids = data.organizations.ids
    current = ids.length === 1
      ? current.where(columns.organizationColumn, '=', ids[0])
      : current.where(columns.organizationColumn, 'in', [...ids])
  }
  return current
}

/**
 * Builds the MikroORM filter for the scope. `none` yields `{ id: { $in: [] } }`, which
 * matches no rows. Merge the result into the entity filter; the scope argument of
 * `findWithDecryption` is not a WHERE filter and must not stand in for it.
 */
export function readScopeToMikroFilter(
  scope: ReadScopeData,
  fields: ReadScopeMikroFields,
): Record<string, unknown> {
  const data = normalizeReadScopeData(scope)
  if (data.kind === 'none') return { id: { $in: [] } }
  const filter: Record<string, unknown> = {}
  if (data.kind === 'tenant') filter[fields.tenantField] = data.tenantId
  if (data.organizations.kind === 'some') {
    const ids = data.organizations.ids
    filter[fields.organizationField] = ids.length === 1 ? ids[0] : { $in: [...ids] }
  }
  return filter
}
