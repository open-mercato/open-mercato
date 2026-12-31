import type { Dataset, DatasetEnumField, EnumOrderSource } from '@open-mercato/shared/modules/reports/dsl'
import { SortDir, type QueryEngine } from '@open-mercato/shared/lib/query/types'
import type { AggregateDimensionOrder } from './sql/aggregate'
import { createDictionarySourceReader, type DictionarySourceReader } from './dictionary-source'

/**
 * Defined order of enum group keys (spec 2026-12-11 #4). Precedence: the
 * field's `orderSource` (read through the QueryEngine in the run's tenant and
 * organization, with the runner's features), then its static `options`.
 * Read once per run: hosts such as customers pipeline stages emit no change
 * events, so a cross-request cache could not be invalidated on reorder.
 */

const ORDER_PAGE_SIZE = 100
const ORDER_MAX_PAGES = 5

export type EnumOrderScope = {
  tenantId: string
  organizationId: string
  userId?: string
  userFeatures: ReadonlySet<string>
}

function enumFieldOf(dataset: Dataset, key: string): DatasetEnumField | null {
  const field = dataset.fields.find((entry) => entry.key === key)
  return field && field.kind === 'enum' ? (field as DatasetEnumField) : null
}

function staticOptionValues(field: DatasetEnumField): string[] {
  return (field.options ?? []).map((option) => (typeof option === 'object' && option !== null ? String(option.value) : String(option)))
}

/** Dataset fields among `keys` that declare an `orderSource` (what a run will look up). */
export function orderSourcesOf(dataset: Dataset, keys: readonly string[]): Map<string, EnumOrderSource> {
  const out = new Map<string, EnumOrderSource>()
  for (const key of keys) {
    const source = enumFieldOf(dataset, key)?.orderSource
    if (source) out.set(key, source)
  }
  return out
}

/** Whether a field has a defined order (an `orderSource` or static options): `dir: 'defined'` applies to it. */
export function hasDefinedOrder(field: { kind: string; orderSource?: unknown; options?: unknown[] } | undefined): boolean {
  if (!field || field.kind !== 'enum') return false
  return Boolean(field.orderSource) || (Array.isArray(field.options) && field.options.length > 0)
}

type ColumnOrderSource = Exclude<EnumOrderSource, { kind: 'dictionary' }>

async function readOrderedColumn(
  queryEngine: QueryEngine,
  source: ColumnOrderSource,
  scope: EnumOrderScope,
): Promise<string[]> {
  const column = source.kind === 'value' ? source.valueField : 'id'
  const filters = source.kind === 'value'
    ? Object.entries(source.where ?? {}).map(([field, value]) => ({ field, op: 'eq' as const, value }))
    : []
  const out: string[] = []
  const seen = new Set<string>()
  for (let page = 1; page <= ORDER_MAX_PAGES; page += 1) {
    const result = await queryEngine.query(source.entityType as Parameters<QueryEngine['query']>[0], {
      fields: [column, source.orderField],
      filters,
      sort: [
        { field: source.orderField, dir: SortDir.Asc },
        { field: column, dir: SortDir.Asc },
      ],
      page: { page, pageSize: ORDER_PAGE_SIZE },
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      extensions: {
        ...(scope.userId ? { userId: scope.userId } : {}),
        userFeatures: [...scope.userFeatures],
      },
    })
    const items = result.items as Record<string, unknown>[]
    for (const item of items) {
      const value = item[column]
      if (value === null || value === undefined) continue
      const text = String(value)
      if (seen.has(text)) continue
      seen.add(text)
      out.push(text)
    }
    if (items.length < ORDER_PAGE_SIZE) break
  }
  return out
}

/**
 * Defined order of every enum group key in `keys`, keyed by field. An
 * `orderSource` that cannot be read (entity hidden from the runner, lookup
 * failure) falls back to the static options, else to no order. A `dictionary`
 * source reads through `dictionaries` (shared with the run's enum labels when
 * the caller passes the same reader) and orders by value, like `value`.
 */
export async function resolveEnumOrders(
  queryEngine: QueryEngine,
  dataset: Dataset,
  keys: readonly string[],
  scope: EnumOrderScope,
  dictionaries?: DictionarySourceReader,
): Promise<Map<string, AggregateDimensionOrder>> {
  const out = new Map<string, AggregateDimensionOrder>()
  const memo = new Map<string, Promise<string[] | null>>()
  let reader = dictionaries
  for (const key of new Set(keys)) {
    const field = enumFieldOf(dataset, key)
    if (!field) continue
    const source = field.orderSource
    if (source) {
      let list: string[] | null
      if (source.kind === 'dictionary') {
        reader ??= createDictionarySourceReader(queryEngine, scope)
        list = await reader.orderedValues(source.dictionaryKey)
      } else {
        const memoKey = JSON.stringify(source)
        let pending = memo.get(memoKey)
        if (!pending) {
          pending = readOrderedColumn(queryEngine, source, scope).catch(() => null)
          memo.set(memoKey, pending)
        }
        list = await pending
      }
      if (list && list.length) {
        out.set(key, source.kind === 'foreignKey' ? { kind: 'foreignKey', field: source.field, ids: list } : { kind: 'value', values: list })
        continue
      }
    }
    const options = staticOptionValues(field)
    if (options.length) out.set(key, { kind: 'value', values: options })
  }
  return out
}

/**
 * Comparator lookups from the ranks the aggregate returned for each ordered
 * group key (`foreignKey` orders rank groups, not values): value → lowest
 * rank. Values without a rank sort last.
 */
export function rankLookupsFromRows(
  rows: readonly Record<string, unknown>[],
  aliases: readonly string[],
  rankKey: (alias: string) => string,
): Map<string, (value: unknown) => number> {
  const out = new Map<string, (value: unknown) => number>()
  for (const alias of aliases) {
    const ranks = new Map<string, number>()
    for (const row of rows) {
      const value = row[alias]
      const rank = row[rankKey(alias)]
      if (value === null || value === undefined || typeof rank !== 'number') continue
      const text = String(value)
      const previous = ranks.get(text)
      if (previous === undefined || rank < previous) ranks.set(text, rank)
    }
    out.set(alias, (value) => {
      if (value === null || value === undefined) return Number.MAX_SAFE_INTEGER
      return ranks.get(String(value)) ?? Number.MAX_SAFE_INTEGER - 1
    })
  }
  return out
}

/**
 * Distinct values of `key` in `rows`, in defined order (`rank` from the run's
 * enum order); ties keep their first appearance. Chart "Stack by" series use it.
 */
export function definedOrderValues(
  rows: readonly Record<string, unknown>[],
  key: string,
  rank: (value: unknown) => number,
): string[] {
  const seen = new Map<string, { rank: number; first: number }>()
  for (const row of rows) {
    const value = row[key]
    if (value === null || value === undefined) continue
    const text = String(value)
    if (!seen.has(text)) seen.set(text, { rank: rank(value), first: seen.size })
  }
  return [...seen.entries()]
    .sort(([, a], [, b]) => a.rank - b.rank || a.first - b.first)
    .map(([text]) => text)
}
