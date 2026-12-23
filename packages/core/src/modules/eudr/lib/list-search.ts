import { sql, type RawBuilder } from 'kysely'
import { resolveDetailReadScope } from './detail-read-scope'

type SearchSource = 'eudr_plots' | 'eudr_evidence_submissions' | 'eudr_due_diligence_statements'

export function labelIdFilter(
  ctx: Parameters<typeof resolveDetailReadScope>[0],
  source: SearchSource,
  pattern: string,
): { $in: RawBuilder<string>[] } {
  const scope = resolveDetailReadScope(ctx)
  if (!scope || ctx.organizationIds?.length === 0) return { $in: [] }
  const organizations = typeof scope.organizationFilter === 'string'
    ? [scope.organizationFilter]
    : scope.organizationFilter.$in
  const label = source === 'eudr_due_diligence_statements'
    ? sql<string>`title`
    : sql<string>`supplier_snapshot ->> 'displayName'`
  const matchingIds = sql<string>`select id from ${sql.table(source)}
    where tenant_id = ${scope.tenantId}
      and organization_id in (${sql.join(organizations)})
      and deleted_at is null
      and ${label} ilike ${pattern}`
  return { $in: [matchingIds] }
}
