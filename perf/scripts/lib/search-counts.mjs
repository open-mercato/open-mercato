import { shellQuote } from './exec.mjs'

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export const SEARCH_COUNT_SOURCES = [
  { entityId: 'customers:customer_person_profile', from: 'customer_people r join customer_entities s on s.id = r.entity_id' },
  { entityId: 'customers:customer_company_profile', from: 'customer_companies r join customer_entities s on s.id = r.entity_id' },
  { entityId: 'customers:customer_deal', from: 'customer_deals s' },
  { entityId: 'customers:customer_comment', from: 'customer_comments s' },
]

function requireUuid(value, label) {
  if (!UUID_PATTERN.test(String(value))) throw new Error(`[perf] ${label} is not a UUID`)
  return value
}

export function sourceCountSql({ tenantId, organizationId }) {
  requireUuid(tenantId, 'tenantId')
  requireUuid(organizationId, 'organizationId')
  return SEARCH_COUNT_SOURCES.map(({ entityId, from }) =>
    `select '${entityId}' as entity_id, count(*) as total from ${from} where s.tenant_id = '${tenantId}' and s.organization_id = '${organizationId}' and s.deleted_at is null`,
  ).join(' union all ')
}

export function compareSearchCounts(databaseCounts, documentCounts) {
  const rows = SEARCH_COUNT_SOURCES.map(({ entityId }) => {
    const database = databaseCounts.get(entityId) ?? 0
    const documents = documentCounts.get(entityId) ?? 0
    return { entityId, database, documents, matches: database === documents }
  })
  return { ok: rows.every((row) => row.matches), rows }
}

export function formatSearchCount({ entityId, database, documents, matches }) {
  return `${matches ? 'ok  ' : 'FAIL'} ${entityId}: database ${database}, meilisearch ${documents}`
}

async function meiliRequest(sut, path, body) {
  const payload = body ? ` -H 'Content-Type: application/json' --data ${shellQuote(JSON.stringify(body))}` : ''
  const result = await sut.exec('meilisearch', ['sh', '-c', `curl -fsS -H "Authorization: Bearer $MEILI_MASTER_KEY"${payload} http://127.0.0.1:7700${path}`])
  return JSON.parse(result.stdout)
}

async function countDocuments(sut, { tenantId, organizationId }) {
  const stats = await meiliRequest(sut, '/stats')
  const indexUid = Object.keys(stats.indexes ?? {}).find((uid) => uid.endsWith(`_${tenantId}`))
  const counts = new Map()
  if (!indexUid) return counts
  for (const { entityId } of SEARCH_COUNT_SOURCES) {
    const filter = `_entityId = "${entityId}" AND _organizationId = "${organizationId}"`
    const page = await meiliRequest(sut, `/indexes/${indexUid}/documents/fetch`, { filter, limit: 0 })
    counts.set(entityId, page.total)
  }
  return counts
}

export async function checkSearchCounts(sut, scope, database) {
  const sourceRows = await sut.psqlJson(sourceCountSql(scope), { database })
  const databaseCounts = new Map(sourceRows.map((row) => [row.entity_id, Number(row.total)]))
  return compareSearchCounts(databaseCounts, await countDocuments(sut, scope))
}
