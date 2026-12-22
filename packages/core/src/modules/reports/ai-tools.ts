/**
 * Module-root AI tool contribution for the reports module (spec 3,
 * `2026-12-02-reports-execution-tiers-and-preview.md` §AI tools).
 *
 * - `reports.run_report` — runs a saved report in the `run` tier; a heavy
 *   report escalates to a background execution and the tool returns its id.
 * - `reports.get_execution` — status (and, once completed, the first result
 *   page) of a background execution.
 * - `reports.export_report` — exports a saved report as a file (CSV / XLSX /
 *   JSON / PDF, spec `2026-12-02-reports-exports-and-pdf.md`) in the background
 *   and returns the execution id; `reports.get_execution` reports its
 *   download URL once the file is ready.
 * - `reports.export_dashboard`: exports a dashboard as a PDF in the background
 *   (as the dashboard identity, with parameters, filter-bar selections and an
 *   optional view-as user) and returns the execution id; poll it with
 *   `reports.get_execution` like a report export.
 * - `reports.cancel_execution` — cancels a pending/running execution (mutation,
 *   gated by the pending-action approval contract).
 * - `reports.list_dashboards` / `reports.run_dashboard_tile` — dashboards v2
 *   (spec `2026-12-02-reports-dashboards-v2.md`): list visible dashboards with
 *   their tiles and filters, and run one tile (as the viewer or the
 *   dashboard's run-as user, with the viewer's field ACL intersected).
 * - `reports.describe_dataset` — a dataset's visible fields, many-to-one joins
 *   (`<joinId>.<field>` columns), one-to-many relations for cross filters and
 *   the formula functions (spec `2026-12-02-reports-authoring-parity.md`), so an
 *   authoring agent can build filter logic, buckets, formulas and cross filters.
 * - `reports.list_record_embeds` / `reports.create_record_embed` — record-page
 *   embeds (spec `2026-12-02-reports-record-page-embeds.md`): declared hosts,
 *   configured embeds, and adding one (mutation, approval required).
 * - `reports.list_snapshots` / `reports.create_alert` — reporting snapshots and
 *   conditional alerts (spec `2026-12-02-reports-snapshots-and-alerts.md`):
 *   list snapshots with their trend dataset ids, and create a schedule that
 *   sends only when a condition on a measure holds (mutation, approval required).
 *
 * - Report builder (spec `2026-12-11-reports-review-feedback-round-2.md` #15,
 *   `lib/ai-builder-tools.ts`): `reports.list_datasets`, `reports.list_reports`,
 *   `reports.preview_report` and the approval-gated `reports.create_report`,
 *   `reports.update_report`, `reports.create_dashboard`,
 *   `reports.add_dashboard_tile`, used by the `reports.report_builder` agent.
 *
 * Every tool calls the module's own HTTP routes in-process through the AI API
 * operation runner, so folder ACL, field ACL, the tier budgets, concurrency
 * limits and the mutation guards apply exactly as they do for the UI.
 */
import { z } from 'zod'
import {
  AI_RESULT_ROW_LIMIT,
  apiRunner,
  capRows,
  failure,
  requireTenant,
  setReportsAiRunnerFactory,
  withToolContext,
  type ReportsAiToolDefinition,
  type ReportsToolContext,
  type ReportsToolLoadBeforeSingleRecord,
} from './lib/ai-tool-runtime'
import { reportBuilderAiTools } from './lib/ai-builder-tools'

export { AI_RESULT_ROW_LIMIT, setReportsAiRunnerFactory }
export type { ReportsAiToolDefinition, ReportsToolContext, ReportsToolLoadBeforeSingleRecord }

const runReportInput = z.object({
  reportId: z.string().uuid().describe('Id of the saved report to run.'),
  params: z.record(z.string(), z.unknown()).optional().describe('Values for the report parameters, keyed by parameter key.'),
  background: z.boolean().optional().describe('Run as a background execution straight away (for reports known to be heavy).'),
})
type RunReportInput = z.infer<typeof runReportInput>

const executionInput = z.object({
  executionId: z.string().uuid().describe('Id of the background execution.'),
})
type ExecutionInput = z.infer<typeof executionInput>

const exportReportInput = z.object({
  reportId: z.string().uuid().describe('Id of the saved report to export.'),
  format: z.enum(['csv', 'xlsx', 'json', 'pdf']).describe('File format.'),
  params: z.record(z.string(), z.unknown()).optional().describe('Values for the report parameters, keyed by parameter key.'),
})
type ExportReportInput = z.infer<typeof exportReportInput>

const exportDashboardInput = z.object({
  dashboardId: z.string().uuid().describe('Id of the dashboard to export (from `reports.list_dashboards`).'),
  params: z.record(z.string(), z.unknown()).optional().describe('Dashboard parameter values, keyed by parameter key.'),
  filters: z.record(z.string(), z.unknown()).optional().describe('Dashboard filter selections, keyed by filter id (single value, list, or a date range token / { from, to }); filters left out use their defaults.'),
  viewAsUserId: z.string().uuid().optional().describe('Run the tiles as this user, on dashboards that allow view-as (caller needs `reports.dashboard.view_as`; self or a user below the caller in the organization tree).'),
  timeZone: z.string().trim().min(1).max(64).optional().describe('IANA time zone for dates and "As of" in the PDF (default UTC).'),
})
type ExportDashboardInput = z.infer<typeof exportDashboardInput>

type RunBody = {
  mode?: string
  status?: string
  executionId?: string
  progressJobId?: string | null
  reason?: string
  rows?: unknown
  total?: number
  meta?: Record<string, unknown>
}

const runReportTool: ReportsAiToolDefinition<RunReportInput> = {
  name: 'reports.run_report',
  displayName: 'Run report',
  description:
    'Runs a saved report and returns its rows (at most 50 for the conversation). Heavy reports run in the background: the result is `{ status: "running", executionId }` — poll it with `reports.get_execution`. Respects the caller report access and field permissions.',
  inputSchema: runReportInput as z.ZodType<RunReportInput>,
  requiredFeatures: ['reports.view'],
  tags: ['read', 'reports'],
  isMutation: false,
  handler: async (rawInput, ctx) => {
    requireTenant(ctx)
    const input = runReportInput.parse(rawInput)
    const response = await apiRunner(ctx).run<RunBody>({
      method: 'POST',
      path: `/reports/reports/${encodeURIComponent(input.reportId)}/run`,
      body: { mode: input.background ? 'async' : 'sync', tier: 'run', params: input.params ?? {} },
    })
    if (!response.success) throw failure(response, `Failed to run report "${input.reportId}"`)
    const body = response.data ?? {}
    if (body.mode === 'async' && typeof body.executionId === 'string') {
      return {
        status: 'running',
        executionId: body.executionId,
        progressJobId: body.progressJobId ?? null,
        reason: body.reason ?? null,
      }
    }
    const { rows, truncatedForModel } = capRows(body.rows)
    return {
      status: 'completed',
      rows,
      total: typeof body.total === 'number' ? body.total : rows.length,
      truncatedForModel,
      asOf: typeof body.meta?.asOf === 'string' ? body.meta.asOf : null,
      totalIsFloor: body.meta?.totalIsFloor === true,
    }
  },
}

const exportReportTool: ReportsAiToolDefinition<ExportReportInput> = {
  name: 'reports.export_report',
  displayName: 'Export report',
  description:
    'Exports a saved report as a CSV, XLSX, JSON or PDF file in the background and returns `{ status: "running", executionId }`. Poll `reports.get_execution` until it is completed, then share its `downloadUrl` (only the requester can download). The requester is also notified when the file is ready.',
  inputSchema: exportReportInput as z.ZodType<ExportReportInput>,
  requiredFeatures: ['reports.view', 'reports.export'],
  tags: ['read', 'reports'],
  isMutation: false,
  handler: async (rawInput, ctx) => {
    requireTenant(ctx)
    const input = exportReportInput.parse(rawInput)
    const response = await apiRunner(ctx).run<{ executionId?: string; progressJobId?: string | null; format?: string }>({
      method: 'POST',
      path: `/reports/reports/${encodeURIComponent(input.reportId)}/export`,
      body: { format: input.format, mode: 'async', params: input.params ?? {} },
    })
    if (!response.success) throw failure(response, `Failed to export report "${input.reportId}"`)
    const body = response.data ?? {}
    if (typeof body.executionId !== 'string') throw new Error('Export did not return an execution id')
    return { status: 'running', executionId: body.executionId, progressJobId: body.progressJobId ?? null, format: input.format }
  },
}

const exportDashboardTool: ReportsAiToolDefinition<ExportDashboardInput> = {
  name: 'reports.export_dashboard',
  displayName: 'Export dashboard',
  description:
    'Exports a dashboard as a PDF in the background and returns `{ status: "running", executionId }`. Tiles run as the dashboard identity, as on screen (the caller, the dashboard run-as user, or `viewAsUserId` when the dashboard allows view-as), with the caller field permissions applied. Poll `reports.get_execution` with the execution id until it is completed, then share its `downloadUrl` (only the requester can download). The requester is also notified when the file is ready.',
  inputSchema: exportDashboardInput as z.ZodType<ExportDashboardInput>,
  requiredFeatures: ['reports.view', 'reports.export'],
  tags: ['read', 'reports'],
  isMutation: false,
  handler: async (rawInput, ctx) => {
    requireTenant(ctx)
    const input = exportDashboardInput.parse(rawInput)
    const body: Record<string, unknown> = { format: 'pdf', params: input.params ?? {}, filters: input.filters ?? {} }
    if (input.viewAsUserId) body.viewAsUserId = input.viewAsUserId
    if (input.timeZone) body.timeZone = input.timeZone
    const response = await apiRunner(ctx).run<{ executionId?: string; progressJobId?: string | null; format?: string }>({
      method: 'POST',
      path: `/reports/dashboards/${encodeURIComponent(input.dashboardId)}/export`,
      body,
    })
    if (!response.success) throw failure(response, `Failed to export dashboard "${input.dashboardId}"`)
    const data = response.data ?? {}
    if (typeof data.executionId !== 'string') throw new Error('Export did not return an execution id')
    return {
      status: 'running',
      executionId: data.executionId,
      progressJobId: data.progressJobId ?? null,
      format: 'pdf',
      poll: { tool: 'reports.get_execution', input: { executionId: data.executionId } },
    }
  },
}

type ExecutionStatus = {
  id?: string
  reportId?: string | null
  dashboardId?: string | null
  format?: string | null
  downloadUrl?: string | null
  status?: string
  rowCount?: number | null
  error?: string | null
  asOf?: string | null
  cancelRequested?: boolean
}

const getExecutionTool: ReportsAiToolDefinition<ExecutionInput> = {
  name: 'reports.get_execution',
  displayName: 'Get report execution',
  description:
    'Returns the status of a background report execution or export (pending, running, completed, failed, cancelled). Once completed, an export returns its `downloadUrl`; a background run returns the first result rows (at most 50).',
  inputSchema: executionInput as z.ZodType<ExecutionInput>,
  requiredFeatures: ['reports.view'],
  tags: ['read', 'reports'],
  isMutation: false,
  handler: async (rawInput, ctx) => {
    requireTenant(ctx)
    const input = executionInput.parse(rawInput)
    const runner = apiRunner(ctx)
    const statusResponse = await runner.run<ExecutionStatus>({
      method: 'GET',
      path: `/reports/executions/${encodeURIComponent(input.executionId)}`,
    })
    if (!statusResponse.success) throw failure(statusResponse, `Execution "${input.executionId}" is not accessible`)
    const status = statusResponse.data ?? {}
    const summary = {
      executionId: input.executionId,
      reportId: status.reportId ?? null,
      dashboardId: status.dashboardId ?? null,
      format: status.format ?? null,
      downloadUrl: status.downloadUrl ?? null,
      status: status.status ?? 'unknown',
      rowCount: status.rowCount ?? null,
      error: status.error ?? null,
      asOf: status.asOf ?? null,
      cancelRequested: status.cancelRequested === true,
    }
    if (status.status !== 'completed' || status.downloadUrl) return summary
    const page = await runner.run<{ rows?: unknown; total?: number }>({
      method: 'GET',
      path: `/reports/executions/${encodeURIComponent(input.executionId)}/result`,
      query: { pageSize: AI_RESULT_ROW_LIMIT },
    })
    if (!page.success) return summary
    const { rows } = capRows(page.data?.rows)
    const total = typeof page.data?.total === 'number' ? page.data.total : rows.length
    return { ...summary, rows, total, truncatedForModel: total > rows.length }
  },
}

const cancelExecutionTool: ReportsAiToolDefinition<ExecutionInput> = {
  name: 'reports.cancel_execution',
  displayName: 'Cancel report execution',
  description:
    'Cancels a pending or running background report execution started by the caller (reports admins may cancel any). Cancelling a finished execution is a no-op.',
  inputSchema: executionInput as z.ZodType<ExecutionInput>,
  requiredFeatures: ['reports.view'],
  tags: ['write', 'reports'],
  isMutation: true,
  loadBeforeRecord: async (rawInput, ctx) => {
    requireTenant(ctx)
    const input = executionInput.parse(rawInput)
    const response = await apiRunner(ctx).run<ExecutionStatus>({
      method: 'GET',
      path: `/reports/executions/${encodeURIComponent(input.executionId)}`,
    })
    if (!response.success) return null
    return {
      recordId: input.executionId,
      entityType: 'reports.execution',
      recordVersion: null,
      before: { status: response.data?.status ?? null, reportId: response.data?.reportId ?? null },
    }
  },
  handler: async (rawInput, ctx) => {
    requireTenant(ctx)
    const input = executionInput.parse(rawInput)
    const response = await apiRunner(ctx).run<{ status?: string }>({
      method: 'POST',
      path: `/reports/executions/${encodeURIComponent(input.executionId)}/cancel`,
    })
    if (!response.success) throw failure(response, `Failed to cancel execution "${input.executionId}"`)
    return { executionId: input.executionId, status: response.data?.status ?? 'cancelled' }
  },
}

const listDashboardsInput = z.object({
  q: z.string().trim().max(200).optional().describe('Filter dashboards by name.'),
  folderId: z.string().uuid().optional().describe('Only dashboards in this folder.'),
})
type ListDashboardsInput = z.infer<typeof listDashboardsInput>

type DashboardListBody = {
  items?: Array<{
    id: string
    name: string
    description?: string | null
    folderId?: string
    permission?: string
    layout?: { tiles?: Array<{ id: string; kind?: string; title?: string; reportId?: string }> } | null
    filters?: { filters?: Array<{ id: string; label: string; mode: string }> }
    runAsMode?: string
    refreshIntervalMinutes?: number | null
    updatedAt?: string | null
  }>
  total?: number
}

const listDashboardsTool: ReportsAiToolDefinition<ListDashboardsInput> = {
  name: 'reports.list_dashboards',
  displayName: 'List dashboards',
  description:
    'Lists dashboards the caller can open (folder access applied), each with its tiles (id, kind, title, report id), its filters (id, label, mode), whether it runs as the viewer or as a specified user, its permission (`view` / `edit`) and `updatedAt` (the version `reports.add_dashboard_tile` checks). Use the tile ids with `reports.run_dashboard_tile`.',
  inputSchema: listDashboardsInput as z.ZodType<ListDashboardsInput>,
  requiredFeatures: ['reports.view'],
  tags: ['read', 'reports'],
  isMutation: false,
  handler: async (rawInput, ctx) => {
    requireTenant(ctx)
    const input = listDashboardsInput.parse(rawInput)
    const query: Record<string, string> = { pageSize: '50' }
    if (input.q) query.q = input.q
    if (input.folderId) query.folderId = input.folderId
    const response = await apiRunner(ctx).run<DashboardListBody>({ method: 'GET', path: '/reports/dashboards', query })
    if (!response.success) throw failure(response, 'Failed to list dashboards')
    const items = response.data?.items ?? []
    return {
      total: response.data?.total ?? items.length,
      dashboards: items.map((item) => ({
        id: item.id,
        name: item.name,
        description: item.description ?? null,
        permission: item.permission ?? null,
        runAsMode: item.runAsMode ?? 'viewer',
        refreshIntervalMinutes: item.refreshIntervalMinutes ?? null,
        updatedAt: item.updatedAt ?? null,
        tiles: (item.layout?.tiles ?? []).map((tile) => ({ id: tile.id, kind: tile.kind ?? 'report', title: tile.title ?? null, reportId: tile.reportId ?? null })),
        filters: (item.filters?.filters ?? []).map((filter) => ({ id: filter.id, label: filter.label, mode: filter.mode })),
      })),
    }
  },
}

const runDashboardTileInput = z.object({
  dashboardId: z.string().uuid().describe('Id of the dashboard.'),
  tileId: z.string().min(1).max(80).describe('Tile id from `reports.list_dashboards`.'),
  params: z.record(z.string(), z.unknown()).optional().describe('Dashboard parameter values, keyed by parameter key.'),
  filters: z.record(z.string(), z.unknown()).optional().describe('Dashboard filter selections, keyed by filter id (single value, list, or a date range token / { from, to }).'),
})
type RunDashboardTileInput = z.infer<typeof runDashboardTileInput>

type TileBody = {
  status?: string
  kind?: string
  rows?: unknown
  total?: number
  asOf?: string | null
  materialized?: boolean
  metric?: unknown
  gauge?: unknown
  recordList?: unknown
  filters?: unknown
  error?: { code?: string; message?: string }
  runAs?: unknown
}

const runDashboardTileTool: ReportsAiToolDefinition<RunDashboardTileInput> = {
  name: 'reports.run_dashboard_tile',
  displayName: 'Run dashboard tile',
  description:
    'Runs one dashboard tile and returns its result: rows (at most 50) for report and record-list tiles, `metric` (value, target, tone, comparison with the previous period) or `gauge`. `status` is `ok`, `too_heavy` (run the report in the background with `reports.run_report`), `forbidden` or `error`. Text tiles return no data.',
  inputSchema: runDashboardTileInput as z.ZodType<RunDashboardTileInput>,
  requiredFeatures: ['reports.view'],
  tags: ['read', 'reports'],
  isMutation: false,
  handler: async (rawInput, ctx) => {
    requireTenant(ctx)
    const input = runDashboardTileInput.parse(rawInput)
    const response = await apiRunner(ctx).run<TileBody>({
      method: 'POST',
      path: `/reports/dashboards/${encodeURIComponent(input.dashboardId)}/tiles/${encodeURIComponent(input.tileId)}/run`,
      body: { tier: 'run', params: input.params ?? {}, filters: input.filters ?? {} },
    })
    if (!response.success) throw failure(response, `Failed to run tile "${input.tileId}"`)
    const body = response.data ?? {}
    const { rows, truncatedForModel } = capRows(body.rows)
    return {
      status: body.status ?? 'ok',
      kind: body.kind ?? null,
      asOf: body.asOf ?? null,
      materialized: body.materialized === true,
      rows,
      total: typeof body.total === 'number' ? body.total : rows.length,
      truncatedForModel,
      metric: body.metric ?? null,
      gauge: body.gauge ?? null,
      recordList: body.recordList ?? null,
      filters: body.filters ?? null,
      runAs: body.runAs ?? null,
      error: body.error ?? null,
    }
  },
}

const listRecordEmbedsInput = z.object({
  spot: z.string().min(1).max(200).optional().describe('Host spot id (e.g. `detail:customers.company:after-header`). Omit to list every embed.'),
})
type ListRecordEmbedsInput = z.infer<typeof listRecordEmbedsInput>

type EmbedListBody = {
  items?: Array<{
    id: string
    hostSpotId: string
    hostEntityId: string
    artifactType: string
    artifactId: string
    paramBindings?: unknown
    displayTitle?: string | null
    placement?: string
    size?: string
    collapsed?: boolean
    enabled?: boolean
    visibility?: unknown
  }>
  total?: number
}

type EmbedHostsBody = { items?: Array<{ spotId: string; hostEntityId: string; label: string; placements: Record<string, string>; fields: Array<{ path: string; label: string; kind: string }>; allowsCustomFields: boolean }> }

const listRecordEmbedsTool: ReportsAiToolDefinition<ListRecordEmbedsInput> = {
  name: 'reports.list_record_embeds',
  displayName: 'List record-page embeds',
  description:
    'Lists the record pages that can host report / dashboard embeds (spot id, entity, placements, bindable record fields) and the embeds configured on them (artifact, parameter bindings, placement, size, visibility). Embeds of reports / dashboards the caller cannot open are omitted. Use the host spot ids and field paths with `reports.create_record_embed`.',
  inputSchema: listRecordEmbedsInput as z.ZodType<ListRecordEmbedsInput>,
  requiredFeatures: ['reports.view'],
  tags: ['read', 'reports'],
  isMutation: false,
  handler: async (rawInput, ctx) => {
    requireTenant(ctx)
    const input = listRecordEmbedsInput.parse(rawInput)
    const runner = apiRunner(ctx)
    const query: Record<string, string> = { pageSize: '100' }
    if (input.spot) query.spot = input.spot
    const [hostsResponse, embedsResponse] = await Promise.all([
      runner.run<EmbedHostsBody>({ method: 'GET', path: '/reports/embeds/hosts' }),
      runner.run<EmbedListBody>({ method: 'GET', path: '/reports/embeds', query }),
    ])
    if (!embedsResponse.success) throw failure(embedsResponse, 'Failed to list embeds')
    const hosts = hostsResponse.success ? hostsResponse.data?.items ?? [] : []
    const items = embedsResponse.data?.items ?? []
    return {
      hosts: hosts.map((host) => ({
        spotId: host.spotId,
        hostEntityId: host.hostEntityId,
        label: host.label,
        placements: Object.keys(host.placements ?? {}),
        fields: (host.fields ?? []).map((field) => ({ path: field.path, label: field.label, kind: field.kind })),
        allowsCustomFields: host.allowsCustomFields === true,
      })),
      total: embedsResponse.data?.total ?? items.length,
      embeds: items.map((item) => ({
        id: item.id,
        hostSpotId: item.hostSpotId,
        hostEntityId: item.hostEntityId,
        artifactType: item.artifactType,
        artifactId: item.artifactId,
        title: item.displayTitle ?? null,
        paramBindings: item.paramBindings ?? {},
        placement: item.placement ?? 'bottom',
        size: item.size ?? 'normal',
        collapsed: item.collapsed === true,
        enabled: item.enabled !== false,
        visibility: item.visibility ?? null,
      })),
    }
  },
}

const embedBindingInput = z.union([
  z.object({ source: z.literal('record-field'), recordField: z.string().min(1).max(120).describe('Bindable field path of the host record, e.g. `company.id`.') }),
  z.object({ source: z.literal('literal'), value: z.unknown().describe('Fixed parameter value.') }),
])

const createRecordEmbedInput = z.object({
  hostSpotId: z.string().min(1).max(200).describe('Host spot id from `reports.list_record_embeds`.'),
  artifactType: z.enum(['report', 'dashboard']),
  artifactId: z.string().uuid().describe('Id of the report or dashboard to embed.'),
  paramBindings: z.record(z.string(), embedBindingInput).optional().describe('Parameter key → binding to a record field or a fixed value.'),
  title: z.string().trim().max(200).optional(),
  placement: z.enum(['bottom']).optional(),
  size: z.enum(['compact', 'normal', 'tall']).optional(),
  collapsed: z.boolean().optional().describe('Omit to let the index guard decide (collapsed for unindexed filters on large datasets).'),
  requiredFeatures: z.array(z.string().min(1).max(200)).max(20).optional().describe('Only users holding every listed feature see the embed.'),
})
type CreateRecordEmbedInput = z.infer<typeof createRecordEmbedInput>

const createRecordEmbedTool: ReportsAiToolDefinition<CreateRecordEmbedInput> = {
  name: 'reports.create_record_embed',
  displayName: 'Add a report to a record page',
  description:
    'Adds a report or dashboard to a record page (e.g. every company page), with its parameters bound to fields of the record so it shows data for the record being viewed. Validated against the declared host fields and the artifact parameters. Requires approval (write).',
  inputSchema: createRecordEmbedInput as z.ZodType<CreateRecordEmbedInput>,
  requiredFeatures: ['reports.view', 'reports.embed.manage'],
  tags: ['write', 'reports'],
  isMutation: true,
  handler: async (rawInput, ctx) => {
    requireTenant(ctx)
    const input = createRecordEmbedInput.parse(rawInput)
    const body: Record<string, unknown> = {
      hostSpotId: input.hostSpotId,
      artifactType: input.artifactType,
      artifactId: input.artifactId,
      paramBindings: input.paramBindings ?? {},
      displayTitle: input.title ?? null,
      placement: input.placement ?? 'bottom',
      size: input.size ?? 'normal',
      ...(input.collapsed !== undefined ? { collapsed: input.collapsed } : {}),
      ...(input.requiredFeatures?.length ? { visibility: { requiredFeatures: input.requiredFeatures } } : {}),
    }
    const response = await apiRunner(ctx).run<{ id?: string; collapsed?: boolean; unindexedFields?: string[] }>({
      method: 'POST',
      path: '/reports/embeds',
      body,
    })
    if (!response.success) throw failure(response, 'Failed to create the embed')
    return {
      embedId: response.data?.id ?? null,
      collapsed: response.data?.collapsed === true,
      unindexedFields: response.data?.unindexedFields ?? [],
    }
  },
}

const listSnapshotsInput = z.object({
  reportId: z.string().uuid().optional().describe('Only snapshots of this report.'),
})
type ListSnapshotsInput = z.infer<typeof listSnapshotsInput>

type SnapshotListBody = {
  items?: Array<{
    id: string
    datasetId: string
    reportId: string
    reportName?: string | null
    name: string
    cadence: string
    timezone: string
    retentionDays: number
    enabled: boolean
    lastRunAt?: string | null
    lastRowCount?: number | null
    lastError?: string | null
    nextRunAt?: string | null
  }>
  total?: number
}

const listSnapshotsTool: ReportsAiToolDefinition<ListSnapshotsInput> = {
  name: 'reports.list_snapshots',
  displayName: 'List reporting snapshots',
  description:
    'Lists reporting snapshots: aggregated reports whose result is stored on a cadence to chart history. Each item carries `datasetId` (`reports.snapshot_<id>`), a dataset with `snapshot_at` plus the stored dimensions and measures — build trend reports on it (group by `snapshot_at` with a date granularity) and inspect it with `reports.describe_dataset`.',
  inputSchema: listSnapshotsInput as z.ZodType<ListSnapshotsInput>,
  requiredFeatures: ['reports.view', 'reports.schedule'],
  tags: ['read', 'reports'],
  isMutation: false,
  handler: async (rawInput, ctx) => {
    requireTenant(ctx)
    const input = listSnapshotsInput.parse(rawInput)
    const query: Record<string, string> = { pageSize: '100' }
    if (input.reportId) query.reportId = input.reportId
    const response = await apiRunner(ctx).run<SnapshotListBody>({ method: 'GET', path: '/reports/snapshots', query })
    if (!response.success) throw failure(response, 'Failed to list snapshots')
    const items = response.data?.items ?? []
    return {
      total: response.data?.total ?? items.length,
      snapshots: items.map((item) => ({
        id: item.id,
        datasetId: item.datasetId,
        name: item.name,
        reportId: item.reportId,
        reportName: item.reportName ?? null,
        cadence: item.cadence,
        timezone: item.timezone,
        retentionDays: item.retentionDays,
        enabled: item.enabled,
        lastCaptureAt: item.lastRunAt ?? null,
        lastRowCount: item.lastRowCount ?? null,
        lastError: item.lastError ?? null,
        nextCaptureAt: item.nextRunAt ?? null,
      })),
    }
  },
}

const createAlertInput = z.object({
  reportId: z.string().uuid().describe('Grouped, chart or summary report to watch.'),
  name: z.string().trim().min(1).max(200),
  cadence: z.string().min(1).max(200).describe('`daily@HH:MM`, `weekly:mon[,wed]@HH:MM`, `monthly:<1..28|last>@HH:MM` or `cron:<5 fields>`.'),
  timezone: z.string().min(1).max(80).describe('IANA timezone, e.g. `Europe/Warsaw`.'),
  condition: z.object({
    measure: z.string().min(1).max(200).describe('Measure alias of the report (e.g. `sum_total`), or a summary formula alias.'),
    op: z.enum(['>', '>=', '<', '<=', '=', 'changed_by_pct']),
    value: z.number().describe('Threshold, or the minimum % change for `changed_by_pct`.'),
    compareTo: z.literal('previous_run').optional().describe('Compare with the previous run instead of `value`.'),
    scope: z.enum(['total', 'any_group', 'all_groups']).optional().describe('Evaluate on the report total (default), or on its groups.'),
    notifyOnce: z.boolean().optional().describe('Notify once until the condition clears.'),
    channels: z.array(z.enum(['email', 'in_app'])).min(1).optional().describe('Default: both.'),
  }),
  userIds: z.array(z.string().uuid()).max(50).optional().describe('Recipient users (each evaluated with their own access).'),
  roleIds: z.array(z.string().uuid()).max(50).optional().describe('Recipient roles.'),
  formats: z.array(z.enum(['csv', 'xlsx', 'json', 'pdf'])).min(1).optional().describe('Email attachment formats (default CSV).'),
})
type CreateAlertInput = z.infer<typeof createAlertInput>

const createAlertTool: ReportsAiToolDefinition<CreateAlertInput> = {
  name: 'reports.create_alert',
  displayName: 'Create a report alert',
  description:
    'Creates a conditional schedule: on each cadence the report runs per recipient (their own access) and is sent by email and / or in-app notification only when the condition on the measure holds (e.g. `sum_total < 10000`, or a 20% change since the previous run); otherwise the run is skipped. Requires approval (write).',
  inputSchema: createAlertInput as z.ZodType<CreateAlertInput>,
  requiredFeatures: ['reports.view', 'reports.schedule', 'reports.export'],
  tags: ['write', 'reports'],
  isMutation: true,
  handler: async (rawInput, ctx) => {
    requireTenant(ctx)
    const input = createAlertInput.parse(rawInput)
    const recipients = [
      ...(input.userIds ?? []).map((userId) => ({ type: 'user' as const, userId })),
      ...(input.roleIds ?? []).map((roleId) => ({ type: 'role' as const, roleId })),
    ]
    if (!recipients.length && ctx.userId) recipients.push({ type: 'user', userId: ctx.userId })
    const response = await apiRunner(ctx).run<{ id?: string }>({
      method: 'POST',
      path: '/reports/schedules',
      body: {
        reportId: input.reportId,
        name: input.name,
        cadence: input.cadence,
        timezone: input.timezone,
        recipients,
        formats: input.formats ?? ['csv'],
        condition: input.condition,
      },
    })
    if (!response.success) throw failure(response, 'Failed to create the alert')
    return { scheduleId: response.data?.id ?? null, recipients: recipients.length }
  },
}

const describeDatasetInput = z.object({
  datasetId: z
    .string()
    .regex(/^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/)
    .describe('Dataset id (`<module>.<entity>`), e.g. `sales.orders`.'),
})
type DescribeDatasetInput = z.infer<typeof describeDatasetInput>

type DatasetFieldBody = {
  key: string
  labelKey?: string
  kind: string
  groupable?: boolean
  aggregatable?: boolean
  aggregations?: string[]
  encrypted?: boolean
  orderSource?: unknown
  options?: unknown[]
}
type DatasetDetailBody = {
  id: string
  labelKey?: string
  aggregatable?: boolean
  fields?: DatasetFieldBody[]
  joins?: Array<{ id: string; dataset: string; cardinality: string; available?: boolean; fields?: DatasetFieldBody[] }>
  relations?: Array<{ id: string; dataset: string; labelKey?: string; fields?: DatasetFieldBody[] }>
  formulaFunctions?: string[]
}

const slimField = (field: DatasetFieldBody) => ({
  key: field.key,
  kind: field.kind,
  ...(field.groupable === false ? { groupable: false } : {}),
  ...(field.aggregatable === false ? { aggregatable: false } : {}),
  ...(field.encrypted ? { encrypted: true } : {}),
  ...(field.kind === 'enum' && (field.orderSource || (Array.isArray(field.options) && field.options.length)) ? { definedOrder: true } : {}),
})

const describeDatasetTool: ReportsAiToolDefinition<DescribeDatasetInput> = {
  name: 'reports.describe_dataset',
  displayName: 'Describe a report dataset',
  description:
    'Describes a reports dataset for authoring: its fields (only those the caller may see), its many-to-one joins (use `<joinId>.<field>` as a column, group key or filter field), its one-to-many relations (use as `crossFilters: [{ relation, with, filters }]` — "with / without related records"), and the functions formulas may call. Enum fields with `definedOrder: true` sort in their business order with `sort: [{ field, dir: "defined" }]`. Report definitions also accept `filterLogic` (e.g. `1 AND (2 OR 3)` over the 1-based filter positions), `relative_date` filters, `buckets`, row `formulas` (fields only) and `summaryFormulas` (measure aliases only), `showSubtotals` / `showGrandTotal` / `subtotalsOnly`, grouped `fields` (Details: the records listed under each group with `details: true` on run / preview / export) and `conditionalFormats`.',
  inputSchema: describeDatasetInput as z.ZodType<DescribeDatasetInput>,
  requiredFeatures: ['reports.view', 'reports.author'],
  tags: ['read', 'reports'],
  isMutation: false,
  handler: async (rawInput, ctx) => {
    requireTenant(ctx)
    const input = describeDatasetInput.parse(rawInput)
    const response = await apiRunner(ctx).run<DatasetDetailBody>({ method: 'GET', path: `/reports/datasets/${encodeURIComponent(input.datasetId)}` })
    if (!response.success) throw failure(response, 'Failed to describe dataset')
    const body = response.data
    return {
      id: body?.id ?? input.datasetId,
      aggregatable: body?.aggregatable !== false,
      fields: (body?.fields ?? []).map(slimField),
      joins: (body?.joins ?? [])
        .filter((join) => join.cardinality === 'many-to-one' && join.available !== false)
        .map((join) => ({ id: join.id, dataset: join.dataset, fields: (join.fields ?? []).map(slimField) })),
      relations: (body?.relations ?? []).map((relation) => ({ id: relation.id, dataset: relation.dataset, fields: (relation.fields ?? []).map(slimField) })),
      formulaFunctions: body?.formulaFunctions ?? [],
    }
  },
}

export const aiTools: ReportsAiToolDefinition[] = [
  runReportTool as ReportsAiToolDefinition,
  getExecutionTool as ReportsAiToolDefinition,
  exportReportTool as ReportsAiToolDefinition,
  exportDashboardTool as ReportsAiToolDefinition,
  cancelExecutionTool as ReportsAiToolDefinition,
  listDashboardsTool as ReportsAiToolDefinition,
  runDashboardTileTool as ReportsAiToolDefinition,
  listRecordEmbedsTool as ReportsAiToolDefinition,
  createRecordEmbedTool as ReportsAiToolDefinition,
  describeDatasetTool as ReportsAiToolDefinition,
  listSnapshotsTool as ReportsAiToolDefinition,
  createAlertTool as ReportsAiToolDefinition,
  ...reportBuilderAiTools,
].map((definition) => withToolContext(definition))

export default aiTools
