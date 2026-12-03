const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export const INDEX_COVERAGE_SOURCES = [
  { entityId: 'customers:customer_entity', table: 'customer_entities', needsTokens: true },
  { entityId: 'customers:customer_deal', table: 'customer_deals', needsTokens: true },
  { entityId: 'customers:customer_interaction', table: 'customer_interactions', needsTokens: false },
]

function requireUuid(value, label) {
  if (!UUID_PATTERN.test(String(value))) throw new Error(`[perf] ${label} is not a UUID`)
  return value
}

export function indexCoverageSql({ tenantId, organizationId }) {
  requireUuid(tenantId, 'tenantId')
  requireUuid(organizationId, 'organizationId')
  const scope = `tenant_id = '${tenantId}' and organization_id = '${organizationId}'`
  return INDEX_COVERAGE_SOURCES.map(({ entityId, table }) =>
    `select '${entityId}' as entity_id,`
    + ` (select count(*) from ${table} where ${scope} and deleted_at is null) as records,`
    + ` (select count(*) from entity_indexes where entity_type = '${entityId}' and ${scope} and deleted_at is null) as indexed,`
    + ` exists(select 1 from search_tokens where entity_type = '${entityId}' and ${scope}) as has_tokens`,
  ).join(' union all ')
}

export function evaluateIndexCoverage(databaseRows) {
  const byEntity = new Map(databaseRows.map((row) => [row.entity_id, row]))
  const rows = INDEX_COVERAGE_SOURCES.map(({ entityId, needsTokens }) => {
    const row = byEntity.get(entityId)
    const records = Number(row?.records ?? 0)
    const indexed = Number(row?.indexed ?? 0)
    const hasTokens = Boolean(row?.has_tokens)
    const matches = Boolean(row) && indexed >= records && (!needsTokens || records === 0 || hasTokens)
    return { entityId, records, indexed, needsTokens, hasTokens, matches }
  })
  return { ok: rows.every((row) => row.matches), rows }
}

export function formatIndexCoverage({ entityId, records, indexed, needsTokens, hasTokens, matches }) {
  const tokens = needsTokens ? `, search tokens ${hasTokens ? 'present' : 'missing'}` : ''
  return `${matches ? 'ok  ' : 'FAIL'} ${entityId}: records ${records}, entity_indexes ${indexed}${tokens}`
}

export async function checkIndexCoverage(sut, scope, database) {
  return evaluateIndexCoverage(await sut.psqlJson(indexCoverageSql(scope), { database }))
}
