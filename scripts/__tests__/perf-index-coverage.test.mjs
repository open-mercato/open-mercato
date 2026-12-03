import test from 'node:test'
import assert from 'node:assert/strict'
import {
  INDEX_COVERAGE_SOURCES,
  TOKEN_ENTITY_SHARE_MIN,
  evaluateIndexCoverage,
  formatIndexCoverage,
  indexCoverageSql,
  indexTableSizesSql,
  mergeTenantCoverage,
  normalizeTableSizes,
} from '../../perf/scripts/lib/index-coverage.mjs'

const SCOPE = { tenantId: '11111111-1111-4111-8111-111111111111', organizationId: '22222222-2222-4222-8222-222222222222' }

function complete() {
  return INDEX_COVERAGE_SOURCES.map(({ entityId }) => ({ entity_id: entityId, records: '1000', indexed: '1000', missing_index: '0', missing_tokens: '0' }))
}

test('coverage covers every tenant-scoped entity type the seeder writes', () => {
  const ids = INDEX_COVERAGE_SOURCES.map((source) => source.entityId)
  for (const expected of ['customers:customer_entity', 'customers:customer_deal', 'customers:customer_interaction', 'customers:customer_comment', 'customers:customer_address', 'customers:customer_tag_assignment']) {
    assert.ok(ids.includes(expected), expected)
  }
  assert.equal(new Set(ids).size, ids.length)
})

test('coverage SQL is scoped to the tenant and organization and matches rows by id', () => {
  const statements = indexCoverageSql(SCOPE).split(' union all ')
  assert.equal(statements.length, INDEX_COVERAGE_SOURCES.length)
  statements.forEach((statement, index) => {
    const source = INDEX_COVERAGE_SOURCES[index]
    assert.ok(statement.includes(`tenant_id = '${SCOPE.tenantId}'`), statement)
    assert.ok(statement.includes(`organization_id = '${SCOPE.organizationId}'`), statement)
    assert.ok(statement.includes('i.entity_id = b.id::text'), statement)
    assert.equal(statement.includes('from search_tokens t'), source.needsTokens, statement)
    assert.equal(statement.includes('b.deleted_at is null'), source.softDelete, statement)
  })
  assert.throws(() => indexCoverageSql({ ...SCOPE, tenantId: "x' or true --" }), /tenantId is not a UUID/)
})

test('a fully indexed dataset passes', () => {
  const coverage = evaluateIndexCoverage(complete())
  assert.equal(coverage.ok, true)
  assert.equal(coverage.rows[0].tokenEntities, 1000)
  assert.match(formatIndexCoverage(coverage.rows[0]), /^ok {3}customers:customer_entity: records 1000, entity_indexes 1000, records without an index row 0, records with search tokens 1000$/)
})

test('one record without an index row fails even when the counts match', () => {
  const [entity, ...rest] = complete()
  const coverage = evaluateIndexCoverage([{ ...entity, missing_index: '1' }, ...rest])
  assert.equal(coverage.ok, false)
  assert.match(formatIndexCoverage(coverage.rows[0]), /^FAIL/)
})

test('search tokens must exist for nearly every record, not for a single one', () => {
  const [entity, ...rest] = complete()
  const allowed = Math.floor(1000 * (1 - TOKEN_ENTITY_SHARE_MIN))
  assert.equal(evaluateIndexCoverage([{ ...entity, missing_tokens: String(allowed) }, ...rest]).ok, true)
  assert.equal(evaluateIndexCoverage([{ ...entity, missing_tokens: String(allowed + 1) }, ...rest]).ok, false)
  assert.equal(evaluateIndexCoverage([{ ...entity, missing_tokens: '999' }, ...rest]).ok, false)
})

test('a missing result row fails and an empty table passes', () => {
  const [, ...rest] = complete()
  assert.equal(evaluateIndexCoverage(rest).ok, false)
  const empty = complete().map((row) => ({ ...row, records: '0', indexed: '0' }))
  assert.equal(evaluateIndexCoverage(empty).ok, true)
})

test('entity types without token fields ignore the token column', () => {
  const rows = complete().map((row) => (row.entity_id === 'customers:customer_address' ? { ...row, missing_tokens: '1000' } : row))
  const coverage = evaluateIndexCoverage(rows)
  assert.equal(coverage.ok, true)
  assert.equal(coverage.rows.find((row) => row.entityId === 'customers:customer_address').tokenEntities, null)
})

test('one failing background tenant fails the merged coverage', () => {
  const good = evaluateIndexCoverage(complete())
  const [entity, ...rest] = complete()
  const bad = evaluateIndexCoverage([{ ...entity, missing_index: '5' }, ...rest])
  const merged = mergeTenantCoverage([{ label: 'measured', coverage: good }, { label: 'background-1', coverage: bad }])
  assert.equal(merged.ok, false)
  assert.equal(merged.rows, good.rows)
  assert.deepEqual(merged.tenants, [{ label: 'measured', ok: true }, { label: 'background-1', ok: false }])
  assert.equal(merged.failing[0].tenant, 'background-1')
  assert.equal(mergeTenantCoverage([]).ok, false)
  assert.equal(mergeTenantCoverage([{ label: 'measured', coverage: good }]).ok, true)
})

test('index table sizes are read for entity_indexes and search_tokens', () => {
  assert.match(indexTableSizesSql(), /'entity_indexes', 'search_tokens'/)
  assert.deepEqual(normalizeTableSizes([{ table_name: 'search_tokens', heap_bytes: '10', total_bytes: '30', live_rows: '5', dead_rows: '1' }]), [
    { table: 'search_tokens', heapBytes: 10, totalBytes: 30, liveRows: 5, deadRows: 1 },
  ])
})
