import type { Filter, Sort } from '@open-mercato/shared/lib/query/types'

/**
 * Keyset paging for flat lists. The cursor is base64url JSON of the last
 * row's sort values plus its `id` (always the final tiebreaker), and the
 * running offset `o` used as a fallback when a keyset predicate cannot be
 * built (null sort value, custom-field sort).
 */
export type KeysetCursor = { v: unknown[]; id: string; o: number }

export type KeysetSort = { field: string; dir: 'asc' | 'desc' }

export const KEYSET_TIEBREAKER = 'id'

function toBase64Url(text: string): string {
  return Buffer.from(text, 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function fromBase64Url(text: string): string {
  const normalized = text.replace(/-/g, '+').replace(/_/g, '/')
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4)
  return Buffer.from(padded, 'base64').toString('utf8')
}

export function encodeCursor(cursor: KeysetCursor): string {
  return toBase64Url(JSON.stringify(cursor))
}

const MAX_CURSOR_LENGTH = 4096

/** Decode a client cursor; `null` for anything malformed (never throws). */
export function decodeCursor(raw: string | null | undefined): KeysetCursor | null {
  if (!raw || typeof raw !== 'string' || raw.length > MAX_CURSOR_LENGTH) return null
  if (!/^[A-Za-z0-9_-]+$/.test(raw)) return null
  try {
    const parsed = JSON.parse(fromBase64Url(raw)) as unknown
    if (!parsed || typeof parsed !== 'object') return null
    const record = parsed as Record<string, unknown>
    if (!Array.isArray(record.v) || typeof record.id !== 'string' || !record.id) return null
    const offset = typeof record.o === 'number' && Number.isFinite(record.o) && record.o >= 0 ? Math.floor(record.o) : 0
    const values = record.v.map((value) => (value === undefined ? null : value))
    if (values.some((value) => value !== null && typeof value === 'object')) return null
    return { v: values, id: record.id, o: offset }
  } catch {
    return null
  }
}

/** Effective keyset order: the declared sort with `id` appended as the final tiebreaker. */
export function keysetSort(sort: readonly Sort[] | undefined): KeysetSort[] {
  const out: KeysetSort[] = []
  for (const entry of sort ?? []) {
    if (entry.field === KEYSET_TIEBREAKER) continue
    out.push({ field: entry.field, dir: entry.dir === 'desc' ? 'desc' : 'asc' })
  }
  const declaredId = (sort ?? []).find((entry) => entry.field === KEYSET_TIEBREAKER)
  out.push({ field: KEYSET_TIEBREAKER, dir: declaredId?.dir === 'desc' ? 'desc' : 'asc' })
  return out
}

type OrGroupFilter = Filter & { orGroup?: string }

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}/

/** Field kind names a cursor value is checked against (`DatasetFieldKind`). */
export type KeysetFieldKind = string | undefined

/**
 * Whether a cursor value can be compared with a column of `kind` in SQL. A
 * cursor is client input: a value that does not fit its sort column (a
 * non-date for a date, a non-uuid id) would fail in Postgres (500), so the
 * keyset predicate is skipped and paging falls back to the cursor offset.
 */
export function cursorValueFitsKind(value: unknown, kind: KeysetFieldKind): boolean {
  switch (kind) {
    case 'id':
    case 'fk':
      return typeof value === 'string' && UUID_RE.test(value)
    case 'integer':
    case 'float':
    case 'money':
      return (typeof value === 'number' && Number.isFinite(value)) || (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value)))
    case 'date':
    case 'datetime':
      return typeof value === 'string' && ISO_DATE_RE.test(value) && !Number.isNaN(Date.parse(value))
    case 'boolean':
      return typeof value === 'boolean'
    default:
      return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
  }
}

/**
 * Filters selecting rows strictly after `cursor` in `sort` order:
 * `(s1 > v1) OR (s1 = v1 AND s2 > v2) OR … OR (s1 = v1 AND … AND id > id0)`,
 * one OR group per disjunct. Returns `null` when keyset cannot be applied
 * (value count mismatch, a null sort value, a custom-field sort, a value that
 * does not fit its column kind, a non-uuid id): the caller falls back to
 * offset paging with `cursor.o`.
 *
 * With two or more sort keys an extra AND bound on the leading key
 * (`s1 >= v1`, or `<=` for desc) is added. It is implied by the OR groups,
 * but Postgres cannot turn an OR into an index range, so without it a deep
 * page scans every row before the cursor (O(position) per page, quadratic
 * over a streamed export).
 */
export function buildKeysetFilters(
  sort: readonly KeysetSort[],
  cursor: KeysetCursor,
  kindOf: (field: string) => KeysetFieldKind = () => undefined,
): OrGroupFilter[] | null {
  const leading = sort.slice(0, -1)
  if (cursor.v.length !== leading.length) return null
  if (leading.some((entry) => entry.field.startsWith('cf:'))) return null
  if (cursor.v.some((value) => value === null)) return null
  if (!cursorValueFitsKind(cursor.id, kindOf(KEYSET_TIEBREAKER))) return null
  if (leading.some((entry, index) => !cursorValueFitsKind(cursor.v[index], kindOf(entry.field)))) return null
  const values = [...cursor.v, cursor.id]
  const filters: OrGroupFilter[] = []
  sort.forEach((entry, index) => {
    const group = `keyset_${index}`
    for (let prefix = 0; prefix < index; prefix += 1) {
      filters.push({ field: sort[prefix].field, op: 'eq', value: values[prefix], orGroup: group })
    }
    filters.push({ field: entry.field, op: entry.dir === 'desc' ? 'lt' : 'gt', value: values[index], orGroup: group })
  })
  if (sort.length === 1) return filters.map((filter) => ({ field: filter.field, op: filter.op, value: filter.value }))
  const lead = sort[0]
  return [{ field: lead.field, op: lead.dir === 'desc' ? 'lte' : 'gte', value: values[0] }, ...filters]
}

/** Cursor pointing after `row` (the last row of a page). `null` when the row has no id. */
export function cursorAfterRow(sort: readonly KeysetSort[], row: Record<string, unknown>, offset: number): string | null {
  const id = row[KEYSET_TIEBREAKER]
  if (typeof id !== 'string' || !id) return null
  const values = sort.slice(0, -1).map((entry) => {
    const value = row[entry.field]
    if (value instanceof Date) return value.toISOString()
    return value === undefined ? null : value
  })
  return encodeCursor({ v: values, id, o: offset })
}
