import type { Aggregation } from '@open-mercato/shared/modules/reports/dsl'
import { addDecimals, decimalToString, parseDecimal } from '@open-mercato/shared/lib/decimal'
import { hashKey, type Row } from './aggregator'

/** Output key of the pivot "Other" column (columns beyond the cap). */
export const PIVOT_OTHER_COLUMN = '__other__'

const DEFAULT_PIVOT_MAX_COLS = 50

/** Pivot column cap (`OM_REPORTS_PIVOT_MAX_COLS`, default 50). */
export function readPivotMaxCols(): number {
  const raw = process.env.OM_REPORTS_PIVOT_MAX_COLS
  const n = raw ? Number(raw) : NaN
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : DEFAULT_PIVOT_MAX_COLS
}

export function pivotColumnLabel(header: Row): string {
  const values = Object.values(header)
  if (values.length === 0) return '_'
  return values.map((v) => (v === null || v === undefined ? '∅' : String(v))).join('|')
}

function numeric(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'string' && value.trim().length) {
    const n = Number(value)
    return Number.isFinite(n) ? n : null
  }
  return null
}

/** Exact addition: decimal-string money stays an exact string, plain numbers stay numbers. */
function addValues(a: unknown, b: unknown): unknown {
  if (numeric(a) === null) return b ?? null
  if (numeric(b) === null) return a
  if (typeof a === 'number' && typeof b === 'number') return a + b
  const left = parseDecimal(a)
  const right = parseDecimal(b)
  if (!left || !right) return a
  return decimalToString(addDecimals(left, right))
}

export type PivotGroupsInput = {
  /** One row per (row keys × col keys) group from the SQL aggregate. */
  groups: readonly Row[]
  rowKeys: readonly string[]
  colKeys: readonly string[]
  valueAlias: string
  aggregation: Aggregation
  maxCols: number
  /** Order headers (e.g. declared enum order); receives and returns key rows. */
  sortRowHeaders?: (headers: Row[]) => Row[]
  sortColHeaders?: (headers: Row[]) => Row[]
}

export type PivotGroupsResult = {
  rows: Row[]
  /** Value column keys in display order (`__other__` last when present). */
  columns: string[]
  hasOtherColumn: boolean
}

/**
 * Pivot pre-aggregated groups into wide rows. Every (row, col) group is one
 * cell, so no re-aggregation happens here except for the "Other" column:
 * when more than `maxCols` column headers exist, the columns with the
 * largest absolute totals are kept and the rest fold into `__other__`
 * (summed for `count` / `sum`, `null` otherwise — not derivable).
 */
export function pivotGroupRows(input: PivotGroupsInput): PivotGroupsResult {
  const rowHeaders = new Map<string, Row>()
  const colHeaders = new Map<string, Row>()
  const colTotals = new Map<string, number>()
  const cells = new Map<string, unknown>()
  const pick = (row: Row, keys: readonly string[]): Row => {
    const out: Row = {}
    for (const key of keys) out[key] = row[key] ?? null
    return out
  }
  for (const group of input.groups) {
    const rk = hashKey(group, input.rowKeys)
    const ck = hashKey(group, input.colKeys)
    if (!rowHeaders.has(rk)) rowHeaders.set(rk, pick(group, input.rowKeys))
    if (!colHeaders.has(ck)) colHeaders.set(ck, pick(group, input.colKeys))
    const value = group[input.valueAlias] ?? null
    cells.set(`${rk}\u0000${ck}`, value)
    colTotals.set(ck, (colTotals.get(ck) ?? 0) + Math.abs(numeric(value) ?? 0))
  }

  let colEntries = Array.from(colHeaders.entries())
  let otherHashes = new Set<string>()
  if (colEntries.length > input.maxCols) {
    const ranked = [...colEntries].sort((a, b) => (colTotals.get(b[0]) ?? 0) - (colTotals.get(a[0]) ?? 0))
    const keep = new Set(ranked.slice(0, input.maxCols).map(([hash]) => hash))
    otherHashes = new Set(ranked.slice(input.maxCols).map(([hash]) => hash))
    colEntries = colEntries.filter(([hash]) => keep.has(hash))
  }
  const orderedCols = input.sortColHeaders
    ? input.sortColHeaders(colEntries.map(([, header]) => header)).map((header) => [hashKey(header, input.colKeys), header] as const)
    : colEntries
  const orderedRows = input.sortRowHeaders
    ? input.sortRowHeaders(Array.from(rowHeaders.values()))
    : Array.from(rowHeaders.values())

  const additive = input.aggregation === 'count' || input.aggregation === 'sum'
  const hasOtherColumn = otherHashes.size > 0
  const rows: Row[] = orderedRows.map((header) => {
    const rk = hashKey(header, input.rowKeys)
    const wide: Row = { ...header }
    for (const [ck, colHeader] of orderedCols) {
      wide[pivotColumnLabel(colHeader)] = cells.get(`${rk}\u0000${ck}`) ?? null
    }
    if (hasOtherColumn) {
      let other: unknown = null
      if (additive) {
        for (const ck of otherHashes) {
          const cell = cells.get(`${rk}\u0000${ck}`)
          if (cell !== undefined && cell !== null) other = addValues(other, cell)
        }
      }
      wide[PIVOT_OTHER_COLUMN] = other
    }
    return wide
  })
  const columns = orderedCols.map(([, header]) => pivotColumnLabel(header))
  if (hasOtherColumn) columns.push(PIVOT_OTHER_COLUMN)
  return { rows, columns, hasOtherColumn }
}
