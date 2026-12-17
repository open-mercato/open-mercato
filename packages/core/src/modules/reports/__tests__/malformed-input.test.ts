/**
 * SEC-05: malformed client input (tampered cursors, non-uuid route ids, huge `in` lists,
 * deep filter trees) must be rejected or ignored before it reaches Postgres, never 500.
 */
import type { EntityManager } from '@mikro-orm/postgresql'
import { buildKeysetFilters, cursorValueFitsKind, type KeysetSort } from '../lib/keyset'
import { isRecordId, loadScopedDashboard, loadScopedEmbed, loadScopedReport } from '../lib/report-access'
import { FILTER_IN_MAX_VALUES, FILTER_TREE_MAX_DEPTH, filterTreeDepth, reportPreviewSchema } from '../data/validators'

const ID = '0f8f6f57-1a2b-4c3d-8e9f-0a1b2c3d4e5f'
const sort: KeysetSort[] = [
  { field: 'created_at', dir: 'desc' },
  { field: 'id', dir: 'desc' },
]
const kindOf = (field: string) => (field === 'created_at' ? 'datetime' : field === 'id' ? 'id' : undefined)

describe('keyset cursor validation', () => {
  it('builds the keyset predicate for a well-formed cursor', () => {
    expect(buildKeysetFilters(sort, { v: ['2026-01-01T00:00:00Z'], id: ID, o: 50 }, kindOf)).not.toBeNull()
  })

  it('falls back to offset paging for a non-uuid id', () => {
    expect(buildKeysetFilters(sort, { v: ['2026-01-01T00:00:00Z'], id: "x' OR 1=1 --", o: 50 }, kindOf)).toBeNull()
    expect(buildKeysetFilters(sort, { v: ['2026-01-01T00:00:00Z'], id: 'zzz', o: 0 }, kindOf)).toBeNull()
  })

  it('falls back to offset paging for a value that does not fit its sort column', () => {
    expect(buildKeysetFilters(sort, { v: ['not-a-date'], id: ID, o: 0 }, kindOf)).toBeNull()
    expect(buildKeysetFilters(sort, { v: ['2026-13-45T99:99'], id: ID, o: 0 }, kindOf)).toBeNull()
  })

  it('checks values by field kind', () => {
    expect(cursorValueFitsKind('2026-01-01', 'date')).toBe(true)
    expect(cursorValueFitsKind('abc', 'date')).toBe(false)
    expect(cursorValueFitsKind(12.5, 'money')).toBe(true)
    expect(cursorValueFitsKind('12.5', 'float')).toBe(true)
    expect(cursorValueFitsKind('abc', 'integer')).toBe(false)
    expect(cursorValueFitsKind(true, 'boolean')).toBe(true)
    expect(cursorValueFitsKind('yes', 'boolean')).toBe(false)
    expect(cursorValueFitsKind(ID, 'fk')).toBe(true)
    expect(cursorValueFitsKind('nope', 'fk')).toBe(false)
    expect(cursorValueFitsKind('anything', 'text')).toBe(true)
  })
})

describe('route id validation', () => {
  const scope = { tenantId: ID, organizationId: ID }

  it('recognises uuids only', () => {
    expect(isRecordId(ID)).toBe(true)
    expect(isRecordId('not-a-uuid')).toBe(false)
    expect(isRecordId(undefined)).toBe(false)
  })

  it('scoped loaders answer null for a non-uuid id without querying', async () => {
    const findOne = jest.fn()
    const em = { findOne } as unknown as EntityManager
    await expect(loadScopedReport(em, 'not-a-uuid', scope)).resolves.toBeNull()
    await expect(loadScopedDashboard(em, 'not-a-uuid', scope)).resolves.toBeNull()
    await expect(loadScopedEmbed(em, 'not-a-uuid', { type: 'report', id: ID }, scope)).resolves.toBeNull()
    await expect(loadScopedEmbed(em, ID, { type: 'dashboard', id: 't1' }, scope)).resolves.toBeNull()
    expect(findOne).not.toHaveBeenCalled()
  })
})

describe('filter schema caps', () => {
  const preview = (filters: unknown[]) =>
    reportPreviewSchema.safeParse({
      datasetId: 'customers.entities',
      definition: { type: 'flat_list', fields: ['id'], filters, sort: [] },
    })

  it('rejects an in list over the cap and accepts one at the cap', () => {
    const ids = (count: number) => Array.from({ length: count }, () => ID)
    expect(preview([{ kind: 'literal', field: 'id', op: 'in', value: ids(FILTER_IN_MAX_VALUES) }]).success).toBe(true)
    expect(preview([{ kind: 'literal', field: 'id', op: 'in', value: ids(70_000) }]).success).toBe(false)
  })

  it('rejects a 2000-deep filter tree without overflowing the stack', () => {
    let nested: unknown = { kind: 'literal', field: 'kind', op: 'eq', value: 'person' }
    for (let i = 0; i < 2000; i++) nested = { kind: 'group', op: 'and', children: [nested] }
    expect(filterTreeDepth(nested)).toBeGreaterThan(FILTER_TREE_MAX_DEPTH)
    expect(preview([nested]).success).toBe(false)
  })

  it('accepts a group tree within the depth limit', () => {
    let nested: unknown = { kind: 'literal', field: 'kind', op: 'eq', value: 'person' }
    for (let i = 1; i < FILTER_TREE_MAX_DEPTH; i++) nested = { kind: 'group', op: 'and', children: [nested] }
    expect(filterTreeDepth(nested)).toBe(FILTER_TREE_MAX_DEPTH)
    expect(preview([nested]).success).toBe(true)
  })
})
