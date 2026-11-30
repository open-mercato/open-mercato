import test from 'node:test'
import assert from 'node:assert/strict'
import { SEARCH_COUNT_SOURCES, checkSearchCounts, compareSearchCounts, sourceCountSql } from '../../perf/scripts/lib/search-counts.mjs'

const SCOPE = { tenantId: '11111111-1111-4111-8111-111111111111', organizationId: '22222222-2222-4222-8222-222222222222' }
const ENTITY_IDS = SEARCH_COUNT_SOURCES.map((source) => source.entityId)

function countsOf(values) {
  return new Map(ENTITY_IDS.map((entityId, index) => [entityId, values[index]]))
}

function fakeSut({ rows, documents, indexUid = `om_${SCOPE.tenantId}` }) {
  const requests = []
  return {
    requests,
    async psqlJson() {
      return ENTITY_IDS.map((entityId, index) => ({ entity_id: entityId, total: rows[index] }))
    },
    async exec(service, [, , script]) {
      requests.push({ service, script })
      if (script.endsWith('/stats')) return { stdout: JSON.stringify({ indexes: { om_other: {}, [indexUid]: {} } }) }
      const index = ENTITY_IDS.findIndex((entityId) => script.includes(entityId))
      return { stdout: JSON.stringify({ total: documents[index] }) }
    },
  }
}

test('source counts are scoped to the measured tenant and organization and skip deleted rows', () => {
  const statements = sourceCountSql(SCOPE).split(' union all ')
  assert.equal(statements.length, 4)
  for (const statement of statements) {
    assert.ok(statement.includes(`s.tenant_id = '${SCOPE.tenantId}'`), statement)
    assert.ok(statement.includes(`s.organization_id = '${SCOPE.organizationId}'`), statement)
    assert.ok(statement.includes('s.deleted_at is null'), statement)
  }
})

test('a scope that is not a UUID is rejected before it reaches SQL', () => {
  assert.throws(() => sourceCountSql({ ...SCOPE, tenantId: "x' or true --" }), /tenantId is not a UUID/)
  assert.throws(() => sourceCountSql({ ...SCOPE, organizationId: undefined }), /organizationId is not a UUID/)
})

test('equal counts pass', () => {
  assert.equal(compareSearchCounts(countsOf([5, 4, 3, 2]), countsOf([5, 4, 3, 2])).ok, true)
})

test('a shortfall or an excess in any record type fails', () => {
  const short = compareSearchCounts(countsOf([5, 4, 3, 2]), countsOf([5, 4, 3, 1]))
  assert.equal(short.ok, false)
  assert.deepEqual(short.rows.filter((row) => !row.matches), [{ entityId: ENTITY_IDS[3], database: 2, documents: 1, matches: false }])
  assert.equal(compareSearchCounts(countsOf([5, 4, 3, 2]), countsOf([6, 4, 3, 2])).ok, false)
})

test('documents are counted in the measured tenant index, filtered by organization', async () => {
  const sut = fakeSut({ rows: ['5', '4', '3', '2'], documents: [5, 4, 3, 2] })
  const result = await checkSearchCounts(sut, SCOPE, 'open-mercato')
  assert.equal(result.ok, true)
  const fetches = sut.requests.filter((request) => request.script.includes('/documents/fetch'))
  assert.equal(fetches.length, 4)
  for (const request of fetches) {
    assert.equal(request.service, 'meilisearch')
    assert.ok(request.script.includes(`/indexes/om_${SCOPE.tenantId}/documents/fetch`), request.script)
    assert.ok(request.script.includes(SCOPE.organizationId), request.script)
  }
})

test('a missing tenant index fails when the database has rows', async () => {
  const sut = fakeSut({ rows: [5, 4, 3, 2], documents: [5, 4, 3, 2], indexUid: 'om_someone_else' })
  const result = await checkSearchCounts(sut, SCOPE, 'open-mercato')
  assert.equal(result.ok, false)
  assert.deepEqual(result.rows.map((row) => row.documents), [0, 0, 0, 0])
})
