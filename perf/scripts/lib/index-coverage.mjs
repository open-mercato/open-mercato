const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export const TOKEN_ENTITY_SHARE_MIN = 0.99

export const INDEX_COVERAGE_SOURCES = [
  { entityId: 'customers:customer_entity', table: 'customer_entities', softDelete: true, needsTokens: true },
  { entityId: 'customers:customer_person_profile', table: 'customer_people', softDelete: false, needsTokens: true },
  { entityId: 'customers:customer_company_profile', table: 'customer_companies', softDelete: false, needsTokens: true },
  { entityId: 'customers:customer_deal', table: 'customer_deals', softDelete: true, needsTokens: true },
  { entityId: 'customers:customer_comment', table: 'customer_comments', softDelete: true, needsTokens: true },
  { entityId: 'customers:customer_interaction', table: 'customer_interactions', softDelete: true, needsTokens: false },
  { entityId: 'customers:customer_address', table: 'customer_addresses', softDelete: false, needsTokens: false },
  { entityId: 'customers:customer_deal_stage_transition', table: 'customer_deal_stage_transitions', softDelete: true, needsTokens: false },
  { entityId: 'customers:customer_person_company_link', table: 'customer_person_company_links', softDelete: true, needsTokens: false },
  { entityId: 'customers:customer_tag_assignment', table: 'customer_tag_assignments', softDelete: false, needsTokens: false },
]

export const INDEX_TABLES = ['entity_indexes', 'search_tokens']

function requireUuid(value, label) {
  if (!UUID_PATTERN.test(String(value))) throw new Error(`[perf] ${label} is not a UUID`)
  return value
}

export function indexCoverageSql({ tenantId, organizationId }) {
  requireUuid(tenantId, 'tenantId')
  requireUuid(organizationId, 'organizationId')
  const scope = (alias) => `${alias}.tenant_id = '${tenantId}' and ${alias}.organization_id = '${organizationId}'`
  return INDEX_COVERAGE_SOURCES.map(({ entityId, table, softDelete, needsTokens }) => {
    const live = `${scope('b')}${softDelete ? ' and b.deleted_at is null' : ''}`
    const missingIndex = `select count(*) from ${table} b where ${live} and not exists (select 1 from entity_indexes i where i.entity_type = '${entityId}' and i.entity_id = b.id::text and i.deleted_at is null)`
    const missingTokens = needsTokens
      ? `select count(*) from ${table} b where ${live} and not exists (select 1 from search_tokens t where t.entity_type = '${entityId}' and t.entity_id = b.id::text)`
      : 'select 0'
    return `select '${entityId}' as entity_id,`
      + ` (select count(*) from ${table} b where ${live}) as records,`
      + ` (select count(*) from entity_indexes i where i.entity_type = '${entityId}' and ${scope('i')} and i.deleted_at is null) as indexed,`
      + ` (${missingIndex}) as missing_index,`
      + ` (${missingTokens}) as missing_tokens`
  }).join(' union all ')
}

export function evaluateIndexCoverage(databaseRows) {
  const byEntity = new Map(databaseRows.map((row) => [row.entity_id, row]))
  const rows = INDEX_COVERAGE_SOURCES.map(({ entityId, needsTokens }) => {
    const row = byEntity.get(entityId)
    const records = Number(row?.records ?? 0)
    const indexed = Number(row?.indexed ?? 0)
    const missingIndex = Number(row?.missing_index ?? records)
    const missingTokens = needsTokens ? Number(row?.missing_tokens ?? records) : 0
    const tokenEntities = needsTokens ? records - missingTokens : null
    const tokensOk = !needsTokens || records === 0 || tokenEntities >= records * TOKEN_ENTITY_SHARE_MIN
    const matches = Boolean(row) && missingIndex === 0 && tokensOk
    return { entityId, records, indexed, missingIndex, needsTokens, tokenEntities, matches }
  })
  return { ok: rows.every((row) => row.matches), rows }
}

export function formatIndexCoverage({ entityId, records, indexed, missingIndex, needsTokens, tokenEntities, matches }) {
  const tokens = needsTokens ? `, records with search tokens ${tokenEntities}` : ''
  return `${matches ? 'ok  ' : 'FAIL'} ${entityId}: records ${records}, entity_indexes ${indexed}, records without an index row ${missingIndex}${tokens}`
}

export async function checkIndexCoverage(sut, scope, database) {
  return evaluateIndexCoverage(await sut.psqlJson(indexCoverageSql(scope), { database }))
}

export function indexTableSizesSql() {
  const names = INDEX_TABLES.map((name) => `'${name}'`).join(', ')
  return 'select c.relname as table_name, pg_relation_size(c.oid) as heap_bytes, pg_total_relation_size(c.oid) as total_bytes,'
    + ' s.n_live_tup as live_rows, s.n_dead_tup as dead_rows'
    + ` from pg_class c join pg_stat_user_tables s on s.relid = c.oid where c.relname in (${names}) order by c.relname`
}

export function normalizeTableSizes(databaseRows) {
  return databaseRows.map((row) => ({
    table: row.table_name,
    heapBytes: Number(row.heap_bytes ?? 0),
    totalBytes: Number(row.total_bytes ?? 0),
    liveRows: Number(row.live_rows ?? 0),
    deadRows: Number(row.dead_rows ?? 0),
  }))
}

export async function readIndexTableSizes(sut, database) {
  return normalizeTableSizes(await sut.psqlJson(indexTableSizesSql(), { database }))
}

export function mergeTenantCoverage(tenants) {
  const failing = tenants.flatMap((entry) => entry.coverage.rows.filter((row) => !row.matches).map((row) => ({ tenant: entry.label, ...row })))
  const measured = tenants.find((entry) => entry.label === 'measured') ?? tenants[0] ?? null
  return {
    ok: tenants.length > 0 && tenants.every((entry) => entry.coverage.ok),
    rows: measured ? measured.coverage.rows : [],
    tenants: tenants.map((entry) => ({ label: entry.label, ok: entry.coverage.ok })),
    failing,
  }
}
