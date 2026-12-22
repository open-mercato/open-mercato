import { isFieldGroupable, type Dataset, type DatasetField, type ReportDefinition } from '@open-mercato/shared/modules/reports/dsl'
import type { ExecutionResult } from './execute'
import { enumLabelKey as dictionaryLabelKey } from './fk-labels'

/**
 * Distinct values of one dataset field for dashboard filter pickers
 * (spec 5 §3): a single-dimension SQL aggregate with a row count, capped at
 * 200 values.
 */

export const DISTINCT_VALUES_MAX = 200

export type DistinctValue = { value: string | number | boolean | null; label: string | null; labelKey?: string; count: number | null }

type GroupedDefinition = Extract<ReportDefinition, { type: 'grouped' }> & { limit: number }

const TEXT_SEARCH_KINDS = new Set<DatasetField['kind']>(['text'])

export function buildDistinctValuesDefinition(
  dataset: Dataset,
  query: { field: string; search?: string; limit: number },
):
  | { ok: true; definition: GroupedDefinition; clientSearch: string | null }
  | { ok: false; code: 'unknown_field' | 'field_not_groupable' } {
  const field = dataset.fields.find((candidate) => candidate.key === query.field)
  if (!field) return { ok: false, code: 'unknown_field' }
  if (!isFieldGroupable(field) || field.kind === 'date' || field.kind === 'datetime') return { ok: false, code: 'field_not_groupable' }
  const search = query.search?.trim() ? query.search.trim() : null
  const sqlSearch = search && TEXT_SEARCH_KINDS.has(field.kind) ? search : null
  const limit = Math.min(DISTINCT_VALUES_MAX, Math.max(1, query.limit))
  return {
    ok: true,
    clientSearch: search && !sqlSearch ? search : null,
    definition: {
      type: 'grouped',
      fields: [field.key],
      groupBy: [field.key],
      measures: [{ field: field.key, aggregation: 'count', alias: '_count' }],
      filters: sqlSearch ? [{ kind: 'literal', field: field.key, op: 'contains', value: sqlSearch }] : [],
      sort: [{ field: field.key, dir: 'asc' }],
      // Label search filters after the aggregate, so read the full cap.
      limit: search && !sqlSearch ? DISTINCT_VALUES_MAX : limit,
    },
  }
}

function enumLabelKey(field: DatasetField | undefined, value: unknown): string | undefined {
  const options = field && 'options' in field ? (field as { options?: Array<string | number | { value: string | number; labelKey?: string }> }).options : undefined
  const match = options?.find((option) => typeof option === 'object' && option.value === value)
  return typeof match === 'object' ? match.labelKey : undefined
}

/** Shape the aggregate rows: FK labels, enum label keys, optional label search, limit. */
export function readDistinctValues(
  result: Pick<ExecutionResult, 'rows' | 'meta'>,
  fieldKey: string,
  options: { search: string | null; limit: number; field?: DatasetField },
): DistinctValue[] {
  const labels = result.meta.fkLabels ?? {}
  const needle = options.search?.toLowerCase() ?? null
  const out: DistinctValue[] = []
  for (const row of result.rows) {
    if (row._other === true) continue
    const raw = row[fieldKey]
    const value = raw === undefined ? null : typeof raw === 'string' || typeof raw === 'number' || typeof raw === 'boolean' ? raw : raw === null ? null : String(raw)
    const resolved = value !== null && typeof value !== 'boolean'
      ? labels[dictionaryLabelKey(fieldKey, String(value))] ?? labels[String(value)]
      : undefined
    const label = resolved ? resolved : value === null ? null : String(value)
    if (needle && !(label ?? '').toLowerCase().includes(needle)) continue
    const countRaw = row._count
    const count = typeof countRaw === 'number' ? countRaw : countRaw === undefined || countRaw === null ? null : Number(countRaw)
    const labelKey = enumLabelKey(options.field, value)
    out.push({ value, label, ...(labelKey ? { labelKey } : {}), count: Number.isFinite(count) ? count : null })
    if (out.length >= options.limit) break
  }
  return out
}
