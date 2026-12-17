import type { EntityManager } from '@mikro-orm/postgresql'
import { aggregateGroupBy, aggregateSummary, readFieldValue, type Row } from '../../lib/aggregator'
import type { AggregateDeps, AggregateRequest, AggregateResponse } from '../../lib/sql/aggregate'

/**
 * Test double for `runAggregate`: the legacy in-memory aggregator is the
 * reference oracle for measure semantics (spec: "aggregator.ts stays only if
 * tests still need its measure semantics as a reference oracle"). It
 * ignores filters (the row fixtures are pre-filtered) and records every
 * request so tests can assert what the executor sent.
 */
export const memoryAggregateCalls: AggregateRequest[] = []

type MemoryEm = { __memoryRows: Row[] }

export function memoryDeps(rows: readonly Row[]): AggregateDeps {
  const em: MemoryEm = { __memoryRows: [...rows] }
  return { em: em as unknown as EntityManager, container: { resolve: <T,>() => undefined as T } }
}

function compare(a: unknown, b: unknown): number {
  if (a === b) return 0
  if (a == null) return 1
  if (b == null) return -1
  if (typeof a === 'number' && typeof b === 'number') return a - b
  return String(a).localeCompare(String(b))
}

export async function memoryRunAggregate(deps: AggregateDeps, req: AggregateRequest): Promise<AggregateResponse> {
  memoryAggregateCalls.push(req)
  const source = ((deps.em as unknown as MemoryEm).__memoryRows ?? []).slice(0, req.sampleRows ?? undefined)
  const measures = req.measures.map((m) => ({ field: m.field ?? '', aggregation: m.fn, alias: m.alias }))
  const keys = req.dimensions.map((d) => d.field)
  let rows: Row[] = keys.length
    ? aggregateGroupBy({ rows: source, groupBy: keys, measures })
    : [aggregateSummary({ rows: source, measures })]
  rows = rows.map((row) => {
    const out: Row = {}
    for (const d of req.dimensions) out[d.alias] = row[d.field] ?? null
    for (const m of req.measures) out[m.alias] = row[m.alias] ?? null
    return out
  })
  const sort = [...(req.sort ?? []), ...req.dimensions.map((d) => ({ alias: d.alias, dir: 'asc' as const }))]
  rows.sort((a, b) => {
    for (const entry of sort) {
      const cmp = compare(a[entry.alias], b[entry.alias])
      if (cmp !== 0) return entry.dir === 'desc' ? -cmp : cmp
    }
    return 0
  })
  const limit = req.limit ?? 10_000
  const truncatedGroups = rows.length > limit
  const kept = rows.slice(0, limit)
  const response: AggregateResponse = { rows: kept, groupCount: kept.length, truncatedGroups, mode: req.sampleRows ? 'sample' : 'full' }
  if (req.otherBucket && truncatedGroups) {
    const rest = rows.slice(limit)
    const other: Row = { _other: true }
    for (const d of req.dimensions) other[d.alias] = null
    for (const m of req.measures) {
      other[m.alias] = m.fn === 'count' || m.fn === 'sum'
        ? rest.reduce((sum, row) => sum + Number(row[m.alias] ?? 0), 0)
        : null
    }
    response.otherRow = other
  }
  const currencies: NonNullable<AggregateResponse['currencies']> = {}
  for (const m of req.measures) {
    const field = req.dataset.fields.find((f) => f.key === m.field)
    if (!field || field.kind !== 'money' || !field.currencyField) continue
    if (req.dimensions.some((d) => d.field === field.currencyField)) continue
    if (m.fn === 'count' || m.fn === 'count_distinct') continue
    const codes = new Set<string>()
    for (const row of source) {
      const code = readFieldValue(row, field.currencyField)
      if (typeof code === 'string' && code) codes.add(code.toUpperCase())
    }
    currencies[m.alias] = { codes: Array.from(codes).sort(), mixed: codes.size > 1 }
  }
  if (Object.keys(currencies).length) response.currencies = currencies
  return response
}
