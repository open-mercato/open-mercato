/**
 * Report-builder AI tools (spec `2026-12-11-reports-review-feedback-round-2.md`
 * #15, D-10), used by the `reports.report_builder` agent:
 *
 * - `reports.list_datasets` / `reports.list_reports`: what the caller may
 *   build on and what already exists (folder ACL applied).
 * - `reports.preview_report`: runs an unsaved definition through
 *   `POST /api/reports/preview` (row cap 50) and returns columns and rows, or
 *   the validation issues as `path: message` lines the model can fix.
 * - `reports.create_report` / `reports.update_report` /
 *   `reports.create_dashboard` / `reports.add_dashboard_tile`: mutations
 *   behind the pending-action approval card. `loadBeforeRecord` validates the
 *   input (so an invalid definition is refused before a card is shown) and
 *   returns the summary the card displays; the handler writes through the
 *   CRUD routes, i.e. the `reports.report.*` / `reports.dashboard.*` commands.
 *
 * Every call runs the module's routes in-process through the AI API runner,
 * so folder ACL, field ACL and the mutation guards apply as in the UI.
 * Definition checks reuse the save-time validation of the commands
 * (`assertDefinitionSavable`) with the caller's live ACL.
 */
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { measureAlias, type ReportDefinition } from '@open-mercato/shared/modules/reports/dsl'
import {
  dashboardCreateSchema,
  dashboardLayoutSchema,
  reportCreateSchema,
  reportPreviewSchema,
  reportUpdateSchema,
} from '../data/validators'
import { assertDefinitionSavable } from '../commands/shared'
import { resolveAccessForUser } from './access'
import { DEFAULT_TILE_SIZE, findFreeSlot } from '../backend/reports/dashboards/[id]/grid'
import {
  AI_RESULT_ROW_LIMIT,
  apiRunner,
  approvedRecordVersion,
  capRows,
  failure,
  requireTenant,
  requireToolFeatures,
  type ReportsAiToolDefinition,
  type ReportsToolContext,
  type ReportsToolLoadBeforeSingleRecord,
} from './ai-tool-runtime'

const READ_FEATURES = ['reports.view']
const AUTHOR_FEATURES = ['reports.view', 'reports.author']
const DASHBOARD_GRID = { cols: 12, rowHeight: 80, gap: 8 }
/** Report tiles default to half the grid width, so four tiles make a 2 × 2 dashboard. */
const REPORT_TILE_SIZE = { w: 6, h: 4 }
const METRIC_TILE_SIZE = { w: 3, h: 2 }
const TEXT_TILE_SIZE = { w: DEFAULT_TILE_SIZE.w, h: 2 }

/**
 * Compact TypeScript shape of a report definition, injected into the tool
 * descriptions so the model builds valid payloads without trial and error.
 */
export const REPORT_DEFINITION_TYPES = [
  'type Filter = { kind: "literal"; field: string; op: "eq"|"ne"|"in"|"nin"|"gt"|"gte"|"lt"|"lte"|"contains"|"starts_with"|"ends_with"|"is_null"|"is_not_null"|"between"; value?: unknown }',
  '  | { kind: "relative_date"; field: string; op: "on"|"before"|"after"|"within"; anchor: "today"|"now"|"start_of_week"|"start_of_month"|"start_of_quarter"|"start_of_year"; offset?: number; unit?: "hour"|"day"|"week"|"month"|"quarter"|"year" }',
  '  | { kind: "date_range"; field: string; token: "today"|"yesterday"|"last_7_days"|"last_30_days"|"mtd"|"last_month"|"qtd"|"last_quarter"|"ytd"|"last_year"|"custom"; from?: string; to?: string }',
  '  | { kind: "parameter"; field: string; op: string; parameter: string }',
  '  | { kind: "group"; op: "and"|"or"; children: Filter[] }',
  'type Measure = { field: string; aggregation: "count"|"count_distinct"|"sum"|"avg"|"min"|"max"; alias?: string } // default alias `${aggregation}_${field}`',
  'type Sort = { field: string; dir: "asc"|"desc"|"defined" } // "defined": enum business order (fields with definedOrder)',
  'type Bucket = { alias: string; label?: string; field: string; kind: "ranges"|"values"; ranges?: { upTo: number; label: string }[]; groups?: { label: string; values: (string|number|boolean)[] }[]; otherLabel?: string }',
  'type Formula = { alias: string; label?: string; expr: string; kind: "number"|"money"|"percent"|"date"|"text" }',
  'type Common = { filters: Filter[]; filterLogic?: string; crossFilters?: { relation: string; with: boolean; filters?: Filter[] }[]; buckets?: Bucket[]; formulas?: Formula[] }',
  'type Granularity = Record<string, "day"|"week"|"month"|"quarter"|"year"> // keyed by a date group key',
  'type ReportDefinition = Common & (',
  '  | { type: "flat_list"; fields: string[]; sort: Sort[]; limit?: number }',
  '  | { type: "grouped"; groupBy: string[]; measures: Measure[]; fields: string[] /* Details: records listed under each group */; granularity?: Granularity; sort: Sort[]; limit?: number; otherBucket?: boolean; showSubtotals?: boolean; showGrandTotal?: boolean; subtotalsOnly?: boolean; having?: Filter[]; summaryFormulas?: Formula[] }',
  '  | { type: "pivot"; rows: string[]; cols: string[]; value: Measure; granularity?: Granularity }',
  '  | { type: "chart"; chart: { type: "bar"|"line"|"area"|"pie"|"donut"|"scatter"|"combo"|"funnel"; xField: string; yFields: string[]; seriesField?: string; stacked?: boolean; showLegend?: boolean }; groupBy?: string[]; measures?: Measure[]; granularity?: Granularity; limit?: number; otherBucket?: boolean; having?: Filter[]; summaryFormulas?: Formula[] }',
  '  | { type: "summary"; measures: Measure[]; summaryFormulas?: Formula[] }',
  ')',
].join('\n')

type ToolIssue = { path: string; message: string }

type ToolError = Error & { code?: string; status?: number; issues?: ToolIssue[] }

function toolError(message: string, extra: { code?: string; status?: number; issues?: ToolIssue[] } = {}): ToolError {
  const error = new Error(message) as ToolError
  if (extra.code) error.code = extra.code
  if (extra.status) error.status = extra.status
  if (extra.issues) error.issues = extra.issues
  return error
}

type RawIssue = { path?: PropertyKey[]; message: string; code?: string; errors?: RawIssue[][] }

/** Flatten zod issues to `path: message`; for a failed union keep the closest branch. */
function flattenIssues(issues: readonly RawIssue[], prefix: PropertyKey[] = []): ToolIssue[] {
  const out: ToolIssue[] = []
  for (const issue of issues) {
    const path = [...prefix, ...(issue.path ?? [])]
    if (issue.code === 'invalid_union' && Array.isArray(issue.errors) && issue.errors.length) {
      const branches = issue.errors.filter((branch) => Array.isArray(branch) && branch.length > 0)
      const closest = branches.reduce<RawIssue[] | null>((best, branch) => (!best || branch.length < best.length ? branch : best), null)
      if (closest) {
        out.push(...flattenIssues(closest, path))
        continue
      }
    }
    out.push({ path: path.map(String).join('.') || '(root)', message: issue.message })
  }
  return out
}

export function formatIssuesForModel(issues: readonly ToolIssue[]): string {
  const lines = issues.slice(0, 20).map((issue) => `${issue.path}: ${issue.message}`)
  const more = issues.length > 20 ? `; …and ${issues.length - 20} more` : ''
  return `Validation failed — ${lines.join('; ')}${more}. Fix the listed fields and retry.`
}

function zodIssues(error: z.ZodError): ToolIssue[] {
  return flattenIssues(error.issues as unknown as RawIssue[])
}

function validationError(issues: ToolIssue[]): ToolError {
  return toolError(formatIssuesForModel(issues), { code: 'validation_failed', status: 400, issues })
}

/**
 * Save-time checks of the commands (dataset visible, authoring rules, known
 * fields, field ACL, cross filters) with the caller's live ACL. Skipped when
 * the context has no organization or user: the route then refuses the call.
 */
async function definitionIssues(ctx: ReportsToolContext, datasetId: string, definition: ReportDefinition): Promise<ToolIssue[]> {
  if (!ctx.tenantId || !ctx.organizationId || !ctx.userId) return []
  const em = (ctx.container.resolve('em') as EntityManager).fork()
  const access = await resolveAccessForUser(ctx.container, em, ctx.userId, { tenantId: ctx.tenantId, organizationId: ctx.organizationId })
  try {
    await assertDefinitionSavable(datasetId, definition, access.userFeatures, { em, access })
    return []
  } catch (err) {
    if (!isCrudHttpError(err)) throw err
    const body = err.body ?? {}
    const path = typeof body.path === 'string' && body.path ? `definition.${body.path}` : 'definition'
    const fields = Array.isArray(body.fields) && body.fields.length ? ` (${body.fields.join(', ')})` : ''
    const code = typeof body.code === 'string' ? ` [${body.code}]` : ''
    return [{ path, message: `${String(body.error ?? err.message)}${fields}${code}` }]
  }
}

const versionInput = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .refine((value) => Number.isFinite(Date.parse(value)), { message: 'must be the ISO `updatedAt` timestamp returned by a list tool' })

function conflictError(kind: 'report' | 'dashboard', currentUpdatedAt: string | null | undefined): ToolError {
  const reread = kind === 'report' ? '`reports.list_reports` with `reportId`' : '`reports.list_dashboards`'
  return toolError(
    `The ${kind} was changed by someone else since you read it (current updatedAt ${currentUpdatedAt ?? 'unknown'}). Re-read it with ${reread}, re-apply the change on the current version and propose it again.`,
    { code: 'optimistic_lock_conflict', status: 409 },
  )
}

function stripUndefined<T extends Record<string, unknown>>(value: T): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined))
}

type Translate = (key: string, fallback: string) => string

async function loadTranslator(): Promise<Translate> {
  try {
    const { translate } = await resolveTranslations()
    return (key, fallback) => {
      const value = translate(key, fallback)
      return typeof value === 'string' && value.length ? value : fallback
    }
  } catch {
    return (_key, fallback) => fallback
  }
}

// ---------- definition summary (approval card) ----------

function measureLabel(measure: { field: string; aggregation: string; alias?: string }): string {
  const base = `${measure.aggregation}(${measure.field})`
  const alias = measureAlias(measure as Parameters<typeof measureAlias>[0])
  return measure.alias ? `${base} as ${alias}` : base
}

function groupKeys(keys: readonly string[] | undefined, granularity: Record<string, string> | undefined): string {
  return (keys ?? []).map((key) => (granularity?.[key] ? `${key} (${granularity[key]})` : key)).join(', ')
}

/** One-line summary of a definition for the approval card: type, shape, filters, sort, limit, computed fields. */
export function summarizeDefinition(raw: unknown): string {
  const def = (raw ?? {}) as Record<string, unknown> & { type?: string }
  const parts: string[] = [String(def.type ?? 'unknown')]
  const granularity = def.granularity as Record<string, string> | undefined
  const measures = Array.isArray(def.measures) ? (def.measures as Array<{ field: string; aggregation: string; alias?: string }>) : []
  const fields = Array.isArray(def.fields) ? (def.fields as string[]) : []
  switch (def.type) {
    case 'flat_list':
      parts.push(`fields: ${fields.join(', ')}`)
      break
    case 'grouped':
      parts.push(`groupBy: ${groupKeys(def.groupBy as string[], granularity)}`)
      parts.push(`measures: ${measures.map(measureLabel).join(', ')}`)
      if (fields.length) parts.push(`details: ${fields.join(', ')}`)
      if (def.subtotalsOnly) parts.push('subtotalsOnly')
      break
    case 'pivot':
      parts.push(`rows: ${groupKeys(def.rows as string[], granularity)}`)
      parts.push(`cols: ${groupKeys(def.cols as string[], granularity)}`)
      if (def.value) parts.push(`value: ${measureLabel(def.value as { field: string; aggregation: string; alias?: string })}`)
      break
    case 'chart': {
      const chart = (def.chart ?? {}) as { type?: string; xField?: string; yFields?: string[]; seriesField?: string; stacked?: boolean }
      const series = chart.seriesField ? `, stackBy=${chart.seriesField}` : ''
      parts.push(`chart: ${chart.type ?? '?'} x=${chart.xField ?? '?'} y=${(chart.yFields ?? []).join('+')}${series}${chart.stacked ? ', stacked' : ''}`)
      if (Array.isArray(def.groupBy) && def.groupBy.length) parts.push(`groupBy: ${groupKeys(def.groupBy as string[], granularity)}`)
      if (measures.length) parts.push(`measures: ${measures.map(measureLabel).join(', ')}`)
      break
    }
    case 'summary':
      parts.push(`measures: ${measures.map(measureLabel).join(', ')}`)
      break
    default:
      break
  }
  const filters = Array.isArray(def.filters) ? def.filters.length : 0
  if (filters) parts.push(`filters: ${filters}${typeof def.filterLogic === 'string' && def.filterLogic.trim() ? ` (${def.filterLogic.trim()})` : ''}`)
  if (Array.isArray(def.crossFilters) && def.crossFilters.length) parts.push(`crossFilters: ${def.crossFilters.length}`)
  const sort = Array.isArray(def.sort) ? (def.sort as Array<{ field: string; dir: string }>) : []
  if (sort.length) parts.push(`sort: ${sort.map((entry) => `${entry.field} ${entry.dir}`).join(', ')}`)
  if (typeof def.limit === 'number') parts.push(`limit: ${def.limit}${def.otherBucket ? ' + Other' : ''}`)
  const computed = [
    ...(Array.isArray(def.buckets) ? (def.buckets as Array<{ alias: string }>).map((entry) => `bucket ${entry.alias}`) : []),
    ...(Array.isArray(def.formulas) ? (def.formulas as Array<{ alias: string }>).map((entry) => `formula ${entry.alias}`) : []),
    ...(Array.isArray(def.summaryFormulas) ? (def.summaryFormulas as Array<{ alias: string }>).map((entry) => `summary ${entry.alias}`) : []),
  ]
  if (computed.length) parts.push(`computed: ${computed.join(', ')}`)
  return parts.join(' · ')
}

function parameterSummary(parameters: unknown): string {
  return Array.isArray(parameters) ? (parameters as Array<{ key?: string }>).map((entry) => entry.key ?? '?').join(', ') : ''
}

// ---------- shared reads ----------

type FolderItem = { id: string; name: string; kind?: string; parentFolderId?: string | null; permission?: string; ownedByViewer?: boolean }
type FolderListBody = { items?: FolderItem[] }

async function listFolders(ctx: ReportsToolContext): Promise<FolderItem[]> {
  const response = await apiRunner(ctx).run<FolderListBody>({ method: 'GET', path: '/reports/folders', query: { pageSize: 100 } })
  if (!response.success) throw failure(response, 'Failed to list report folders')
  return response.data?.items ?? []
}

/**
 * The folder a new report / dashboard goes to: the given folder (the caller
 * must be able to edit it), else the caller's own "My Reports" root.
 */
async function resolveTargetFolder(ctx: ReportsToolContext, folderId: string | undefined): Promise<FolderItem> {
  const folders = await listFolders(ctx)
  if (folderId) {
    const folder = folders.find((entry) => entry.id === folderId)
    if (!folder) throw toolError(`Folder "${folderId}" is not visible to you.`, { code: 'folder_not_found', status: 404 })
    if (folder.permission !== 'edit') throw toolError(`You cannot add items to folder "${folder.name}" (view only). Pick a folder you can edit or omit folderId.`, { code: 'folder_forbidden', status: 403 })
    return folder
  }
  const root = folders.find((entry) => entry.ownedByViewer && !entry.parentFolderId)
    ?? folders.find((entry) => entry.ownedByViewer && entry.permission === 'edit')
    ?? folders.find((entry) => entry.permission === 'edit')
  if (!root) throw toolError('No folder you can edit was found. Pass a folderId of a folder you can edit.', { code: 'folder_forbidden', status: 403 })
  return root
}

type ReportItem = {
  id: string
  name: string
  description?: string | null
  type: string
  datasetId: string
  folderId: string
  permission?: string
  definition?: unknown
  parameters?: unknown
  updatedAt?: string | null
}
type ReportListBody = { items?: ReportItem[]; total?: number; page?: number; totalPages?: number }

async function loadReport(ctx: ReportsToolContext, reportId: string): Promise<ReportItem | null> {
  const response = await apiRunner(ctx).run<ReportListBody>({ method: 'GET', path: '/reports/reports', query: { id: reportId, pageSize: 1 } })
  if (!response.success) throw failure(response, `Failed to read report "${reportId}"`)
  return response.data?.items?.find((item) => item.id === reportId) ?? null
}

type DashboardItem = {
  id: string
  name: string
  folderId: string
  permission?: string
  layout?: unknown
  updatedAt?: string | null
}
type DashboardListBody = { items?: DashboardItem[] }

async function loadDashboard(ctx: ReportsToolContext, dashboardId: string): Promise<DashboardItem | null> {
  const response = await apiRunner(ctx).run<DashboardListBody>({ method: 'GET', path: '/reports/dashboards', query: { id: dashboardId, pageSize: 1 } })
  if (!response.success) throw failure(response, `Failed to read dashboard "${dashboardId}"`)
  return response.data?.items?.find((item) => item.id === dashboardId) ?? null
}

type DatasetSummaryBody = { items?: Array<{ id: string; moduleId?: string; labelKey?: string; descriptionKey?: string | null; fieldCount?: number; joinCount?: number }> }

async function datasetLabel(ctx: ReportsToolContext, datasetId: string, translate: Translate): Promise<string> {
  const response = await apiRunner(ctx).run<DatasetSummaryBody>({ method: 'GET', path: '/reports/datasets' })
  const dataset = response.success ? response.data?.items?.find((item) => item.id === datasetId) : undefined
  return dataset?.labelKey ? translate(dataset.labelKey, datasetId) : datasetId
}

// ---------- reports.list_datasets ----------

const listDatasetsInput = z.object({
  q: z.string().trim().max(100).optional().describe('Filter by dataset id or label (case-insensitive).'),
})
type ListDatasetsInput = z.infer<typeof listDatasetsInput>

const listDatasetsTool: ReportsAiToolDefinition<ListDatasetsInput> = {
  name: 'reports.list_datasets',
  displayName: 'List report datasets',
  description:
    'Lists the datasets the caller may build reports on (id `<module>.<entity>`, label, description, field count). Start every new report here, then call `reports.describe_dataset` for the chosen dataset.',
  inputSchema: listDatasetsInput as z.ZodType<ListDatasetsInput>,
  requiredFeatures: READ_FEATURES,
  tags: ['read', 'reports'],
  isMutation: false,
  handler: async (rawInput, ctx) => {
    requireTenant(ctx)
    requireToolFeatures(ctx, READ_FEATURES)
    const input = listDatasetsInput.parse(rawInput)
    const response = await apiRunner(ctx).run<DatasetSummaryBody>({ method: 'GET', path: '/reports/datasets' })
    if (!response.success) throw failure(response, 'Failed to list datasets')
    const translate = await loadTranslator()
    const needle = input.q?.toLowerCase()
    const datasets = (response.data?.items ?? [])
      .map((item) => ({
        id: item.id,
        label: item.labelKey ? translate(item.labelKey, item.id) : item.id,
        description: item.descriptionKey ? translate(item.descriptionKey, '') || null : null,
        moduleId: item.moduleId ?? null,
        fieldCount: item.fieldCount ?? null,
      }))
      .filter((item) => !needle || item.id.toLowerCase().includes(needle) || item.label.toLowerCase().includes(needle))
    return { total: datasets.length, datasets }
  },
}

// ---------- reports.list_reports ----------

const REPORT_TYPES = ['flat_list', 'grouped', 'pivot', 'chart', 'summary'] as const

const listReportsInput = z.object({
  reportId: z.string().uuid().optional().describe('Read one report, including its definition, parameters and `updatedAt` (needed by `reports.update_report`).'),
  q: z.string().trim().max(200).optional().describe('Filter by report name.'),
  folderId: z.string().uuid().optional().describe('Only reports in this folder.'),
  datasetId: z.string().trim().max(120).optional().describe('Only reports on this dataset.'),
  type: z.enum(REPORT_TYPES).optional(),
  page: z.number().int().min(1).max(100).optional(),
})
type ListReportsInput = z.infer<typeof listReportsInput>

const listReportsTool: ReportsAiToolDefinition<ListReportsInput> = {
  name: 'reports.list_reports',
  displayName: 'List reports',
  description:
    'Lists reports the caller can open (folder access applied, 50 per page): id, name, type, dataset, folder, permission (`view` / `edit`), `updatedAt` and a link. Pass `reportId` to read one report with its full definition and parameters before changing it with `reports.update_report`.',
  inputSchema: listReportsInput as z.ZodType<ListReportsInput>,
  requiredFeatures: READ_FEATURES,
  tags: ['read', 'reports'],
  isMutation: false,
  handler: async (rawInput, ctx) => {
    requireTenant(ctx)
    requireToolFeatures(ctx, READ_FEATURES)
    const input = listReportsInput.parse(rawInput)
    const query: Record<string, string | number> = { pageSize: 50, page: input.page ?? 1 }
    if (input.reportId) query.id = input.reportId
    if (input.q) query.q = input.q
    if (input.folderId) query.folderId = input.folderId
    if (input.datasetId) query.datasetId = input.datasetId
    if (input.type) query.type = input.type
    const runner = apiRunner(ctx)
    const [reportsResponse, foldersResponse] = await Promise.all([
      runner.run<ReportListBody>({ method: 'GET', path: '/reports/reports', query }),
      runner.run<FolderListBody>({ method: 'GET', path: '/reports/folders', query: { pageSize: 100 } }),
    ])
    if (!reportsResponse.success) throw failure(reportsResponse, 'Failed to list reports')
    const folderNames = new Map((foldersResponse.success ? foldersResponse.data?.items ?? [] : []).map((folder) => [folder.id, folder.name]))
    const items = reportsResponse.data?.items ?? []
    const withDefinition = Boolean(input.reportId)
    return {
      total: reportsResponse.data?.total ?? items.length,
      page: reportsResponse.data?.page ?? input.page ?? 1,
      totalPages: reportsResponse.data?.totalPages ?? 1,
      reports: items.map((item) => ({
        id: item.id,
        name: item.name,
        type: item.type,
        datasetId: item.datasetId,
        folderId: item.folderId,
        folderName: folderNames.get(item.folderId) ?? null,
        permission: item.permission ?? null,
        updatedAt: item.updatedAt ?? null,
        href: `/backend/reports/${item.id}`,
        ...(withDefinition ? { description: item.description ?? null, definition: item.definition ?? null, parameters: item.parameters ?? [] } : {}),
      })),
    }
  },
}

// ---------- reports.preview_report ----------

const definitionInput = z
  .record(z.string(), z.unknown())
  .describe(`Report definition (unsaved). TypeScript shape:\n${REPORT_DEFINITION_TYPES}`)

const parametersInput = z
  .array(z.record(z.string(), z.unknown()))
  .max(20)
  .describe('Report parameters: `{ key, kind: "string"|"number"|"boolean"|"date"|"date_range"|"fk"|"enum", required?, defaultValue? }`, referenced by `{ kind: "parameter" }` filters.')

const previewReportInput = z.object({
  datasetId: z.string().trim().min(1).max(120).describe('Dataset id from `reports.list_datasets`.'),
  definition: definitionInput,
  parameters: parametersInput.optional(),
  params: z.record(z.string(), z.unknown()).optional().describe('Parameter values for this preview, keyed by parameter key.'),
  details: z.boolean().optional().describe('Grouped reports with Details `fields`: also return the records under each group.'),
  timeZone: z.string().trim().min(1).max(80).optional().describe('IANA time zone for date buckets and relative dates (default UTC).'),
})
type PreviewReportInput = z.infer<typeof previewReportInput>

type PreviewBody = {
  status?: string
  rows?: unknown
  total?: number
  details?: { rows?: unknown; truncated?: boolean; fields?: string[]; hiddenFields?: string[] }
  meta?: {
    columns?: Array<{ key: string; label?: string; labelKey?: string; kind?: string; aggregation?: string; sourceField?: string; granularity?: string; currency?: string }>
    mode?: string
    reason?: string
    estimateRows?: number
    nextCursor?: string
  }
}

const PREVIEW_STATUS_HINTS: Record<number, string> = {
  400: 'The definition or the parameter values cannot run (e.g. a required parameter has no value, or an encrypted field is grouped, sorted or aggregated). Check them against `reports.describe_dataset`.',
  403: 'The definition references fields you may not see. Remove them.',
  404: 'The dataset is not visible to you. Pick one from `reports.list_datasets`.',
  429: 'Reports are busy right now. Wait a moment and retry.',
}

const previewReportTool: ReportsAiToolDefinition<PreviewReportInput> = {
  name: 'reports.preview_report',
  displayName: 'Preview a report definition',
  description: [
    'Runs an unsaved report definition (nothing is saved) and returns `{ status: "ok", columns, rows (at most 50), total }`, or `{ status: "invalid", issues, message }` listing what to fix (`path: message`), or `{ status: "too_heavy" }` (add filters or a limit). Always preview a definition and fix its issues before proposing `reports.create_report` / `reports.update_report`.',
    'Field keys come from `reports.describe_dataset` (`<joinId>.<field>` for joined fields). Measures are referenced by alias (`count_id`, `sum_value_amount`, or the given alias) in `chart.yFields`, `sort`, `having` and `summaryFormulas`.',
  ].join('\n'),
  inputSchema: previewReportInput as z.ZodType<PreviewReportInput>,
  requiredFeatures: AUTHOR_FEATURES,
  tags: ['read', 'reports'],
  isMutation: false,
  handler: async (rawInput, ctx) => {
    requireTenant(ctx)
    requireToolFeatures(ctx, AUTHOR_FEATURES)
    const input = previewReportInput.parse(rawInput)
    const body = stripUndefined({
      datasetId: input.datasetId,
      definition: input.definition,
      parameters: input.parameters,
      params: input.params,
      limit: AI_RESULT_ROW_LIMIT,
      details: input.details,
      timeZone: input.timeZone,
    })
    const parsed = reportPreviewSchema.safeParse(body)
    if (!parsed.success) {
      const issues = zodIssues(parsed.error)
      return { status: 'invalid', issues, message: formatIssuesForModel(issues) }
    }
    const semantic = await definitionIssues(ctx, parsed.data.datasetId, parsed.data.definition as ReportDefinition)
    if (semantic.length) return { status: 'invalid', issues: semantic, message: formatIssuesForModel(semantic) }

    const response = await apiRunner(ctx).run<PreviewBody>({ method: 'POST', path: '/reports/preview', body })
    if (!response.success) {
      const error = failure(response, 'Preview failed') as ToolError
      const hint = PREVIEW_STATUS_HINTS[response.statusCode] ?? 'The preview failed. Simplify the definition and retry.'
      const message = response.error && response.error !== 'Request failed' ? `${response.error}. ${hint}` : hint
      return { status: 'invalid', statusCode: response.statusCode, code: error.code ?? null, issues: [{ path: 'definition', message }], message }
    }
    const data = response.data ?? {}
    if (data.status === 'too_heavy') {
      return {
        status: 'too_heavy',
        reason: data.meta?.reason ?? null,
        estimateRows: data.meta?.estimateRows ?? null,
        message: 'The preview is too heavy to run interactively. Add filters (e.g. a relative date range) or a limit, then preview again.',
      }
    }
    const translate = await loadTranslator()
    const { rows, truncatedForModel } = capRows(data.rows)
    const detailRows = data.details ? capRows(data.details.rows) : null
    return {
      status: 'ok',
      sampled: data.meta?.mode === 'sample',
      columns: (data.meta?.columns ?? []).map((column) => stripUndefined({
        key: column.key,
        label: column.label ?? (column.labelKey ? translate(column.labelKey, column.key) : column.key),
        kind: column.kind,
        aggregation: column.aggregation,
        sourceField: column.sourceField,
        granularity: column.granularity,
        currency: column.currency,
      })),
      rows,
      total: typeof data.total === 'number' ? data.total : rows.length,
      truncatedForModel,
      ...(data.details && detailRows
        ? { details: { rows: detailRows.rows, truncated: data.details.truncated === true || detailRows.truncatedForModel, fields: data.details.fields ?? [], hiddenFields: data.details.hiddenFields ?? [] } }
        : {}),
    }
  },
}

// ---------- reports.create_report ----------

const createReportInput = z.object({
  name: z.string().trim().min(1).max(200),
  description: z.string().trim().max(4000).optional(),
  folderId: z.string().uuid().optional().describe('Folder the caller can edit. Omit to save into the caller\'s "My Reports".'),
  datasetId: z.string().trim().min(1).max(120).describe('Dataset id from `reports.list_datasets`.'),
  definition: definitionInput,
  parameters: parametersInput.optional(),
})
type CreateReportInput = z.infer<typeof createReportInput>

function reportCreateBody(input: CreateReportInput, folderId: string): Record<string, unknown> {
  const type = typeof input.definition.type === 'string' ? input.definition.type : undefined
  return stripUndefined({
    folderId,
    name: input.name,
    description: input.description,
    type,
    datasetId: input.datasetId,
    definition: input.definition,
    parameters: input.parameters,
  })
}

function fieldLabels(translate: Translate): Record<string, string> {
  return {
    name: translate('reports.ai.builder.fields.name', 'Name'),
    description: translate('reports.ai.builder.fields.description', 'Description'),
    folderId: translate('reports.ai.builder.fields.folder', 'Folder'),
    datasetId: translate('reports.ai.builder.fields.dataset', 'Dataset'),
    type: translate('reports.ai.builder.fields.type', 'Type'),
    definition: translate('reports.ai.builder.fields.definition', 'Definition'),
    parameters: translate('reports.ai.builder.fields.parameters', 'Parameters'),
    tiles: translate('reports.ai.builder.fields.tiles', 'Tiles'),
    newTile: translate('reports.ai.builder.fields.newTile', 'New tile'),
  }
}

const createReportTool: ReportsAiToolDefinition<CreateReportInput> = {
  name: 'reports.create_report',
  displayName: 'Create a report',
  description: [
    'Saves a new report (name, dataset, definition, optional parameters) in a folder the caller can edit, default "My Reports". Requires approval: the operator sees the definition summary and confirms. Preview the definition with `reports.preview_report` first; an invalid definition is refused with the issues to fix. Returns the new report id and its link.',
  ].join('\n'),
  inputSchema: createReportInput as z.ZodType<CreateReportInput>,
  requiredFeatures: AUTHOR_FEATURES,
  tags: ['write', 'reports'],
  isMutation: true,
  loadBeforeRecord: async (rawInput, ctx): Promise<ReportsToolLoadBeforeSingleRecord> => {
    requireTenant(ctx)
    requireToolFeatures(ctx, AUTHOR_FEATURES)
    const input = createReportInput.parse(rawInput)
    const folder = await resolveTargetFolder(ctx, input.folderId)
    const parsed = reportCreateSchema.safeParse(reportCreateBody(input, folder.id))
    if (!parsed.success) throw validationError(zodIssues(parsed.error))
    const semantic = await definitionIssues(ctx, parsed.data.datasetId, parsed.data.definition as ReportDefinition)
    if (semantic.length) throw validationError(semantic)
    const translate = await loadTranslator()
    const after = stripUndefined({
      name: parsed.data.name,
      description: parsed.data.description ?? undefined,
      folderId: folder.id,
      datasetId: parsed.data.datasetId,
      type: parsed.data.type,
      definition: summarizeDefinition(parsed.data.definition),
      parameters: parsed.data.parameters?.length ? parameterSummary(parsed.data.parameters) : undefined,
    })
    return {
      recordId: folder.id,
      entityType: 'reports.folder',
      recordVersion: null,
      before: {},
      after,
      display: {
        fieldLabels: fieldLabels(translate),
        after: { folderId: folder.name, datasetId: await datasetLabel(ctx, parsed.data.datasetId, translate) },
      },
    }
  },
  handler: async (rawInput, ctx) => {
    requireTenant(ctx)
    requireToolFeatures(ctx, AUTHOR_FEATURES)
    const input = createReportInput.parse(rawInput)
    const folder = await resolveTargetFolder(ctx, input.folderId)
    const body = reportCreateBody(input, folder.id)
    const parsed = reportCreateSchema.safeParse(body)
    if (!parsed.success) throw validationError(zodIssues(parsed.error))
    const response = await apiRunner(ctx).run<{ id?: string }>({ method: 'POST', path: '/reports/reports', body })
    if (!response.success) throw failure(response, 'Failed to create the report')
    const reportId = response.data?.id ?? null
    return {
      reportId,
      name: parsed.data.name,
      folderId: folder.id,
      folderName: folder.name,
      href: reportId ? `/backend/reports/${reportId}` : null,
    }
  },
}

// ---------- reports.update_report ----------

const updateReportInput = z
  .object({
    reportId: z.string().uuid(),
    updatedAt: versionInput.describe('`updatedAt` of the report as last read with `reports.list_reports` (optimistic lock).'),
    name: z.string().trim().min(1).max(200).optional(),
    description: z.string().trim().max(4000).nullable().optional(),
    folderId: z.string().uuid().optional().describe('Move the report to this folder (the caller must be able to edit it).'),
    definition: definitionInput.optional().describe('The full new definition (replaces the current one).'),
    parameters: parametersInput.optional(),
  })
  .refine(
    (value) => value.name !== undefined || value.description !== undefined || value.folderId !== undefined || value.definition !== undefined || value.parameters !== undefined,
    { message: 'Provide at least one of name, description, folderId, definition, parameters.', path: ['reportId'] },
  )
type UpdateReportInput = z.infer<typeof updateReportInput>

function reportUpdateBody(input: UpdateReportInput): Record<string, unknown> {
  return stripUndefined({
    id: input.reportId,
    name: input.name,
    description: input.description,
    folderId: input.folderId,
    definition: input.definition,
    parameters: input.parameters,
  })
}

async function loadEditableReport(ctx: ReportsToolContext, reportId: string): Promise<ReportItem> {
  const report = await loadReport(ctx, reportId)
  if (!report) throw toolError(`Report "${reportId}" is not visible to you.`, { code: 'report_not_found', status: 404 })
  if (report.permission !== 'edit') throw toolError(`You can view report "${report.name}" but not edit it.`, { code: 'report_forbidden', status: 403 })
  return report
}

const updateReportTool: ReportsAiToolDefinition<UpdateReportInput> = {
  name: 'reports.update_report',
  displayName: 'Update a report',
  description:
    'Changes a saved report: name, description, folder, definition (send the full new definition) or parameters. Read the report first with `reports.list_reports({ reportId })` and pass its `updatedAt`; if someone changed the report since, the confirmed update fails with `optimistic_lock_conflict` and you must re-read it. Requires approval: the operator sees the before / after summary and confirms. Preview a changed definition first.',
  inputSchema: updateReportInput as z.ZodType<UpdateReportInput>,
  requiredFeatures: AUTHOR_FEATURES,
  tags: ['write', 'reports'],
  isMutation: true,
  loadBeforeRecord: async (rawInput, ctx): Promise<ReportsToolLoadBeforeSingleRecord> => {
    requireTenant(ctx)
    requireToolFeatures(ctx, AUTHOR_FEATURES)
    const input = updateReportInput.parse(rawInput)
    const report = await loadEditableReport(ctx, input.reportId)
    const parsed = reportUpdateSchema.safeParse(reportUpdateBody(input))
    if (!parsed.success) throw validationError(zodIssues(parsed.error))
    if (parsed.data.definition) {
      const semantic = await definitionIssues(ctx, report.datasetId, parsed.data.definition as ReportDefinition)
      if (semantic.length) throw validationError(semantic)
    }
    let targetFolder: FolderItem | null = null
    if (input.folderId && input.folderId !== report.folderId) targetFolder = await resolveTargetFolder(ctx, input.folderId)
    const translate = await loadTranslator()
    const before = {
      name: report.name,
      description: report.description ?? null,
      folderId: report.folderId,
      type: report.type,
      definition: summarizeDefinition(report.definition),
      parameters: parameterSummary(report.parameters),
    }
    const after = {
      name: parsed.data.name ?? before.name,
      description: parsed.data.description !== undefined ? parsed.data.description ?? null : before.description,
      folderId: targetFolder?.id ?? before.folderId,
      type: parsed.data.definition?.type ?? before.type,
      definition: parsed.data.definition ? summarizeDefinition(parsed.data.definition) : before.definition,
      parameters: parsed.data.parameters ? parameterSummary(parsed.data.parameters) : before.parameters,
    }
    return {
      recordId: report.id,
      entityType: 'reports.report',
      // The version the change is based on: the write sends it as the optimistic lock, so a
      // report changed since the model read it is refused with `optimistic_lock_conflict`.
      recordVersion: input.updatedAt,
      before,
      after,
      display: {
        fieldLabels: fieldLabels(translate),
        ...(targetFolder ? { after: { folderId: targetFolder.name } } : {}),
      },
    }
  },
  handler: async (rawInput, ctx) => {
    requireTenant(ctx)
    requireToolFeatures(ctx, AUTHOR_FEATURES)
    const input = updateReportInput.parse(rawInput)
    const body = reportUpdateBody(input)
    const parsed = reportUpdateSchema.safeParse(body)
    if (!parsed.success) throw validationError(zodIssues(parsed.error))
    const expectedUpdatedAt = approvedRecordVersion(ctx, input.reportId) ?? input.updatedAt
    const response = await apiRunner(ctx).run<{ ok?: boolean }>({ method: 'PUT', path: '/reports/reports', body, expectedUpdatedAt })
    if (!response.success) {
      if (response.statusCode === 409) {
        const details = response.details as { currentUpdatedAt?: string } | undefined
        throw conflictError('report', details?.currentUpdatedAt ?? null)
      }
      throw failure(response, `Failed to update report "${input.reportId}"`)
    }
    const fresh = await loadReport(ctx, input.reportId)
    return {
      reportId: input.reportId,
      name: fresh?.name ?? input.name ?? null,
      updatedAt: fresh?.updatedAt ?? null,
      href: `/backend/reports/${input.reportId}`,
    }
  },
}

// ---------- dashboard tiles ----------

const tileInput = z
  .object({
    kind: z.enum(['report', 'metric', 'text']).optional().describe('Tile kind (default `report`).'),
    reportId: z.string().uuid().optional().describe('Report shown by a `report` or `metric` tile (from `reports.list_reports`).'),
    title: z.string().trim().max(200).optional().describe('Tile title (default: the report name).'),
    mode: z.enum(['inline', 'summary', 'chart-only']).optional().describe('Report tiles: `inline` (default), `summary` or `chart-only`.'),
    measure: z.string().trim().min(1).max(200).optional().describe('Metric tiles: measure alias of the report, e.g. `sum_value_amount`.'),
    comparison: z.enum(['previous_period', 'same_period_last_year', 'none']).optional().describe('Metric tiles: compare with an earlier period.'),
    markdown: z.string().max(10_000).optional().describe('Text tiles: Markdown content.'),
    w: z.number().int().min(1).max(12).optional().describe('Width in grid columns (12 per row; default 6 for reports, 3 for metrics, 4 for text).'),
    h: z.number().int().min(1).max(24).optional().describe('Height in grid rows (default 4 for reports, 2 for metrics and text).'),
  })
  .superRefine((tile, ctx) => {
    const kind = tile.kind ?? 'report'
    if ((kind === 'report' || kind === 'metric') && !tile.reportId) ctx.addIssue({ code: 'custom', path: ['reportId'], message: `A ${kind} tile needs a reportId` })
    if (kind === 'metric' && !tile.measure) ctx.addIssue({ code: 'custom', path: ['measure'], message: 'A metric tile needs a measure alias' })
    if (kind === 'text' && !tile.markdown?.trim()) ctx.addIssue({ code: 'custom', path: ['markdown'], message: 'A text tile needs markdown' })
  })
type TileInput = z.infer<typeof tileInput>

type LayoutTile = { id: string; x: number; y: number; w: number; h: number } & Record<string, unknown>
type Layout = { grid: { cols: number; rowHeight: number; gap: number }; tiles: LayoutTile[]; breakpoints?: unknown }

function readLayout(raw: unknown): Layout {
  const parsed = dashboardLayoutSchema.safeParse(raw ?? { tiles: [] })
  if (!parsed.success) return { grid: { ...DASHBOARD_GRID }, tiles: [] }
  return parsed.data as unknown as Layout
}

function nextTileId(tiles: readonly { id: string }[]): string {
  const used = new Set(tiles.map((tile) => tile.id))
  let counter = 1
  while (used.has(`tile_${counter}`)) counter += 1
  return `tile_${counter}`
}

function tileSize(tile: TileInput): { w: number; h: number } {
  const kind = tile.kind ?? 'report'
  const base = kind === 'metric' ? METRIC_TILE_SIZE : kind === 'text' ? TEXT_TILE_SIZE : REPORT_TILE_SIZE
  return { w: tile.w ?? base.w, h: tile.h ?? base.h }
}

/** Report names for tile titles; also proves the caller can open every referenced report. */
async function tileReportNames(ctx: ReportsToolContext, tiles: readonly TileInput[]): Promise<Map<string, string>> {
  const ids = Array.from(new Set(tiles.map((tile) => tile.reportId).filter((id): id is string => typeof id === 'string')))
  const names = new Map<string, string>()
  for (const id of ids) {
    const report = await loadReport(ctx, id)
    if (!report) throw toolError(`Report "${id}" is not visible to you. Use ids from \`reports.list_reports\`.`, { code: 'tile_report_forbidden', status: 403 })
    names.set(id, report.name)
  }
  return names
}

/** Append tiles to a layout, each at the first free slot of the 12-column grid (as "Add tile" in the composer). */
function appendTiles(layout: Layout, tiles: readonly TileInput[], reportNames: ReadonlyMap<string, string>): { layout: Layout; added: LayoutTile[] } {
  const placed = [...layout.tiles]
  const added: LayoutTile[] = []
  for (const tile of tiles) {
    const kind = tile.kind ?? 'report'
    const id = nextTileId(placed)
    const slot = findFreeSlot(placed, tileSize(tile), layout.grid.cols)
    const title = tile.title ?? (tile.reportId ? reportNames.get(tile.reportId) : undefined)
    const base = { id, kind, ...slot, mode: tile.mode ?? 'inline', ...(title ? { title } : {}) }
    const next: LayoutTile =
      kind === 'metric'
        ? { ...base, reportId: tile.reportId, metric: { measure: tile.measure, comparison: tile.comparison ?? 'none' } }
        : kind === 'text'
          ? { ...base, text: { markdown: tile.markdown ?? '' } }
          : { ...base, reportId: tile.reportId }
    placed.push(next)
    added.push(next)
  }
  return { layout: { ...layout, tiles: placed }, added }
}

function tileSummary(tile: LayoutTile): string {
  const label = typeof tile.title === 'string' && tile.title ? `"${tile.title}"` : String(tile.reportId ?? tile.kind)
  return `${String(tile.kind)} ${label} at (${tile.x}, ${tile.y}) ${tile.w}×${tile.h}`
}

// ---------- reports.create_dashboard ----------

const createDashboardInput = z.object({
  name: z.string().trim().min(1).max(200),
  description: z.string().trim().max(4000).optional(),
  folderId: z.string().uuid().optional().describe('Folder the caller can edit. Omit to save into the caller\'s "My Reports".'),
  tiles: z.array(tileInput).max(20).optional().describe('Initial tiles, placed left to right, top to bottom on the 12-column grid.'),
})
type CreateDashboardInput = z.infer<typeof createDashboardInput>

async function buildDashboardCreate(ctx: ReportsToolContext, input: CreateDashboardInput) {
  const folder = await resolveTargetFolder(ctx, input.folderId)
  const tiles = input.tiles ?? []
  const names = await tileReportNames(ctx, tiles)
  const { layout, added } = appendTiles({ grid: { ...DASHBOARD_GRID }, tiles: [] }, tiles, names)
  const body = stripUndefined({ folderId: folder.id, name: input.name, description: input.description, layout })
  const parsed = dashboardCreateSchema.safeParse(body)
  if (!parsed.success) throw validationError(zodIssues(parsed.error))
  return { folder, body, added }
}

const createDashboardTool: ReportsAiToolDefinition<CreateDashboardInput> = {
  name: 'reports.create_dashboard',
  displayName: 'Create a dashboard',
  description:
    'Creates a dashboard in a folder the caller can edit (default "My Reports"), optionally with report, metric and text tiles placed on the 12-column grid (report tiles 6 × 4 by default, so four make a 2 × 2 grid). Every tile report must be one the caller can open. Requires approval. Returns the dashboard id and link; add more tiles later with `reports.add_dashboard_tile`.',
  inputSchema: createDashboardInput as z.ZodType<CreateDashboardInput>,
  requiredFeatures: AUTHOR_FEATURES,
  tags: ['write', 'reports'],
  isMutation: true,
  loadBeforeRecord: async (rawInput, ctx): Promise<ReportsToolLoadBeforeSingleRecord> => {
    requireTenant(ctx)
    requireToolFeatures(ctx, AUTHOR_FEATURES)
    const input = createDashboardInput.parse(rawInput)
    const { folder, added } = await buildDashboardCreate(ctx, input)
    const translate = await loadTranslator()
    return {
      recordId: folder.id,
      entityType: 'reports.folder',
      recordVersion: null,
      before: {},
      after: stripUndefined({
        name: input.name,
        description: input.description,
        folderId: folder.id,
        tiles: added.length ? added.map(tileSummary).join('; ') : undefined,
      }),
      display: { fieldLabels: fieldLabels(translate), after: { folderId: folder.name } },
    }
  },
  handler: async (rawInput, ctx) => {
    requireTenant(ctx)
    requireToolFeatures(ctx, AUTHOR_FEATURES)
    const input = createDashboardInput.parse(rawInput)
    const { folder, body, added } = await buildDashboardCreate(ctx, input)
    const response = await apiRunner(ctx).run<{ id?: string }>({ method: 'POST', path: '/reports/dashboards', body })
    if (!response.success) throw failure(response, 'Failed to create the dashboard')
    const dashboardId = response.data?.id ?? null
    return {
      dashboardId,
      name: input.name,
      folderId: folder.id,
      folderName: folder.name,
      tiles: added.map((tile) => ({ id: tile.id, kind: tile.kind, x: tile.x, y: tile.y, w: tile.w, h: tile.h })),
      href: dashboardId ? `/backend/reports/dashboards/${dashboardId}` : null,
    }
  },
}

// ---------- reports.add_dashboard_tile ----------

const addDashboardTileInput = z.object({
  dashboardId: z.string().uuid().describe('Dashboard id from `reports.list_dashboards`.'),
  updatedAt: versionInput.optional().describe('`updatedAt` from `reports.list_dashboards`; the tile is refused if the dashboard changed since.'),
  tile: tileInput,
})
type AddDashboardTileInput = z.infer<typeof addDashboardTileInput>

async function buildTileAppend(ctx: ReportsToolContext, input: AddDashboardTileInput) {
  const dashboard = await loadDashboard(ctx, input.dashboardId)
  if (!dashboard) throw toolError(`Dashboard "${input.dashboardId}" is not visible to you.`, { code: 'dashboard_not_found', status: 404 })
  if (dashboard.permission !== 'edit') throw toolError(`You can view dashboard "${dashboard.name}" but not edit it.`, { code: 'dashboard_forbidden', status: 403 })
  const names = await tileReportNames(ctx, [input.tile])
  const current = readLayout(dashboard.layout)
  const { layout, added } = appendTiles(current, [input.tile], names)
  const parsed = dashboardLayoutSchema.safeParse(layout)
  if (!parsed.success) throw validationError(zodIssues(parsed.error).map((issue) => ({ ...issue, path: `layout.${issue.path}` })))
  return { dashboard, current, layout, tile: added[0] }
}

const addDashboardTileTool: ReportsAiToolDefinition<AddDashboardTileInput> = {
  name: 'reports.add_dashboard_tile',
  displayName: 'Add a dashboard tile',
  description:
    'Adds one tile (a report, a metric of a report measure, or a Markdown text) to a dashboard the caller can edit, at the first free slot of its 12-column grid. Report tiles default to 6 × 4. Requires approval; the confirmed write fails with `optimistic_lock_conflict` if the dashboard changed after it was read.',
  inputSchema: addDashboardTileInput as z.ZodType<AddDashboardTileInput>,
  requiredFeatures: AUTHOR_FEATURES,
  tags: ['write', 'reports'],
  isMutation: true,
  loadBeforeRecord: async (rawInput, ctx): Promise<ReportsToolLoadBeforeSingleRecord> => {
    requireTenant(ctx)
    requireToolFeatures(ctx, AUTHOR_FEATURES)
    const input = addDashboardTileInput.parse(rawInput)
    const { dashboard, current, tile } = await buildTileAppend(ctx, input)
    const translate = await loadTranslator()
    return {
      recordId: dashboard.id,
      entityType: 'reports.dashboard',
      recordVersion: input.updatedAt ?? dashboard.updatedAt ?? null,
      before: { tiles: current.tiles.length, newTile: null },
      after: { tiles: current.tiles.length + 1, newTile: tileSummary(tile) },
      display: { fieldLabels: fieldLabels(translate) },
    }
  },
  handler: async (rawInput, ctx) => {
    requireTenant(ctx)
    requireToolFeatures(ctx, AUTHOR_FEATURES)
    const input = addDashboardTileInput.parse(rawInput)
    const { dashboard, layout, tile } = await buildTileAppend(ctx, input)
    const expectedUpdatedAt = approvedRecordVersion(ctx, dashboard.id) ?? input.updatedAt ?? dashboard.updatedAt ?? null
    const response = await apiRunner(ctx).run<{ ok?: boolean }>({
      method: 'PUT',
      path: '/reports/dashboards',
      body: { id: dashboard.id, layout },
      expectedUpdatedAt,
    })
    if (!response.success) {
      if (response.statusCode === 409) {
        const details = response.details as { currentUpdatedAt?: string } | undefined
        throw conflictError('dashboard', details?.currentUpdatedAt ?? null)
      }
      throw failure(response, `Failed to add the tile to dashboard "${dashboard.id}"`)
    }
    return {
      dashboardId: dashboard.id,
      tile: { id: tile.id, kind: tile.kind, x: tile.x, y: tile.y, w: tile.w, h: tile.h, title: tile.title ?? null },
      href: `/backend/reports/dashboards/${dashboard.id}`,
    }
  },
}

export const reportBuilderAiTools: ReportsAiToolDefinition[] = [
  listDatasetsTool as ReportsAiToolDefinition,
  listReportsTool as ReportsAiToolDefinition,
  previewReportTool as ReportsAiToolDefinition,
  createReportTool as ReportsAiToolDefinition,
  updateReportTool as ReportsAiToolDefinition,
  createDashboardTool as ReportsAiToolDefinition,
  addDashboardTileTool as ReportsAiToolDefinition,
]

export const REPORT_BUILDER_TOOL_NAMES = reportBuilderAiTools.map((tool) => tool.name)
