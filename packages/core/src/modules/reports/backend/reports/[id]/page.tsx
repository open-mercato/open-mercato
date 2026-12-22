"use client"

import * as React from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { Button } from '@open-mercato/ui/primitives/button'
import { Input } from '@open-mercato/ui/primitives/input'
import { Textarea } from '@open-mercato/ui/primitives/textarea'
import { Spinner } from '@open-mercato/ui/primitives/spinner'
import { Switch } from '@open-mercato/ui/primitives/switch'
import { apiCall, apiCallOrThrow, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useConfirmDialog } from '@open-mercato/ui/backend/confirm-dialog'
import { ArrowLeft, Play, Save, Trash2, Plus, X, GripVertical, Download, Settings, PanelLeftClose, RefreshCw, CopyPlus } from 'lucide-react'
import { cn } from '@open-mercato/shared/lib/utils'
import { ReportChart } from '../../../widgets/ReportChart'
import { decodeDrill, decodeDrillParams, type DrillFilter } from '../../../lib/drill'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from '@open-mercato/ui/primitives/dialog'
import { Tabs, TabsList, TabsTrigger, TabsContent } from '@open-mercato/ui/primitives/tabs'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@open-mercato/ui/primitives/select'
import {
  DndContext,
  DragOverlay,
  PointerSensor,
  KeyboardSensor,
  useSensor,
  useSensors,
  useDraggable,
  useDroppable,
  MeasuringStrategy,
  pointerWithin,
  rectIntersection,
  type CollisionDetection,
  type DragEndEvent,
  type DragStartEvent,
} from '@dnd-kit/core'
import {
  SortableContext,
  useSortable,
  arrayMove,
  horizontalListSortingStrategy,
  verticalListSortingStrategy,
} from '@dnd-kit/sortable'
import { CSS } from '@dnd-kit/utilities'
import { Alert, AlertDescription } from '@open-mercato/ui/primitives/alert'
import {
  measureAlias,
  type ChartKind,
  type ColumnFormats,
  type DateRangeToken,
  type FieldFormat,
  type FilterOp,
  type MeasureExpr,
  type ReportColumnDescriptor,
  type ReportType,
  type Sort,
} from '@open-mercato/shared/modules/reports/dsl'
import {
  REPORT_TYPES,
  MEASURE_X_CHART_KINDS,
  SINGLE_SERIES_CHART_KINDS,
  defaultDefinition,
  pruneGranularity,
  reconcileChartDefinition,
  setGroupKeyGranularity,
  switchDefinitionType,
  type BuilderChartSpec,
  type BuilderDateRangeFilter,
  type BuilderLiteralFilter,
  type DraftStash,
} from '../../../lib/definition-migrate'
import { ResultTable, buildSeriesLabels, measureLabel, readResultDetails } from './components/ResultView'
import { SortEditor } from './components/SortEditor'
import { resultFieldLabel } from './components/ResultView'
import {
  asBuilderDefinition,
  buildRunRequestBody,
  carryAuthoringExtras,
  computedFieldRows,
  defaultRelativeDateFilter,
  describeRelativeDate,
  parseAuthoringExtras,
  parseAuthoringFilters,
  hasGroupDetails,
  readDetailsParam,
  setConditionalFormat,
  withDetailsParam,
  withExtra,
  type AuthoringDefinition,
  type AuthoringFilter,
} from './components/authoring-helpers'
import { FilterLogicInput, FilterNumberBadge, RelativeDateEditor } from './components/FilterAuthoring'
import { ComputedEditButton, ComputedPaletteSection } from './components/ComputedPalette'
import { CollapsedPanelRail } from '../../../components/CollapsedPanelRail'
import { DuplicateDialog } from '../../../components/DuplicateDialog'
import { ComputedFieldEditorsProvider, useComputedFieldEditors, type ComputedKind } from './components/ComputedFieldEditors'
import { CrossFiltersSection, type DatasetRelationOption, type RelationField } from './components/CrossFiltersSection'
import { GroupedTotalsOptions } from './components/GroupedTotalsOptions'
import { DateGranularitySelect, isDateGroupField } from './components/DateGranularitySelect'
import { ValuesMultiSelect, useDatasetFieldValues, valueOptionKey } from '../../../components/ValuesMultiSelect'
import { isBlankLiteralFilter } from '../../../lib/filter-blank'
import { PerformanceSettings } from './components/PerformanceSettings'
import {
  buildPreviewRequestBody,
  buildRunParams,
  previewParameters,
  buildTypeSwitchMessage,
  filterFieldsByQuery,
  partitionMeasureFields,
  initialRunParamValues,
  hasRunDeepLink,
  reportBackTarget,
  convertValueForOp,
  initialViewMode,
  missingRequiredParams,
} from './components/builder-helpers'
import { ParameterValueInput, parameterLabel } from '../../../widgets/injection/record-embed-host/ParameterValueInput'
import {
  coerceParameterFilterOp,
  compatibleParameters,
  countParameterFilters,
  defaultParameterFilter,
  parameterFilterOps,
  parameterValueSource,
  removeParameterFilters,
  renameParameterFilters,
  undeclaredParameterKeys,
} from './components/parameter-filters'
import { parameterKeysLabel } from '../../../lib/parameter-labels'
import { DetailsTruncationNotice, TruncationNotice } from '../../../widgets/TruncationNotice'
import { useReportsFeatures } from '../../../widgets/useReportsFeatures'
import {
  executionCancelUrl,
  executionResultUrl,
  executionStatusUrl,
  completedExecutionResult,
  pollExecution,
  readExecutionResultPage,
  readFkLabels,
  readRunError,
  readRunTierMeta,
  runErrorMessage,
  type ExecutionResultPage,
  type ExecutionStatusBody,
  type RunError,
  type RunTierMeta,
} from '../../../widgets/run-result'
import { RunTierStatus, TooHeavyNotice } from '../../../widgets/RunTierStatus'
import { queryShapeHash } from '../../../lib/query-shape'
import { pruneConditionalFormats, type OutputColumnsSource } from '../../../lib/conditional-format'
import { datasetDisplayLabel } from '../../../lib/snapshots'
import { readJsonFromLocalStorage, writeJsonToLocalStorage } from '@open-mercato/shared/lib/browser/safeLocalStorage'
import { SearchInput } from '@open-mercato/ui/primitives/search-input'
import { IconButton } from '@open-mercato/ui/primitives/icon-button'
import { FormHeader } from '@open-mercato/ui/backend/forms'
import { defaultMeasureAggregation, measureAggregationOptions, type MeasureFieldGroup } from '../../../lib/authoring'

type Aggregation = MeasureExpr['aggregation']
type ChartType = ChartKind
type SortShape = Sort
type LiteralFilter = BuilderLiteralFilter
type DateRangeFilter = BuilderDateRangeFilter
type FilterShape = AuthoringFilter
type ChartSpec = BuilderChartSpec
type Definition = AuthoringDefinition
type FlatListDef = Extract<Definition, { type: 'flat_list' }>
type GroupedDef = Extract<Definition, { type: 'grouped' }>
type PivotDef = Extract<Definition, { type: 'pivot' }>
type ChartDef = Extract<Definition, { type: 'chart' }>
type SummaryDef = Extract<Definition, { type: 'summary' }>

type ReportDetail = {
  id: string
  name: string
  description: string | null
  type: ReportType
  datasetId: string
  folderId: string
  permission: 'view' | 'edit'
  definition: unknown
  parameters: unknown
  version: number
  lastExecutedAt: string | null
  updatedAt: string | null
}

type EnumOption = string | number | { value: string | number; labelKey?: string }

type DatasetFieldRow = {
  key: string
  labelKey: string
  /** Author label (computed) or qualified joined-field label. */
  label?: string
  /** Field-list group heading (joined dataset label or computed fields); base fields have none. */
  group?: string
  /** Label inside its field-list group (the joined field's own name, without the join prefix). */
  shortLabel?: string
  encrypted?: boolean
  kind: string
  sortable?: boolean
  filterable?: boolean
  aggregations?: Aggregation[]
  /** Present for enum-kind fields when declared inline (not via dictionary). */
  options?: EnumOption[]
  dictionary?: string
}

type ParameterKind = 'string' | 'number' | 'boolean' | 'date' | 'date_range' | 'fk' | 'enum'

type ParameterDef = {
  key: string
  labelKey?: string
  kind: ParameterKind
  defaultValue?: unknown
  required?: boolean
  relatedDatasetId?: string
  options?: Array<string | number>
}

type DatasetDetail = {
  id: string
  moduleId: string
  labelKey: string
  entityType: string
  fields: DatasetFieldRow[]
  hiddenFieldPaths?: string[]
  joins?: Array<{ id: string; labelKey?: string | null; available?: boolean; fields?: DatasetFieldRow[] }>
  relations?: DatasetRelationOption[]
  /** Backend record page of a row (`{id}` placeholder), when the dataset has one. */
  recordHref?: string | null
}

type ReportRunResponse = {
  mode?: 'sync' | 'async'
  executionId?: string
  rows?: Array<Record<string, unknown>>
  total?: number
  meta?: {
    fields?: string[]
    columns?: ReportColumnDescriptor[]
    mixedCurrencyColumns?: string[]
    fkLabels?: Record<string, string>
    truncated?: boolean
    cap?: number
  }
  /** Grouped runs with `details: true`: each group's Details rows. */
  details?: unknown
  error?: { code?: string; message?: string }
}

type PreviewIssue = { path: string; message: string }
type PreviewError = { message: string; issues: PreviewIssue[] }

function readPreviewError(body: unknown, fallback: string): PreviewError {
  const error = body && typeof body === 'object' ? (body as { error?: unknown }).error : undefined
  if (!error || typeof error !== 'object') return { message: fallback, issues: [] }
  const record = error as { message?: unknown; issues?: unknown }
  const issues: PreviewIssue[] = Array.isArray(record.issues)
    ? record.issues
        .map((issue): PreviewIssue | null => {
          if (!issue || typeof issue !== 'object') return null
          const entry = issue as { path?: unknown; message?: unknown }
          if (typeof entry.message !== 'string') return null
          return { path: typeof entry.path === 'string' ? entry.path : '', message: entry.message }
        })
        .filter((issue): issue is PreviewIssue => issue !== null)
    : []
  return { message: typeof record.message === 'string' ? record.message : fallback, issues }
}

const FORMAT_DATE_STYLES = new Set(['short', 'medium', 'long'])

function parseColumnFormats(raw: unknown): ColumnFormats | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const out: ColumnFormats = {}
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!value || typeof value !== 'object') continue
    const entry = value as Record<string, unknown>
    const format: FieldFormat = {}
    if (typeof entry.precision === 'number' && Number.isInteger(entry.precision)) format.precision = entry.precision
    if (typeof entry.dateStyle === 'string' && FORMAT_DATE_STYLES.has(entry.dateStyle)) {
      format.dateStyle = entry.dateStyle as FieldFormat['dateStyle']
    }
    if (entry.percent === true) format.percent = true
    if (entry.compact === true) format.compact = true
    if (Object.keys(format).length > 0) out[key] = format
  }
  return Object.keys(out).length > 0 ? out : undefined
}

const CATEGORICAL_KINDS = new Set(['id', 'text', 'enum', 'boolean', 'fk', 'custom_field', 'date', 'datetime'])
const ALL_AGGREGATIONS: Aggregation[] = ['count', 'count_distinct', 'sum', 'avg', 'min', 'max']
const CHART_TYPES: ChartType[] = ['bar', 'line', 'pie', 'donut', 'area', 'scatter', 'combo', 'funnel']
const STACK_BY_CHART_TYPES: ReadonlySet<ChartType> = new Set<ChartType>(['bar', 'line', 'area'])

function isFieldCategorical(field: DatasetFieldRow): boolean {
  return CATEGORICAL_KINDS.has(field.kind)
}

function asArray<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : []
}

function parseDefinition(raw: unknown, fallbackType: ReportType): Definition {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const columnFormats = parseColumnFormats(obj.columnFormats)
  const parsed = parseDefinitionSlots(obj, fallbackType)
  const extras = parseAuthoringExtras(obj, parsed.type)
  return { ...parsed, ...(columnFormats ? { columnFormats } : {}), ...parseAggregationOptions(obj, parsed.type), ...extras } as Definition
}

function parseAggregationOptions(obj: Record<string, unknown>, type: ReportType): Record<string, unknown> {
  if (type !== 'grouped' && type !== 'chart' && type !== 'pivot') return {}
  const out: Record<string, unknown> = {}
  if (obj.granularity && typeof obj.granularity === 'object' && !Array.isArray(obj.granularity)) out.granularity = obj.granularity
  if (type === 'pivot') return out
  if (Array.isArray(obj.having) && obj.having.length) out.having = obj.having
  if (typeof obj.otherBucket === 'boolean') out.otherBucket = obj.otherBucket
  if (type === 'grouped' && typeof obj.rollup === 'boolean') out.rollup = obj.rollup
  return out
}

function parseDefinitionSlots(obj: Record<string, unknown>, fallbackType: ReportType): Definition {
  const rawType = typeof obj.type === 'string' ? obj.type : fallbackType
  const type = REPORT_TYPES.find((candidate) => candidate === rawType) ?? fallbackType
  if (type === 'flat_list') {
    return {
      type,
      fields: asArray<string>(obj.fields).filter((f) => typeof f === 'string' && f.length > 0),
      filters: parseAuthoringFilters(obj.filters),
      sort: asArray<SortShape>(obj.sort).filter((s) => s && typeof s.field === 'string'),
      limit: typeof obj.limit === 'number' && obj.limit > 0 ? obj.limit : undefined,
    }
  }
  if (type === 'grouped') {
    return {
      type,
      fields: asArray<string>(obj.fields).filter((f) => typeof f === 'string' && f.length > 0),
      groupBy: asArray<string>(obj.groupBy).filter((f) => typeof f === 'string' && f.length > 0),
      measures: asArray<MeasureExpr>(obj.measures).filter((m) => m && typeof m.field === 'string'),
      filters: parseAuthoringFilters(obj.filters),
      sort: asArray<SortShape>(obj.sort).filter((s) => s && typeof s.field === 'string'),
      limit: typeof obj.limit === 'number' && obj.limit > 0 ? obj.limit : undefined,
    }
  }
  if (type === 'pivot') {
    const rawValue = obj.value && typeof obj.value === 'object'
      ? (obj.value as MeasureExpr)
      : null
    return {
      type,
      rows: asArray<string>(obj.rows).filter((f) => typeof f === 'string' && f.length > 0),
      cols: asArray<string>(obj.cols).filter((f) => typeof f === 'string' && f.length > 0),
      value: rawValue && typeof rawValue.field === 'string' ? rawValue : null,
      filters: parseAuthoringFilters(obj.filters),
    }
  }
  if (type === 'chart') {
    const rawChart = obj.chart && typeof obj.chart === 'object'
      ? (obj.chart as Partial<ChartSpec>)
      : {}
    const chartType = CHART_TYPES.includes(rawChart.type as ChartType) ? rawChart.type as ChartType : 'bar'
    return {
      type,
      chart: {
        // Keep the options the builder does not edit (axis labels, palette, ...).
        ...rawChart,
        type: chartType,
        xField: typeof rawChart.xField === 'string' ? rawChart.xField : '',
        yFields: asArray<string>(rawChart.yFields).filter((f) => typeof f === 'string'),
        seriesField: typeof rawChart.seriesField === 'string' && rawChart.seriesField.length > 0 ? rawChart.seriesField : undefined,
        stacked: typeof rawChart.stacked === 'boolean' ? rawChart.stacked : undefined,
        showLegend: typeof rawChart.showLegend === 'boolean' ? rawChart.showLegend : undefined,
      },
      filters: parseAuthoringFilters(obj.filters),
      groupBy: asArray<string>(obj.groupBy).filter((f) => typeof f === 'string'),
      measures: asArray<MeasureExpr>(obj.measures).filter((m) => m && typeof m.field === 'string'),
      limit: typeof obj.limit === 'number' && obj.limit > 0 ? obj.limit : undefined,
    }
  }
  return {
    type: 'summary',
    measures: asArray<MeasureExpr>(obj.measures).filter((m) => m && typeof m.field === 'string'),
    filters: parseAuthoringFilters(obj.filters),
  }
}

function parseParameters(raw: unknown): ParameterDef[] {
  if (!Array.isArray(raw)) return []
  const allowedKinds: ParameterKind[] = ['string', 'number', 'boolean', 'date', 'date_range', 'fk', 'enum']
  const out: ParameterDef[] = []
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue
    const e = entry as Record<string, unknown>
    if (typeof e.key !== 'string' || e.key.length === 0) continue
    const kind = allowedKinds.includes(e.kind as ParameterKind) ? (e.kind as ParameterKind) : 'string'
    const param: ParameterDef = {
      key: e.key,
      labelKey: typeof e.labelKey === 'string' && e.labelKey.length > 0 ? e.labelKey : undefined,
      kind,
      defaultValue: e.defaultValue,
      required: typeof e.required === 'boolean' ? e.required : undefined,
      relatedDatasetId: typeof e.relatedDatasetId === 'string' ? e.relatedDatasetId : undefined,
      options: Array.isArray(e.options)
        ? e.options
            .map((v) => (typeof v === 'string' || typeof v === 'number' ? v : null))
            .filter((v): v is string | number => v !== null)
        : undefined,
    }
    out.push(param)
  }
  return out
}

/**
 * Apply a "drop field into zone" operation to the definition. Used by the
 * drag-and-drop layer (3.3b) and by the click-to-add code path so both
 * interactions stay in sync.
 */
function addFieldToZone(
  prev: Definition,
  zoneId: string,
  fieldKey: string,
  fieldByKey: Map<string, DatasetFieldRow>,
): Definition {
  const field = fieldByKey.get(fieldKey)
  const defaultMeasure = (): MeasureExpr | null => {
    if (!field) return null
    return { field: fieldKey, aggregation: defaultMeasureAggregation(field.kind, field.aggregations, field.key) }
  }
  if (prev.type === 'flat_list') {
    if (zoneId === 'fields' && !prev.fields.includes(fieldKey)) {
      return { ...prev, fields: [...prev.fields, fieldKey] }
    }
    if (zoneId === 'sort') {
      const dir = prev.sort[0]?.dir ?? 'asc'
      return { ...prev, sort: [{ field: fieldKey, dir }] }
    }
    return prev
  }
  if (prev.type === 'grouped') {
    if (zoneId === 'fields' && !prev.fields.includes(fieldKey)) {
      return { ...prev, fields: [...prev.fields, fieldKey] }
    }
    if (zoneId === 'groupBy' && !prev.groupBy.includes(fieldKey)) {
      return { ...prev, groupBy: [...prev.groupBy, fieldKey] }
    }
    if (zoneId === 'measures') {
      const m = defaultMeasure()
      if (!m) return prev
      return { ...prev, measures: [...prev.measures, m] }
    }
    if (zoneId === 'sort') {
      const dir = prev.sort[0]?.dir ?? 'asc'
      return { ...prev, sort: [{ field: fieldKey, dir }] }
    }
    return prev
  }
  if (prev.type === 'pivot') {
    if (zoneId === 'rows' && !prev.rows.includes(fieldKey) && !prev.cols.includes(fieldKey)) {
      return { ...prev, rows: [...prev.rows, fieldKey] }
    }
    if (zoneId === 'cols' && !prev.cols.includes(fieldKey) && !prev.rows.includes(fieldKey)) {
      return { ...prev, cols: [...prev.cols, fieldKey] }
    }
    if (zoneId === 'value') {
      const m = defaultMeasure()
      if (!m) return prev
      return { ...prev, value: m }
    }
    return prev
  }
  if (prev.type === 'chart') {
    if (zoneId === 'groupBy' && !prev.groupBy.includes(fieldKey)) {
      return { ...prev, groupBy: [...prev.groupBy, fieldKey] }
    }
    if (zoneId === 'measures') {
      const m = defaultMeasure()
      if (!m) return prev
      return { ...prev, measures: [...prev.measures, m] }
    }
    return prev
  }
  // summary
  if (zoneId === 'measures') {
    const m = defaultMeasure()
    if (!m) return prev
    return { ...prev, measures: [...prev.measures, m] }
  }
  return prev
}

/**
 * Client validity guard for the live preview. Mirrors the server rules for
 * charts (F13b): with an explicit `groupBy` the X field must be one of its
 * keys; without one, the X field is the implicit group key.
 */
function isPreviewable(def: Definition): boolean {
  switch (def.type) {
    case 'flat_list':
      return def.fields.length > 0
    case 'grouped':
      return def.groupBy.length > 0 && def.measures.length > 0
    case 'pivot':
      return def.rows.length > 0 && !!def.value && !!def.value.field
    case 'chart': {
      if (def.measures.length === 0 || !def.chart.xField || def.chart.yFields.length === 0) return false
      if (MEASURE_X_CHART_KINDS.has(def.chart.type) && def.measures.some((m) => measureAlias(m) === def.chart.xField)) return def.groupBy.length > 0
      return def.groupBy.length === 0 || def.groupBy.includes(def.chart.xField)
    }
    case 'summary':
      return def.measures.length > 0
  }
}

const PREVIEW_DEBOUNCE_MS = 500
const FIELD_SIDEBAR_STORAGE_KEY = 'om:reports:builder:fields-sidebar'
const AUTO_PREVIEW_STORAGE_KEY = 'om:reports:builder:auto-preview'
const EMPTY_TIER_META: RunTierMeta = {
  status: 'ok',
  mode: null,
  cached: false,
  materialized: false,
  stale: false,
  asOf: null,
  estimateRows: null,
  sampleRows: null,
  nextCursor: null,
  totalIsFloor: false,
}

const FIELD_DRAG_PREFIX = 'field:'
const ZONE_DROP_PREFIX = 'zone:'
const CHIP_PREFIX = 'chip:'
const REMOVE_DROP_ID = 'remove-target'
const MEASURE_ZONES = new Set(['measures', 'value'])

function chipId(zoneId: string, key: string): string {
  return `${CHIP_PREFIX}${zoneId}:${encodeURIComponent(key)}`
}

function parseChipId(id: string): { zoneId: string; key: string } | null {
  if (!id.startsWith(CHIP_PREFIX)) return null
  const rest = id.slice(CHIP_PREFIX.length)
  const sep = rest.indexOf(':')
  if (sep <= 0) return null
  return { zoneId: rest.slice(0, sep), key: decodeURIComponent(rest.slice(sep + 1)) }
}

/** Stable chip keys for measures: the alias, suffixed only when two measures share one. */
function measureChipKeys(measures: readonly MeasureExpr[]): string[] {
  const seen = new Map<string, number>()
  return measures.map((m) => {
    const alias = measureAlias(m)
    const count = seen.get(alias) ?? 0
    seen.set(alias, count + 1)
    return count === 0 ? alias : `${alias}#${count + 1}`
  })
}

function zoneMeasures(def: Definition, zoneId: string): MeasureExpr[] | null {
  if (zoneId === 'value' && def.type === 'pivot') return def.value && def.value.field ? [def.value] : []
  if (zoneId === 'measures' && (def.type === 'grouped' || def.type === 'chart' || def.type === 'summary')) return def.measures
  return null
}

function zoneStrings(def: Definition, zoneId: string): string[] | null {
  if (zoneId === 'fields' && (def.type === 'flat_list' || def.type === 'grouped')) return def.fields
  if (zoneId === 'groupBy' && (def.type === 'grouped' || def.type === 'chart')) return def.groupBy
  if (def.type === 'pivot' && zoneId === 'rows') return def.rows
  if (def.type === 'pivot' && zoneId === 'cols') return def.cols
  return null
}

function zoneChipKeys(def: Definition, zoneId: string): string[] {
  const measures = zoneMeasures(def, zoneId)
  if (measures) return measureChipKeys(measures)
  return zoneStrings(def, zoneId) ?? []
}

/** Dataset field a chip binds to (measure chips bind to `measure.field`). */
function resolveChipFieldKey(def: Definition, zoneId: string, key: string): string | null {
  const measures = zoneMeasures(def, zoneId)
  if (measures) {
    const idx = measureChipKeys(measures).indexOf(key)
    return idx >= 0 ? measures[idx].field : null
  }
  return (zoneStrings(def, zoneId) ?? []).includes(key) ? key : null
}

/**
 * Collision detection for the builder (F14): only droppables that make sense
 * for the active drag compete — zones for sidebar fields, sibling chips plus
 * the remove strip for chips. The pointer decides (`pointerWithin`), falling
 * back to `rectIntersection`; among hits under the pointer the innermost
 * (smallest) droppable wins.
 */
const builderCollisionDetection: CollisionDetection = (args) => {
  const activeId = String(args.active.id)
  const activeChip = parseChipId(activeId)
  const droppableContainers = args.droppableContainers.filter((container) => {
    if (container.disabled) return false
    const id = String(container.id)
    if (id === REMOVE_DROP_ID) return activeChip !== null
    if (id.startsWith(ZONE_DROP_PREFIX)) return activeChip === null
    const chip = parseChipId(id)
    return chip !== null && activeChip !== null && chip.zoneId === activeChip.zoneId
  })
  const scoped = { ...args, droppableContainers }
  const underPointer = pointerWithin(scoped)
  if (underPointer.length === 0) return rectIntersection(scoped)
  const area = (id: string | number): number => {
    const rect = args.droppableRects.get(id)
    return rect ? rect.width * rect.height : Number.POSITIVE_INFINITY
  }
  return [...underPointer].sort((left, right) => area(left.id) - area(right.id))
}

/**
 * Reorder a chip within its zone (`toKey` = the chip it was dropped on), or
 * remove it when `toKey` is null. Chips are addressed by stable keys — the
 * field key, or the measure alias — so ids stay valid across reorders.
 */
function moveChipInZone(
  prev: Definition,
  zoneId: string,
  fromKey: string,
  toKey: string | null,
): Definition {
  const keys = zoneChipKeys(prev, zoneId)
  const fromIndex = keys.indexOf(fromKey)
  if (fromIndex < 0) return prev
  const toIndex = toKey === null ? -1 : keys.indexOf(toKey)
  if (toKey !== null && (toIndex < 0 || toIndex === fromIndex)) return prev
  const apply = <T,>(list: T[]): T[] =>
    toKey === null ? list.filter((_, i) => i !== fromIndex) : arrayMove(list, fromIndex, toIndex)

  if (zoneId === 'value' && prev.type === 'pivot') {
    return toKey === null ? { ...prev, value: null } : prev
  }
  if (MEASURE_ZONES.has(zoneId)) {
    if (prev.type === 'grouped' || prev.type === 'chart' || prev.type === 'summary') {
      return { ...prev, measures: apply(prev.measures) }
    }
    return prev
  }
  if (zoneId === 'fields' && (prev.type === 'flat_list' || prev.type === 'grouped')) return { ...prev, fields: apply(prev.fields) }
  if (zoneId === 'groupBy' && (prev.type === 'grouped' || prev.type === 'chart')) return { ...prev, groupBy: apply(prev.groupBy) }
  if (prev.type === 'pivot' && zoneId === 'rows') return { ...prev, rows: apply(prev.rows) }
  if (prev.type === 'pivot' && zoneId === 'cols') return { ...prev, cols: apply(prev.cols) }
  return prev
}

export default function ReportBuilderPage({ params }: { params?: { id?: string } }) {
  const router = useRouter()
  const t = useT()
  const tRef = React.useRef(t)
  React.useEffect(() => { tRef.current = t }, [t])
  const { confirm, ConfirmDialogElement } = useConfirmDialog()

  const reportId = params?.id ? String(params.id) : ''

  const [report, setReport] = React.useState<ReportDetail | null>(null)
  const [dataset, setDataset] = React.useState<DatasetDetail | null>(null)
  const [isLoading, setIsLoading] = React.useState(true)
  const [loadError, setLoadError] = React.useState<string | null>(null)

  const [name, setName] = React.useState('')
  const [description, setDescription] = React.useState('')
  const [definition, setDefinition] = React.useState<Definition>(defaultDefinition('flat_list') as Definition)
  const [parameters, setParameters] = React.useState<ParameterDef[]>([])
  const [isSaving, setIsSaving] = React.useState(false)
  const [isRunning, setIsRunning] = React.useState(false)
  const [isDirty, setIsDirty] = React.useState(false)
  const [runResult, setRunResult] = React.useState<ReportRunResponse | null>(null)
  const [previewResult, setPreviewResult] = React.useState<ReportRunResponse | null>(null)
  const [isPreviewing, setIsPreviewing] = React.useState(false)
  const [previewError, setPreviewError] = React.useState<PreviewError | null>(null)
  const [previewTierMeta, setPreviewTierMeta] = React.useState<RunTierMeta | null>(null)
  const [previewNonce, setPreviewNonce] = React.useState(0)
  const [autoPreview, setAutoPreviewState] = React.useState(true)
  React.useEffect(() => {
    setAutoPreviewState(readJsonFromLocalStorage<boolean>(AUTO_PREVIEW_STORAGE_KEY, true) !== false)
  }, [])
  const setAutoPreview = React.useCallback((next: boolean) => {
    setAutoPreviewState(next)
    writeJsonToLocalStorage(AUTO_PREVIEW_STORAGE_KEY, next)
  }, [])
  const [viewMode, setViewMode] = React.useState<'edit' | 'run'>('edit')
  const [runParamValues, setRunParamValues] = React.useState<Record<string, unknown>>({})
  const [runError, setRunError] = React.useState<string | null>(null)
  const [asyncPending, setAsyncPending] = React.useState(false)
  const [asyncExecutionId, setAsyncExecutionId] = React.useState<string | null>(null)
  const [runTierMeta, setRunTierMeta] = React.useState<RunTierMeta | null>(null)
  const [resultCursor, setResultCursor] = React.useState<{ executionId: string | null; cursor: string | null } | null>(null)
  const [isLoadingMore, setIsLoadingMore] = React.useState(false)
  const [isCounting, setIsCounting] = React.useState(false)
  const [drill, setDrill] = React.useState<{ filters: DrillFilter[]; fromRunAs: boolean } | null>(null)
  const drillRef = React.useRef<DrillFilter[]>([])
  drillRef.current = drill?.filters ?? []
  // "Show details": grouped results list each group's Details rows (kept in `?details=1`).
  const [showDetails, setShowDetails] = React.useState(false)
  React.useEffect(() => {
    if (typeof window !== 'undefined') setShowDetails(readDetailsParam(window.location.search))
  }, [])
  const detailsRef = React.useRef(false)
  const pollCancelled = React.useRef(false)
  React.useEffect(() => () => { pollCancelled.current = true }, [])
  const reportsFeatures = useReportsFeatures()
  const initialModeApplied = React.useRef(false)
  const [settingsOpen, setSettingsOpen] = React.useState(false)
  const [fieldsCollapsed, setFieldsCollapsed] = React.useState(false)
  React.useEffect(() => {
    setFieldsCollapsed(readJsonFromLocalStorage<boolean>(FIELD_SIDEBAR_STORAGE_KEY, false) === true)
  }, [])
  const setFieldsSidebarCollapsed = React.useCallback((next: boolean) => {
    setFieldsCollapsed(next)
    writeJsonToLocalStorage(FIELD_SIDEBAR_STORAGE_KEY, next)
  }, [])

  // Load effect — depends only on reportId. We deliberately do NOT gate
  // `setIsLoading(false)` on a cancelled flag any more: an earlier bullet
  // (3.3a) only dropped `t` from the deps but the spinner kept reproducing
  // in dev. Always clearing the loading flag is safer than ever leaving the
  // user staring at a spinner — if the component unmounted, React swallows
  // the state set with a warning we can act on.
  React.useEffect(() => {
    if (!reportId) return
    let active = true
    async function load() {
      setIsLoading(true)
      setLoadError(null)
      try {
        const search = new URLSearchParams({ id: reportId, pageSize: '1' })
        const reportCall = await apiCall<{ items?: ReportDetail[] }>(
          `/api/reports/reports?${search.toString()}`,
          undefined,
          { fallback: { items: [] } },
        )
        if (!active) return
        if (!reportCall.ok) {
          setLoadError(
            tRef.current(
              'reports.detail.error.load',
              `Failed to load report (HTTP ${reportCall.status}).`,
            ),
          )
          if (typeof console !== 'undefined') {
            console.warn('[reports/detail] report list call failed', {
              status: reportCall.status,
              reportId,
            })
          }
          return
        }
        const items = Array.isArray(reportCall.result?.items) ? reportCall.result!.items! : []
        const found = items[0]
        if (!found) {
          setLoadError(tRef.current('reports.detail.error.notFound', 'Report not found or not visible.'))
          if (typeof console !== 'undefined') {
            console.warn('[reports/detail] report not found in list response', {
              reportId,
              totalReturned: items.length,
            })
          }
          return
        }
        setReport(found)
        setName(found.name)
        setDescription(found.description ?? '')
        setDefinition(parseDefinition(found.definition, found.type))
        draftStash.current = {}
        const parsedParameters = parseParameters(found.parameters)
        setParameters(parsedParameters)
        setRunParamValues(initialRunParamValues(parsedParameters))

        const datasetCall = await apiCall<DatasetDetail>(
          `/api/reports/datasets/${encodeURIComponent(found.datasetId)}`,
        )
        if (!active) return
        if (datasetCall.ok && datasetCall.result) {
          setDataset(datasetCall.result)
        } else {
          setLoadError(
            tRef.current(
              'reports.detail.error.datasetLoad',
              `Failed to load dataset '${found.datasetId}' (HTTP ${datasetCall.status}).`,
            ),
          )
          if (typeof console !== 'undefined') {
            console.warn('[reports/detail] dataset call failed', {
              datasetId: found.datasetId,
              status: datasetCall.status,
            })
          }
        }
      } catch (err) {
        // Never show a bare transport message ("Forbidden") as the page error.
        const message = tRef.current('reports.detail.error.load', 'Failed to load report.')
        if (typeof console !== 'undefined') {
          console.error('[reports/detail] load threw', err)
        }
        if (active) setLoadError(message)
      } finally {
        // Always clear the spinner, even if the effect was cancelled mid-flight
        // (React swallows the state set with a warning rather than leaving the
        // user stuck on a spinner forever).
        setIsLoading(false)
      }
    }
    load()
    return () => { active = false }
  }, [reportId])

  // Safety net: if loading has not resolved after 15 seconds, force-exit
  // the loading state and surface a generic error so the user can recover.
  React.useEffect(() => {
    if (!isLoading) return
    const handle = window.setTimeout(() => {
      setIsLoading(false)
      setLoadError(
        tRef.current(
          'reports.detail.error.loadTimeout',
          'Loading timed out after 15 s. Check the network tab and reload the page.',
        ),
      )
      if (typeof console !== 'undefined') {
        console.warn('[reports/detail] load timed out after 15 s', { reportId })
      }
    }, 15_000)
    return () => window.clearTimeout(handle)
  }, [isLoading, reportId])

  const definitionBuckets = definition.buckets
  const definitionFormulas = definition.formulas
  const datasetFields = React.useMemo<DatasetFieldRow[]>(() => {
    const base = dataset?.fields ?? []
    const joined: DatasetFieldRow[] = []
    for (const join of dataset?.joins ?? []) {
      if (join.available === false || !join.fields?.length) continue
      const joinLabel = join.labelKey ? t(join.labelKey, join.id) : join.id
      for (const field of join.fields) {
        joined.push({
          ...field,
          key: `${join.id}.${field.key}`,
          label: `${joinLabel} › ${resultFieldLabel(field, t)}`,
          shortLabel: resultFieldLabel(field, t),
          group: joinLabel,
        })
      }
    }
    const computedGroup = t('reports.authoring.computed.group', 'Computed fields')
    const computed = computedFieldRows({ buckets: definitionBuckets, formulas: definitionFormulas }).map((row) => ({ ...row, group: computedGroup }))
    return [...base, ...joined, ...computed]
  }, [dataset, definitionBuckets, definitionFormulas, t])
  const canEdit = report?.permission === 'edit' && reportsFeatures.canAuthor
  const [autoRunPending, setAutoRunPending] = React.useState(false)
  const [backTarget, setBackTarget] = React.useState<{ href: string; kind: 'dashboard' | 'reports' }>({ href: '/backend/reports', kind: 'reports' })
  React.useEffect(() => {
    if (typeof window !== 'undefined') setBackTarget(reportBackTarget(window.location.search))
  }, [])
  React.useEffect(() => {
    if (!report || reportsFeatures.isLoading || initialModeApplied.current) return
    initialModeApplied.current = true
    const search = typeof window === 'undefined' ? '' : window.location.search
    const runnable = isPreviewable(parseDefinition(report.definition, report.type))
    const mode = initialViewMode(canEdit, runnable, new URLSearchParams(search).get('view'))
    setViewMode(mode)
    // Opening a report shows it: run the saved version once, unless a deep link runs it itself.
    if (mode === 'run' && runnable && !hasRunDeepLink(search)) setAutoRunPending(true)
  }, [canEdit, report, reportsFeatures.isLoading])

  const markDirty = React.useCallback(() => setIsDirty(true), [])
  /** Run errors name parameter keys: show the parameter labels instead. */
  const labelRunErrorParameters = React.useCallback(
    (error: RunError): RunError => (error.parameter ? { ...error, parameter: parameterKeysLabel(error.parameter, parameters, t) } : error),
    [parameters, t],
  )

  const editRevision = React.useRef(0)
  const draftStash = React.useRef<DraftStash>({})

  const applyDefinition = React.useCallback((update: (prev: Definition) => Definition) => {
    setDefinition((prev) => {
      const next = pruneGranularity(reconcileChartDefinition(asBuilderDefinition(prev), asBuilderDefinition(update(prev)))) as unknown as Definition
      if (next !== prev) editRevision.current += 1
      return next
    })
    markDirty()
  }, [markDirty])

  const dndSensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor),
  )

  const fieldByKey = React.useMemo(() => {
    const map = new Map<string, DatasetFieldRow>()
    for (const f of datasetFields) map.set(f.key, f)
    return map
  }, [datasetFields])
  const builderMeasureLabel = React.useCallback((measure: MeasureExpr) => measureLabel(measure, fieldByKey, t), [fieldByKey, t])

  const [activeDragFieldKey, setActiveDragFieldKey] = React.useState<string | null>(null)
  const [isDraggingChip, setIsDraggingChip] = React.useState(false)
  const activeDragField = activeDragFieldKey ? fieldByKey.get(activeDragFieldKey) ?? null : null

  const handleDragStart = React.useCallback((event: DragStartEvent) => {
    const id = String(event.active.id)
    if (id.startsWith(FIELD_DRAG_PREFIX)) {
      setIsDraggingChip(false)
      setActiveDragFieldKey(id.slice(FIELD_DRAG_PREFIX.length))
      return
    }
    const chip = parseChipId(id)
    setIsDraggingChip(chip !== null)
    setActiveDragFieldKey(chip ? resolveChipFieldKey(definition, chip.zoneId, chip.key) : null)
  }, [definition])

  const handleDragEnd = React.useCallback((event: DragEndEvent) => {
    setActiveDragFieldKey(null)
    setIsDraggingChip(false)
    if (!canEdit) return
    const { active, over } = event
    if (!over) return
    const aid = String(active.id)
    const oid = String(over.id)

    if (aid.startsWith(FIELD_DRAG_PREFIX)) {
      const fieldKey = aid.slice(FIELD_DRAG_PREFIX.length)
      if (!oid.startsWith(ZONE_DROP_PREFIX)) return
      const targetZone = oid.slice(ZONE_DROP_PREFIX.length)
      applyDefinition((prev) => addFieldToZone(prev, targetZone, fieldKey, fieldByKey))
      return
    }

    const chip = parseChipId(aid)
    if (!chip) return
    if (oid === REMOVE_DROP_ID) {
      applyDefinition((prev) => moveChipInZone(prev, chip.zoneId, chip.key, null))
      return
    }
    const target = parseChipId(oid)
    if (!target || target.zoneId !== chip.zoneId || target.key === chip.key) return
    applyDefinition((prev) => moveChipInZone(prev, chip.zoneId, chip.key, target.key))
  }, [applyDefinition, canEdit, fieldByKey])

  const handleDragCancel = React.useCallback(() => {
    setActiveDragFieldKey(null)
    setIsDraggingChip(false)
  }, [])

  const handleTypeChange = React.useCallback((next: ReportType) => {
    if (!canEdit) return
    const result = switchDefinitionType(asBuilderDefinition(definition), next, draftStash.current, editRevision.current)
    draftStash.current = result.stash
    setDefinition(carryAuthoringExtras(definition, result.definition as unknown as Definition))
    if (result.dropped.length > 0) {
      flash(buildTypeSwitchMessage(next, result.dropped, fieldByKey, t), 'warning')
    }
    markDirty()
  }, [canEdit, definition, fieldByKey, markDirty, t])

  const handleColumnFormatChange = React.useCallback((key: string, format: FieldFormat | undefined) => {
    applyDefinition((prev) => {
      const nextFormats: ColumnFormats = { ...(prev.columnFormats ?? {}) }
      if (format) nextFormats[key] = format
      else delete nextFormats[key]
      const next: Definition = { ...prev }
      if (Object.keys(nextFormats).length > 0) next.columnFormats = nextFormats
      else delete next.columnFormats
      return next
    })
  }, [applyDefinition])

  const handleConditionalFormatChange = React.useCallback((key: string, rules: Parameters<typeof setConditionalFormat>[2]) => {
    applyDefinition((prev) => withExtra(prev, 'conditionalFormats', setConditionalFormat(prev.conditionalFormats, key, rules)))
  }, [applyDefinition])

  /** Picks up the `updatedAt` a save produced, so the next save sends a current optimistic lock. */
  const syncUpdatedAt = React.useCallback(async (id: string) => {
    const call = await apiCall<{ items?: ReportDetail[] }>(`/api/reports/reports?${new URLSearchParams({ id, pageSize: '1' }).toString()}`, undefined, { fallback: { items: [] } })
    const found = call.ok && Array.isArray(call.result?.items) ? call.result!.items![0] : undefined
    if (!found) return
    setReport((prev) => (prev && prev.id === found.id ? { ...prev, version: found.version, updatedAt: found.updatedAt } : prev))
  }, [])

  const handleSave = React.useCallback(async () => {
    if (!report || !canEdit) return
    // A filter bound to an undeclared parameter is dropped at run time and would widen the report.
    const unbound = undeclaredParameterKeys(definition.filters as FilterShape[], parameters)
    if (unbound.length > 0) {
      flash(t('reports.detail.error.parameterUndeclared', 'Filters use parameters that are not declared: {parameters}. Declare them or remove the filters.', { parameters: unbound.join(', ') }), 'error')
      return
    }
    setIsSaving(true)
    try {
      await withScopedApiRequestHeaders(buildOptimisticLockHeader(report.updatedAt), () =>
        apiCallOrThrow('/api/reports/reports', {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            id: report.id,
            name: name.trim() || report.name,
            description: description.trim() ? description.trim() : null,
            // Formats of columns removed from the report would fail validation.
            definition: pruneConditionalFormats(definition as unknown as OutputColumnsSource),
            parameters,
            version: report.version,
          }),
        }))
      flash(t('reports.detail.success.save', 'Report saved.'), 'success')
      setIsDirty(false)
      setReport((prev) => prev
        ? {
            ...prev,
            name: name.trim() || prev.name,
            description: description.trim() || null,
            type: definition.type,
            definition,
            parameters,
            version: prev.version + 1,
          }
        : prev)
      await syncUpdatedAt(report.id)
    } catch (err) {
      if (surfaceRecordConflict(err, t)) return
      const message = err instanceof Error ? err.message : t('reports.detail.error.save', 'Failed to save report.')
      flash(message, 'error')
    } finally {
      setIsSaving(false)
    }
  }, [canEdit, definition, description, name, parameters, report, syncUpdatedAt, t])

  const [saveAsOpen, setSaveAsOpen] = React.useState(false)
  /** "Save as…" stores the draft as it is now, unsaved changes included. */
  const saveAsPayload = React.useCallback(() => ({
    definition: pruneConditionalFormats(definition as unknown as OutputColumnsSource),
    parameters,
  }), [definition, parameters])

  const awaitExecution = React.useCallback(async (executionId: string) => {
    setAsyncPending(true)
    setAsyncExecutionId(executionId)
    pollCancelled.current = false
    try {
      const settled = await pollExecution(executionId, {
        fetchStatus: async (id) => {
          const status = await apiCall<ExecutionStatusBody>(executionStatusUrl(id))
          return { ok: status.ok, body: status.result ?? null }
        },
        fetchResult: async (id) => {
          const page = await apiCall<ExecutionResultPage>(executionResultUrl(id))
          const fetched = page.ok ? readExecutionResultPage(page.result) : null
          if (!fetched) return null
          setRunTierMeta({ ...EMPTY_TIER_META, mode: 'full', asOf: typeof page.result?.meta?.asOf === 'string' ? page.result.meta.asOf : null })
          setResultCursor({ executionId: id, cursor: page.result?.nextCursor ?? null })
          return fetched
        },
        sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
        isCancelled: () => pollCancelled.current,
      })
      if (settled.status === 'aborted') return
      if (settled.status === 'cancelled') {
        setRunError(t('reports.tiers.cancelled', 'The background run was cancelled.'))
        return
      }
      if (settled.status !== 'completed') {
        setRunError(t('reports.detail.run.asyncFailed', 'The background run did not finish. Try again later.'))
        return
      }
      // Keep the stored meta (columns, currencies, fk labels) so values format like a direct run.
      setRunResult(completedExecutionResult(settled) as ReportRunResponse)
    } finally {
      setAsyncPending(false)
      setAsyncExecutionId(null)
    }
  }, [t])

  const handleCancelAsync = React.useCallback(async () => {
    const executionId = asyncExecutionId
    if (!executionId) return
    const call = await apiCall(executionCancelUrl(executionId), { method: 'POST' })
    if (!call.ok) {
      flash(t('reports.tiers.cancelFailed', 'Could not cancel the background run.'), 'error')
      return
    }
    flash(t('reports.tiers.cancelRequested', 'Cancelling the background run…'), 'info')
  }, [asyncExecutionId, t])

  const executeRun = React.useCallback(async (mode: 'sync' | 'async', options: { refresh?: boolean } = {}) => {
    if (!report) return
    setViewMode('run')
    setRunResult(null)
    setRunError(null)
    setRunTierMeta(null)
    setResultCursor(null)
    const missing = missingRequiredParams(parameters, runParamValues)
    if (missing.length > 0) {
      setRunError(runErrorMessage({ code: 'parameter_required', message: null, parameter: parameterKeysLabel(missing.join(', '), parameters, t) }, t))
      return
    }
    setIsRunning(true)
    try {
      const call = await apiCall<ReportRunResponse>(
        `/api/reports/reports/${encodeURIComponent(report.id)}/run`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(buildRunRequestBody({ mode, params: buildRunParams(parameters, runParamValues), drill: drillRef.current, details: detailsRef.current, refresh: options.refresh })),
        },
      )
      if (!call.ok) {
        const known = runErrorMessage(labelRunErrorParameters(readRunError(call.result)), t)
        const fallback = call.result?.error?.message ?? t('reports.detail.error.run', 'Failed to run report.')
        setRunError(known ?? fallback)
        return
      }
      const body = call.result ?? null
      if (body?.mode === 'async' && typeof body.executionId === 'string') {
        if (mode === 'sync') flash(t('reports.tiers.escalated', 'This report is heavy, so it is running in the background. You will be notified when it is ready.'), 'info')
        await awaitExecution(body.executionId)
        return
      }
      const tierMeta = readRunTierMeta(body)
      setRunTierMeta(tierMeta)
      if (drillRef.current.length && (body as { status?: string } | null)?.status === 'too_heavy') {
        setRunError(t('reports.detail.drill.tooHeavy', 'This drill-down is too large to show interactively. Narrow the filters and try again.'))
        return
      }
      if (tierMeta.nextCursor) setResultCursor({ executionId: null, cursor: tierMeta.nextCursor })
      setRunResult(body)
    } catch (err) {
      const message = err instanceof Error ? err.message : t('reports.detail.error.run', 'Failed to run report.')
      setRunError(message)
      flash(message, 'error')
    } finally {
      setIsRunning(false)
    }
  }, [awaitExecution, labelRunErrorParameters, parameters, report, runParamValues, t])

  const handleExportFile = React.useCallback(async (format: ExportFileFormat, details: boolean) => {
    if (!report) return
    const missing = missingRequiredParams(parameters, runParamValues)
    if (missing.length > 0) {
      flash(runErrorMessage({ code: 'parameter_required', message: null, parameter: parameterKeysLabel(missing.join(', '), parameters, t) }, t) ?? t('reports.detail.error.export', 'Export failed.'), 'error')
      return
    }
    try {
      const call = await apiCall<{ mode?: string; error?: { message?: string } }>(
        `/api/reports/reports/${encodeURIComponent(report.id)}/export`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            format,
            params: buildRunParams(parameters, runParamValues),
            timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
            ...(details ? { details: true } : {}),
          }),
        },
        { parse: async (response) => ((response.headers.get('content-type') ?? '').includes('application/json') ? response.json() : null) },
      )
      if (!call.ok) {
        flash(call.result?.error?.message ?? t('reports.detail.error.export', 'Export failed.'), 'error')
        return
      }
      if (call.status === 202) {
        flash(t('reports.detail.export.started', 'The export is being prepared. You will be notified when the file is ready to download.'), 'info')
        return
      }
      const blob = await call.response.blob()
      const disposition = call.response.headers.get('content-disposition') ?? ''
      const fileName = /filename="?([^";]+)"?/i.exec(disposition)?.[1] ?? `report.${format}`
      const url = URL.createObjectURL(blob)
      const anchor = document.createElement('a')
      anchor.href = url
      anchor.download = fileName
      document.body.appendChild(anchor)
      anchor.click()
      anchor.remove()
      URL.revokeObjectURL(url)
    } catch {
      flash(t('reports.detail.error.export', 'Export failed.'), 'error')
    }
  }, [parameters, report, runParamValues, t])

  const handleRun = React.useCallback(async () => {
    if (!report) return
    if (isDirty) {
      const confirmed = await confirm({
        title: t('reports.detail.run.unsavedConfirm', 'You have unsaved changes. Run the saved version anyway?'),
        variant: 'destructive',
      })
      if (!confirmed) return
    }
    await executeRun('sync', { refresh: true })
  }, [confirm, executeRun, isDirty, report, t])

  const handleRunInBackground = React.useCallback(async () => {
    if (!report) return
    if (isDirty) {
      const confirmed = await confirm({
        title: t('reports.detail.run.unsavedConfirm', 'You have unsaved changes. Run the saved version anyway?'),
        variant: 'destructive',
      })
      if (!confirmed) return
    }
    await executeRun('async', { refresh: true })
  }, [confirm, executeRun, isDirty, report, t])

  const handleLoadMore = React.useCallback(async () => {
    if (!report || !resultCursor?.cursor || isLoadingMore) return
    setIsLoadingMore(true)
    try {
      if (resultCursor.executionId) {
        const page = await apiCall<ExecutionResultPage>(executionResultUrl(resultCursor.executionId, resultCursor.cursor))
        if (!page.ok) throw new Error(t('reports.detail.error.run', 'Failed to run report.'))
        const rows = page.result?.rows ?? []
        setRunResult((prev) => (prev ? { ...prev, rows: [...(prev.rows ?? []), ...rows] } : prev))
        setResultCursor({ executionId: resultCursor.executionId, cursor: page.result?.nextCursor ?? null })
        return
      }
      const call = await apiCall<ReportRunResponse>(`/api/reports/reports/${encodeURIComponent(report.id)}/run`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(buildRunRequestBody({ mode: 'sync', cursor: resultCursor.cursor, params: buildRunParams(parameters, runParamValues), drill: drillRef.current, details: detailsRef.current })),
      })
      if (!call.ok || call.result?.mode === 'async') throw new Error(runErrorMessage(labelRunErrorParameters(readRunError(call.result)), t) ?? t('reports.detail.error.run', 'Failed to run report.'))
      const nextMeta = readRunTierMeta(call.result)
      const rows = call.result?.rows ?? []
      setRunResult((prev) => (prev ? { ...prev, rows: [...(prev.rows ?? []), ...rows], total: call.result?.total ?? prev.total, meta: call.result?.meta ?? prev.meta } : prev))
      setRunTierMeta(nextMeta)
      setResultCursor(nextMeta.nextCursor ? { executionId: null, cursor: nextMeta.nextCursor } : null)
    } catch (err) {
      flash(err instanceof Error ? err.message : t('reports.detail.error.run', 'Failed to run report.'), 'error')
    } finally {
      setIsLoadingMore(false)
    }
  }, [isLoadingMore, labelRunErrorParameters, parameters, report, resultCursor, runParamValues, t])

  const handleCountAll = React.useCallback(async () => {
    if (!report) return
    setIsCounting(true)
    try {
      const call = await apiCall<{ total?: number }>(`/api/reports/reports/${encodeURIComponent(report.id)}/count`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ params: buildRunParams(parameters, runParamValues) }),
      })
      if (!call.ok || typeof call.result?.total !== 'number') {
        flash(runErrorMessage(labelRunErrorParameters(readRunError(call.result)), t) ?? t('reports.tiers.countFailed', 'Could not count all rows.'), 'error')
        return
      }
      const exact = call.result.total
      setRunResult((prev) => (prev ? { ...prev, total: exact } : prev))
      setRunTierMeta((prev) => (prev ? { ...prev, totalIsFloor: false } : prev))
    } finally {
      setIsCounting(false)
    }
  }, [labelRunErrorParameters, parameters, report, runParamValues, t])

  const executionDeepLinkHandled = React.useRef(false)
  React.useEffect(() => {
    if (!report || executionDeepLinkHandled.current) return
    executionDeepLinkHandled.current = true
    const executionId = typeof window === 'undefined' ? null : new URLSearchParams(window.location.search).get('execution')
    if (!executionId) return
    setViewMode('run')
    setRunResult(null)
    setRunError(null)
    void awaitExecution(executionId)
  }, [awaitExecution, report])

  const drillDeepLinkHandled = React.useRef(false)
  const [drillRunPending, setDrillRunPending] = React.useState(false)
  React.useEffect(() => {
    if (!report || drillDeepLinkHandled.current || typeof window === 'undefined') return
    drillDeepLinkHandled.current = true
    const search = new URLSearchParams(window.location.search)
    const filters = decodeDrill(search.get('drill'))
    const drillParams = decodeDrillParams(search.get('params'))
    const fromRunAs = search.get('drillFrom') === 'run_as'
    // A metric drill carries no filters, only the tile params; from a run-as dashboard it still needs the notice.
    if (!filters.length && Object.keys(drillParams).length === 0 && !fromRunAs) return
    setRunParamValues((prev) => ({ ...prev, ...drillParams }))
    if (filters.length || fromRunAs) setDrill({ filters, fromRunAs })
    setDrillRunPending(true)
  }, [report])
  React.useEffect(() => {
    if (!drillRunPending) return
    setDrillRunPending(false)
    void executeRun('sync')
  }, [drillRunPending, executeRun])
  React.useEffect(() => {
    if (!autoRunPending) return
    setAutoRunPending(false)
    // A required parameter without a value waits for the parameter bar instead of failing.
    if (missingRequiredParams(parameters, runParamValues).length > 0) return
    void executeRun('sync')
  }, [autoRunPending, executeRun, parameters, runParamValues])

  const clearDrill = React.useCallback(() => {
    setDrill(null)
    drillRef.current = []
    // Clearing the drill keeps the way back to the dashboard the report was opened from.
    const keep = new URLSearchParams()
    if (backTarget.kind === 'dashboard') keep.set('returnTo', backTarget.href)
    if (detailsRef.current) keep.set('details', '1')
    const query = keep.toString()
    if (typeof window !== 'undefined') router.replace(`/backend/reports/${encodeURIComponent(reportId)}${query ? `?${query}` : ''}`)
    setDrillRunPending(true)
  }, [backTarget, reportId, router])

  const savedDefinition = React.useMemo(() => (report ? parseDefinition(report.definition, report.type) : null), [report])
  const savedGroupKeys = savedDefinition?.type === 'grouped' ? savedDefinition.groupBy : null
  const runHasDetails = hasGroupDetails(savedDefinition)
  detailsRef.current = showDetails && (viewMode === 'run' ? runHasDetails : hasGroupDetails(definition))
  const handleShowDetailsChange = React.useCallback((next: boolean) => {
    setShowDetails(next)
    detailsRef.current = next
    if (typeof window !== 'undefined') router.replace(withDetailsParam(window.location.pathname, window.location.search, next))
    if (viewMode === 'run' && runResult) setDrillRunPending(true)
  }, [router, runResult, viewMode])

  const handleViewChange = React.useCallback((next: 'edit' | 'run') => {
    setViewMode(next)
    // The Report tab shows the saved report: run it when it has no result yet and nothing is unsaved.
    if (next === 'run' && !runResult && !isRunning && !asyncPending && !isDirty && isPreviewable(definition)) setAutoRunPending(true)
  }, [asyncPending, definition, isDirty, isRunning, runResult])

  const handleDelete = React.useCallback(async () => {
    if (!report || !canEdit) return
    const confirmed = await confirm({
      title: t('reports.detail.delete.confirm', 'Delete report "{name}"?').replace('{name}', report.name),
      variant: 'destructive',
    })
    if (!confirmed) return
    try {
      await withScopedApiRequestHeaders(buildOptimisticLockHeader(report.updatedAt), () =>
        apiCallOrThrow(`/api/reports/reports?id=${encodeURIComponent(report.id)}`, {
          method: 'DELETE',
          headers: { 'content-type': 'application/json' },
        }))
      flash(t('reports.detail.success.delete', 'Report deleted.'), 'success')
      router.push('/backend/reports')
    } catch (err) {
      if (surfaceRecordConflict(err, t)) return
      const message = err instanceof Error ? err.message : t('reports.detail.error.delete', 'Failed to delete report.')
      flash(message, 'error')
    }
  }, [canEdit, confirm, report, router, t])

  // ----- Auto-preview (edit mode) ---------------------------------------
  // Re-runs an ad-hoc preview against /api/reports/preview whenever the
  // request body changes. The body keeps only query-relevant parameter
  // declarations (referenced by a filter, without labels), so typing a
  // parameter name or label never re-runs it. Debounced so a chip reorder /
  // typed alias doesn't fire on every keystroke; capped at 10 rows server-side
  // so the call is cheap. Skipped in run mode (the full result lives in
  // `runResult` and is updated by the explicit Run action instead).
  const previewToken = React.useRef(0)
  const previewDatasetId = report?.datasetId ?? null
  const previewDetails = showDetails && hasGroupDetails(definition)
  const previewBody = React.useMemo(
    () => (previewDatasetId ? buildPreviewRequestBody(previewDatasetId, asBuilderDefinition(definition), parameters, undefined, previewDetails) : null),
    [definition, parameters, previewDatasetId, previewDetails],
  )
  const previewBodyRef = React.useRef(previewBody)
  previewBodyRef.current = previewBody
  // Display-only edits (chart type, colours, labels, column formats, column
  // order) keep the hash, so they re-render the current rows without a query.
  const previewShapeKey = React.useMemo(
    () => (previewDatasetId
      ? queryShapeHash({ datasetId: previewDatasetId, definition: definition as unknown as Parameters<typeof queryShapeHash>[0]['definition'], parameters: previewParameters(asBuilderDefinition(definition).filters, parameters) })
        + (previewDetails ? '|details' : '')
      : null),
    [definition, parameters, previewDatasetId, previewDetails],
  )
  const previewable = React.useMemo(() => isPreviewable(definition), [definition])
  const canPreview = reportsFeatures.canAuthor
  const previewSessionId = React.useRef<string>('')
  if (!previewSessionId.current) previewSessionId.current = `builder-${Math.random().toString(36).slice(2)}-${Date.now().toString(36)}`
  const lastPreviewKey = React.useRef<string | null>(null)
  const lastPreviewNonce = React.useRef(0)
  React.useEffect(() => {
    if (viewMode !== 'edit') return
    if (!canPreview) return
    if (!previewShapeKey || !previewBodyRef.current) return
    // Heuristic validity guard: skip the call when the definition cannot
    // possibly return rows. The preview endpoint would reject these too,
    // but checking client-side keeps spinner noise down.
    if (!previewable) {
      setPreviewResult(null)
      setPreviewError(null)
      setPreviewTierMeta(null)
      setIsPreviewing(false)
      lastPreviewKey.current = null
      return
    }
    const requestKey = `${previewShapeKey}:${previewNonce}`
    if (lastPreviewKey.current === requestKey) return
    if (!autoPreview && previewNonce === lastPreviewNonce.current) return

    const token = ++previewToken.current
    const controller = new AbortController()
    let settled = false
    const handle = setTimeout(async () => {
      lastPreviewKey.current = requestKey
      lastPreviewNonce.current = previewNonce
      setIsPreviewing(true)
      try {
        const call = await apiCall<ReportRunResponse>('/api/reports/preview', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-report-session': previewSessionId.current },
          body: previewBodyRef.current ?? undefined,
          signal: controller.signal,
        })
        if (token !== previewToken.current) return
        if (call.ok) {
          const tierMeta = readRunTierMeta(call.result)
          setPreviewTierMeta(tierMeta)
          setPreviewResult(tierMeta.status === 'too_heavy' ? null : call.result ?? null)
          setPreviewError(null)
        } else {
          setPreviewResult(null)
          setPreviewTierMeta(null)
          setPreviewError(readPreviewError(
            call.result,
            runErrorMessage(readRunError(call.result), tRef.current)
              ?? tRef.current('reports.detail.preview.failed', 'Preview failed (HTTP {status}).', { status: call.status }),
          ))
        }
      } catch (err) {
        if (token !== previewToken.current || controller.signal.aborted) return
        setPreviewResult(null)
        setPreviewTierMeta(null)
        setPreviewError({
          message: err instanceof Error && err.message
            ? err.message
            : tRef.current('reports.detail.preview.failedGeneric', 'Preview failed.'),
          issues: [],
        })
      } finally {
        settled = !controller.signal.aborted
        if (token === previewToken.current) setIsPreviewing(false)
      }
    }, PREVIEW_DEBOUNCE_MS)
    return () => {
      clearTimeout(handle)
      if (!settled && lastPreviewKey.current === requestKey) lastPreviewKey.current = null
      controller.abort()
    }
  }, [viewMode, canPreview, previewShapeKey, previewable, autoPreview, previewNonce])

  // Show the spinner while the load is in flight AND for the brief frame
  // after `isLoading` flips false but before `report` is populated — without
  // this guard the "Report not found" panel flashes on every refresh because
  // `report` is `null` (initial state) and `loadError` is also `null` (the
  // load effect resets it from a useEffect, one frame after the render).
  if (isLoading || (!loadError && !report) || (report && reportsFeatures.isLoading)) {
    return (
      <Page>
        <PageBody>
          <div className="flex items-center justify-center py-16">
            <Spinner />
          </div>
        </PageBody>
      </Page>
    )
  }

  if (loadError || !report) {
    return (
      <Page>
        <PageBody>
          <div className="rounded-md border border-status-error-border bg-status-error-bg px-4 py-6">
            <p className="text-sm text-status-error-text">{loadError ?? t('reports.detail.error.notFound', 'Report not found.')}</p>
            <Button asChild variant="outline" size="sm" className="mt-3">
              <Link href="/backend/reports">
                <ArrowLeft className="size-4" aria-hidden />
                <span>{t('reports.detail.actions.backToList', 'Back to reports')}</span>
              </Link>
            </Button>
          </div>
        </PageBody>
      </Page>
    )
  }

  return (
    <Page>
      <PageBody>
        <div className="flex flex-col gap-4">
          <BuilderHeader
            report={report}
            datasetLabel={dataset ? datasetDisplayLabel(dataset, t) : report.datasetId}
            canEdit={canEdit}
            isSaving={isSaving}
            isRunning={isRunning}
            isDirty={isDirty}
            viewMode={viewMode}
            canExport={reportsFeatures.canExport}
            backTarget={backTarget}
            onExportFile={handleExportFile}
            canExportDetails={runHasDetails}
            onRun={handleRun}
            onSave={handleSave}
            onSaveAs={reportsFeatures.canAuthor ? () => setSaveAsOpen(true) : undefined}
            onDelete={handleDelete}
            onOpenSettings={() => setSettingsOpen(true)}
            t={t}
          />

          {saveAsOpen ? (
            <DuplicateDialog
              open
              onOpenChange={setSaveAsOpen}
              kind="report"
              title={t('reports.detail.saveAs.title', 'Save as a new report')}
              source={{ id: report.id, name: name.trim() || report.name, folderId: report.folderId ?? null }}
              extraPayload={saveAsPayload}
              onDuplicated={(id) => router.push(`/backend/reports/${id}?view=configure`)}
            />
          ) : null}
          {canEdit ? (
            <Tabs value={viewMode === 'run' ? 'report' : 'configure'} onValueChange={(value) => handleViewChange(value === 'report' ? 'run' : 'edit')}>
              <TabsList aria-label={t('reports.detail.view.label', 'Report view')}>
                <TabsTrigger value="report">{t('reports.detail.view.report', 'Report')}</TabsTrigger>
                <TabsTrigger value="configure">{t('reports.detail.view.configure', 'Configure')}</TabsTrigger>
              </TabsList>
            </Tabs>
          ) : null}

          {viewMode === 'edit' ? (
            <DndContext
              sensors={dndSensors}
              collisionDetection={builderCollisionDetection}
              measuring={{ droppable: { strategy: MeasuringStrategy.Always } }}
              onDragStart={handleDragStart}
              onDragEnd={handleDragEnd}
              onDragCancel={handleDragCancel}
            >
              <ComputedFieldEditorsProvider
                definition={definition}
                datasetId={report.datasetId}
                fields={datasetFields}
                canEdit={canEdit}
                onChange={(next) => applyDefinition(() => next)}
                measureLabel={builderMeasureLabel}
                t={t}
              >
              <div className="flex flex-col gap-4 lg:flex-row lg:items-start">
                {fieldsCollapsed ? (
                  <CollapsedPanelRail
                    onExpand={() => setFieldsSidebarCollapsed(false)}
                    label={t('reports.detail.fields.expand', 'Show fields')}
                    testId="reports-fields-expand"
                    railTestId="reports-fields-rail"
                  />
                ) : (
                  <aside className="flex w-full shrink-0 flex-col gap-3 lg:w-60">
                    <div className="rounded-md border border-border bg-card p-3">
                      <TypeSelect
                        value={definition.type}
                        onChange={handleTypeChange}
                        canEdit={canEdit}
                        t={t}
                      />
                    </div>
                    <FieldList
                      fields={datasetFields}
                      hiddenPaths={dataset?.hiddenFieldPaths ?? []}
                      canEdit={canEdit}
                      isDraggingChip={isDraggingChip}
                      onCollapse={() => setFieldsSidebarCollapsed(true)}
                      t={t}
                    />
                  </aside>
                )}
                <div className="flex min-w-0 flex-1 flex-col gap-4">
                  {fieldsCollapsed ? (
                    <div className="rounded-md border border-border bg-card p-3 sm:max-w-xs">
                      <TypeSelect
                        value={definition.type}
                        onChange={handleTypeChange}
                        canEdit={canEdit}
                        t={t}
                      />
                    </div>
                  ) : null}
                  <EditorTabsCard
                    definition={definition}
                    parameters={parameters}
                    fields={datasetFields}
                    datasetId={report.datasetId}
                    recordsLabel={dataset ? t(dataset.labelKey, dataset.id) : report.datasetId}
                    relations={dataset?.relations ?? []}
                    canEdit={canEdit}
                    onDefinitionChange={(next) => applyDefinition(() => next)}
                    onParametersChange={(next) => { setParameters(next); markDirty() }}
                    t={t}
                  />
                  <PreviewSection
                    definition={definition}
                    runResult={previewResult}
                    previewError={previewError}
                    isRunning={isPreviewing}
                    viewMode="edit"
                    fieldByKey={fieldByKey}
                    recordHref={dataset?.recordHref ?? null}
                    detailsToggle={hasGroupDetails(definition) ? { checked: showDetails, onChange: handleShowDetailsChange } : null}
                    onColumnFormatChange={canEdit ? handleColumnFormatChange : undefined}
                    onConditionalFormatChange={canEdit ? handleConditionalFormatChange : undefined}
                    tierMeta={previewTierMeta}
                    toolbar={(
                      <div className="flex items-center gap-2">
                        <label className="flex items-center gap-2 text-xs text-muted-foreground">
                          <Switch
                            checked={autoPreview}
                            onCheckedChange={setAutoPreview}
                            aria-label={t('reports.tiers.autoPreview', 'Auto-preview')}
                            data-testid="reports-auto-preview-toggle"
                          />
                          {t('reports.tiers.autoPreview', 'Auto-preview')}
                        </label>
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          onClick={() => setPreviewNonce((value) => value + 1)}
                          disabled={isPreviewing}
                          data-testid="reports-preview-refresh"
                        >
                          <RefreshCw className="size-4" aria-hidden />
                          <span>{t('reports.tiers.refresh', 'Refresh')}</span>
                        </Button>
                      </div>
                    )}
                    notice={previewTierMeta?.status === 'too_heavy' ? (
                      <TooHeavyNotice
                        estimateRows={previewTierMeta.estimateRows}
                        busy={isRunning}
                        onRunInBackground={handleRunInBackground}
                      />
                    ) : null}
                    t={t}
                  />
                </div>
              </div>
              </ComputedFieldEditorsProvider>
              <DragOverlay dropAnimation={null}>
                {activeDragField ? (
                  <div className="pointer-events-none flex max-w-xs items-center gap-2 rounded-md border border-primary bg-popover px-3 py-2 text-sm shadow-lg">
                    <GripVertical className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                    <div className="flex min-w-0 flex-col">
                      <span className="truncate font-medium">{resultFieldLabel(activeDragField, t)}</span>
                      <span className="truncate font-mono text-[10px] leading-tight text-muted-foreground">{activeDragField.key}</span>
                    </div>
                  </div>
                ) : null}
              </DragOverlay>
            </DndContext>
          ) : (
            <>
              <RunParameterBar
                parameters={parameters}
                valueSourceFor={(param) => parameterValueSource(param.key, definition.filters as FilterShape[], report.datasetId)}
                values={runParamValues}
                isRunning={isRunning}
                onChange={(key, value) => setRunParamValues((prev) => ({ ...prev, [key]: value }))}
                onRun={handleRun}
                t={t}
              />
              {drill ? (
                <Alert status="information" size="sm" data-testid="reports-run-drill-notice">
                  <AlertDescription>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span>
                        {drill.filters.length
                          ? t('reports.detail.drill.notice', 'Showing the records behind the dashboard selection ({count} filters).', { count: drill.filters.length })
                          : ''}
                        {drill.fromRunAs ? ` ${t('reports.detail.drill.runAsNotice', 'The dashboard showed data as another user; these records are filtered by your own access.')}` : ''}
                      </span>
                      {drill.filters.length ? (
                        <Button type="button" size="sm" variant="outline" onClick={clearDrill} data-testid="reports-run-drill-clear">
                          {t('reports.detail.drill.clear', 'Show all records')}
                        </Button>
                      ) : null}
                    </div>
                  </AlertDescription>
                </Alert>
              ) : null}
              {asyncPending ? (
                <Alert status="information" size="sm" data-testid="reports-run-async-pending">
                  <AlertDescription>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span>{t('reports.detail.run.asyncPending', 'This report is large and runs in the background. Results appear here when ready.')}</span>
                      {asyncExecutionId ? (
                        <Button type="button" size="sm" variant="outline" onClick={handleCancelAsync} data-testid="reports-run-async-cancel">
                          {t('reports.tiers.cancel', 'Cancel')}
                        </Button>
                      ) : null}
                    </div>
                  </AlertDescription>
                </Alert>
              ) : null}
              {runError ? (
                <Alert status="error" size="sm" data-testid="reports-run-error">
                  <AlertDescription>{runError}</AlertDescription>
                </Alert>
              ) : null}
              <PreviewSection
                definition={definition}
                runResult={runResult}
                isRunning={isRunning}
                viewMode="run"
                fieldByKey={fieldByKey}
                recordHref={dataset?.recordHref ?? null}
                resultGroupKeys={savedGroupKeys ?? undefined}
                detailsToggle={runHasDetails ? { checked: showDetails, onChange: handleShowDetailsChange } : null}
                tierMeta={runTierMeta}
                toolbar={runResult && runTierMeta?.totalIsFloor && !drill ? (
                  <Button type="button" size="sm" variant="outline" onClick={handleCountAll} disabled={isCounting} data-testid="reports-count-all">
                    {isCounting ? <Spinner className="size-4" /> : null}
                    <span>{t('reports.tiers.countAll', 'Count all')}</span>
                  </Button>
                ) : null}
                footer={runResult && resultCursor?.cursor ? (
                  <div className="mt-3 flex justify-center">
                    <Button type="button" size="sm" variant="outline" onClick={handleLoadMore} disabled={isLoadingMore} data-testid="reports-load-more">
                      {isLoadingMore ? <Spinner className="size-4" /> : null}
                      <span>{t('reports.tiers.loadMore', 'Load more')}</span>
                    </Button>
                  </div>
                ) : null}
                t={t}
              />
            </>
          )}
        </div>
        <SettingsDialog
          open={settingsOpen}
          onOpenChange={setSettingsOpen}
          name={name}
          description={description}
          datasetLabel={dataset ? datasetDisplayLabel(dataset, t) : report.datasetId}
          canEdit={canEdit}
          isSaving={isSaving}
          onNameChange={(value) => { setName(value); markDirty() }}
          onDescriptionChange={(value) => { setDescription(value); markDirty() }}
          onDelete={canEdit ? () => { setSettingsOpen(false); handleDelete() } : undefined}
          reportId={report.id}
          reportType={report.type}
          canMaterialize={reportsFeatures.canMaterialize}
          reportUpdatedAt={report.updatedAt}
          onReportSaved={() => { void syncUpdatedAt(report.id) }}
          t={t}
        />
        {ConfirmDialogElement}
      </PageBody>
    </Page>
  )
}

// ---------- Header ----------

type BuilderHeaderProps = {
  report: ReportDetail
  /** Dataset name for the header (never the raw id unless the dataset is unknown). */
  datasetLabel: string
  canEdit: boolean
  isSaving: boolean
  isRunning: boolean
  isDirty: boolean
  viewMode: 'edit' | 'run'
  onExportFile: (format: ExportFileFormat, details: boolean) => void | Promise<void>
  canExport: boolean
  /** Grouped report with Details fields: the export menu offers "Aggregated / With details". */
  canExportDetails: boolean
  /** Back arrow target: the dashboard the report was opened from, else the reports list. */
  backTarget: { href: string; kind: 'dashboard' | 'reports' }
  onRun: () => void
  onSave: () => void
  /** "Save as…": copy the report with its unsaved changes; omitted without `reports.author`. */
  onSaveAs?: () => void
  onDelete: () => void
  onOpenSettings: () => void
  t: ReturnType<typeof useT>
}

type ExportFileFormat = 'csv' | 'xlsx' | 'json' | 'pdf' | 'xml' | 'markdown'

/** Every format goes through `POST /export` (XML and Markdown are served for small results only). */
const EXPORT_FILE_FORMATS: Array<{ value: ExportFileFormat; labelKey: string; fallback: string }> = [
  { value: 'csv', labelKey: 'reports.detail.actions.exportCsv', fallback: 'Export CSV' },
  { value: 'xlsx', labelKey: 'reports.detail.actions.exportXlsx', fallback: 'Export Excel (XLSX)' },
  { value: 'json', labelKey: 'reports.detail.actions.exportJson', fallback: 'Export JSON' },
  { value: 'pdf', labelKey: 'reports.detail.actions.exportPdf', fallback: 'Export PDF' },
  { value: 'xml', labelKey: 'reports.detail.actions.exportXml', fallback: 'Export XML' },
  { value: 'markdown', labelKey: 'reports.detail.actions.exportMarkdown', fallback: 'Export Markdown' },
]

function BuilderHeader({
  report,
  datasetLabel,
  canEdit,
  isSaving,
  isRunning,
  isDirty,
  viewMode,
  canExport,
  backTarget,
  onExportFile,
  canExportDetails,
  onRun,
  onSave,
  onSaveAs,
  onDelete,
  onOpenSettings,
  t,
}: BuilderHeaderProps) {
  void onDelete
  const [exportOpen, setExportOpen] = React.useState(false)
  const [exportWithDetails, setExportWithDetails] = React.useState(false)
  const exportRef = React.useRef<HTMLDivElement>(null)
  React.useEffect(() => {
    if (!exportOpen) return
    function onDocClick(event: MouseEvent) {
      const node = exportRef.current
      if (node && event.target instanceof Node && !node.contains(event.target)) setExportOpen(false)
    }
    document.addEventListener('mousedown', onDocClick)
    return () => document.removeEventListener('mousedown', onDocClick)
  }, [exportOpen])

  const subtitle = t('reports.detail.metaLine', '{type} · {dataset}')
    .replace('{type}', t(`reports.list.types.${report.type}`, report.type))
    .replace('{dataset}', datasetLabel)
  return (
    <FormHeader
      mode="detail"
      backHref={backTarget.href}
      backLabel={backTarget.kind === 'dashboard'
        ? t('reports.detail.actions.backToDashboard', 'Back to dashboard')
        : t('reports.detail.actions.backToList', 'Back to reports')}
      title={report.name}
      subtitle={subtitle}
      actionsContent={(
      <div className="flex items-center gap-2">
        {viewMode === 'edit' ? (
          <Button type="button" variant="outline" onClick={onRun} disabled={isRunning}>
            <Play className="size-4" aria-hidden />
            <span>{isRunning ? t('reports.detail.actions.running', 'Running…') : t('reports.detail.actions.run', 'Run')}</span>
          </Button>
        ) : null}
        {/* Export belongs to reading the report, not to configuring it. */}
        {canExport && viewMode === 'run' ? (
        <div className="relative" ref={exportRef}>
          <Button
            type="button"
            variant="outline"
            onClick={() => setExportOpen((prev) => !prev)}
            aria-expanded={exportOpen}
          >
            <Download className="size-4" aria-hidden />
            <span>{t('reports.detail.actions.export', 'Export')}</span>
          </Button>
          {exportOpen ? (
            <div className="absolute right-0 z-10 mt-1 w-56 rounded-md border border-border bg-popover p-1 shadow-lg">
              {canExportDetails ? (
                <div
                  className="mb-1 grid grid-cols-2 gap-1 border-b border-border pb-1"
                  role="group"
                  aria-label={t('reports.export.contents', 'File contents')}
                >
                  <Button
                    type="button"
                    size="sm"
                    variant={exportWithDetails ? 'ghost' : 'secondary'}
                    aria-pressed={!exportWithDetails}
                    onClick={() => setExportWithDetails(false)}
                    data-testid="reports-export-aggregated"
                  >
                    {t('reports.export.aggregated', 'Aggregated')}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant={exportWithDetails ? 'secondary' : 'ghost'}
                    aria-pressed={exportWithDetails}
                    onClick={() => setExportWithDetails(true)}
                    data-testid="reports-export-with-details"
                  >
                    {t('reports.export.withDetails', 'With details')}
                  </Button>
                </div>
              ) : null}
              <ul className="space-y-0.5">
                {EXPORT_FILE_FORMATS.map((fmt) => (
                  <li key={fmt.value}>
                    <Button
                      type="button"
                      variant="ghost"
                      className="w-full justify-start font-normal"
                      data-testid={`reports-export-${fmt.value}`}
                      onClick={() => {
                        setExportOpen(false)
                        void onExportFile(fmt.value, canExportDetails && exportWithDetails)
                      }}
                    >
                      {t(fmt.labelKey, fmt.fallback)}
                    </Button>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </div>
        ) : null}
        {canEdit ? (
          <Button type="button" onClick={onSave} disabled={isSaving || !isDirty}>
            <Save className="size-4" aria-hidden />
            <span>{isSaving ? t('reports.detail.actions.saving', 'Saving…') : t('reports.detail.actions.save', 'Save')}</span>
          </Button>
        ) : null}
        {onSaveAs ? (
          <Button type="button" variant="outline" onClick={onSaveAs} data-testid="reports-save-as">
            <CopyPlus className="size-4" aria-hidden />
            <span>{t('reports.detail.actions.saveAs', 'Save as…')}</span>
          </Button>
        ) : null}
        {canEdit ? (
          <Button type="button" variant="outline" onClick={onOpenSettings} aria-label={t('reports.detail.actions.settings', 'Settings')}>
            <Settings className="size-4" aria-hidden />
            <span>{t('reports.detail.actions.settings', 'Settings')}</span>
          </Button>
        ) : null}
      </div>
      )}
    />
  )
}

// ---------- Settings dialog ----------

type SettingsDialogProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  name: string
  description: string
  datasetLabel: string
  canEdit: boolean
  isSaving: boolean
  onNameChange: (value: string) => void
  onDescriptionChange: (value: string) => void
  onDelete?: () => void
  reportId: string
  reportType: string
  canMaterialize: boolean
  reportUpdatedAt: string | null
  onReportSaved: () => void
  t: ReturnType<typeof useT>
}

function SettingsDialog({
  open,
  onOpenChange,
  name,
  description,
  datasetLabel,
  canEdit,
  isSaving,
  onNameChange,
  onDescriptionChange,
  onDelete,
  reportId,
  reportType,
  canMaterialize,
  reportUpdatedAt,
  onReportSaved,
  t,
}: SettingsDialogProps) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{t('reports.detail.sections.metadata', 'Report settings')}</DialogTitle>
          <DialogDescription>
            {t('reports.detail.settings.hint', 'Name and description of this report. The dataset is fixed at creation time.')}
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-4">
          <label className="block space-y-1">
            <span className="text-xs font-medium text-muted-foreground">{t('reports.detail.fields.name', 'Name')}</span>
            <Input
              value={name}
              onChange={(e) => onNameChange(e.target.value)}
              disabled={!canEdit || isSaving}
            />
          </label>
          <label className="block space-y-1">
            <span className="text-xs font-medium text-muted-foreground">{t('reports.detail.fields.description', 'Description')}</span>
            <Textarea
              value={description}
              onChange={(e) => onDescriptionChange(e.target.value)}
              disabled={!canEdit || isSaving}
              rows={3}
            />
          </label>
          <div className="space-y-1">
            <span className="text-xs font-medium text-muted-foreground">{t('reports.detail.fields.dataset', 'Dataset')}</span>
            <p className="text-sm">{datasetLabel}</p>
          </div>
          {open ? (
            <div className="border-t border-border pt-4">
              <h3 className="mb-3 text-overline text-muted-foreground">{t('reports.performance.title', 'Performance')}</h3>
              <PerformanceSettings reportId={reportId} reportType={reportType} canEdit={canEdit} canMaterialize={canMaterialize} reportUpdatedAt={reportUpdatedAt} onReportSaved={onReportSaved} />
            </div>
          ) : null}
        </div>
        <DialogFooter className="sm:justify-between">
          {onDelete ? (
            <Button type="button" variant="destructive" onClick={onDelete}>
              <Trash2 className="size-4" aria-hidden />
              <span>{t('reports.detail.actions.delete', 'Delete report')}</span>
            </Button>
          ) : <span />}
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
            {t('reports.detail.actions.close', 'Close')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

// ---------- Field list ----------

type FieldListProps = {
  fields: DatasetFieldRow[]
  hiddenPaths: string[]
  canEdit: boolean
  isDraggingChip: boolean
  onCollapse: () => void
  t: ReturnType<typeof useT>
}

function FieldList({ fields, hiddenPaths, canEdit, isDraggingChip, onCollapse, t }: FieldListProps) {
  const [query, setQuery] = React.useState('')
  const editors = useComputedFieldEditors()
  const computedKeys = React.useMemo(() => {
    const keys = new Set<string>()
    for (const bucket of editors?.definition.buckets ?? []) keys.add(bucket.alias)
    for (const formula of editors?.definition.formulas ?? []) keys.add(formula.alias)
    return keys
  }, [editors?.definition.buckets, editors?.definition.formulas])
  const datasetOnly = React.useMemo(() => fields.filter((field) => !computedKeys.has(field.key)), [computedKeys, fields])
  const visibleFields = React.useMemo(
    () => filterFieldsByQuery(datasetOnly, query, (key, fallback) => t(key, fallback)),
    [datasetOnly, query, t],
  )
  return (
    <section className="space-y-2 rounded-md border border-border bg-card p-2" data-testid="reports-fields-sidebar">
      <div className="flex items-center justify-between gap-2 pl-1">
        <h2 className="text-overline text-muted-foreground">{t('reports.detail.sections.fields', 'Dataset fields')}</h2>
        <IconButton
          type="button"
          variant="ghost"
          size="xs"
          onClick={onCollapse}
          aria-label={t('reports.detail.fields.collapse', 'Hide fields')}
          aria-expanded
          data-testid="reports-fields-collapse"
        >
          <PanelLeftClose className="size-3.5" aria-hidden />
        </IconButton>
      </div>
      {fields.length > 0 ? (
        <SearchInput
          size="sm"
          value={query}
          onChange={setQuery}
          placeholder={t('reports.detail.fields.search', 'Search fields…')}
          aria-label={t('reports.detail.fields.search', 'Search fields…')}
          clearLabel={t('reports.detail.fields.searchClear', 'Clear field search')}
        />
      ) : null}
      {canEdit && fields.length > 0 ? (
        <p className="px-1 text-xs text-muted-foreground">
          {t('reports.detail.fields.dragHintZones', 'Drag a field into a zone. Drag a chip onto the remove strip to remove it.')}
        </p>
      ) : null}
      {canEdit ? <RemoveDropStrip active={isDraggingChip} t={t} /> : null}
      {datasetOnly.length === 0 ? (
        <p className="px-1 text-sm text-muted-foreground">{t('reports.detail.fields.empty', 'No fields available for this dataset.')}</p>
      ) : visibleFields.length === 0 ? (
        <p className="px-1 text-xs text-muted-foreground" data-testid="reports-fields-no-match">
          {t('reports.detail.fields.noMatch', 'No fields match "{query}".', { query: query.trim() })}
        </p>
      ) : (
        <ul className="max-h-[70vh] space-y-0.5 overflow-y-auto pr-1">
          {visibleFields.map((field, index) => {
            const heading = field.group && field.group !== visibleFields[index - 1]?.group ? field.group : null
            return (
              <React.Fragment key={field.key}>
                {heading ? (
                  <li className="px-1 pt-2 text-overline text-muted-foreground" data-testid="reports-fields-group">{heading}</li>
                ) : null}
                <DraggableFieldRow field={field} canEdit={canEdit} t={t} />
              </React.Fragment>
            )
          })}
        </ul>
      )}
      {hiddenPaths.length > 0 ? (
        <p className="px-1 text-xs text-muted-foreground">
          {t('reports.detail.fields.hiddenCount', '{count} hidden by ACL').replace('{count}', String(hiddenPaths.length))}
        </p>
      ) : null}
      <ComputedPaletteSection query={query} />
    </section>
  )
}

/**
 * Explicit remove target (F14). It is a droppable only while a chip is being
 * dragged, so a sidebar field can never resolve to it.
 */
function RemoveDropStrip({ active, t }: { active: boolean; t: ReturnType<typeof useT> }) {
  const drop = useDroppable({ id: REMOVE_DROP_ID, disabled: !active })
  if (!active) return <div ref={drop.setNodeRef} className="hidden" aria-hidden />
  return (
    <div
      ref={drop.setNodeRef}
      data-testid="reports-remove-drop-strip"
      className={cn(
        'flex items-center justify-center gap-2 rounded-md border border-dashed px-3 py-3 text-xs font-medium transition-colors',
        drop.isOver
          ? 'border-status-error-border bg-status-error-bg text-status-error-text'
          : 'border-border bg-muted/40 text-muted-foreground',
      )}
    >
      <Trash2 className="size-3.5" aria-hidden />
      <span>
        {drop.isOver
          ? t('reports.detail.fields.dropToRemove', 'Drop here to remove from the zone.')
          : t('reports.detail.fields.removeStrip', 'Drag a chip here to remove it')}
      </span>
    </div>
  )
}

type DraggableFieldRowProps = {
  field: DatasetFieldRow
  canEdit: boolean
  t: ReturnType<typeof useT>
}

function DraggableFieldRow({ field, canEdit, t }: DraggableFieldRowProps) {
  const { attributes, listeners, setNodeRef, isDragging } = useDraggable({
    id: `field:${field.key}`,
    disabled: !canEdit,
  })
  const label = resultFieldLabel(field, t)
  // Under its group heading a joined field shows its own name; the full label stays in the tooltip.
  const listLabel = field.shortLabel ?? label
  return (
    <li
      ref={setNodeRef}
      title={`${label} (${field.key})`}
      className={cn(
        'rounded-sm border border-transparent px-1.5 py-1 hover:border-border hover:bg-muted/50',
        canEdit ? 'cursor-grab touch-none active:cursor-grabbing' : '',
        isDragging ? 'opacity-50' : '',
      )}
      aria-label={t('reports.detail.fields.dragField', 'Drag {name} into a zone').replace('{name}', label)}
      {...(canEdit ? attributes : {})}
      {...(canEdit ? listeners : {})}
    >
      <div className="flex items-center gap-1.5">
        {canEdit ? <GripVertical className="size-3 shrink-0 text-muted-foreground" aria-hidden /> : null}
        <span className="min-w-0 flex-1 truncate text-xs font-medium text-foreground">{listLabel}</span>
        <span className="shrink-0 text-xs text-muted-foreground">{field.kind}</span>
      </div>
      <div className={cn('truncate font-mono text-[10px] leading-tight text-muted-foreground', canEdit ? 'pl-4' : '')}>{field.key}</div>
    </li>
  )
}

// ---------- Type switcher ----------

type TypeSelectProps = {
  value: ReportType
  onChange: (next: ReportType) => void
  canEdit: boolean
  t: ReturnType<typeof useT>
}

const TYPE_OPTIONS: ReadonlyArray<ReportType> = REPORT_TYPES

function TypeSelect({ value, onChange, canEdit, t }: TypeSelectProps) {
  return (
    <label className="block space-y-1">
      <span className="text-overline text-muted-foreground">{t('reports.detail.sections.type', 'Report type')}</span>
      <select
        value={value}
        onChange={(e) => onChange(e.target.value as ReportType)}
        disabled={!canEdit}
        className="h-9 w-full rounded-md border border-input bg-background px-2 text-sm"
      >
        {TYPE_OPTIONS.map((option) => (
          <option key={option} value={option}>{t(`reports.list.types.${option}`, option)}</option>
        ))}
      </select>
    </label>
  )
}

// ---------- Per-type canvas ----------

type CanvasProps = {
  definition: Definition
  fields: DatasetFieldRow[]
  canEdit: boolean
  onChange: (next: Definition) => void
  t: ReturnType<typeof useT>
}

function PerTypeCanvas({ definition, fields, canEdit, onChange, t }: CanvasProps) {
  const fieldByKey = React.useMemo(() => {
    const map = new Map<string, DatasetFieldRow>()
    for (const f of fields) map.set(f.key, f)
    return map
  }, [fields])

  const typeCanvas = (() => {
    switch (definition.type) {
    case 'flat_list':
      return (
        <FlatListCanvas
          definition={definition}
          fields={fields}
          canEdit={canEdit}
          onChange={onChange}
          t={t}
        />
      )
    case 'grouped':
      return (
        <GroupedCanvas
          definition={definition}
          fields={fields}
          fieldByKey={fieldByKey}
          canEdit={canEdit}
          onChange={onChange}
          t={t}
        />
      )
    case 'pivot':
      return (
        <PivotCanvas
          definition={definition}
          fields={fields}
          fieldByKey={fieldByKey}
          canEdit={canEdit}
          onChange={onChange}
          t={t}
        />
      )
    case 'chart':
      return (
        <ChartCanvas
          definition={definition}
          fields={fields}
          fieldByKey={fieldByKey}
          canEdit={canEdit}
          onChange={onChange}
          t={t}
        />
      )
    case 'summary':
      return (
        <SummaryCanvas
          definition={definition}
          fields={fields}
          fieldByKey={fieldByKey}
          canEdit={canEdit}
          onChange={onChange}
          t={t}
        />
      )
    }
  })()

  return typeCanvas ?? null
}

// ---------- Editor tabs (Fields / Filters / Parameters) ----------

type EditorTabsCardProps = {
  definition: Definition
  parameters: ParameterDef[]
  fields: DatasetFieldRow[]
  datasetId: string
  recordsLabel: string
  relations: DatasetRelationOption[]
  canEdit: boolean
  onDefinitionChange: (next: Definition) => void
  onParametersChange: (next: ParameterDef[]) => void
  t: ReturnType<typeof useT>
}

function EditorTabsCard({
  definition,
  parameters,
  fields,
  datasetId,
  recordsLabel,
  relations,
  canEdit,
  onDefinitionChange,
  onParametersChange,
  t,
}: EditorTabsCardProps) {
  const fieldByKey = React.useMemo(() => {
    const map = new Map<string, DatasetFieldRow>()
    for (const f of fields) map.set(f.key, f)
    return map
  }, [fields])

  const filterableFields = React.useMemo(
    () => fields.filter((f) => f.filterable !== false),
    [fields],
  )

  const filterCount = (definition.filters as FilterShape[] | undefined)?.length ?? 0
  const crossFilterCount = definition.crossFilters?.length ?? 0
  const parameterCount = parameters.length
  // Each kind of setting gets its own tab; the tabs a report shows depend on its type.
  const hasTotalsTab = definition.type === 'grouped'
  const [tab, setTab] = React.useState('fields')
  React.useEffect(() => {
    if (tab === 'totals' && !hasTotalsTab) setTab('fields')
  }, [hasTotalsTab, tab])

  return (
    <div className="flex min-w-0 flex-col rounded-md border border-border bg-card">
      <Tabs value={tab} onValueChange={setTab} className="flex flex-col">
        <div className="border-b border-border px-3 py-2">
          <TabsList>
            <TabsTrigger value="fields">{t('reports.detail.tabs.fields', 'Fields')}</TabsTrigger>
            {hasTotalsTab ? (
              <TabsTrigger value="totals">{t('reports.detail.tabs.totals', 'Totals')}</TabsTrigger>
            ) : null}
            <TabsTrigger value="filters">
              {t('reports.detail.tabs.filtersAndSorting', 'Filters & Sorting')}
              {filterCount + crossFilterCount > 0 ? (
                <span className="ml-2 rounded-full bg-muted px-1.5 text-xs font-medium">{filterCount + crossFilterCount}</span>
              ) : null}
            </TabsTrigger>
            <TabsTrigger value="parameters">
              {t('reports.detail.tabs.parameters', 'Parameters')}
              {parameterCount > 0 ? (
                <span className="ml-2 rounded-full bg-muted px-1.5 text-xs font-medium">{parameterCount}</span>
              ) : null}
            </TabsTrigger>
          </TabsList>
        </div>
        <TabsContent value="fields" className="p-3">
          <PerTypeCanvas
            definition={definition}
            fields={fields}
            canEdit={canEdit}
            onChange={onDefinitionChange}
            t={t}
          />
        </TabsContent>
        {definition.type === 'grouped' ? (
          <TabsContent value="totals" className="p-3">
            <GroupedTotalsOptions definition={definition} canEdit={canEdit} onChange={onDefinitionChange} t={t} />
          </TabsContent>
        ) : null}
        <TabsContent value="filters" className="space-y-3 p-3">
          <FiltersSection
            datasetId={datasetId}
            filters={definition.filters as FilterShape[]}
            fields={filterableFields}
            fieldByKey={fieldByKey}
            canEdit={canEdit}
            onChange={(nextFilters) => {
              const next = { ...definition, filters: nextFilters } as Definition
              onDefinitionChange(nextFilters.length === 0 ? withExtra(next, 'filterLogic', undefined) : next)
            }}
            filterLogic={definition.filterLogic ?? ''}
            onFilterLogicChange={(logic) => onDefinitionChange(withExtra(definition, 'filterLogic', logic))}
            parameters={parameters}
            t={t}
          />
          <CrossFiltersSection
            crossFilters={definition.crossFilters ?? []}
            relations={relations}
            recordsLabel={recordsLabel}
            canEdit={canEdit}
            onChange={(next) => onDefinitionChange(withExtra(definition, 'crossFilters', next))}
            opsForField={(field) => opsForField(relationFieldRow(field))}
            defaultValueForField={(field) => defaultLiteralValue(relationFieldRow(field))}
            renderValueInput={({ field, op, value, onChange, datasetId: relationDatasetId }) => renderLiteralValueInput({
              field: field ? relationFieldRow(field) : undefined,
              datasetId: relationDatasetId,
              op,
              value,
              onChange,
              canEdit,
              isBetween: op === 'between',
              isInList: op === 'in' || op === 'nin',
              t,
            })}
            t={t}
          />
          <div className="border-t border-border pt-3">
            <SortEditor
              definition={asBuilderDefinition(definition)}
              fields={fields}
              fieldByKey={fieldByKey}
              canEdit={canEdit}
              onChange={(next) => onDefinitionChange(next as unknown as Definition)}
              t={t}
            />
          </div>
        </TabsContent>
        <TabsContent value="parameters" className="p-3">
          <ParametersSection
            parameters={parameters}
            filters={definition.filters as FilterShape[]}
            canEdit={canEdit}
            onChange={(nextParameters, nextFilters) => {
              if (nextFilters) {
                const next = { ...definition, filters: nextFilters } as Definition
                onDefinitionChange(nextFilters.length === 0 ? withExtra(next, 'filterLogic', undefined) : next)
              }
              onParametersChange(nextParameters)
            }}
            t={t}
          />
        </TabsContent>
      </Tabs>
    </div>
  )
}

function fieldByKeyOf(fields: readonly DatasetFieldRow[]): Map<string, DatasetFieldRow> {
  return new Map(fields.map((field) => [field.key, field]))
}

function relationFieldRow(field: RelationField): DatasetFieldRow {
  return { key: field.key, labelKey: field.labelKey, kind: field.kind, encrypted: field.encrypted, options: field.options }
}

// ---------- Common zone primitives ----------

type ZoneProps = {
  /** Stable, unique zone id used by the DnD drop-router (e.g. `groupBy`, `measures`, `rows`). */
  zoneId?: string
  title: string
  description?: string
  children: React.ReactNode
  emptyLabel?: string
  isEmpty?: boolean
}

function Zone({ zoneId, title, description, children, emptyLabel, isEmpty }: ZoneProps) {
  const drop = useDroppable({ id: zoneId ? `${ZONE_DROP_PREFIX}${zoneId}` : `${ZONE_DROP_PREFIX}__inert__`, disabled: !zoneId })
  return (
    <section
      ref={drop.setNodeRef}
      className={cn(
        'space-y-1.5 rounded-md border border-dashed border-border bg-card/60 px-3 py-2 transition-colors',
        drop.isOver ? 'border-primary bg-primary/5' : '',
      )}
      data-zone-id={zoneId}
    >
      <div className="flex items-center justify-between gap-2">
        <div>
          <h3 className="text-sm font-medium text-foreground">{title}</h3>
          {description ? <p className="text-xs text-muted-foreground">{description}</p> : null}
        </div>
      </div>
      <div className="min-h-8 space-y-1">
        {isEmpty && emptyLabel ? <p className="px-2 py-1 text-xs text-muted-foreground">{emptyLabel}</p> : null}
        {/* Children hold the zone's "Add field" / "Add measure" picker: an empty zone still offers it. */}
        {children}
      </div>
    </section>
  )
}

type FieldPickerProps = {
  fields: DatasetFieldRow[]
  selected: ReadonlySet<string>
  disabled?: boolean
  buttonLabel: string
  onPick: (fieldKey: string) => void
  /** Measure picker: group fields by the aggregations they allow (numbers, dates, count only), with search. */
  measureGroups?: boolean
  t: ReturnType<typeof useT>
}

const MEASURE_GROUP_LABELS: Record<MeasureFieldGroup, { key: string; fallback: string }> = {
  numbers: { key: 'reports.detail.picker.groups.numbers', fallback: 'Numbers' },
  dates: { key: 'reports.detail.picker.groups.dates', fallback: 'Dates' },
  count_only: { key: 'reports.detail.picker.groups.countOnly', fallback: 'Count only' },
}

function PickerFieldOption({ field, onPick, t }: { field: DatasetFieldRow; onPick: (key: string) => void; t: ReturnType<typeof useT> }) {
  return (
    <li>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="h-auto w-full flex-col items-start gap-0.5 px-2 py-1 text-left font-normal"
        onClick={() => onPick(field.key)}
        data-testid={`reports-picker-field-${field.key}`}
      >
        <span className="font-medium">{resultFieldLabel(field, t)}</span>
        <span className="font-mono text-xs leading-tight text-muted-foreground">{field.key} · {field.kind}</span>
      </Button>
    </li>
  )
}

function MeasurePickerGroups({ fields, onPick, t }: { fields: DatasetFieldRow[]; onPick: (key: string) => void; t: ReturnType<typeof useT> }) {
  const [query, setQuery] = React.useState('')
  const [countOnlyOpen, setCountOnlyOpen] = React.useState(false)
  const visible = React.useMemo(() => filterFieldsByQuery(fields, query, (key, fallback) => t(key, fallback)), [fields, query, t])
  const groups = React.useMemo(() => partitionMeasureFields(visible), [visible])
  const searching = query.trim().length > 0
  return (
    <div className="space-y-1" data-testid="reports-measure-picker">
      <SearchInput
        size="sm"
        value={query}
        onChange={setQuery}
        placeholder={t('reports.detail.fields.search', 'Search fields…')}
        aria-label={t('reports.detail.fields.search', 'Search fields…')}
        clearLabel={t('reports.detail.fields.searchClear', 'Clear field search')}
      />
      {visible.length === 0 ? (
        <p className="px-3 py-2 text-xs text-muted-foreground">{t('reports.detail.picker.empty', 'No more fields available.')}</p>
      ) : null}
      {(['numbers', 'dates'] as const).map((group) => groups[group].length > 0 ? (
        <section key={group} data-testid={`reports-measure-group-${group}`}>
          <h4 className="px-2 pt-1 text-overline text-muted-foreground">{t(MEASURE_GROUP_LABELS[group].key, MEASURE_GROUP_LABELS[group].fallback)}</h4>
          <ul className="space-y-0.5">
            {groups[group].map((field) => <PickerFieldOption key={field.key} field={field} onPick={onPick} t={t} />)}
          </ul>
        </section>
      ) : null)}
      {groups.count_only.length > 0 ? (
        <section data-testid="reports-measure-group-count_only">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-auto w-full justify-between px-2 py-1 text-overline text-muted-foreground"
            aria-expanded={countOnlyOpen || searching}
            onClick={() => setCountOnlyOpen((prev) => !prev)}
            data-testid="reports-measure-group-count_only-toggle"
          >
            <span>{t(MEASURE_GROUP_LABELS.count_only.key, MEASURE_GROUP_LABELS.count_only.fallback)}</span>
            <span>{groups.count_only.length}</span>
          </Button>
          {countOnlyOpen || searching ? (
            <ul className="space-y-0.5">
              {groups.count_only.map((field) => <PickerFieldOption key={field.key} field={field} onPick={onPick} t={t} />)}
            </ul>
          ) : null}
        </section>
      ) : null}
    </div>
  )
}

function FieldPicker({ fields, selected, disabled, buttonLabel, onPick, measureGroups, t }: FieldPickerProps) {
  const [open, setOpen] = React.useState(false)
  const containerRef = React.useRef<HTMLDivElement>(null)
  React.useEffect(() => {
    if (!open) return
    function onDocClick(event: MouseEvent) {
      const node = containerRef.current
      if (node && event.target instanceof Node && !node.contains(event.target)) {
        setOpen(false)
      }
    }
    document.addEventListener('mousedown', onDocClick)
    return () => document.removeEventListener('mousedown', onDocClick)
  }, [open])

  const available = fields.filter((f) => !selected.has(f.key))

  // A computed field created from this picker joins this zone once it shows up in `fields`.
  const [pending, setPending] = React.useState<{ alias: string; fields: DatasetFieldRow[] } | null>(null)
  React.useEffect(() => {
    if (!pending || fields === pending.fields) return
    if (fields.some((field) => field.key === pending.alias) && !selected.has(pending.alias)) onPick(pending.alias)
    setPending(null)
  }, [fields, onPick, pending, selected])
  const startComputed = React.useCallback(
    (alias: string) => setPending({ alias, fields }),
    [fields],
  )

  return (
    <div className="relative inline-flex flex-wrap items-center gap-2" ref={containerRef}>
      <Button
        type="button"
        size="sm"
        variant="outline"
        disabled={disabled || available.length === 0}
        onClick={() => setOpen((prev) => !prev)}
      >
        <Plus className="size-3.5" aria-hidden />
        <span>{buttonLabel}</span>
      </Button>
      {!disabled ? <AddComputedFieldButton onCreated={startComputed} t={t} /> : null}
      {open ? (
        <div className="absolute left-0 top-full z-10 mt-1 max-h-64 w-72 overflow-y-auto rounded-md border border-border bg-popover p-1 shadow-lg">
          {measureGroups && available.length > 0 ? (
            <MeasurePickerGroups fields={available} onPick={(key) => { onPick(key); setOpen(false) }} t={t} />
          ) : available.length === 0 ? (
            <p className="px-3 py-2 text-xs text-muted-foreground">
              {t('reports.detail.picker.empty', 'No more fields available.')}
            </p>
          ) : (
            <ul className="space-y-0.5">
              {available.map((field) => (
                <PickerFieldOption key={field.key} field={field} onPick={(key) => { onPick(key); setOpen(false) }} t={t} />
              ))}
            </ul>
          )}
        </div>
      ) : null}
    </div>
  )
}

const COMPUTED_CHOICES: Array<{ kind: Extract<ComputedKind, 'buckets' | 'formulas'>; labelKey: string; label: string; hintKey: string; hint: string }> = [
  {
    kind: 'buckets',
    labelKey: 'reports.authoring.computed.choice.bucket',
    label: 'Bucket',
    hintKey: 'reports.authoring.computed.choice.bucketHint',
    hint: 'Group the values of a field into named categories.',
  },
  {
    kind: 'formulas',
    labelKey: 'reports.authoring.computed.choice.formula',
    label: 'Formula',
    hintKey: 'reports.authoring.computed.choice.formulaHint',
    hint: 'Calculate a value from other fields of each row.',
  },
]

/**
 * "Add computed field" next to a zone's "Add field": pick bucket or formula,
 * fill in the editor, and the new field is added to the zone.
 */
function AddComputedFieldButton({ onCreated, t }: { onCreated: (alias: string) => void; t: ReturnType<typeof useT> }) {
  const editors = useComputedFieldEditors()
  const [open, setOpen] = React.useState(false)
  const ref = React.useRef<HTMLDivElement>(null)
  React.useEffect(() => {
    if (!open) return
    function onDocClick(event: MouseEvent) {
      const node = ref.current
      if (node && event.target instanceof Node && !node.contains(event.target)) setOpen(false)
    }
    document.addEventListener('mousedown', onDocClick)
    return () => document.removeEventListener('mousedown', onDocClick)
  }, [open])
  if (!editors || !editors.canEdit) return null
  const choices = COMPUTED_CHOICES.filter((choice) => editors.canAdd(choice.kind))
  return (
    <div className="relative" ref={ref}>
      <Button
        type="button"
        size="sm"
        variant="ghost"
        disabled={choices.length === 0}
        onClick={() => setOpen((prev) => !prev)}
        aria-expanded={open}
        data-testid="reports-add-computed-field"
      >
        <Plus className="size-3.5" aria-hidden />
        <span>{t('reports.authoring.computed.add', 'Add computed field')}</span>
      </Button>
      {open ? (
        <ul className="absolute left-0 top-full z-10 mt-1 w-72 space-y-0.5 rounded-md border border-border bg-popover p-1 shadow-lg" role="menu">
          {choices.map((choice) => (
            <li key={choice.kind} role="none">
              <button
                type="button"
                role="menuitem"
                className="flex w-full flex-col items-start gap-0.5 rounded-sm px-2 py-1.5 text-left text-sm hover:bg-muted"
                data-testid={`reports-add-computed-${choice.kind}`}
                onClick={() => {
                  setOpen(false)
                  editors.open(choice.kind, null, onCreated)
                }}
              >
                <span className="font-medium">{t(choice.labelKey, choice.label)}</span>
                <span className="text-xs text-muted-foreground">{t(choice.hintKey, choice.hint)}</span>
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  )
}

/**
 * Date bucket picker for a group key chip (grouped / chart group by, pivot
 * rows and columns). Renders nothing for a non-date field.
 */
function GroupKeyGranularity({ definition, fieldKey, field, canEdit, onChange, t }: {
  definition: GroupedDef | ChartDef | PivotDef
  fieldKey: string
  field: DatasetFieldRow | undefined
  canEdit: boolean
  onChange: (next: Definition) => void
  t: ReturnType<typeof useT>
}) {
  if (!isDateGroupField(field)) return null
  return (
    <DateGranularitySelect
      fieldLabel={field ? resultFieldLabel(field, t) : fieldKey}
      value={definition.granularity?.[fieldKey]}
      disabled={!canEdit}
      onChange={(unit) => onChange(setGroupKeyGranularity(asBuilderDefinition(definition), fieldKey, unit) as unknown as Definition)}
      t={t}
    />
  )
}

type ChipProps = {
  label: string
  sublabel?: string
  onRemove?: () => void
  disabled?: boolean
  children?: React.ReactNode
  /**
   * When provided, the chip becomes draggable + sortable. Built by
   * `chipId(zoneId, key)` from the field key / measure alias, so it stays
   * stable across reorders. Drives reorder (chip → chip) and remove
   * (chip → remove strip).
   */
  dragId?: string
  /** Field key of the chip; buckets and row formulas get an edit action. */
  fieldKey?: string
}

function Chip({ label, sublabel, onRemove, disabled, children, dragId, fieldKey }: ChipProps) {
  const t = useT()
  const dragLabel = t('reports.detail.chip.drag', 'Drag {name} to reorder', { name: label })
  const removeLabel = t('reports.detail.chip.remove', 'Remove {name}', { name: label })
  const sortable = useSortable({ id: dragId ?? '__chip_inert__', disabled: !dragId || disabled })
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = sortable
  const handleStyle: React.CSSProperties | undefined = dragId
    ? { transform: CSS.Transform.toString(transform), transition }
    : undefined
  return (
    <div
      ref={dragId ? setNodeRef : undefined}
      style={handleStyle}
      className={cn(
        'flex items-center gap-2 rounded-md border border-border bg-background px-2 py-1 text-sm',
        isDragging ? 'opacity-50' : '',
      )}
    >
      {dragId ? (
        <span
          className={cn('flex shrink-0 items-center text-muted-foreground', disabled ? 'opacity-50' : 'cursor-grab active:cursor-grabbing')}
          {...(disabled ? {} : attributes)}
          {...(disabled ? {} : listeners)}
          aria-label={dragLabel}
        >
          <GripVertical className="size-3.5" aria-hidden />
        </span>
      ) : null}
      <div className="flex flex-col">
        <span className="font-medium">{label}</span>
        {sublabel ? <span className="font-mono text-[10px] leading-tight text-muted-foreground">{sublabel}</span> : null}
      </div>
      {children ? <div className="ml-auto">{children}</div> : null}
      {fieldKey && !disabled ? <ComputedEditButton fieldKey={fieldKey} label={label} /> : null}
      {onRemove ? (
        <IconButton
          type="button"
          variant="ghost"
          size="xs"
          className="ml-1"
          onClick={() => { if (!disabled) onRemove() }}
          disabled={disabled}
          aria-label={removeLabel}
        >
          <X className="size-3.5" aria-hidden />
        </IconButton>
      ) : null}
    </div>
  )
}

// ---------- Per-type canvases ----------

type FlatListCanvasProps = {
  definition: FlatListDef
  fields: DatasetFieldRow[]
  canEdit: boolean
  onChange: (next: Definition) => void
  t: ReturnType<typeof useT>
}

function FlatListCanvas({ definition, fields, canEdit, onChange, t }: FlatListCanvasProps) {
  const fieldByKey = React.useMemo(() => {
    const map = new Map<string, DatasetFieldRow>()
    for (const f of fields) map.set(f.key, f)
    return map
  }, [fields])
  const selectedFields = React.useMemo(() => new Set(definition.fields), [definition.fields])

  const setFields = (next: string[]) => onChange({ ...definition, fields: next })

  return (
    <div className="space-y-3">
      <Zone
        zoneId="fields"
        title={t('reports.detail.zones.fields', 'Fields')}
        description={t('reports.detail.zones.fieldsHint', 'Columns to project from the dataset.')}
        isEmpty={definition.fields.length === 0}
        emptyLabel={t('reports.detail.zones.empty', 'Empty — add at least one field.')}
      >
        <SortableContext
          items={definition.fields.map((key) => chipId('fields', key))}
          strategy={horizontalListSortingStrategy}
        >
          <div className="flex flex-wrap items-center gap-2">
            {definition.fields.map((fieldKey) => {
              const field = fieldByKey.get(fieldKey)
              return (
                <Chip
                  key={fieldKey}
                  dragId={canEdit ? chipId('fields', fieldKey) : undefined}
                  fieldKey={fieldKey}
                  label={field ? resultFieldLabel(field, t) : fieldKey}
                  sublabel={fieldKey}
                  disabled={!canEdit}
                  onRemove={() => setFields(definition.fields.filter((f) => f !== fieldKey))}
                />
              )
            })}
            <FieldPicker
              fields={fields}
              selected={selectedFields}
              disabled={!canEdit}
              buttonLabel={t('reports.detail.actions.addField', 'Add field')}
              onPick={(k) => setFields([...definition.fields, k])}
              t={t}
            />
          </div>
        </SortableContext>
      </Zone>

    </div>
  )
}

type GroupedCanvasProps = {
  definition: GroupedDef
  fields: DatasetFieldRow[]
  fieldByKey: Map<string, DatasetFieldRow>
  canEdit: boolean
  onChange: (next: Definition) => void
  t: ReturnType<typeof useT>
}

function GroupedCanvas({ definition, fields, fieldByKey, canEdit, onChange, t }: GroupedCanvasProps) {
  const categoricalFields = React.useMemo(() => fields.filter(isFieldCategorical), [fields])
  const groupedSet = React.useMemo(() => new Set(definition.groupBy), [definition.groupBy])

  const setGroupBy = (next: string[]) => onChange({ ...definition, groupBy: next })
  const setMeasures = (next: MeasureExpr[]) => onChange({ ...definition, measures: next })
  const detailSet = React.useMemo(() => new Set(definition.fields), [definition.fields])
  const setDetailFields = (next: string[]) => onChange({ ...definition, fields: next })

  return (
    <div className="space-y-3">
      <Zone
        zoneId="groupBy"
        title={t('reports.detail.zones.groupBy', 'Group by')}
        description={t('reports.detail.zones.groupByHint', 'Categorical fields that define one row per distinct combination.')}
        isEmpty={definition.groupBy.length === 0}
        emptyLabel={t('reports.detail.zones.empty', 'Empty — add at least one field.')}
      >
        <SortableContext
          items={definition.groupBy.map((key) => chipId('groupBy', key))}
          strategy={horizontalListSortingStrategy}
        >
          <div className="flex flex-wrap items-center gap-2">
            {definition.groupBy.map((key) => {
              const field = fieldByKey.get(key)
              return (
                <Chip
                  key={key}
                  dragId={canEdit ? chipId('groupBy', key) : undefined}
                  fieldKey={key}
                  label={field ? resultFieldLabel(field, t) : key}
                  sublabel={key}
                  disabled={!canEdit}
                  onRemove={() => setGroupBy(definition.groupBy.filter((f) => f !== key))}
                >
                  <GroupKeyGranularity definition={definition} fieldKey={key} field={field} canEdit={canEdit} onChange={onChange} t={t} />
                </Chip>
              )
            })}
            <FieldPicker
              fields={categoricalFields}
              selected={groupedSet}
              disabled={!canEdit}
              buttonLabel={t('reports.detail.actions.addField', 'Add field')}
              onPick={(k) => setGroupBy([...definition.groupBy, k])}
              t={t}
            />
          </div>
        </SortableContext>
      </Zone>

      <MeasureZone
        zoneId="measures"
        measures={definition.measures}
        fields={fields}
        fieldByKey={fieldByKey}
        canEdit={canEdit}
        onChange={setMeasures}
        t={t}
        title={t('reports.detail.zones.measures', 'Measures')}
        description={t('reports.detail.zones.measuresHint', 'Aggregated values per group. Numeric measures support sum/avg/min/max; any field supports count/count_distinct.')}
      />

      <Zone
        zoneId="fields"
        title={t('reports.detail.zones.details', 'Details')}
        description={t('reports.detail.zones.detailsHint', 'Optional. Record columns listed under each group when "Show details" is on, and in exports with details.')}
        isEmpty={definition.fields.length === 0}
        emptyLabel={t('reports.detail.zones.detailsEmpty', 'No details — the result shows the groups only.')}
      >
        <SortableContext
          items={definition.fields.map((key) => chipId('fields', key))}
          strategy={horizontalListSortingStrategy}
        >
          <div className="flex flex-wrap items-center gap-2" data-testid="reports-details-zone">
            {definition.fields.map((key) => {
              const field = fieldByKey.get(key)
              return (
                <Chip
                  key={key}
                  dragId={canEdit ? chipId('fields', key) : undefined}
                  fieldKey={key}
                  label={field ? resultFieldLabel(field, t) : key}
                  sublabel={key}
                  disabled={!canEdit}
                  onRemove={() => setDetailFields(definition.fields.filter((f) => f !== key))}
                />
              )
            })}
            <FieldPicker
              fields={fields}
              selected={detailSet}
              disabled={!canEdit}
              buttonLabel={t('reports.detail.actions.addField', 'Add field')}
              onPick={(k) => setDetailFields([...definition.fields, k])}
              t={t}
            />
          </div>
        </SortableContext>
      </Zone>
    </div>
  )
}

type MeasureZoneProps = {
  zoneId?: string
  measures: MeasureExpr[]
  fields: DatasetFieldRow[]
  fieldByKey: Map<string, DatasetFieldRow>
  canEdit: boolean
  onChange: (next: MeasureExpr[]) => void
  t: ReturnType<typeof useT>
  title: string
  description?: string
  allowMultiple?: boolean
}

function MeasureZone({
  zoneId,
  measures,
  fields,
  fieldByKey,
  canEdit,
  onChange,
  t,
  title,
  description,
  allowMultiple = true,
}: MeasureZoneProps) {
  const usedFieldsSet = React.useMemo(() => {
    if (allowMultiple) return new Set<string>()
    return new Set(measures.map((m) => m.field))
  }, [allowMultiple, measures])
  const chipKeys = React.useMemo(() => measureChipKeys(measures), [measures])

  const addMeasure = (fieldKey: string) => {
    const field = fieldByKey.get(fieldKey)
    if (!field) return
    const aggregation = defaultMeasureAggregation(field.kind, field.aggregations, field.key)
    const next: MeasureExpr[] = allowMultiple
      ? [...measures, { field: fieldKey, aggregation }]
      : [{ field: fieldKey, aggregation }]
    onChange(next)
  }

  const updateMeasure = (idx: number, patch: Partial<MeasureExpr>) => {
    const next = measures.map((m, i) => (i === idx ? { ...m, ...patch } : m))
    onChange(next)
  }

  const removeMeasure = (idx: number) => {
    const next = measures.filter((_, i) => i !== idx)
    onChange(next)
  }

  const rows = measures.map((measure, idx) => {
    const field = fieldByKey.get(measure.field)
    const offered = field ? measureAggregationOptions(field.kind, field.aggregations) : [...ALL_AGGREGATIONS]
    const allowed = offered.includes(measure.aggregation) ? offered : [...offered, measure.aggregation]
    return (
      <SortableMeasureRow
        key={`${measure.field}-${idx}`}
        dragId={canEdit && zoneId ? chipId(zoneId, chipKeys[idx]) : undefined}
        label={measureLabel(measure, fieldByKey, t)}
        t={t}
      >
        <span className="text-xs font-medium uppercase text-muted-foreground">
          {t(`reports.detail.aggregation.${measure.aggregation}`, measure.aggregation)}
        </span>
        <span className="font-medium">
          {field ? resultFieldLabel(field, t) : measure.field}
        </span>
        <span className="font-mono text-[10px] leading-tight text-muted-foreground">{measure.field}</span>
        <select
          value={measure.aggregation}
          onChange={(e) => {
            const next = allowed.find((agg) => agg === e.target.value)
            if (next) updateMeasure(idx, { aggregation: next })
          }}
          disabled={!canEdit}
          className="ml-2 h-8 rounded-md border border-input bg-background px-2 text-xs"
        >
          {allowed.map((agg) => (
            <option key={agg} value={agg}>{t(`reports.detail.aggregation.${agg}`, agg)}</option>
          ))}
        </select>
        <Input
          value={measure.alias ?? ''}
          onChange={(e) => updateMeasure(idx, { alias: e.target.value || undefined })}
          disabled={!canEdit}
          placeholder={measureAlias(measure)}
          className="h-8 w-40 text-xs"
        />
        <div className="ml-auto flex items-center gap-1">
          {canEdit ? <ComputedEditButton fieldKey={measure.field} label={field ? resultFieldLabel(field, t) : measure.field} /> : null}
          <IconButton
            type="button"
            variant="ghost"
            size="xs"
            onClick={() => canEdit && removeMeasure(idx)}
            disabled={!canEdit}
            aria-label={t('reports.detail.actions.removeMeasure', 'Remove measure')}
          >
            <X className="size-3.5" aria-hidden />
          </IconButton>
        </div>
      </SortableMeasureRow>
    )
  })

  return (
    <Zone
      zoneId={zoneId}
      title={title}
      description={description}
      isEmpty={measures.length === 0}
      emptyLabel={t('reports.detail.zones.empty', 'Empty — add at least one field.')}
    >
      <div className="flex flex-col gap-2">
        {zoneId ? (
          <SortableContext items={chipKeys.map((key) => chipId(zoneId, key))} strategy={verticalListSortingStrategy}>
            {rows}
          </SortableContext>
        ) : rows}
        <div>
          <FieldPicker
            fields={fields}
            selected={usedFieldsSet}
            disabled={!canEdit || (!allowMultiple && measures.length >= 1)}
            buttonLabel={t('reports.detail.actions.addMeasure', 'Add measure')}
            onPick={addMeasure}
            measureGroups
            t={t}
          />
        </div>
      </div>
    </Zone>
  )
}

function SortableMeasureRow({
  dragId,
  label,
  children,
  t,
}: {
  dragId?: string
  label: string
  children: React.ReactNode
  t: ReturnType<typeof useT>
}) {
  const sortable = useSortable({ id: dragId ?? '__measure_inert__', disabled: !dragId })
  const style: React.CSSProperties | undefined = dragId
    ? { transform: CSS.Transform.toString(sortable.transform), transition: sortable.transition }
    : undefined
  return (
    <div
      ref={dragId ? sortable.setNodeRef : undefined}
      style={style}
      className={cn(
        'flex flex-wrap items-center gap-2 rounded-md border border-border bg-background px-2 py-1',
        sortable.isDragging ? 'opacity-50' : '',
      )}
    >
      {dragId ? (
        <span
          className="flex shrink-0 cursor-grab items-center text-muted-foreground active:cursor-grabbing"
          {...sortable.attributes}
          {...sortable.listeners}
          aria-label={t('reports.detail.chip.drag', 'Drag {name} to reorder', { name: label })}
        >
          <GripVertical className="size-3.5" aria-hidden />
        </span>
      ) : null}
      {children}
    </div>
  )
}

type PivotCanvasProps = {
  definition: PivotDef
  fields: DatasetFieldRow[]
  fieldByKey: Map<string, DatasetFieldRow>
  canEdit: boolean
  onChange: (next: Definition) => void
  t: ReturnType<typeof useT>
}

function PivotCanvas({ definition, fields, fieldByKey, canEdit, onChange, t }: PivotCanvasProps) {
  const categoricalFields = React.useMemo(() => fields.filter(isFieldCategorical), [fields])
  const rowsSet = React.useMemo(() => new Set(definition.rows), [definition.rows])
  const colsSet = React.useMemo(() => new Set(definition.cols), [definition.cols])
  const rowsExcludingCols = React.useMemo(
    () => categoricalFields.filter((f) => !colsSet.has(f.key)),
    [categoricalFields, colsSet],
  )
  const colsExcludingRows = React.useMemo(
    () => categoricalFields.filter((f) => !rowsSet.has(f.key)),
    [categoricalFields, rowsSet],
  )

  return (
    <div className="space-y-3">
      <Zone
        zoneId="rows"
        title={t('reports.detail.zones.pivotRows', 'Rows')}
        description={t('reports.detail.zones.pivotRowsHint', 'Field(s) on the row axis. Cannot overlap with cols.')}
        isEmpty={definition.rows.length === 0}
        emptyLabel={t('reports.detail.zones.empty', 'Empty — add at least one field.')}
      >
        <SortableContext
          items={definition.rows.map((key) => chipId('rows', key))}
          strategy={horizontalListSortingStrategy}
        >
          <div className="flex flex-wrap items-center gap-2">
            {definition.rows.map((key) => {
              const field = fieldByKey.get(key)
              return (
                <Chip
                  key={key}
                  dragId={canEdit ? chipId('rows', key) : undefined}
                  fieldKey={key}
                  label={field ? resultFieldLabel(field, t) : key}
                  sublabel={key}
                  disabled={!canEdit}
                  onRemove={() => onChange({ ...definition, rows: definition.rows.filter((f) => f !== key) })}
                >
                  <GroupKeyGranularity definition={definition} fieldKey={key} field={field} canEdit={canEdit} onChange={onChange} t={t} />
                </Chip>
              )
            })}
            <FieldPicker
              fields={rowsExcludingCols}
              selected={rowsSet}
              disabled={!canEdit}
              buttonLabel={t('reports.detail.actions.addRow', 'Add row')}
              onPick={(k) => onChange({ ...definition, rows: [...definition.rows, k] })}
              t={t}
            />
          </div>
        </SortableContext>
      </Zone>

      <Zone
        zoneId="cols"
        title={t('reports.detail.zones.pivotCols', 'Columns')}
        description={t('reports.detail.zones.pivotColsHint', 'Field(s) on the column axis. Cannot overlap with rows.')}
        isEmpty={definition.cols.length === 0}
        emptyLabel={t('reports.detail.zones.empty', 'Empty — add at least one field.')}
      >
        <SortableContext
          items={definition.cols.map((key) => chipId('cols', key))}
          strategy={horizontalListSortingStrategy}
        >
          <div className="flex flex-wrap items-center gap-2">
            {definition.cols.map((key) => {
              const field = fieldByKey.get(key)
              return (
                <Chip
                  key={key}
                  dragId={canEdit ? chipId('cols', key) : undefined}
                  fieldKey={key}
                  label={field ? resultFieldLabel(field, t) : key}
                  sublabel={key}
                  disabled={!canEdit}
                  onRemove={() => onChange({ ...definition, cols: definition.cols.filter((f) => f !== key) })}
                >
                  <GroupKeyGranularity definition={definition} fieldKey={key} field={field} canEdit={canEdit} onChange={onChange} t={t} />
                </Chip>
              )
            })}
            <FieldPicker
              fields={colsExcludingRows}
              selected={colsSet}
              disabled={!canEdit}
              buttonLabel={t('reports.detail.actions.addColumn', 'Add column')}
              onPick={(k) => onChange({ ...definition, cols: [...definition.cols, k] })}
              t={t}
            />
          </div>
        </SortableContext>
      </Zone>

      <MeasureZone
        zoneId="value"
        measures={definition.value ? [definition.value] : []}
        fields={fields}
        fieldByKey={fieldByKey}
        canEdit={canEdit}
        onChange={(next) => onChange({ ...definition, value: next[0] ?? null })}
        t={t}
        title={t('reports.detail.zones.pivotValue', 'Value')}
        description={t('reports.detail.zones.pivotValueHint', 'Exactly one aggregated measure fills each cell.')}
        allowMultiple={false}
      />
    </div>
  )
}

type SummaryCanvasProps = {
  definition: SummaryDef
  fields: DatasetFieldRow[]
  fieldByKey: Map<string, DatasetFieldRow>
  canEdit: boolean
  onChange: (next: Definition) => void
  t: ReturnType<typeof useT>
}

function SummaryCanvas({ definition, fields, fieldByKey, canEdit, onChange, t }: SummaryCanvasProps) {
  return (
    <MeasureZone
      zoneId="measures"
      measures={definition.measures}
      fields={fields}
      fieldByKey={fieldByKey}
      canEdit={canEdit}
      onChange={(next) => onChange({ ...definition, measures: next })}
      t={t}
      title={t('reports.detail.zones.summaryMeasures', 'Summary measures')}
      description={t('reports.detail.zones.summaryMeasuresHint', 'One row of aggregated values across the whole dataset.')}
    />
  )
}

type ChartCanvasProps = {
  definition: ChartDef
  fields: DatasetFieldRow[]
  fieldByKey: Map<string, DatasetFieldRow>
  canEdit: boolean
  onChange: (next: Definition) => void
  t: ReturnType<typeof useT>
}

function ChartCanvas({ definition, fields, fieldByKey, canEdit, onChange, t }: ChartCanvasProps) {
  const categoricalFields = React.useMemo(() => fields.filter(isFieldCategorical), [fields])
  const groupBySet = React.useMemo(() => new Set(definition.groupBy), [definition.groupBy])
  const measureOptions = React.useMemo(
    () => definition.measures.map((m) => ({ alias: measureAlias(m), label: measureLabel(m, fieldByKey, t) })),
    [definition.measures, fieldByKey, t],
  )
  const xCandidates = definition.groupBy.length > 0
    ? categoricalFields.filter((f) => groupBySet.has(f.key))
    : categoricalFields
  const yFieldsSet = React.useMemo(() => new Set(definition.chart.yFields), [definition.chart.yFields])
  const stackByAvailable = STACK_BY_CHART_TYPES.has(definition.chart.type)
  const seriesField = stackByAvailable ? definition.chart.seriesField : undefined
  const singleSeries = SINGLE_SERIES_CHART_KINDS.has(definition.chart.type) || Boolean(seriesField)
  const stackByGroupKeys = definition.groupBy.filter((key) => key !== definition.chart.xField)
  const stackByOtherFields = categoricalFields.filter((f) => f.key !== definition.chart.xField && !groupBySet.has(f.key))
  const stackByHintKey = stackByAvailable && !seriesField && definition.groupBy.length >= 2 ? stackByGroupKeys[0] : undefined
  const fieldLabelOf = (key: string): string => {
    const field = fieldByKey.get(key)
    return field ? resultFieldLabel(field, t) : key
  }

  const updateChart = (patch: Partial<ChartSpec>) => onChange({
    ...definition,
    chart: { ...definition.chart, ...patch },
  })

  const updateSeriesField = (value: string) => {
    if (!value) {
      const chart = { ...definition.chart }
      delete chart.seriesField
      onChange({ ...definition, chart })
      return
    }
    const groupBy = definition.groupBy.length > 0
      ? [...definition.groupBy]
      : definition.chart.xField ? [definition.chart.xField] : []
    if (!groupBy.includes(value)) groupBy.push(value)
    onChange({
      ...definition,
      groupBy,
      chart: { ...definition.chart, seriesField: value, yFields: definition.chart.yFields.slice(0, 1) },
    })
  }

  return (
    <div className="space-y-3">
      <Zone
        title={t('reports.detail.zones.chartSpec', 'Chart')}
        description={t('reports.detail.zones.chartSpecHint', 'Pick the chart type and the dimensions to plot.')}
      >
        <div className="grid gap-2 sm:grid-cols-2">
          <label className="block space-y-1">
            <span className="text-xs font-medium text-muted-foreground">{t('reports.detail.chart.type', 'Chart type')}</span>
            <select
              value={definition.chart.type}
              onChange={(e) => updateChart({ type: e.target.value as ChartType })}
              disabled={!canEdit}
              className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm"
            >
              {CHART_TYPES.map((kind) => (
                <option key={kind} value={kind}>{t(`reports.detail.chart.kind.${kind}`, kind)}</option>
              ))}
            </select>
          </label>
          <label className="block space-y-1">
            <span className="text-xs font-medium text-muted-foreground">{t('reports.detail.chart.xField', 'X axis')}</span>
            <select
              value={definition.chart.xField}
              onChange={(e) => updateChart({ xField: e.target.value })}
              disabled={!canEdit}
              className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm"
            >
              <option value="">{t('reports.detail.chart.xFieldNone', '— pick a field —')}</option>
              {xCandidates.map((f) => (
                <option key={f.key} value={f.key}>{resultFieldLabel(f, t)} ({f.key})</option>
              ))}
              {MEASURE_X_CHART_KINDS.has(definition.chart.type) && definition.groupBy.length > 0
                ? measureOptions.map((m) => (
                    <option key={`measure:${m.alias}`} value={m.alias}>{m.label} ({m.alias})</option>
                  ))
                : null}
            </select>
          </label>
          {stackByAvailable ? (
            <label className="block space-y-1">
              <span className="text-xs font-medium text-muted-foreground">{t('reports.detail.chart.stackBy', 'Stack by')}</span>
              <select
                value={seriesField ?? ''}
                onChange={(e) => updateSeriesField(e.target.value)}
                disabled={!canEdit || !definition.chart.xField}
                className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm"
                data-testid="reports-chart-stack-by"
              >
                <option value="">{t('reports.detail.chart.stackByNone', 'None')}</option>
                {stackByGroupKeys.length > 0 ? (
                  <optgroup label={t('reports.detail.chart.stackByGroupKeys', 'Group keys')}>
                    {stackByGroupKeys.map((key) => (
                      <option key={key} value={key}>{fieldLabelOf(key)} ({key})</option>
                    ))}
                  </optgroup>
                ) : null}
                {stackByOtherFields.length > 0 ? (
                  <optgroup label={t('reports.detail.chart.stackByOtherFields', 'Other fields (added to Group by)')}>
                    {stackByOtherFields.map((f) => (
                      <option key={f.key} value={f.key}>{resultFieldLabel(f, t)} ({f.key})</option>
                    ))}
                  </optgroup>
                ) : null}
              </select>
            </label>
          ) : null}
          {definition.groupBy.length === 0 && definition.chart.xField ? (
            <GroupKeyGranularity
              definition={definition}
              fieldKey={definition.chart.xField}
              field={fieldByKey.get(definition.chart.xField)}
              canEdit={canEdit}
              onChange={onChange}
              t={t}
            />
          ) : null}
        </div>
        {stackByHintKey ? (
          <p className="pt-2 text-xs text-muted-foreground" data-testid="reports-chart-stack-by-hint">
            {t('reports.detail.chart.stackByHint', "Pick a 'Stack by' field to break bars down by {field}.", { field: fieldLabelOf(stackByHintKey) })}
          </p>
        ) : null}
        <div className="space-y-1 pt-2">
          <span className="text-xs font-medium text-muted-foreground">{t('reports.detail.chart.yFields', 'Y series')}</span>
          {seriesField && measureOptions.length > 1 ? (
            <p className="text-xs text-muted-foreground">
              {t('reports.detail.chart.stackBySingleMeasureHint', 'A stacked-by chart plots one measure split by {field} — pick which measure to show.', { field: fieldLabelOf(seriesField) })}
            </p>
          ) : singleSeries && measureOptions.length > 1 ? (
            <p className="text-xs text-muted-foreground">
              {t('reports.detail.chart.singleSeriesHint', 'This chart type plots one series — pick which measure to show.')}
            </p>
          ) : null}
          {measureOptions.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              {t('reports.detail.chart.yFieldsEmpty', 'Add at least one measure below; the chart will plot its alias.')}
            </p>
          ) : (
            <div className="flex flex-wrap gap-2">
              {measureOptions.map(({ alias, label }) => {
                const selected = yFieldsSet.has(alias)
                return (
                  <Button
                    key={alias}
                    type="button"
                    size="sm"
                    variant={selected ? 'default' : 'outline'}
                    title={alias}
                    onClick={() => updateChart({
                      yFields: singleSeries
                        ? [alias]
                        : selected
                          ? definition.chart.yFields.filter((y) => y !== alias)
                          : [...definition.chart.yFields, alias],
                    })}
                    disabled={!canEdit}
                  >
                    {label}
                  </Button>
                )
              })}
            </div>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-3 pt-2">
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={Boolean(definition.chart.stacked)}
              onChange={(e) => updateChart({ stacked: e.target.checked })}
              disabled={!canEdit}
            />
            {t('reports.detail.chart.stacked', 'Stacked')}
          </label>
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={definition.chart.showLegend !== false}
              onChange={(e) => updateChart({ showLegend: e.target.checked })}
              disabled={!canEdit}
            />
            {t('reports.detail.chart.showLegend', 'Show legend')}
          </label>
        </div>
        <div className="grid gap-3 pt-2 sm:grid-cols-2">
          <label className="flex flex-col gap-1 text-sm">
            <span className="text-muted-foreground">{t('reports.detail.chart.xAxisLabel', 'X axis title')}</span>
            <Input
              value={definition.chart.xAxisLabel ?? ''}
              maxLength={120}
              placeholder={t('reports.detail.chart.axisLabelPlaceholder', 'Optional')}
              onChange={(e) => updateChart({ xAxisLabel: e.target.value ? e.target.value : undefined })}
              disabled={!canEdit}
            />
          </label>
          <label className="flex flex-col gap-1 text-sm">
            <span className="text-muted-foreground">{t('reports.detail.chart.yAxisLabel', 'Y axis title')}</span>
            <Input
              value={definition.chart.yAxisLabel ?? ''}
              maxLength={120}
              placeholder={t('reports.detail.chart.axisLabelPlaceholder', 'Optional')}
              onChange={(e) => updateChart({ yAxisLabel: e.target.value ? e.target.value : undefined })}
              disabled={!canEdit}
            />
          </label>
        </div>
      </Zone>

      <Zone
        zoneId="groupBy"
        title={t('reports.detail.zones.groupBy', 'Group by')}
        description={t('reports.detail.zones.chartGroupByHint', 'Optional: explicit groupBy for the underlying execution. Defaults to the X field.')}
      >
        <SortableContext
          items={definition.groupBy.map((key) => chipId('groupBy', key))}
          strategy={horizontalListSortingStrategy}
        >
          <div className="flex flex-wrap items-center gap-2">
            {definition.groupBy.map((key) => {
              const field = fieldByKey.get(key)
              return (
                <Chip
                  key={key}
                  dragId={canEdit ? chipId('groupBy', key) : undefined}
                  fieldKey={key}
                  label={field ? resultFieldLabel(field, t) : key}
                  sublabel={key}
                  disabled={!canEdit}
                  onRemove={() => onChange({ ...definition, groupBy: definition.groupBy.filter((f) => f !== key) })}
                >
                  <GroupKeyGranularity definition={definition} fieldKey={key} field={field} canEdit={canEdit} onChange={onChange} t={t} />
                </Chip>
              )
            })}
            <FieldPicker
              fields={categoricalFields}
              selected={groupBySet}
              disabled={!canEdit}
              buttonLabel={t('reports.detail.actions.addField', 'Add field')}
              onPick={(k) => onChange({ ...definition, groupBy: [...definition.groupBy, k] })}
              t={t}
            />
          </div>
        </SortableContext>
      </Zone>

      <MeasureZone
        zoneId="measures"
        measures={definition.measures}
        fields={fields}
        fieldByKey={fieldByKey}
        canEdit={canEdit}
        onChange={(next) => onChange({ ...definition, measures: next })}
        t={t}
        title={t('reports.detail.zones.measures', 'Measures')}
        description={t('reports.detail.zones.chartMeasuresHint', 'Each measure alias becomes a series; pick which ones to plot under Y series.')}
      />
    </div>
  )
}

// ---------- Filters ----------

const TEXT_LIKE_KINDS = new Set(['id', 'text', 'fk'])
const NUMERIC_FILTER_KINDS = new Set(['integer', 'float', 'money'])
const DATE_FILTER_KINDS = new Set(['date', 'datetime'])
const MAX_FILTERS = 20

/**
 * Normalise a dataset enum field's declared options into `{ value, label,
 * labelKey? }` triples. The DSL accepts three shapes per option — bare
 * string, bare number, or `{ value, labelKey? }`. Empty list when the
 * field has no inline options (e.g. when options live in a dictionary).
 */
function enumOptionList(field: DatasetFieldRow | undefined): Array<{ value: string; label: string; labelKey?: string }> {
  if (!field || field.kind !== 'enum') return []
  const raw = field.options
  if (!Array.isArray(raw)) return []
  return raw.map((opt) => {
    if (typeof opt === 'string' || typeof opt === 'number') {
      const v = String(opt)
      return { value: v, label: v }
    }
    const v = String(opt.value)
    return { value: v, label: v, labelKey: opt.labelKey }
  })
}

/**
 * Stable enum-order index for a value, used by the aggregator's enum-aware
 * comparator (item 4 from the builder polish round). Returns `Number.MAX_SAFE_INTEGER`
 * for values not in the option list so unknown values sort last.
 */
function enumOptionIndex(field: DatasetFieldRow | undefined, value: unknown): number {
  const opts = enumOptionList(field)
  if (!opts.length) return Number.MAX_SAFE_INTEGER
  const v = value == null ? '' : String(value)
  const idx = opts.findIndex((o) => o.value === v)
  return idx < 0 ? Number.MAX_SAFE_INTEGER : idx
}

const TEXT_OPS: FilterOp[] = ['contains', 'starts_with', 'ends_with', 'eq', 'ne', 'is_null', 'is_not_null']
// Enum filters open as a multi-select ("is any of"); `eq` / `ne` stay for single values.
const ENUM_OPS: FilterOp[] = ['in', 'nin', 'eq', 'ne', 'is_null', 'is_not_null']
const BOOL_OPS: FilterOp[] = ['eq', 'is_null', 'is_not_null']
const NUM_OPS: FilterOp[] = ['eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'between', 'is_null', 'is_not_null']
const DATE_OPS: FilterOp[] = ['eq', 'gt', 'gte', 'lt', 'lte', 'between', 'is_null', 'is_not_null']
const FK_OPS: FilterOp[] = ['eq', 'ne', 'in', 'nin', 'is_null', 'is_not_null']

const DATE_RANGE_TOKENS: DateRangeToken[] = [
  'today', 'yesterday', 'last_24h', 'last_7_days', 'last_30_days',
  'mtd', 'last_month', 'qtd', 'last_quarter', 'ytd', 'last_year', 'custom',
]

function opsForField(field: DatasetFieldRow): FilterOp[] {
  if (field.kind === 'enum') return ENUM_OPS
  if (field.kind === 'boolean') return BOOL_OPS
  if (NUMERIC_FILTER_KINDS.has(field.kind)) return NUM_OPS
  if (DATE_FILTER_KINDS.has(field.kind)) return DATE_OPS
  if (field.kind === 'fk') return FK_OPS
  if (field.kind === 'custom_field') return TEXT_OPS // best-effort default
  return TEXT_OPS
}

function defaultOpForField(field: DatasetFieldRow): FilterOp {
  return opsForField(field)[0]
}

// A new filter starts without a value. Until one is picked it is not applied
// (`isBlankLiteralFilter`), so adding a filter never hides rows on its own.
function defaultLiteralValue(field: DatasetFieldRow): unknown {
  if (field.kind === 'enum') return []
  return ''
}

type FiltersSectionProps = {
  /** Dataset the filters run on: enum filters read their values from it. */
  datasetId: string
  filters: FilterShape[]
  fields: DatasetFieldRow[]
  fieldByKey: Map<string, DatasetFieldRow>
  canEdit: boolean
  onChange: (next: FilterShape[]) => void
  filterLogic: string
  onFilterLogicChange: (next: string) => void
  /** Declared report parameters a filter can bind to. */
  parameters: ParameterDef[]
  t: ReturnType<typeof useT>
}

function FiltersSection({ datasetId, filters, fields, fieldByKey, canEdit, onChange, filterLogic, onFilterLogicChange, parameters, t }: FiltersSectionProps) {
  const usedDateRangeFields = React.useMemo(
    () => new Set(filters.filter((f) => f.kind === 'date_range').map((f) => f.field)),
    [filters],
  )

  const addLiteral = (fieldKey: string) => {
    const field = fieldByKey.get(fieldKey)
    if (!field) return
    const op = defaultOpForField(field)
    const next: LiteralFilter = { kind: 'literal', field: fieldKey, op, value: defaultLiteralValue(field) }
    onChange([...filters, next])
  }

  const addDateRange = (fieldKey: string) => {
    const next: DateRangeFilter = { kind: 'date_range', field: fieldKey, token: 'last_30_days' }
    onChange([...filters, next])
  }

  const addRelativeDate = (fieldKey: string) => {
    onChange([...filters, defaultRelativeDateFilter(fieldKey)])
  }

  // A parameter filter needs a declared parameter whose kind fits the field.
  const parameterFilterFields = React.useMemo(
    () => fields.filter((f) => !f.encrypted && compatibleParameters(f.kind, parameters).length > 0),
    [fields, parameters],
  )
  const addParameterFilter = (fieldKey: string) => {
    const field = fieldByKey.get(fieldKey)
    if (!field) return
    const next = defaultParameterFilter(field, parameters)
    if (next) onChange([...filters, next])
  }
  const atLimit = filters.length >= MAX_FILTERS

  const updateAt = (idx: number, patch: FilterShape) => {
    const next = filters.slice()
    next[idx] = patch
    onChange(next)
  }

  const removeAt = (idx: number) => {
    onChange(filters.filter((_, i) => i !== idx))
  }

  return (
    <section className="space-y-3 rounded-md border border-border bg-card p-4">
      <div className="flex items-center justify-between">
        <h2 className="text-overline text-muted-foreground">{t('reports.detail.sections.filters', 'Filters')}</h2>
        <span className="text-xs text-muted-foreground">
          {filters.length > 0
            ? t('reports.detail.filters.count', '{count} active').replace('{count}', String(filters.length))
            : t('reports.detail.filters.none', 'No filters')}
        </span>
      </div>
      {filters.length === 0 ? (
        <p className="rounded-md border border-dashed border-muted-foreground/40 bg-muted/30 px-3 py-3 text-center text-sm text-muted-foreground">
          {t('reports.detail.filters.emptyHint', 'Add a filter to narrow the report rows. AND semantics — every filter must match.')}
        </p>
      ) : (
        <div className="space-y-2">
          {filters.map((filter, idx) => (
            <div key={`${filter.kind}-${filter.field}-${idx}`} className="flex items-center gap-2">
              <FilterNumberBadge index={idx} t={t} />
              <div className="min-w-0 flex-1">
                <FilterRow
                  datasetId={datasetId}
                  filter={filter}
                  fields={fields}
                  fieldByKey={fieldByKey}
                  parameters={parameters}
                  canEdit={canEdit}
                  onChange={(next) => updateAt(idx, next)}
                  onRemove={() => removeAt(idx)}
                  t={t}
                />
              </div>
            </div>
          ))}
        </div>
      )}
      {filters.length > 0 ? (
        <FilterLogicInput
          value={filterLogic}
          filterCount={filters.length}
          canEdit={canEdit}
          onChange={onFilterLogicChange}
          t={t}
        />
      ) : null}
      <div className="flex flex-wrap gap-2 pt-1">
        <FilterAddPicker
          fields={fields}
          excluded={new Set()}
          buttonLabel={t('reports.detail.filters.addLiteral', 'Add filter')}
          disabled={!canEdit || atLimit}
          onPick={addLiteral}
          t={t}
        />
        <FilterAddPicker
          fields={fields.filter((f) => DATE_FILTER_KINDS.has(f.kind))}
          excluded={usedDateRangeFields}
          buttonLabel={t('reports.detail.filters.addDateRange', 'Add date range')}
          disabled={!canEdit || atLimit}
          onPick={addDateRange}
          t={t}
        />
        <FilterAddPicker
          fields={fields.filter((f) => DATE_FILTER_KINDS.has(f.kind) && !f.encrypted)}
          excluded={new Set()}
          buttonLabel={t('reports.authoring.relativeDate.add', 'Add relative date')}
          disabled={!canEdit || atLimit}
          onPick={addRelativeDate}
          t={t}
        />
        <FilterAddPicker
          fields={parameterFilterFields}
          excluded={new Set()}
          buttonLabel={t('reports.detail.filters.addParameter', 'Add parameter filter')}
          disabled={!canEdit || atLimit}
          onPick={addParameterFilter}
          t={t}
        />
      </div>
      {parameters.length === 0 ? (
        <p className="text-xs text-muted-foreground">
          {t('reports.detail.filters.parameterHint', 'Declare a parameter in the Parameters tab to filter by a value chosen at run time.')}
        </p>
      ) : null}
    </section>
  )
}

type FilterAddPickerProps = {
  fields: DatasetFieldRow[]
  excluded: ReadonlySet<string>
  buttonLabel: string
  disabled?: boolean
  onPick: (fieldKey: string) => void
  t: ReturnType<typeof useT>
}

function FilterAddPicker({ fields, excluded, buttonLabel, disabled, onPick, t }: FilterAddPickerProps) {
  const [open, setOpen] = React.useState(false)
  const containerRef = React.useRef<HTMLDivElement>(null)
  React.useEffect(() => {
    if (!open) return
    function onDocClick(event: MouseEvent) {
      const node = containerRef.current
      if (node && event.target instanceof Node && !node.contains(event.target)) setOpen(false)
    }
    document.addEventListener('mousedown', onDocClick)
    return () => document.removeEventListener('mousedown', onDocClick)
  }, [open])

  const available = fields.filter((f) => !excluded.has(f.key))

  return (
    <div className="relative inline-block" ref={containerRef}>
      <Button
        type="button"
        size="sm"
        variant="outline"
        disabled={disabled || available.length === 0}
        onClick={() => setOpen((prev) => !prev)}
      >
        <Plus className="size-3.5" aria-hidden />
        <span>{buttonLabel}</span>
      </Button>
      {open ? (
        <div className="absolute z-10 mt-1 max-h-64 w-72 overflow-y-auto rounded-md border border-border bg-popover p-1 shadow-lg">
          {available.length === 0 ? (
            <p className="px-3 py-2 text-xs text-muted-foreground">
              {t('reports.detail.picker.empty', 'No more fields available.')}
            </p>
          ) : (
            <ul className="space-y-0.5">
              {available.map((field) => (
                <PickerFieldOption key={field.key} field={field} onPick={(key) => { onPick(key); setOpen(false) }} t={t} />
              ))}
            </ul>
          )}
        </div>
      ) : null}
    </div>
  )
}

type FilterRowProps = {
  datasetId?: string
  filter: FilterShape
  fields: DatasetFieldRow[]
  fieldByKey: Map<string, DatasetFieldRow>
  parameters: ParameterDef[]
  canEdit: boolean
  onChange: (next: FilterShape) => void
  onRemove: () => void
  t: ReturnType<typeof useT>
}

function FilterRow({ datasetId, filter, fields, fieldByKey, parameters, canEdit, onChange, onRemove, t }: FilterRowProps) {
  const field = fieldByKey.get(filter.field)

  if (filter.kind === 'relative_date') {
    return (
      <div className="flex flex-wrap items-center gap-2 rounded-md border border-border bg-background px-2 py-1.5" data-testid="reports-relative-date-filter" title={describeRelativeDate(filter, t)}>
        <span className="text-xs font-medium uppercase text-muted-foreground">
          {t('reports.authoring.relativeDate.prefix', 'Relative date')}
        </span>
        <span className="font-medium">{field ? resultFieldLabel(field, t) : filter.field}</span>
        <span className="font-mono text-[10px] leading-tight text-muted-foreground">{filter.field}</span>
        <RelativeDateEditor filter={filter} canEdit={canEdit} onChange={onChange} t={t} />
        <button
          type="button"
          className="ml-auto rounded-sm p-1 hover:bg-muted disabled:opacity-50"
          onClick={() => canEdit && onRemove()}
          disabled={!canEdit}
          aria-label={t('reports.detail.filters.remove', 'Remove filter')}
        >
          <X className="size-3.5" aria-hidden />
        </button>
      </div>
    )
  }

  if (filter.kind === 'date_range') {
    return (
      <div className="flex flex-wrap items-center gap-2 rounded-md border border-border bg-background px-2 py-1.5">
        <span className="text-xs font-medium uppercase text-muted-foreground">
          {t('reports.detail.filters.dateRangePrefix', 'Date range')}
        </span>
        <span className="font-medium">{field ? resultFieldLabel(field, t) : filter.field}</span>
        <span className="font-mono text-[10px] leading-tight text-muted-foreground">{filter.field}</span>
        <select
          value={filter.token}
          onChange={(e) => onChange({ ...filter, token: e.target.value as DateRangeToken })}
          disabled={!canEdit}
          className="h-8 rounded-md border border-input bg-background px-2 text-xs"
        >
          {DATE_RANGE_TOKENS.map((token) => (
            <option key={token} value={token}>
              {t(`reports.detail.filters.dateRangeToken.${token}`, token)}
            </option>
          ))}
        </select>
        {filter.token === 'custom' ? (
          <>
            <Input
              type="date"
              value={filter.from ?? ''}
              onChange={(e) => onChange({ ...filter, from: e.target.value || undefined })}
              disabled={!canEdit}
              className="h-8 w-44 text-xs"
            />
            <span className="text-xs text-muted-foreground">→</span>
            <Input
              type="date"
              value={filter.to ?? ''}
              onChange={(e) => onChange({ ...filter, to: e.target.value || undefined })}
              disabled={!canEdit}
              className="h-8 w-44 text-xs"
            />
          </>
        ) : null}
        <button
          type="button"
          className="ml-auto rounded-sm p-1 hover:bg-muted disabled:opacity-50"
          onClick={() => canEdit && onRemove()}
          disabled={!canEdit}
          aria-label={t('reports.detail.filters.remove', 'Remove filter')}
        >
          <X className="size-3.5" aria-hidden />
        </button>
      </div>
    )
  }

  if (filter.kind === 'parameter') {
    return (
      <ParameterFilterRow
        filter={filter}
        field={field}
        parameters={parameters}
        canEdit={canEdit}
        onChange={onChange}
        onRemove={onRemove}
        t={t}
      />
    )
  }

  // literal
  const ops = field ? opsForField(field) : TEXT_OPS
  const needsValue = !['is_null', 'is_not_null'].includes(filter.op)
  const isBetween = filter.op === 'between'
  const isInList = filter.op === 'in' || filter.op === 'nin'

  const valueComponent = needsValue
    ? renderLiteralValueInput({
        field,
        op: filter.op,
        value: filter.value,
        onChange: (next) => onChange({ ...filter, value: next }),
        canEdit,
        isBetween,
        isInList,
        datasetId,
        t,
      })
    : null
  const notApplied = isBlankLiteralFilter(filter)

  return (
    <div className="flex flex-wrap items-center gap-2 rounded-md border border-border bg-background px-2 py-1.5">
      <span className="font-medium">{field ? resultFieldLabel(field, t) : filter.field}</span>
      <span className="font-mono text-[10px] leading-tight text-muted-foreground">{filter.field}</span>
      <select
        value={filter.op}
        onChange={(e) => {
          const op = e.target.value as FilterOp
          onChange({ ...filter, op, value: convertValueForOp(filter.value, filter.op, op) })
        }}
        disabled={!canEdit}
        className="h-8 rounded-md border border-input bg-background px-2 text-xs"
      >
        {ops.map((op) => (
          <option key={op} value={op}>{filterOpLabel(op, t)}</option>
        ))}
      </select>
      {valueComponent}
      {notApplied ? (
        <span className="text-xs text-muted-foreground" data-testid="reports-filter-not-applied">
          {t('reports.detail.filters.notApplied', 'Not applied until a value is set')}
        </span>
      ) : null}
      <button
        type="button"
        className="ml-auto rounded-sm p-1 hover:bg-muted disabled:opacity-50"
        onClick={() => canEdit && onRemove()}
        disabled={!canEdit}
        aria-label={t('reports.detail.filters.remove', 'Remove filter')}
      >
        <X className="size-3.5" aria-hidden />
      </button>
    </div>
  )
}

/** Readable operator label ("≥", "contains"), never the raw DSL token. */
const FILTER_OP_FALLBACKS: Record<FilterOp, string> = {
  eq: '=',
  ne: '≠',
  in: 'in',
  nin: 'not in',
  gt: '>',
  gte: '≥',
  lt: '<',
  lte: '≤',
  contains: 'contains',
  starts_with: 'starts with',
  ends_with: 'ends with',
  is_null: 'is null',
  is_not_null: 'is not null',
  between: 'between',
}

function filterOpLabel(op: FilterOp, t: ReturnType<typeof useT>): string {
  return t(`reports.detail.filters.op.${op}`, FILTER_OP_FALLBACKS[op] ?? op)
}

type ParameterFilterRowProps = {
  filter: Extract<FilterShape, { kind: 'parameter' }>
  field: DatasetFieldRow | undefined
  parameters: ParameterDef[]
  canEdit: boolean
  onChange: (next: FilterShape) => void
  onRemove: () => void
  t: ReturnType<typeof useT>
}

/** `<field> <operator> <parameter>`: the value comes from the parameter the viewer fills in at run time. */
function ParameterFilterRow({ filter, field, parameters, canEdit, onChange, onRemove, t }: ParameterFilterRowProps) {
  const fieldKind = field?.kind ?? 'text'
  const bound = parameters.find((param) => param.key === filter.parameter)
  const candidates = compatibleParameters(fieldKind, parameters)
  const parameterOptions = bound && !candidates.includes(bound) ? [...candidates, bound] : candidates
  const allowedOps = parameterFilterOps(fieldKind, bound?.kind)
  const opOptions = allowedOps.includes(filter.op) ? allowedOps : [filter.op, ...allowedOps]
  const fieldLabel = field ? resultFieldLabel(field, t) : filter.field
  return (
    <div
      className="flex flex-wrap items-center gap-2 rounded-md border border-border bg-background px-2 py-1.5"
      data-testid="reports-parameter-filter"
    >
      <span className="text-xs font-medium uppercase text-muted-foreground">{t('reports.detail.filters.parameterPrefix', 'Parameter')}</span>
      <span className="font-medium">{fieldLabel}</span>
      <Select
        value={filter.op}
        onValueChange={(next) => {
          const op = opOptions.find((candidate) => candidate === next)
          if (op) onChange({ ...filter, op })
        }}
        disabled={!canEdit}
      >
        <SelectTrigger
          size="sm"
          className="w-auto min-w-20"
          aria-label={t('reports.detail.filters.parameterOperator', 'Operator for {field}', { field: fieldLabel })}
        >
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {opOptions.map((op) => (
            <SelectItem key={op} value={op}>{filterOpLabel(op, t)}</SelectItem>
          ))}
        </SelectContent>
      </Select>
      <Select
        value={bound ? filter.parameter : ''}
        onValueChange={(key) => {
          const next = parameters.find((param) => param.key === key)
          if (!next) return
          onChange({ ...filter, parameter: next.key, op: coerceParameterFilterOp(filter.op, fieldKind, next.kind) })
        }}
        disabled={!canEdit}
      >
        <SelectTrigger
          size="sm"
          className="w-auto min-w-40"
          aria-label={t('reports.detail.filters.parameterPick', 'Parameter for {field}', { field: fieldLabel })}
          aria-invalid={bound ? undefined : true}
        >
          <SelectValue placeholder={t('reports.parameters.choose', 'Choose…')} />
        </SelectTrigger>
        <SelectContent>
          {parameterOptions.map((param) => (
            <SelectItem key={param.key} value={param.key}>{parameterLabel(param, t)}</SelectItem>
          ))}
        </SelectContent>
      </Select>
      {!bound ? (
        <span className="text-xs text-status-error-text" data-testid="reports-parameter-filter-unbound">
          {t('reports.detail.filters.parameterUndeclared', 'Pick a declared parameter: "{parameter}" is not declared.', { parameter: filter.parameter })}
        </span>
      ) : null}
      <IconButton
        type="button"
        variant="ghost"
        size="xs"
        className="ml-auto"
        onClick={() => canEdit && onRemove()}
        disabled={!canEdit}
        aria-label={t('reports.detail.filters.remove', 'Remove filter')}
      >
        <X className="size-3.5" aria-hidden />
      </IconButton>
    </div>
  )
}

type EnumFilterValueInputProps = {
  field: DatasetFieldRow
  datasetId?: string
  value: unknown
  multiple: boolean
  onChange: (next: unknown) => void
  canEdit: boolean
  t: ReturnType<typeof useT>
}

/**
 * Enum value picker: inline dataset options, else the field's distinct values
 * from the dataset. A list operator (`in` / `nin`) picks many values.
 */
function EnumFilterValueInput({ field, datasetId, value, multiple, onChange, canEdit, t }: EnumFilterValueInputProps) {
  const inline = React.useMemo(
    () => enumOptionList(field).map((opt) => ({ value: opt.value, label: opt.labelKey ? t(opt.labelKey, opt.label) : opt.label })),
    [field, t],
  )
  const loaded = useDatasetFieldValues(datasetId, field.key, inline.length === 0 && !field.encrypted)
  const options = inline.length > 0 ? inline : loaded.options
  const placeholder = t('reports.detail.filters.enumNoValue', 'Pick a value')
  if (options.length === 0 && !loaded.loading) {
    // No known values (encrypted field, or values unavailable): type them in.
    const text = Array.isArray(value) ? value.join(',') : (value == null ? '' : String(value))
    return (
      <Input
        value={text}
        onChange={(e) => {
          if (!multiple) return onChange(e.target.value)
          onChange(e.target.value.split(',').map((part) => part.trim()).filter((part) => part.length > 0))
        }}
        disabled={!canEdit}
        placeholder={multiple
          ? t('reports.detail.filters.inListPlaceholder', 'value1, value2, …')
          : t('reports.detail.filters.enumPlaceholder', 'enum value')}
        className="h-8 w-56 text-xs"
      />
    )
  }
  if (multiple) {
    return (
      <ValuesMultiSelect
        options={options}
        value={Array.isArray(value) ? value : value == null || value === '' ? [] : [value]}
        onChange={(next) => onChange(next)}
        loading={loaded.loading}
        disabled={!canEdit}
        placeholder={placeholder}
        data-testid="reports-filter-enum-multiselect"
      />
    )
  }
  const current = value == null ? '' : String(value)
  return (
    <select
      value={current}
      onChange={(e) => onChange(e.target.value)}
      disabled={!canEdit || loaded.loading}
      className="h-8 rounded-md border border-input bg-background px-2 text-xs"
    >
      <option value="">{placeholder}</option>
      {options.map((opt) => (
        <option key={valueOptionKey(opt.value)} value={opt.value == null ? '' : String(opt.value)}>{opt.label}</option>
      ))}
    </select>
  )
}

type RenderValueInputArgs = {
  field: DatasetFieldRow | undefined
  op: FilterOp
  value: unknown
  onChange: (next: unknown) => void
  canEdit: boolean
  isBetween: boolean
  isInList: boolean
  /** Dataset of the field: enum values without inline options load from it. */
  datasetId?: string
  t: ReturnType<typeof useT>
}

function renderLiteralValueInput({ field, op, value, onChange, canEdit, isBetween, isInList, datasetId, t }: RenderValueInputArgs): React.ReactNode {
  void op
  if (field?.kind === 'enum' && !isBetween) {
    return (
      <EnumFilterValueInput
        field={field}
        datasetId={datasetId}
        value={value}
        multiple={isInList}
        onChange={onChange}
        canEdit={canEdit}
        t={t}
      />
    )
  }
  if (isBetween) {
    const tuple = (value && typeof value === 'object' && 'from' in (value as object))
      ? (value as { from?: unknown; to?: unknown })
      : { from: '', to: '' }
    return (
      <span className="flex items-center gap-1">
        <Input
          value={tuple.from == null ? '' : String(tuple.from)}
          onChange={(e) => onChange({ ...tuple, from: e.target.value })}
          disabled={!canEdit}
          placeholder={t('reports.detail.filters.from', 'from')}
          className="h-8 w-28 text-xs"
        />
        <span className="text-xs text-muted-foreground">→</span>
        <Input
          value={tuple.to == null ? '' : String(tuple.to)}
          onChange={(e) => onChange({ ...tuple, to: e.target.value })}
          disabled={!canEdit}
          placeholder={t('reports.detail.filters.to', 'to')}
          className="h-8 w-28 text-xs"
        />
      </span>
    )
  }

  if (isInList) {
    const text = Array.isArray(value) ? value.join(',') : (value == null ? '' : String(value))
    return (
      <Input
        value={text}
        onChange={(e) => {
          const parts = e.target.value.split(',').map((s) => s.trim()).filter((s) => s.length > 0)
          onChange(parts)
        }}
        disabled={!canEdit}
        placeholder={t('reports.detail.filters.inListPlaceholder', 'value1, value2, …')}
        className="h-8 w-56 text-xs"
      />
    )
  }

  if (!field) {
    return (
      <Input
        value={value == null ? '' : String(value)}
        onChange={(e) => onChange(e.target.value)}
        disabled={!canEdit}
        className="h-8 w-44 text-xs"
      />
    )
  }

  if (field.kind === 'boolean') {
    return (
      <select
        value={value === true ? 'true' : value === false ? 'false' : ''}
        onChange={(e) => onChange(e.target.value === '' ? '' : e.target.value === 'true')}
        disabled={!canEdit}
        className="h-8 rounded-md border border-input bg-background px-2 text-xs"
      >
        <option value="">{t('reports.detail.filters.enumNoValue', 'Pick a value')}</option>
        <option value="true">{t('reports.detail.filters.booleanTrue', 'true')}</option>
        <option value="false">{t('reports.detail.filters.booleanFalse', 'false')}</option>
      </select>
    )
  }

  if (NUMERIC_FILTER_KINDS.has(field.kind)) {
    return (
      <Input
        type="number"
        value={value == null ? '' : String(value)}
        onChange={(e) => {
          const raw = e.target.value
          if (raw.trim() === '') return onChange('')
          const num = Number(raw)
          if (Number.isFinite(num)) onChange(num)
        }}
        disabled={!canEdit}
        className="h-8 w-36 text-xs"
      />
    )
  }

  if (DATE_FILTER_KINDS.has(field.kind)) {
    return (
      <Input
        type={field.kind === 'datetime' ? 'datetime-local' : 'date'}
        value={value == null ? '' : String(value)}
        onChange={(e) => onChange(e.target.value)}
        disabled={!canEdit}
        className="h-8 w-44 text-xs"
      />
    )
  }

  // text-like and fk default to text input.
  return (
    <Input
      value={value == null ? '' : String(value)}
      onChange={(e) => onChange(e.target.value)}
      disabled={!canEdit}
      placeholder={TEXT_LIKE_KINDS.has(field.kind) ? t('reports.detail.filters.textPlaceholder', 'value') : t('reports.detail.filters.fkPlaceholder', 'fk id')}
      className="h-8 w-44 text-xs"
    />
  )
}

// ---------- Parameters ----------

const PARAMETER_KINDS: ParameterKind[] = ['string', 'number', 'boolean', 'date', 'date_range', 'fk', 'enum']
const PARAM_KEY_PATTERN = /^[a-zA-Z_][a-zA-Z0-9_]*$/

type ParametersSectionProps = {
  parameters: ParameterDef[]
  /** Report filters: parameter filters follow a key rename and go with a removed parameter. */
  filters: FilterShape[]
  canEdit: boolean
  /** `nextFilters` is set when filters bound to a parameter changed too. */
  onChange: (next: ParameterDef[], nextFilters?: FilterShape[]) => void
  t: ReturnType<typeof useT>
}

function ParametersSection({ parameters, filters, canEdit, onChange, t }: ParametersSectionProps) {
  const { confirm, ConfirmDialogElement } = useConfirmDialog()
  const updateAt = (idx: number, patch: Partial<ParameterDef>) => {
    const current = parameters[idx]
    const next = parameters.map((p, i) => (i === idx ? { ...p, ...patch } : p))
    // A key rename moves the filters bound to it, unless another parameter shares the old key.
    const renamed = patch.key !== undefined && current && patch.key !== current.key
      && !parameters.some((p, i) => i !== idx && p.key === current.key)
      && countParameterFilters(filters, current.key) > 0
    onChange(next, renamed ? renameParameterFilters(filters, current.key, patch.key!) : undefined)
  }
  const removeAt = async (idx: number) => {
    const param = parameters[idx]
    if (!param) return
    const next = parameters.filter((_, i) => i !== idx)
    const shared = next.some((p) => p.key === param.key)
    const used = shared ? 0 : countParameterFilters(filters, param.key)
    if (used === 0) {
      onChange(next)
      return
    }
    // A filter bound to a missing parameter would be dropped at run time and widen the report,
    // so removing a used parameter removes its filters too, after a confirmation.
    const confirmed = await confirm({
      title: t('reports.detail.parameters.removeUsedTitle', 'Remove parameter "{parameter}"?', { parameter: parameterLabel(param, t) }),
      text: t('reports.detail.parameters.removeUsedText', '{count} filter(s) use this parameter. They will be removed too.', { count: used }),
      confirmText: t('reports.detail.parameters.removeUsedConfirm', 'Remove parameter and filters'),
      variant: 'destructive',
    })
    if (!confirmed) return
    onChange(next, removeParameterFilters(filters, param.key))
  }
  const add = () => {
    const used = new Set(parameters.map((p) => p.key))
    let candidate = 'param1'
    let n = 1
    while (used.has(candidate)) {
      n += 1
      candidate = `param${n}`
    }
    onChange([...parameters, { key: candidate, kind: 'string', required: false }])
  }

  return (
    <section className="space-y-3 rounded-md border border-border bg-card p-4">
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-overline text-muted-foreground">{t('reports.detail.sections.parameters', 'Parameters')}</h2>
        <span className="text-xs text-muted-foreground">
          {parameters.length > 0
            ? t('reports.detail.parameters.count', '{count} declared').replace('{count}', String(parameters.length))
            : t('reports.detail.parameters.none', 'No parameters')}
        </span>
      </div>
      <div className="rounded-md border border-border bg-muted/30 px-3 py-2 text-sm text-muted-foreground" data-testid="reports-parameters-intro">
        <p>{t('reports.detail.parameters.intro', 'A parameter is a value the report asks for each time it runs, for example a date range or a customer.')}</p>
        <ol className="mt-1 list-decimal space-y-0.5 pl-5 text-xs">
          <li>{t('reports.detail.parameters.introStep1', 'Add a parameter here and choose its type.')}</li>
          <li>{t('reports.detail.parameters.introStep2', 'In Filters & Sorting, use "Add parameter filter" to compare a field with it.')}</li>
          <li>{t('reports.detail.parameters.introStep3', 'People who run the report fill it in above the result. The default value is used until they change it.')}</li>
        </ol>
      </div>
      {parameters.length === 0 ? (
        <p className="rounded-md border border-dashed border-muted-foreground/40 bg-muted/30 px-3 py-3 text-center text-sm text-muted-foreground">
          {t('reports.detail.parameters.emptyHint', 'Declare named parameters that bind to filters (e.g. companyId, dateRange).')}
        </p>
      ) : (
        <div className="space-y-2">
          {parameters.map((param, idx) => (
            <ParameterRow
              // Index key: a key built from param.key remounts the row on every keystroke and drops focus.
              key={idx}
              param={param}
              canEdit={canEdit}
              keyError={validateParameterKey(param.key, parameters, idx, t)}
              usage={countParameterFilters(filters, param.key)}
              onChange={(patch) => updateAt(idx, patch)}
              onRemove={() => { void removeAt(idx) }}
              t={t}
            />
          ))}
        </div>
      )}
      <div className="pt-1">
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={add}
          disabled={!canEdit}
        >
          <Plus className="size-3.5" aria-hidden />
          <span>{t('reports.detail.parameters.add', 'Add parameter')}</span>
        </Button>
      </div>
      {ConfirmDialogElement}
    </section>
  )
}

function validateParameterKey(
  key: string,
  all: ParameterDef[],
  selfIndex: number,
  t: ReturnType<typeof useT>,
): string | null {
  if (!key.trim()) return t('reports.detail.parameters.errorEmptyKey', 'Key is required')
  if (!PARAM_KEY_PATTERN.test(key)) return t('reports.detail.parameters.errorBadKey', 'Key must start with a letter or _ and contain only letters, digits, and _')
  for (let i = 0; i < all.length; i++) {
    if (i !== selfIndex && all[i].key === key) return t('reports.detail.parameters.errorDuplicateKey', 'Duplicate key')
  }
  return null
}

type ParameterRowProps = {
  param: ParameterDef
  canEdit: boolean
  keyError: string | null
  /** Filters that use this parameter: a parameter no filter uses changes nothing. */
  usage: number
  onChange: (patch: Partial<ParameterDef>) => void
  onRemove: () => void
  t: ReturnType<typeof useT>
}

function ParameterRow({ param, canEdit, keyError, usage, onChange, onRemove, t }: ParameterRowProps) {
  const ids = React.useId()
  const labelHintId = `${ids}-label-hint`
  const keyHintId = `${ids}-key-hint`
  return (
    <div className="space-y-2 rounded-md border border-border bg-background p-3" data-testid="reports-parameter-row">
      <div className="flex flex-wrap items-start gap-3">
        <label className="flex flex-col gap-1">
          <span className="text-xs font-medium text-muted-foreground">{t('reports.detail.parameters.labelText', 'Label')}</span>
          <Input
            value={param.labelKey ?? ''}
            onChange={(e) => onChange({ labelKey: e.target.value || undefined })}
            disabled={!canEdit}
            placeholder={t('reports.detail.parameters.labelTextPlaceholder', 'e.g. Minimum value')}
            aria-describedby={labelHintId}
            className="h-8 w-64 text-sm"
          />
          <span id={labelHintId} className="max-w-64 text-xs text-muted-foreground">
            {t('reports.detail.parameters.labelHint', 'Shown to people who run the report. Type the label, or a translation key to show its translation.')}
          </span>
        </label>
        <label className="flex flex-col gap-1">
          <span className="text-xs font-medium text-muted-foreground">{t('reports.detail.parameters.key', 'Key')}</span>
          <Input
            value={param.key}
            onChange={(e) => onChange({ key: e.target.value })}
            disabled={!canEdit}
            className={cn('h-8 w-44 text-sm font-mono', keyError ? 'border-status-error-border' : '')}
            aria-invalid={keyError ? 'true' : undefined}
            aria-describedby={keyHintId}
          />
          <span id={keyHintId} className="max-w-44 text-xs text-muted-foreground">
            {t('reports.detail.parameters.keyHint', 'Technical name used in links and the API. Letters, digits and _.')}
          </span>
        </label>
        <label className="flex flex-col gap-1">
          <span className="text-xs font-medium text-muted-foreground">{t('reports.detail.parameters.kind', 'Kind')}</span>
          <select
            value={param.kind}
            onChange={(e) => onChange({ kind: e.target.value as ParameterKind })}
            disabled={!canEdit}
            className="h-8 rounded-md border border-input bg-background px-2 text-sm"
          >
            {PARAMETER_KINDS.map((k) => (
              <option key={k} value={k}>{t(`reports.detail.parameters.kindLabel.${k}`, k)}</option>
            ))}
          </select>
        </label>
        <label className="mt-5 flex items-center gap-2 text-sm" title={t('reports.detail.parameters.requiredHint', 'The report does not run until this parameter has a value.')}>
          <input
            type="checkbox"
            checked={Boolean(param.required)}
            onChange={(e) => onChange({ required: e.target.checked || undefined })}
            disabled={!canEdit}
          />
          {t('reports.detail.parameters.required', 'Required')}
        </label>
        <button
          type="button"
          className="ml-auto mt-5 rounded-sm p-1 hover:bg-muted disabled:opacity-50"
          onClick={() => canEdit && onRemove()}
          disabled={!canEdit}
          aria-label={t('reports.detail.parameters.remove', 'Remove parameter')}
        >
          <X className="size-3.5" aria-hidden />
        </button>
      </div>

      <p
        className={cn('text-xs', usage > 0 ? 'text-muted-foreground' : 'text-status-warning-text')}
        data-testid="reports-parameter-usage"
      >
        {usage > 0
          ? t('reports.detail.parameters.usedBy', 'Used by {count} filter(s).', { count: usage })
          : t('reports.detail.parameters.unused', 'Not used by any filter yet, so it changes nothing. Add a parameter filter in Filters & Sorting.')}
      </p>

      {keyError ? (
        <p className="text-xs text-status-error-text">{keyError}</p>
      ) : null}

      <div className="flex flex-wrap items-end gap-2">
        <label className="flex flex-col gap-1">
          <span className="text-xs font-medium text-muted-foreground">{t('reports.detail.parameters.defaultValue', 'Default value')}</span>
          {renderParameterDefaultInput(param, canEdit, (next) => onChange({ defaultValue: next }), t)}
        </label>
        {param.kind === 'fk' ? (
          <label className="flex flex-col gap-1">
            <span className="text-xs font-medium text-muted-foreground">{t('reports.detail.parameters.relatedDatasetId', 'Related dataset id')}</span>
            <Input
              value={param.relatedDatasetId ?? ''}
              onChange={(e) => onChange({ relatedDatasetId: e.target.value || undefined })}
              disabled={!canEdit}
              placeholder={t('reports.detail.parameters.relatedDatasetIdPlaceholder', 'module.entity')}
              className="h-8 w-56 text-sm font-mono"
            />
          </label>
        ) : null}
        {param.kind === 'enum' ? (
          <label className="flex flex-col gap-1">
            <span className="text-xs font-medium text-muted-foreground">{t('reports.detail.parameters.options', 'Options')}</span>
            <Input
              value={(param.options ?? []).join(',')}
              onChange={(e) => {
                const parts = e.target.value.split(',').map((s) => s.trim()).filter((s) => s.length > 0)
                onChange({ options: parts.length > 0 ? parts : undefined })
              }}
              disabled={!canEdit}
              placeholder={t('reports.detail.parameters.optionsPlaceholder', 'opt1, opt2, …')}
              className="h-8 w-64 text-sm"
            />
          </label>
        ) : null}
      </div>
    </div>
  )
}

function renderParameterDefaultInput(
  param: ParameterDef,
  canEdit: boolean,
  onChange: (next: unknown) => void,
  t: ReturnType<typeof useT>,
): React.ReactNode {
  const value = param.defaultValue
  if (param.kind === 'boolean') {
    return (
      <select
        value={value === true ? 'true' : value === false ? 'false' : ''}
        onChange={(e) => onChange(e.target.value === '' ? undefined : e.target.value === 'true')}
        disabled={!canEdit}
        className="h-8 rounded-md border border-input bg-background px-2 text-sm"
      >
        <option value="">{t('reports.detail.parameters.defaultValueNone', '— none —')}</option>
        <option value="true">{t('reports.detail.filters.booleanTrue', 'true')}</option>
        <option value="false">{t('reports.detail.filters.booleanFalse', 'false')}</option>
      </select>
    )
  }
  if (param.kind === 'number') {
    return (
      <Input
        type="number"
        value={value == null ? '' : String(value)}
        onChange={(e) => {
          const raw = e.target.value
          if (raw.trim() === '') return onChange(undefined)
          const num = Number(raw)
          if (Number.isFinite(num)) onChange(num)
        }}
        disabled={!canEdit}
        className="h-8 w-36 text-sm"
      />
    )
  }
  if (param.kind === 'date') {
    return (
      <Input
        type="date"
        value={value == null ? '' : String(value)}
        onChange={(e) => onChange(e.target.value || undefined)}
        disabled={!canEdit}
        className="h-8 w-44 text-sm"
      />
    )
  }
  if (param.kind === 'date_range') {
    return (
      <select
        value={typeof value === 'string' ? value : ''}
        onChange={(e) => onChange(e.target.value || undefined)}
        disabled={!canEdit}
        className="h-8 rounded-md border border-input bg-background px-2 text-sm"
      >
        <option value="">{t('reports.detail.parameters.defaultValueNone', '— none —')}</option>
        {DATE_RANGE_TOKENS.map((token) => (
          <option key={token} value={token}>{t(`reports.detail.filters.dateRangeToken.${token}`, token)}</option>
        ))}
      </select>
    )
  }
  // string / enum / fk: free text
  return (
    <Input
      value={value == null ? '' : String(value)}
      onChange={(e) => onChange(e.target.value || undefined)}
      disabled={!canEdit}
      className="h-8 w-56 text-sm"
    />
  )
}

// ---------- Preview ----------

type PreviewSectionProps = {
  definition: Definition
  runResult: ReportRunResponse | null
  previewError?: PreviewError | null
  isRunning: boolean
  viewMode: 'edit' | 'run'
  fieldByKey: Map<string, DatasetFieldRow>
  onColumnFormatChange?: (key: string, format: FieldFormat | undefined) => void
  onConditionalFormatChange?: (key: string, rules: Parameters<typeof setConditionalFormat>[2]) => void
  /** Dataset record page; flat rows and Details rows with an id link to it. */
  recordHref?: string | null
  /** Group keys of the saved grouped definition (subtotal rows, Details rows). */
  resultGroupKeys?: string[]
  /** Grouped reports with Details fields: the "Show details" switch. */
  detailsToggle?: { checked: boolean; onChange: (next: boolean) => void } | null
  tierMeta?: RunTierMeta | null
  toolbar?: React.ReactNode
  notice?: React.ReactNode
  footer?: React.ReactNode
  t: ReturnType<typeof useT>
}

function previewIssueLabel(path: string, t: ReturnType<typeof useT>): string {
  const segments = path.split('.').filter((segment) => segment !== 'definition')
  if (segments.length === 0) return ''
  return t(`reports.detail.preview.issuePath.${segments.join('.')}`, segments.join(' › '))
}

function PreviewErrorPanel({ error, t }: { error: PreviewError; t: ReturnType<typeof useT> }) {
  return (
    <Alert status="error" size="sm" className="mt-2" data-testid="reports-preview-error">
      <AlertDescription>
        <p className="font-medium">{t('reports.detail.preview.invalid', 'The preview could not run:')}</p>
        {error.issues.length > 0 ? (
          <ul className="mt-1 list-disc space-y-0.5 pl-4">
            {error.issues.map((issue, idx) => {
              const label = previewIssueLabel(issue.path, t)
              return (
                <li key={`${issue.path}-${idx}`}>
                  {label ? <span className="font-medium">{label}: </span> : null}
                  {issue.message}
                </li>
              )
            })}
          </ul>
        ) : (
          <p className="mt-1">{error.message}</p>
        )}
      </AlertDescription>
    </Alert>
  )
}

function PreviewSection({
  definition,
  runResult,
  previewError,
  isRunning,
  viewMode,
  fieldByKey,
  onColumnFormatChange,
  onConditionalFormatChange,
  recordHref,
  resultGroupKeys,
  detailsToggle,
  tierMeta,
  toolbar,
  notice,
  footer,
  t,
}: PreviewSectionProps) {
  const builderDefinition = asBuilderDefinition(definition)
  const renderedRows = Array.isArray(runResult?.rows) ? runResult!.rows! : []
  const resultColumns = runResult?.meta?.fields && runResult.meta.fields.length
    ? runResult.meta.fields
    : (renderedRows[0] ? Object.keys(renderedRows[0]) : [])
  const renderedColumns = definition.type === 'flat_list' && sameKeySet(definition.fields, resultColumns)
    ? definition.fields
    : resultColumns
  const columns = runResult?.meta?.columns
  const mixedCurrencyColumns = runResult?.meta?.mixedCurrencyColumns
  const fkLabels = React.useMemo(() => readFkLabels(runResult?.meta), [runResult?.meta])
  const truncationNotice = <TruncationNotice meta={runResult?.meta} className="mt-2" />
  const seriesLabels = React.useMemo(() => buildSeriesLabels(builderDefinition, fieldByKey, t), [builderDefinition, fieldByKey, t])
  const groupKeys = resultGroupKeys ?? (definition.type === 'grouped' ? definition.groupBy : undefined)
  const details = React.useMemo(
    () => (detailsToggle?.checked ? readResultDetails(runResult?.details) : null),
    [detailsToggle?.checked, runResult?.details],
  )
  const detailsSwitch = detailsToggle ? (
    <label className="flex items-center gap-2 text-xs text-muted-foreground">
      <Switch
        checked={detailsToggle.checked}
        onCheckedChange={detailsToggle.onChange}
        aria-label={t('reports.result.showDetails', 'Show details')}
        data-testid="reports-show-details-toggle"
      />
      {t('reports.result.showDetails', 'Show details')}
    </label>
  ) : null

  // Run mode expands the section to fill the viewport so the result table /
  // chart is the focal element. Edit mode keeps a smaller minimum height so
  // the editor above stays in view.
  const sectionClass = viewMode === 'run'
    ? 'rounded-md border border-border bg-card p-4 min-h-[70vh]'
    : 'rounded-md border border-border bg-card p-4 min-h-[40vh]'
  const headingLabel = viewMode === 'run'
    ? t('reports.detail.sections.result', 'Result')
    : t('reports.detail.sections.previewLive', 'Live preview (10 rows)')
  const waitingLabel = t(
    viewMode === 'edit' ? 'reports.detail.preview.previewWaiting' : 'reports.detail.preview.notRun',
    viewMode === 'edit' ? 'Add at least one field — preview will appear here.' : 'Click "Run" to execute this report.',
  )
  const errorPanel = previewError ? <PreviewErrorPanel error={previewError} t={t} /> : null

  if (definition.type === 'chart') {
    const mixedSeries = (mixedCurrencyColumns ?? []).filter((key) => definition.chart.yFields.includes(key))
    return (
      <section className={sectionClass}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-overline text-muted-foreground">{headingLabel}</h2>
          {toolbar}
        </div>
        <RunTierStatus meta={tierMeta ?? null} className="mt-2" />
        {notice}
        {errorPanel}
        {truncationNotice}
        {mixedSeries.length > 0 ? (
          <p className="mt-2 text-xs text-status-warning-text">
            {t('reports.format.mixedCurrency', 'Mixed currencies: totals add amounts in different currencies')}
            {': '}
            {mixedSeries.map((key) => seriesLabels[key] ?? key).join(', ')}
          </p>
        ) : null}
        {renderedRows.length === 0 && !isRunning ? (
          previewError ? null : (
            <p className="mt-2 text-sm text-muted-foreground">
              {runResult ? t('reports.detail.preview.empty', 'The report returned no rows.') : waitingLabel}
            </p>
          )
        ) : (
          <div className="mt-3">
            <ReportChart
              spec={definition.chart}
              groupBy={definition.groupBy}
              rows={renderedRows}
              loading={isRunning}
              columns={columns}
              columnFormats={definition.columnFormats}
              seriesLabels={seriesLabels}
              fkLabels={fkLabels}
            />
          </div>
        )}
      </section>
    )
  }

  return (
    <section className={sectionClass}>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-overline text-muted-foreground">{headingLabel}</h2>
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs text-muted-foreground">
            {runResult?.total != null
              ? tierMeta?.totalIsFloor
                ? t('reports.tiers.rowCountFloor', '{count}+ rows', { count: runResult.total.toLocaleString() })
                : t('reports.detail.preview.rowCount', '{count} rows').replace('{count}', String(runResult.total))
              : previewError ? null : waitingLabel}
          </span>
          {detailsSwitch}
          {toolbar}
        </div>
      </div>
      <RunTierStatus meta={tierMeta ?? null} className="mb-2" />
      {notice}
      {errorPanel}
      {truncationNotice}
      {details ? <DetailsTruncationNotice details={details} className="mt-2" /> : null}
      {details?.hiddenFields?.length ? (
        <p className="mt-2 text-xs text-muted-foreground" data-testid="reports-details-hidden-fields">
          {t('reports.result.hiddenDetailFields', 'Some Details fields are hidden because you do not have access to them.')}
        </p>
      ) : null}
      {isRunning ? (
        <div className="flex items-center justify-center py-8">
          <Spinner />
        </div>
      ) : renderedRows.length === 0 ? (
        previewError ? null : (
          <p className="rounded-md border border-dashed border-muted-foreground/40 bg-muted/30 px-4 py-6 text-center text-sm text-muted-foreground">
            {runResult ? t('reports.detail.preview.empty', 'The report returned no rows.') : waitingLabel}
          </p>
        )
      ) : (
        <ResultTable
          rows={renderedRows}
          columnKeys={renderedColumns}
          columns={columns}
          mixedCurrencyColumns={mixedCurrencyColumns}
          definition={builderDefinition}
          fieldByKey={fieldByKey}
          canEditFormats={viewMode === 'edit' && !!onColumnFormatChange}
          onColumnFormatChange={onColumnFormatChange}
          fkLabels={fkLabels}
          conditionalFormats={definition.conditionalFormats}
          onConditionalFormatChange={viewMode === 'edit' ? onConditionalFormatChange : undefined}
          groupKeys={groupKeys}
          details={details}
          recordHref={recordHref}
          t={t}
        />
      )}
      {footer}
    </section>
  )
}

function sameKeySet(left: readonly string[] | undefined, right: readonly string[]): boolean {
  if (!left || left.length === 0 || left.length !== right.length) return false
  const keys = new Set(right)
  return left.every((key) => keys.has(key))
}

// ---------- Run parameter bar ----------

type RunParameterBarProps = {
  parameters: ParameterDef[]
  /** Where an fk parameter reads its choices (labelled values of the field it filters). */
  valueSourceFor?: (param: ParameterDef) => { datasetId: string; field: string } | null
  values: Record<string, unknown>
  isRunning: boolean
  onChange: (key: string, value: unknown) => void
  onRun: () => void
  t: ReturnType<typeof useT>
}

function RunParameterBar({ parameters, valueSourceFor, values, isRunning, onChange, onRun, t }: RunParameterBarProps) {
  return (
    <section
      className="flex flex-wrap items-end gap-4 rounded-md border border-border bg-card px-4 py-3"
      aria-label={t('reports.detail.run.parametersBar', 'Report parameters')}
      data-testid="reports-run-parameter-bar"
    >
      {parameters.map((param) => (
        <div key={param.key} className="flex min-w-48 flex-col gap-1">
          <label htmlFor={`report-run-param-${param.key}`} className="text-xs text-muted-foreground">
            {parameterLabel(param, t)}
            {param.required ? ' *' : ''}
          </label>
          <ParameterValueInput
            id={`report-run-param-${param.key}`}
            param={param}
            value={values[param.key]}
            onChange={(value) => onChange(param.key, value)}
            disabled={isRunning}
            valueSource={param.kind === 'fk' ? valueSourceFor?.(param) ?? null : null}
          />
        </div>
      ))}
      <Button type="button" onClick={onRun} disabled={isRunning}>
        <Play className="size-4" aria-hidden />
        <span>{isRunning ? t('reports.detail.actions.running', 'Running…') : t('reports.detail.actions.run', 'Run')}</span>
      </Button>
    </section>
  )
}
