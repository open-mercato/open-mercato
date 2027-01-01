import type { Kysely } from 'kysely'
import { sql } from 'kysely'
import { parseBooleanFromUnknown } from '@open-mercato/shared/lib/boolean'
import type { CrudCtx } from '@open-mercato/shared/lib/crud/factory'
import { resolveAuthorizedCrudReadScope } from '../lib/authorizedOrgScope'

type ResourceCountDatabase = {
  resources_resources: {
    resource_type_id: string | null
    deleted_at: Date | null
    tenant_id: string | null
    organization_id: string | null
  }
}

type KyselyCapableEntityManager = { getKysely: () => Kysely<ResourceCountDatabase> }

type ResourceTypeCountContext = Pick<
  CrudCtx,
  'container' | 'auth' | 'organizationScope' | 'organizationIds' | 'selectedOrganizationId'
> & { query?: { withResourceCounts?: unknown } }

type ResourceTypeListPayload = { items?: unknown } | null | undefined

type ResourceCountRow = { resource_type_id: string | null; count: string | number }

export async function attachResourceTypeCounts(
  payload: ResourceTypeListPayload,
  ctx: ResourceTypeCountContext,
): Promise<void> {
  // Resource counts are opt-in: only callers that render the count (the
  // resource-types admin table and its delete gate) pass `withResourceCounts`.
  // Select/filter callers (resource dropdowns, group labels) skip the scan
  // entirely so ordinary type lookups no longer pay an O(resources) cost.
  if (!parseBooleanFromUnknown(ctx.query?.withResourceCounts)) return

  const items = Array.isArray(payload?.items)
    ? (payload!.items as Array<Record<string, unknown>>)
    : []
  if (!items.length) return

  const typeIds = items
    .map((item) => (typeof item.id === 'string' ? item.id : null))
    .filter((id): id is string => typeof id === 'string' && id.length > 0)
  if (!typeIds.length) return

  const readScope = resolveAuthorizedCrudReadScope(ctx)
  if (!readScope) {
    for (const item of items) {
      if (typeof item.id !== 'string') continue
      item.resourceCount = 0
    }
    return
  }

  const db = (ctx.container.resolve('em') as unknown as KyselyCapableEntityManager).getKysely()
  let query = db
    .selectFrom('resources_resources')
    .select(['resource_type_id', sql<string>`count(*)`.as('count')])
    .where('resource_type_id', 'in', typeIds)
    .where('deleted_at', 'is', null)
    .where('tenant_id', '=', readScope.tenantId)
  if (readScope.organizationIds !== null) {
    query = query.where('organization_id', 'in', readScope.organizationIds)
  }
  const rows = (await query.groupBy('resource_type_id').execute()) as ResourceCountRow[]

  const countMap = new Map<string, number>()
  for (const row of rows) {
    if (typeof row.resource_type_id !== 'string') continue
    const count = typeof row.count === 'string' ? Number.parseInt(row.count, 10) : Number(row.count)
    countMap.set(row.resource_type_id, Number.isFinite(count) ? count : 0)
  }
  for (const item of items) {
    if (typeof item.id !== 'string') continue
    item.resourceCount = countMap.get(item.id) ?? 0
  }
}
