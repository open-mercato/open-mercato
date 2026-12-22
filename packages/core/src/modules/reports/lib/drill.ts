import { z } from 'zod'
import type { DateGranularity, FilterExpr } from '@open-mercato/shared/modules/reports/dsl'

/**
 * Drill-down (spec 5 §4): a click on a chart point, table group or metric
 * opens the report with the clicked values as extra, unsaved AND filters,
 * carried in the `?drill=` query parameter as base64url JSON.
 */

export const DRILL_MAX_FILTERS = 10

const drillScalarSchema = z.union([z.string().max(500), z.number().finite(), z.boolean()])

export const drillFilterSchema = z.object({
  field: z.string().min(1).max(200),
  op: z.enum(['eq', 'in', 'is_null', 'gte', 'lte']),
  value: z.union([drillScalarSchema, z.array(drillScalarSchema).max(200), z.null()]).optional(),
})
export type DrillFilter = z.infer<typeof drillFilterSchema>

export const drillFiltersSchema = z.array(drillFilterSchema).max(DRILL_MAX_FILTERS)

function toBase64Url(text: string): string {
  const bytes = new TextEncoder().encode(text)
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function fromBase64Url(encoded: string): string {
  const padded = encoded.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (encoded.length % 4)) % 4)
  const binary = atob(padded)
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0))
  return new TextDecoder().decode(bytes)
}

export function encodeDrill(filters: readonly DrillFilter[]): string {
  return toBase64Url(JSON.stringify(filters.slice(0, DRILL_MAX_FILTERS)))
}

/** Decode a `?drill=` value; malformed input decodes to `[]` (the report runs undrilled). */
export function decodeDrill(encoded: string | null | undefined): DrillFilter[] {
  if (!encoded) return []
  try {
    const parsed = drillFiltersSchema.safeParse(JSON.parse(fromBase64Url(encoded)))
    return parsed.success ? parsed.data : []
  } catch {
    return []
  }
}

/** Drill filters as report filter expressions (`null` values become `is_null`). */
export function drillToFilterExprs(filters: readonly DrillFilter[]): FilterExpr[] {
  return filters.map((filter) => {
    if (filter.op === 'is_null' || filter.value === null || filter.value === undefined) {
      return { kind: 'literal', field: filter.field, op: 'is_null', value: null }
    }
    return { kind: 'literal', field: filter.field, op: filter.op, value: filter.value }
  })
}

/**
 * Drill filters for a clicked result row: one `eq` per group key with a value
 * (`null` group keys drill to `is_null`; ROLLUP subtotal rows drill on
 * their key prefix (`_level` = prefix length); the "Other" bucket and the
 * grand total (`_level = -1`) do not drill).
 */
export function drillFiltersForRow(
  row: Record<string, unknown>,
  groupKeys: readonly string[],
  granularity?: Partial<Record<string, DateGranularity>>,
): DrillFilter[] | null {
  if (row._other === true) return null
  const level = typeof row._level === 'number' ? row._level : 0
  if (level < 0) return null
  const keys = level > 0 ? groupKeys.slice(0, level) : groupKeys
  const out: DrillFilter[] = []
  for (const key of keys) {
    if (!(key in row)) continue
    const value = row[key]
    const bucket = granularity?.[key]
    if (value === null || value === undefined) {
      out.push({ field: key, op: 'is_null' })
    } else if (bucket && (typeof value === 'string' || typeof value === 'number')) {
      const range = dateBucketRange(value, bucket)
      if (range) {
        out.push({ field: key, op: 'gte', value: range.from })
        out.push({ field: key, op: 'lte', value: range.to })
      }
    } else if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      out.push({ field: key, op: 'eq', value })
    }
  }
  return out.length ? out : null
}

/** Report page URL for a drill (dashboard params ride along so the report runs with the same parameters). */
export function buildDrillHref(reportId: string, filters: readonly DrillFilter[], params?: Record<string, unknown>): string {
  const search = new URLSearchParams()
  if (filters.length) search.set('drill', encodeDrill(filters))
  if (params && Object.keys(params).length) search.set('params', toBase64Url(JSON.stringify(params)))
  const query = search.toString()
  return `/backend/reports/${encodeURIComponent(reportId)}${query ? `?${query}` : ''}`
}

/** Decode the `?params=` value written by `buildDrillHref`. */
export function decodeDrillParams(encoded: string | null | undefined): Record<string, unknown> {
  if (!encoded) return {}
  try {
    const parsed = JSON.parse(fromBase64Url(encoded))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

/** Inclusive UTC bounds of the date bucket starting at `start`. */
export function dateBucketRange(start: string | number, granularity: DateGranularity): { from: string; to: string } | null {
  const from = new Date(start)
  if (Number.isNaN(from.getTime())) return null
  const end = new Date(from.getTime())
  switch (granularity) {
    case 'day':
      end.setUTCDate(end.getUTCDate() + 1)
      break
    case 'week':
      end.setUTCDate(end.getUTCDate() + 7)
      break
    case 'month':
      end.setUTCMonth(end.getUTCMonth() + 1)
      break
    case 'quarter':
      end.setUTCMonth(end.getUTCMonth() + 3)
      break
    case 'year':
      end.setUTCFullYear(end.getUTCFullYear() + 1)
      break
  }
  return { from: from.toISOString(), to: new Date(end.getTime() - 1).toISOString() }
}

/**
 * Dashboard filter conditions (literal `eq` / `in` and `gte` + `lte` groups)
 * as drill filters, so a drill-down keeps the dashboard filters of the tile.
 */
export function filterExprsToDrill(filters: readonly FilterExpr[]): DrillFilter[] {
  const out: DrillFilter[] = []
  const visit = (filter: FilterExpr) => {
    if (filter.kind === 'group') {
      if (filter.op === 'and') filter.children.forEach(visit)
      return
    }
    if (filter.kind !== 'literal') return
    const value = filter.value
    if ((filter.op === 'eq' || filter.op === 'gte' || filter.op === 'lte') && (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean')) {
      out.push({ field: filter.field, op: filter.op, value })
    } else if (filter.op === 'in' && Array.isArray(value)) {
      const list = value.filter((entry): entry is string | number | boolean => typeof entry === 'string' || typeof entry === 'number' || typeof entry === 'boolean')
      if (list.length) out.push({ field: filter.field, op: 'in', value: list.slice(0, 200) })
    }
  }
  filters.forEach(visit)
  return out
}
