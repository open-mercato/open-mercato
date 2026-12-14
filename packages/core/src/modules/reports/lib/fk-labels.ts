import type { Dataset, DatasetEnumField, DatasetJoin, ReportColumnDescriptor } from '@open-mercato/shared/modules/reports/dsl'
import type { QueryEngine } from '@open-mercato/shared/lib/query/types'
import { loadDataset } from './datasets-registry'
import { hasAnyReportFeature } from './feature-access'
import { createDictionarySourceReader, type DictionarySourceReader } from './dictionary-source'

const MAX_VALUES_PER_TARGET = 1000
const LOOKUP_PAGE_SIZE = 100

export type FkLabelContext = {
  dataset: Dataset
  columns: readonly ReportColumnDescriptor[] | undefined
  rows: readonly Record<string, unknown>[]
  userFeatures: ReadonlySet<string>
  userId?: string
  tenantId: string
  organizationId: string
}

type LabelTarget = { join: DatasetJoin & { labelField: string }; target: Dataset; columnKeys: string[] }

/** The join a fk field resolves its labels through, when the dataset declares one with a `labelField`. */
export function findLabelJoin(dataset: Dataset, fieldKey: string): (DatasetJoin & { labelField: string }) | null {
  const field = dataset.fields.find((entry) => entry.key === fieldKey)
  if (!field || field.kind !== 'fk') return null
  const joinTo = (field as { joinTo?: unknown }).joinTo
  if (typeof joinTo !== 'string') return null
  const join = dataset.joins?.find((entry) => entry.id === joinTo)
  if (!join || typeof join.labelField !== 'string' || !join.labelField) return null
  return join as DatasetJoin & { labelField: string }
}

/** Distinct non-empty string values of the given keys, capped. */
export function collectFkValues(rows: readonly Record<string, unknown>[], keys: readonly string[], cap = MAX_VALUES_PER_TARGET): string[] {
  const out = new Set<string>()
  for (const row of rows) {
    for (const key of keys) {
      const value = row[key]
      if (typeof value === 'string' && value.length > 0) out.add(value)
      if (out.size >= cap) return Array.from(out)
    }
  }
  return Array.from(out)
}

/**
 * Resolve display labels for fk columns of a result (F-A11). One batched
 * lookup per fk target dataset, over the returned values only, in the
 * caller's tenant/organization scope with the caller's features and user id
 * (row-level RBAC applies). Targets the viewer cannot see, or whose label
 * field is ACL-protected from the viewer, are skipped — those values keep
 * showing the raw id. Returns a flat `id → label` map. Never throws: a
 * failed lookup only means ids are shown.
 */
export async function resolveFkLabels(queryEngine: QueryEngine, ctx: FkLabelContext): Promise<Record<string, string>> {
  const fkKeys = (ctx.columns ?? []).filter((column) => column.kind === 'fk').map((column) => column.key)
  if (!fkKeys.length || !ctx.rows.length) return {}
  const targets = new Map<string, LabelTarget>()
  for (const key of fkKeys) {
    const join = findLabelJoin(ctx.dataset, key)
    if (!join) continue
    const cacheKey = `${join.dataset}:${join.on.remote}:${join.labelField}`
    const existing = targets.get(cacheKey)
    if (existing) {
      existing.columnKeys.push(key)
      continue
    }
    const target = await loadDataset(join.dataset, ctx.userFeatures)
    if (!target) continue
    const labelAcl = target.fieldAcl?.[join.labelField]
    if (labelAcl?.length && !hasAnyReportFeature(ctx.userFeatures, labelAcl)) continue
    targets.set(cacheKey, { join, target, columnKeys: [key] })
  }
  const labels: Record<string, string> = {}
  await resolveSourceLabels(queryEngine, ctx, fkKeys, labels)
  for (const { join, target, columnKeys } of targets.values()) {
    const values = collectFkValues(ctx.rows, columnKeys)
    for (let index = 0; index < values.length; index += LOOKUP_PAGE_SIZE) {
      const chunk = values.slice(index, index + LOOKUP_PAGE_SIZE)
      try {
        const result = await queryEngine.query(target.entityType, {
          fields: [join.on.remote, join.labelField],
          filters: [{ field: join.on.remote, op: 'in', value: chunk }],
          page: { page: 1, pageSize: LOOKUP_PAGE_SIZE },
          tenantId: ctx.tenantId,
          organizationId: ctx.organizationId,
          extensions: {
            ...(ctx.userId ? { userId: ctx.userId } : {}),
            userFeatures: [...ctx.userFeatures],
          },
        })
        for (const item of result.items as Record<string, unknown>[]) {
          const id = item[join.on.remote]
          const label = item[join.labelField]
          if (typeof id === 'string' && label !== null && label !== undefined && String(label).length > 0) {
            labels[id] = String(label)
          }
        }
      } catch {
        break
      }
    }
  }
  return labels
}

type FkLabelSource = { entityType: string; valueField: string; labelField: string; fallbackLabelField?: string }

/** The `labelSource` of a fk field without a label join (e.g. an owner user id); null otherwise. */
export function findFkLabelSource(dataset: Dataset, fieldKey: string): FkLabelSource | null {
  if (findLabelJoin(dataset, fieldKey)) return null
  const field = dataset.fields.find((entry) => entry.key === fieldKey)
  if (!field || field.kind !== 'fk') return null
  const source = (field as { labelSource?: FkLabelSource }).labelSource
  return source && source.entityType && source.valueField && source.labelField ? source : null
}

/** Pick the display label of a looked-up row: `labelField`, else `fallbackLabelField`. */
export function pickSourceLabel(item: Record<string, unknown>, source: FkLabelSource): string | null {
  for (const key of [source.labelField, source.fallbackLabelField]) {
    if (!key) continue
    const value = item[key]
    if (value !== null && value !== undefined && String(value).trim().length > 0) return String(value).trim()
  }
  return null
}

/**
 * Labels of fk columns that declare a `labelSource` instead of a label join:
 * one batched lookup per source entity over the returned values, in the
 * caller's scope. Written into `labels` under the raw id. Never throws.
 */
async function resolveSourceLabels(
  queryEngine: QueryEngine,
  ctx: FkLabelContext,
  fkKeys: readonly string[],
  labels: Record<string, string>,
): Promise<void> {
  const bySource = new Map<string, { source: FkLabelSource; columnKeys: string[] }>()
  for (const key of fkKeys) {
    const source = findFkLabelSource(ctx.dataset, key)
    if (!source) continue
    const cacheKey = `${source.entityType}:${source.valueField}:${source.labelField}:${source.fallbackLabelField ?? ''}`
    const existing = bySource.get(cacheKey)
    if (existing) existing.columnKeys.push(key)
    else bySource.set(cacheKey, { source, columnKeys: [key] })
  }
  for (const { source, columnKeys } of bySource.values()) {
    const values = collectFkValues(ctx.rows, columnKeys)
    const fields = [source.valueField, source.labelField, ...(source.fallbackLabelField ? [source.fallbackLabelField] : [])]
    for (let index = 0; index < values.length; index += LOOKUP_PAGE_SIZE) {
      const chunk = values.slice(index, index + LOOKUP_PAGE_SIZE)
      try {
        const result = await queryEngine.query(source.entityType, {
          fields,
          filters: [{ field: source.valueField, op: 'in', value: chunk }],
          page: { page: 1, pageSize: LOOKUP_PAGE_SIZE },
          tenantId: ctx.tenantId,
          organizationId: ctx.organizationId,
          extensions: {
            ...(ctx.userId ? { userId: ctx.userId } : {}),
            userFeatures: [...ctx.userFeatures],
          },
        })
        for (const item of result.items as Record<string, unknown>[]) {
          const id = item[source.valueField]
          const label = pickSourceLabel(item, source)
          if (typeof id === 'string' && label) labels[id] = label
        }
      } catch {
        // Labels are cosmetic: a failed lookup shows the raw ids.
        break
      }
    }
  }
}

/** Key of an enum value label inside `meta.fkLabels` (enum values are not unique across fields). */
export function enumLabelKey(field: string, value: string): string {
  return `enum:${field}:${value}`
}

/**
 * Labels for enum columns whose dataset field declares a `labelSource` (a tenant dictionary,
 * for example): one batched lookup per field over the returned values, in the caller's scope.
 * A `dictionary` source reads through `dictionaries` (shared with the run's enum order when the
 * caller passes the same reader). Returned under `enumLabelKey(field, value)` so they travel in
 * `meta.fkLabels`. Never throws.
 */
export async function resolveEnumLabels(
  queryEngine: QueryEngine,
  ctx: FkLabelContext,
  dictionaries?: DictionarySourceReader,
): Promise<Record<string, string>> {
  const labels: Record<string, string> = {}
  if (!ctx.rows.length) return labels
  let reader = dictionaries
  for (const column of ctx.columns ?? []) {
    if (column.kind !== 'enum') continue
    const field = ctx.dataset.fields.find((entry) => entry.key === column.key)
    const source = field && field.kind === 'enum' ? (field as DatasetEnumField).labelSource : undefined
    if (!source) continue
    const values = collectFkValues(ctx.rows, [column.key], LOOKUP_PAGE_SIZE)
    if (!values.length) continue
    if (source.kind === 'dictionary') {
      reader ??= createDictionarySourceReader(queryEngine, ctx)
      const found = await reader.labels(source.dictionaryKey, values)
      for (const [value, label] of found) labels[enumLabelKey(column.key, value)] = label
      continue
    }
    try {
      const result = await queryEngine.query(source.entityType, {
        fields: [source.valueField, source.labelField],
        filters: [
          ...Object.entries(source.where ?? {}).map(([key, value]) => ({ field: key, op: 'eq' as const, value })),
          { field: source.valueField, op: 'in' as const, value: values },
        ],
        page: { page: 1, pageSize: LOOKUP_PAGE_SIZE },
        tenantId: ctx.tenantId,
        organizationId: ctx.organizationId,
        extensions: {
          ...(ctx.userId ? { userId: ctx.userId } : {}),
          userFeatures: [...ctx.userFeatures],
        },
      })
      for (const item of result.items as Record<string, unknown>[]) {
        const value = item[source.valueField]
        const label = item[source.labelField]
        if (typeof value === 'string' && label !== null && label !== undefined && String(label).length > 0) {
          labels[enumLabelKey(column.key, value)] = String(label)
        }
      }
    } catch {
      // Labels are cosmetic: a failed lookup shows the raw values.
    }
  }
  return labels
}
