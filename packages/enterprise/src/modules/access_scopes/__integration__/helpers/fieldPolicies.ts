import { expect } from '@playwright/test'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { DEAL_ENTITY, type RelationshipTenant } from './relationshipTenant'

/**
 * Field-access helpers for the access scopes field specs (TC-ACCESS-SCOPES-015..017).
 *
 * The deal field binding ships in the test-only `access_scope_fixtures` module: `value_amount`,
 * `probability`, `description`, and `weighted_value` derived from `value_amount` + `probability`.
 * Policies are tenant-wide, so every spec runs in its own `RelationshipTenant`.
 */

export const DEFAULT_MASK = '••••'
export const FIELD_QUERY_DENIED = 'ACCESS_SCOPE_FIELD_QUERY_DENIED'
export const FIELD_READ_ONLY = 'ACCESS_SCOPE_FIELD_READ_ONLY'
export const SELLER_FEATURES = ['customers.deals.view', 'customers.deals.manage']

export type FieldMode = 'read_only' | 'masked' | 'hidden'
export type MaskRule = { kind: 'keep_last'; count: number } | { kind: 'fixed'; text: string }
export type DealRow = Record<string, unknown>

export function revealFeature(field: string, entityId: string = DEAL_ENTITY): string {
  return `access_scopes.fields.${entityId}.${field}.reveal`
}

export function editFeature(field: string, entityId: string = DEAL_ENTITY): string {
  return `access_scopes.fields.${entityId}.${field}.edit`
}

export function compareCodeUnits(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

function camelCase(field: string): string {
  return field.replace(/_([a-z0-9])/g, (_match, character: string) => character.toUpperCase())
}

/** The value of a deal field under its column or camelCase key; `undefined` when neither key is present. */
export function fieldValue(row: DealRow, field: string): unknown {
  if (Object.prototype.hasOwnProperty.call(row, field)) return row[field]
  const camel = camelCase(field)
  return Object.prototype.hasOwnProperty.call(row, camel) ? row[camel] : undefined
}

export function hasField(row: DealRow, field: string): boolean {
  return Object.prototype.hasOwnProperty.call(row, field) || Object.prototype.hasOwnProperty.call(row, camelCase(field))
}

/** The `_access.fields` level of a deal field (column or camelCase key), or null. */
export function accessLevel(row: DealRow, field: string): string | null {
  const meta = row._access
  if (!meta || typeof meta !== 'object') return null
  const fields = (meta as { fields?: Record<string, unknown> }).fields
  if (!fields) return null
  const level = fields[field] ?? fields[camelCase(field)]
  return typeof level === 'string' ? level : null
}

export function hasAccessFields(row: DealRow): boolean {
  const meta = row._access
  return Boolean(meta && typeof meta === 'object' && (meta as { fields?: unknown }).fields)
}

export async function setFieldPolicy(
  tenant: RelationshipTenant,
  field: string,
  defaultAccess: FieldMode,
  options: { maskRule?: MaskRule | null; revealRequiresAction?: boolean } = {},
): Promise<void> {
  const current = await tenant.call('GET', `/api/access_scopes/field-policies?entityId=${encodeURIComponent(DEAL_ENTITY)}`)
  const currentBody = await readJsonSafe<{ items?: Array<{ field: string; updatedAt: string | null }> }>(current)
  expect(current.status(), 'GET /api/access_scopes/field-policies').toBe(200)
  const updatedAt = currentBody?.items?.find((item) => item.field === field)?.updatedAt ?? null
  const response = await tenant.call('PUT', '/api/access_scopes/field-policies', {
    entityId: DEAL_ENTITY,
    field,
    defaultAccess,
    ...(defaultAccess === 'masked' ? { maskRule: options.maskRule ?? null } : {}),
    revealRequiresAction: options.revealRequiresAction ?? false,
    updatedAt,
  })
  const body = await readJsonSafe(response)
  expect(response.status(), `PUT field policy ${field}=${defaultAccess}: ${JSON.stringify(body)}`).toBe(200)
}

export async function clearFieldPolicies(tenant: RelationshipTenant): Promise<void> {
  const current = await tenant.call('GET', `/api/access_scopes/field-policies?entityId=${encodeURIComponent(DEAL_ENTITY)}`)
  const body = await readJsonSafe<{ items?: Array<{ field: string; configured: boolean; updatedAt: string | null }> }>(current)
  for (const item of body?.items ?? []) {
    if (!item.configured) continue
    await tenant.call('DELETE', '/api/access_scopes/field-policies', { entityId: DEAL_ENTITY, field: item.field, updatedAt: item.updatedAt })
      .catch(() => undefined)
  }
}

/** A user scoped grant: `features` in `organizationIds` only, on top of the user ACL. */
export async function grantUserFeatures(
  tenant: RelationshipTenant,
  userId: string,
  features: string[],
  organizationIds: string[] | null,
): Promise<void> {
  const response = await tenant.call('POST', '/api/access_scopes/grants', {
    subjectKind: 'user',
    subjectId: userId,
    featurePatterns: features,
    organizationIds,
  })
  const body = await readJsonSafe<{ id?: string }>(response)
  expect(response.status(), `POST /api/access_scopes/grants: ${JSON.stringify(body)}`).toBe(201)
  tenant.defer(async () => { await tenant.call('DELETE', `/api/access_scopes/grants?id=${body?.id}`) })
}

export async function listDeals(tenant: RelationshipTenant, token: string, ids: string[], extra: Record<string, string> = {}): Promise<DealRow[]> {
  const query = new URLSearchParams({ ids: ids.join(','), pageSize: '100', ...extra })
  const response = await tenant.call('GET', `/api/customers/deals?${query}`, undefined, token)
  const body = await readJsonSafe<{ items?: DealRow[] }>(response)
  expect(response.status(), `GET /api/customers/deals: ${JSON.stringify(body)}`).toBe(200)
  return body?.items ?? []
}

export async function listDeal(tenant: RelationshipTenant, token: string, id: string): Promise<DealRow> {
  const rows = await listDeals(tenant, token, [id])
  const row = rows.find((item) => item.id === id)
  expect(row, `deal ${id} is listed`).toBeTruthy()
  return row as DealRow
}

export async function dealDetail(tenant: RelationshipTenant, token: string, id: string): Promise<DealRow> {
  const response = await tenant.call('GET', `/api/customers/deals/${id}`, undefined, token)
  const body = await readJsonSafe<{ deal?: DealRow }>(response)
  expect(response.status(), `GET /api/customers/deals/${id}`).toBe(200)
  expect(body?.deal, 'detail returns the deal').toBeTruthy()
  return body?.deal as DealRow
}

export async function exportDeals(tenant: RelationshipTenant, token: string, ids: string[]): Promise<DealRow[]> {
  const query = new URLSearchParams({ ids: ids.join(','), format: 'json', exportScope: 'full' })
  const response = await tenant.call('GET', `/api/customers/deals?${query}`, undefined, token)
  const text = await response.text()
  expect(response.status(), `export: ${text.slice(0, 300)}`).toBe(200)
  const parsed: unknown = JSON.parse(text)
  if (Array.isArray(parsed)) return parsed as DealRow[]
  const items = (parsed as { items?: unknown }).items
  return Array.isArray(items) ? items as DealRow[] : []
}
