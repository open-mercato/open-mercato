import type { EntityManager } from '@mikro-orm/postgresql'

type ReviewRow = {
  id: string
  statement_id: string
  title: string | null
  due_at: Date | string
  total: number | string
}

export async function fetchReviewsDueQueue(
  em: EntityManager,
  scope: { tenantId: string; organizationId: string },
  now: Date,
  limit: number,
) {
  const reviewWindowEnd = new Date(now.getTime() + 30 * 86_400_000)
  // Select the current review before applying the due-date filter. An old
  // overdue review must not reappear when its replacement is still current.
  const rows = await em.getConnection().execute(
    `with latest as (
       select distinct on (statement_id) id, statement_id, tenant_id, organization_id,
              coalesce(review_due_at, assessed_at + interval '1 year') as due_at
         from eudr_risk_assessments
        where tenant_id = ? and organization_id = ? and deleted_at is null
        order by statement_id, assessed_at desc, created_at desc, id desc
     )
     select latest.id, latest.statement_id, latest.due_at, dds.title, count(*) over () as total
       from latest
       join eudr_due_diligence_statements dds on dds.id = latest.statement_id
        and dds.tenant_id = latest.tenant_id and dds.organization_id = latest.organization_id
        and dds.deleted_at is null
      where latest.due_at <= ?
      order by latest.due_at, latest.id
      limit ?`,
    [scope.tenantId, scope.organizationId, reviewWindowEnd, limit],
  ) as ReviewRow[]
  return {
    total: Number(rows[0]?.total ?? 0),
    items: rows.map((row) => ({
      id: row.id,
      label: row.title,
      dueAt: new Date(row.due_at).toISOString(),
      url: `/backend/eudr/statements/${row.statement_id}`,
    })),
  }
}
