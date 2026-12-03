import test from 'node:test'
import assert from 'node:assert/strict'
import { INDEX_COVERAGE_SOURCES, evaluateIndexCoverage, indexCoverageSql } from '../../perf/scripts/lib/index-coverage.mjs'

const SCOPE = { tenantId: '11111111-1111-4111-8111-111111111111', organizationId: '22222222-2222-4222-8222-222222222222' }

function complete() {
  return INDEX_COVERAGE_SOURCES.map(({ entityId }) => ({ entity_id: entityId, records: '10', indexed: '10', has_tokens: true }))
}

test('coverage SQL is scoped to the tenant and organization', () => {
  const statements = indexCoverageSql(SCOPE).split(' union all ')
  assert.equal(statements.length, INDEX_COVERAGE_SOURCES.length)
  for (const statement of statements) {
    assert.ok(statement.includes(`tenant_id = '${SCOPE.tenantId}'`), statement)
    assert.ok(statement.includes(`organization_id = '${SCOPE.organizationId}'`), statement)
  }
  assert.throws(() => indexCoverageSql({ ...SCOPE, tenantId: "x' or true --" }), /tenantId is not a UUID/)
})

test('a fully indexed dataset passes', () => {
  assert.equal(evaluateIndexCoverage(complete()).ok, true)
})

test('missing index rows, missing tokens or a missing row fail', () => {
  const [entity, ...rest] = complete()
  assert.equal(evaluateIndexCoverage([{ ...entity, indexed: '0' }, ...rest]).ok, false)
  assert.equal(evaluateIndexCoverage([{ ...entity, has_tokens: false }, ...rest]).ok, false)
  assert.equal(evaluateIndexCoverage(rest).ok, false)
})
