import type { EntityManager } from '@mikro-orm/postgresql'
import type { CrudCtx } from '@open-mercato/shared/lib/crud/factory'
import { sql } from 'kysely'
import { resolveDetailReadScope } from './detail-read-scope'

type SearchSource = 'eudr_plots' | 'eudr_evidence_submissions' | 'eudr_due_diligence_statements'

type SearchRow = {
  id: string
  tenant_id: string
  organization_id: string
  deleted_at: Date | null
}

export async function matchLabelIds(ctx: CrudCtx, source: SearchSource, pattern: string): Promise<string[]> {
  const scope = resolveDetailReadScope(ctx)
  if (!scope || ctx.organizationIds?.length === 0) return []
  const organizations = typeof scope.organizationFilter === 'string'
    ? [scope.organizationFilter]
    : scope.organizationFilter.$in
  const db = ctx.container.resolve<EntityManager>('em').getKysely<Record<SearchSource, SearchRow>>()
  const label = source === 'eudr_due_diligence_statements'
    ? sql<string>`title`
    : sql<string>`supplier_snapshot ->> 'displayName'`
  const rows = await db.selectFrom(source)
    .select('id')
    .where('tenant_id', '=', scope.tenantId)
    .where('organization_id', 'in', organizations)
    .where('deleted_at', 'is', null)
    .where(label, 'ilike', pattern)
    .execute()
  return rows.map(row => row.id)
}
