import { sql, type RawBuilder } from 'kysely'
import { resolveDetailReadScope } from './detail-read-scope'

type SearchSource = 'eudr_plots' | 'eudr_evidence_submissions' | 'eudr_due_diligence_statements'

export function labelIdFilter(
  ctx: Parameters<typeof resolveDetailReadScope>[0],
  source: SearchSource,
  pattern: string,
): { $in: RawBuilder<string>[] } {
  const scope = resolveDetailReadScope(ctx)
  if (!scope) return { $in: [] }
  const organizationPredicate = scope.organizationFilter === null
    ? sql``
    : sql`and organization_id in (${sql.join(typeof scope.organizationFilter === 'string'
      ? [scope.organizationFilter]
      : scope.organizationFilter.$in)})`
  const label = source === 'eudr_due_diligence_statements'
    ? sql<string>`title`
    : sql<string>`supplier_snapshot ->> 'displayName'`
  const matchingIds = sql<string>`select id from ${sql.table(source)}
    where tenant_id = ${scope.tenantId}
      ${organizationPredicate}
      and deleted_at is null
      and ${label} ilike ${pattern}`
  return { $in: [matchingIds] }
}
