import {
  measureAlias,
  type Aggregation,
  type Dataset,
  type DatasetField,
  type DatasetFieldAclMap,
  type ReportColumnDescriptor,
  type ReportDefinition,
} from '@open-mercato/shared/modules/reports/dsl'
import { definitionMeasures, describeMeasure } from './columns'
import { describeRef, describeSummaryFormula, expandFieldRef, summaryFormulasOf } from './authoring'
import type { ExecutionResult } from './execute'

/**
 * Reporting snapshots (spec 8, `2026-12-02-reports-snapshots-and-alerts.md`).
 *
 * A snapshot periodically stores the result rows of an aggregated report
 * (grouped / chart / summary) in `reports_snapshot_rows`. Each snapshot is
 * exposed as the synthetic dataset `reports.snapshot_<id without dashes>`
 * with a `snapshot_at` field plus one field per stored output column, so the
 * normal builder can chart history (date bucketing on `snapshot_at`).
 */

export const SNAPSHOT_DATASET_PREFIX = 'reports.snapshot_'
export const SNAPSHOT_AT_FIELD = 'snapshot_at'
export const SNAPSHOT_ROW_ENTITY_TYPE = 'reports:report_snapshot_row'

const UUID_HEX = /^[0-9a-f]{32}$/

/** Dataset id of a snapshot. Dashes are dropped so the id keeps the `<module>.<entity>` shape. */
export function snapshotDatasetId(snapshotId: string): string {
  return `${SNAPSHOT_DATASET_PREFIX}${snapshotId.replace(/-/g, '').toLowerCase()}`
}

export function isSnapshotDatasetId(datasetId: string | null | undefined): boolean {
  return typeof datasetId === 'string' && parseSnapshotDatasetId(datasetId) !== null
}

/**
 * Dataset picker label: `<translated label> (<id>)` for module datasets; a
 * snapshot dataset carries the snapshot name in `labelKey` and an opaque id,
 * so it shows the name only.
 */
/** A dataset's name for tables and chips: the translated label, the snapshot's own name for snapshot datasets. */
export function datasetDisplayLabel(dataset: { id: string; labelKey: string }, translate: (key: string, fallback: string) => string): string {
  if (isSnapshotDatasetId(dataset.id)) return dataset.labelKey
  return translate(dataset.labelKey, dataset.id)
}

export function datasetOptionLabel(dataset: { id: string; labelKey: string }, translate: (key: string, fallback: string) => string): string {
  if (isSnapshotDatasetId(dataset.id)) return dataset.labelKey
  return `${translate(dataset.labelKey, dataset.id)} (${dataset.id})`
}

/** Snapshot uuid of a snapshot dataset id, or null. */
export function parseSnapshotDatasetId(datasetId: string): string | null {
  if (!datasetId.startsWith(SNAPSHOT_DATASET_PREFIX)) return null
  const hex = datasetId.slice(SNAPSHOT_DATASET_PREFIX.length)
  if (!UUID_HEX.test(hex)) return null
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

function readPositiveInt(name: string, fallback: number): number {
  const raw = process.env[name]
  const n = raw ? Number(raw) : NaN
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback
}

/** Rows stored per capture (`OM_REPORTS_SNAPSHOT_MAX_ROWS`, default 10 000). */
export function readSnapshotMaxRows(): number {
  return readPositiveInt('OM_REPORTS_SNAPSHOT_MAX_ROWS', 10_000)
}

/** Rows a snapshot-dataset run reads (`OM_REPORTS_SNAPSHOT_READ_CAP`, default 200 000). */
export function readSnapshotReadCap(): number {
  return readPositiveInt('OM_REPORTS_SNAPSHOT_READ_CAP', 200_000)
}

/** Snapshot definitions per organization (`OM_REPORTS_SNAPSHOT_MAX_PER_ORG`, default 50). */
export function readSnapshotMaxPerOrg(): number {
  return readPositiveInt('OM_REPORTS_SNAPSHOT_MAX_PER_ORG', 50)
}

/** Rows captured before this instant are past retention. */
export function snapshotRetentionCutoff(now: Date, retentionDays: number): Date {
  const days = Math.max(1, Math.floor(retentionDays))
  return new Date(now.getTime() - days * 24 * 60 * 60 * 1000)
}

export type SnapshotableType = 'grouped' | 'chart' | 'summary'

/** Snapshots store aggregated reports with a fixed column set (pivot columns are data-driven). */
export function isSnapshotableDefinition(definition: ReportDefinition): definition is Extract<ReportDefinition, { type: SnapshotableType }> {
  return definition.type === 'grouped' || definition.type === 'chart' || definition.type === 'summary'
}

/** Field key of a stored column: `[a-z0-9_]` only (join refs like `customer.name` become `customer_name`). */
export function snapshotFieldKey(columnKey: string): string {
  const key = columnKey.toLowerCase().replace(/[^a-z0-9_]/g, '_').replace(/^_+/, '')
  return key.length > 0 && /^[a-z]/.test(key) ? key : `c_${key}`
}

export type SnapshotColumn = {
  /** Output column key of the source report. */
  sourceKey: string
  /** Field key in the snapshot dataset / stored row. */
  fieldKey: string
  role: 'dimension' | 'measure'
  descriptor: ReportColumnDescriptor
  /** Features of the source field ACL (any-of); undefined = unrestricted. */
  acl?: string[]
}

function groupKeysOf(definition: Extract<ReportDefinition, { type: SnapshotableType }>): string[] {
  if (definition.type === 'summary') return []
  if (definition.type === 'grouped') return definition.groupBy
  if (definition.groupBy && definition.groupBy.length > 0) return definition.groupBy
  return definition.chart.xField ? [definition.chart.xField] : []
}

/**
 * ACL of a column derived from `paths`. With no restricted path the column is
 * open; with exactly one it inherits that list. Two or more restricted paths
 * cannot be expressed as one any-of list, so the column is left out (`null`).
 */
function aclForPaths(paths: readonly string[], fieldAcl: DatasetFieldAclMap | undefined): string[] | undefined | null {
  const restricted = paths.map((path) => fieldAcl?.[path]).filter((list): list is string[] => Array.isArray(list) && list.length > 0)
  if (restricted.length === 0) return undefined
  const first = JSON.stringify([...restricted[0]].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)))
  if (restricted.every((list) => JSON.stringify([...list].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) === first)) return [...restricted[0]]
  return null
}

/**
 * Columns a capture stores: group keys, measures, then summary formulas.
 * Field keys are made unique; columns whose ACL cannot be inherited are dropped.
 */
export function snapshotColumns(definition: ReportDefinition, sourceDataset: Dataset): SnapshotColumn[] {
  if (!isSnapshotableDefinition(definition)) return []
  const out: SnapshotColumn[] = []
  const used = new Set<string>([SNAPSHOT_AT_FIELD])
  const uniqueKey = (key: string) => {
    let candidate = snapshotFieldKey(key)
    let n = 2
    while (used.has(candidate)) candidate = `${snapshotFieldKey(key)}_${n++}`
    used.add(candidate)
    return candidate
  }
  const granularity = definition.type === 'summary' ? {} : definition.granularity ?? {}
  for (const key of groupKeysOf(definition)) {
    const acl = aclForPaths(expandFieldRef(definition, key), sourceDataset.fieldAcl)
    if (acl === null) continue
    let descriptor = describeRef(sourceDataset, key, definition)
    if (granularity[key]) descriptor = { ...descriptor, kind: 'date', granularity: granularity[key] }
    out.push({ sourceKey: key, fieldKey: uniqueKey(key), role: 'dimension', descriptor, ...(acl ? { acl } : {}) })
  }
  const measures = definitionMeasures(definition)
  const seen = new Set<string>()
  let measureAclRestricted = false
  for (const measure of measures) {
    const alias = measureAlias(measure)
    if (seen.has(alias)) continue
    seen.add(alias)
    const acl = aclForPaths(measure.field ? expandFieldRef(definition, measure.field) : [], sourceDataset.fieldAcl)
    if (acl !== undefined) measureAclRestricted = true
    if (acl === null) continue
    out.push({ sourceKey: alias, fieldKey: uniqueKey(alias), role: 'measure', descriptor: describeMeasure(sourceDataset, measure, alias), ...(acl ? { acl } : {}) })
  }
  if (!measureAclRestricted) {
    for (const formula of summaryFormulasOf(definition)) {
      out.push({ sourceKey: formula.alias, fieldKey: uniqueKey(formula.alias), role: 'measure', descriptor: describeSummaryFormula(formula) })
    }
  }
  return out
}

const NUMERIC_AGGREGATIONS: Aggregation[] = ['sum', 'avg', 'min', 'max', 'count']
const CATEGORY_AGGREGATIONS: Aggregation[] = ['count', 'count_distinct']

function snapshotFieldOf(column: SnapshotColumn): DatasetField {
  const descriptor = column.descriptor
  const kind = descriptor.kind === 'pivot_cell' || descriptor.kind === 'fk' || descriptor.kind === 'custom_field' || descriptor.kind === 'json' || descriptor.kind === 'id'
    ? 'text'
    : descriptor.kind
  const numeric = kind === 'integer' || kind === 'float' || kind === 'money'
  const field: DatasetField = {
    key: column.fieldKey,
    labelKey: descriptor.labelKey ?? descriptor.label ?? column.sourceKey,
    kind,
    aggregations: numeric ? NUMERIC_AGGREGATIONS : CATEGORY_AGGREGATIONS,
  }
  if (descriptor.format) field.format = descriptor.format
  if (kind === 'money' && descriptor.currency) field.currency = descriptor.currency
  if (kind === 'enum' && descriptor.options) (field as DatasetField & { options?: typeof descriptor.options }).options = descriptor.options
  return field
}

export type SnapshotDatasetInput = {
  snapshotId: string
  name: string
  definition: ReportDefinition
  sourceDataset: Dataset
}

/**
 * The synthetic dataset of a snapshot. Visibility follows the source dataset
 * (`requiredFeatures`) and the source report's folder (checked by the
 * resolver); each stored column keeps its source field ACL.
 */
export function buildSnapshotDataset(input: SnapshotDatasetInput): Dataset {
  const columns = snapshotColumns(input.definition, input.sourceDataset)
  const fieldAcl: DatasetFieldAclMap = {}
  for (const column of columns) if (column.acl) fieldAcl[column.fieldKey] = column.acl
  return {
    id: snapshotDatasetId(input.snapshotId),
    moduleId: 'reports',
    labelKey: input.name,
    descriptionKey: 'reports.snapshots.datasetDescription',
    entityType: SNAPSHOT_ROW_ENTITY_TYPE as Dataset['entityType'],
    ...(input.sourceDataset.requiredFeatures?.length ? { requiredFeatures: [...input.sourceDataset.requiredFeatures] } : {}),
    fields: [
      {
        key: SNAPSHOT_AT_FIELD,
        labelKey: 'reports.snapshots.fields.snapshotAt',
        kind: 'datetime',
        aggregations: ['count', 'count_distinct', 'min', 'max'],
      },
      ...columns.map(snapshotFieldOf),
    ],
    ...(Object.keys(fieldAcl).length ? { fieldAcl } : {}),
    defaultSort: [{ field: SNAPSHOT_AT_FIELD, dir: 'desc' }],
    rowScope: 'organization',
  }
}

/**
 * Rows to store from one capture: innermost groups only (ROLLUP subtotals,
 * the grand total and the "Other" row are derivable / not real groups), fk
 * values replaced by their display label, capped at `cap` rows.
 */
export function captureRowsFromResult(
  result: Pick<ExecutionResult, 'rows' | 'meta'>,
  columns: readonly SnapshotColumn[],
  cap: number,
): { rows: Record<string, unknown>[]; truncated: boolean } {
  const fkLabels = result.meta.fkLabels ?? {}
  const out: Record<string, unknown>[] = []
  let truncated = false
  for (const row of result.rows) {
    if (typeof row._level === 'number' && row._level !== 0) continue
    if (row._other === true) continue
    if (out.length >= cap) {
      truncated = true
      break
    }
    const stored: Record<string, unknown> = {}
    for (const column of columns) {
      let value = row[column.sourceKey]
      if (column.descriptor.kind === 'fk' && typeof value === 'string') value = fkLabels[value] ?? value
      stored[column.fieldKey] = value === undefined ? null : value
    }
    out.push(stored)
  }
  return { rows: out, truncated }
}
