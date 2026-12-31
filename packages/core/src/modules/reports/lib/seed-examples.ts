import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import type { CommandBus, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import type { QueryEngine } from '@open-mercato/shared/lib/query/types'
import { SortDir } from '@open-mercato/shared/lib/query/types'
import type { Dataset, ReportDefinition } from '@open-mercato/shared/modules/reports/dsl'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { E } from '#generated/entities.ids.generated'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { Report, ReportDashboard, ReportFolder } from '../data/entities'
import type { DashboardLayoutInput } from '../data/validators'
import { listAllDatasets, isDatasetVisible } from './datasets-registry'
import { resolveAccessForUser } from './access'
import { executeReport } from './execute'
import { readMeasureValue } from './dashboard-tiles'

const logger = createLogger('reports').child({ component: 'seed-examples' })

export type SeedTranslate = (key: string, fallback: string) => string

export type SeedScope = { tenantId: string; organizationId: string }

export type ExampleReportKey =
  | 'openPipeline'
  | 'pipelineFunnel'
  | 'weeklyOrders'
  | 'topCustomers'
  | 'ordersBooked'
  | 'salesQualifiedLeads'

export type ExampleTileKind = 'report' | 'metric' | 'gauge'

export type ExampleReport = {
  key: ExampleReportKey
  datasetId: string
  name: string
  description: string
  definition: ReportDefinition
  /** Dashboard tile kind: a `report` tile, or a `metric` / `gauge` tile on the report's only measure. */
  tileKind: ExampleTileKind
  /** Dashboard tile mode: `inline` renders the table, or the chart of a chart report. */
  tileMode: 'inline'
}

/** Deal statuses of the default `deal_status` dictionary that mean "still in the pipeline". */
export const OPEN_DEAL_STATUSES = ['open', 'in_progress'] as const

/** Report tiles of the seeded dashboard: 6 × 4 cells, two per row of the 12-column grid. */
export const EXAMPLE_TILE_SIZE = { w: 6, h: 4 } as const

/** Metric and gauge tiles of the seeded dashboard: one 6 × 3 row above the report tiles. */
export const EXAMPLE_SMALL_TILE_SIZE = { w: 6, h: 3 } as const

/** The seeded gauge starts with its needle near this share of the target (spec round 3, D-4). */
export const EXAMPLE_GAUGE_SHARE = 0.45

/** Gauge target when the seed-time run fails or finds nothing to book. */
export const EXAMPLE_GAUGE_FALLBACK_TARGET = 10_000

const OWNER_FEATURES = ['reports.admin']
const OWNER_CANDIDATES_PAGE_SIZE = 50

/**
 * The starter reports (spec `2026-12-11-reports-review-feedback-round-2.md`, #16, and
 * the summary reports behind the metric and gauge tiles, spec
 * `2026-12-12-reports-review-feedback-round-3.md`, #5).
 * Names, descriptions and measure aliases (the column headers) are written in
 * the tenant locale, like other seeded demo content.
 */
export function buildExampleReports(translate: SeedTranslate): ExampleReport[] {
  const tr = (key: string, fallback: string) => translate(`reports.examples.${key}`, fallback)
  const deals = tr('measures.deals', 'Deals')
  const totalValue = tr('measures.totalValue', 'Total value')
  const weightedValue = tr('measures.weightedValue', 'Weighted value')
  const orders = tr('measures.orders', 'Orders')
  const netRevenue = tr('measures.netRevenue', 'Net revenue')
  const bookedNet = tr('measures.bookedNet', 'Booked (net)')
  const salesQualifiedLeads = tr('measures.salesQualifiedLeads', 'Sales qualified leads')
  const openDeals = { kind: 'literal' as const, field: 'status', op: 'in' as const, value: [...OPEN_DEAL_STATUSES] }

  return [
    {
      key: 'openPipeline',
      datasetId: 'customers.deals',
      name: tr('openPipeline.name', 'Open sales pipeline'),
      description: tr('openPipeline.description', 'Open deals by pipeline stage: deal count, total value and value weighted by probability.'),
      tileKind: 'report',
      tileMode: 'inline',
      definition: {
        type: 'grouped',
        fields: [],
        groupBy: ['pipeline_stage'],
        formulas: [{ alias: 'weighted_value', label: weightedValue, kind: 'money', expr: 'value_amount * probability / 100' }],
        measures: [
          { field: 'id', aggregation: 'count', alias: deals },
          { field: 'value_amount', aggregation: 'sum', alias: totalValue },
          { field: 'weighted_value', aggregation: 'sum', alias: weightedValue },
        ],
        filters: [openDeals],
        sort: [],
      },
    },
    {
      key: 'pipelineFunnel',
      datasetId: 'customers.deals',
      name: tr('pipelineFunnel.name', 'Sales pipeline funnel'),
      description: tr('pipelineFunnel.description', 'Value of open deals at each pipeline stage, in pipeline order.'),
      tileKind: 'report',
      tileMode: 'inline',
      definition: {
        type: 'chart',
        groupBy: ['pipeline_stage'],
        measures: [{ field: 'value_amount', aggregation: 'sum', alias: totalValue }],
        filters: [openDeals],
        chart: { type: 'funnel', xField: 'pipeline_stage', yFields: [totalValue] },
      },
    },
    {
      key: 'weeklyOrders',
      datasetId: 'sales.orders',
      name: tr('weeklyOrders.name', 'Weekly orders by status'),
      description: tr('weeklyOrders.description', 'Orders placed in the last 12 weeks, per week, stacked by status.'),
      tileKind: 'report',
      tileMode: 'inline',
      definition: {
        type: 'chart',
        groupBy: ['placed_at', 'status'],
        granularity: { placed_at: 'week' },
        measures: [{ field: 'id', aggregation: 'count', alias: orders }],
        filters: [{ kind: 'relative_date', field: 'placed_at', op: 'within', anchor: 'start_of_week', offset: -11, unit: 'week' }],
        chart: { type: 'bar', xField: 'placed_at', yFields: [orders], seriesField: 'status', stacked: true },
      },
    },
    {
      key: 'topCustomers',
      datasetId: 'sales.orders',
      name: tr('topCustomers.name', 'Top customers'),
      description: tr('topCustomers.description', 'The ten customers with the highest net order total.'),
      tileKind: 'report',
      tileMode: 'inline',
      definition: {
        type: 'grouped',
        fields: [],
        groupBy: ['customer_entity_id'],
        measures: [{ field: 'grand_total_net_amount', aggregation: 'sum', alias: netRevenue }],
        filters: [{ kind: 'literal', field: 'customer_entity_id', op: 'is_not_null', value: null }],
        sort: [{ field: netRevenue, dir: 'desc' }],
        limit: 10,
      },
    },
    {
      key: 'ordersBooked',
      datasetId: 'sales.orders',
      name: tr('ordersBooked.name', 'Orders booked, last 30 days'),
      description: tr('ordersBooked.description', 'Net value of the orders placed in the last 30 days.'),
      tileKind: 'gauge',
      tileMode: 'inline',
      definition: {
        type: 'summary',
        measures: [{ field: 'grand_total_net_amount', aggregation: 'sum', alias: bookedNet }],
        filters: [{ kind: 'relative_date', field: 'placed_at', op: 'within', anchor: 'today', offset: -30, unit: 'day' }],
      },
    },
    {
      key: 'salesQualifiedLeads',
      datasetId: 'customers.deals',
      name: tr('salesQualifiedLeads.name', 'Sales qualified leads'),
      description: tr('salesQualifiedLeads.description', 'Number of deals at the sales qualified lead stage.'),
      tileKind: 'metric',
      tileMode: 'inline',
      definition: {
        type: 'summary',
        measures: [{ field: 'id', aggregation: 'count', alias: salesQualifiedLeads }],
        filters: [{ kind: 'literal', field: 'pipeline_stage', op: 'eq', value: 'sales_qualified_lead' }],
      },
    },
  ]
}

/** Round a positive number up to two significant digits (41 631 → 42 000). */
export function roundUpToTwoSignificantDigits(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return value
  const step = 10 ** (Math.floor(Math.log10(value)) - 1)
  return Number((Math.ceil(Number((value / step).toPrecision(12))) * step).toPrecision(2))
}

/**
 * Gauge target from the booked value: the value is about 45% of it, rounded
 * up to two significant digits. A missing, zero or negative value falls back
 * to {@link EXAMPLE_GAUGE_FALLBACK_TARGET}.
 */
export function computeExampleGaugeTarget(value: number | null): number {
  if (value === null || !Number.isFinite(value) || value <= 0) return EXAMPLE_GAUGE_FALLBACK_TARGET
  return roundUpToTwoSignificantDigits(value / EXAMPLE_GAUGE_SHARE)
}

function roundBand(value: number): number {
  return Math.round(value * 100) / 100
}

export type ExampleDashboardTiles = {
  metric?: { reportId: string; measure: string } | null
  gauge?: { reportId: string; measure: string; target: number } | null
  reports: ReadonlyArray<{ reportId: string; mode: ExampleReport['tileMode'] }>
}

type DashboardTile = DashboardLayoutInput['tiles'][number]

/**
 * A top row with the metric (left) and gauge (right) tiles, each only when
 * its report exists, then the report tiles in a 2 × 2 grid in the order the
 * reports were created, below the top row when it holds any tile.
 */
export function buildExampleDashboardLayout(input: ExampleDashboardTiles): DashboardLayoutInput {
  const tiles: Array<Omit<DashboardTile, 'id'>> = []
  if (input.metric) {
    tiles.push({
      kind: 'metric',
      reportId: input.metric.reportId,
      x: 0,
      y: 0,
      w: EXAMPLE_SMALL_TILE_SIZE.w,
      h: EXAMPLE_SMALL_TILE_SIZE.h,
      mode: 'inline',
      metric: { measure: input.metric.measure, comparison: 'none' },
    })
  }
  if (input.gauge) {
    const { target } = input.gauge
    tiles.push({
      kind: 'gauge',
      reportId: input.gauge.reportId,
      x: EXAMPLE_SMALL_TILE_SIZE.w,
      y: 0,
      w: EXAMPLE_SMALL_TILE_SIZE.w,
      h: EXAMPLE_SMALL_TILE_SIZE.h,
      mode: 'inline',
      gauge: {
        measure: input.gauge.measure,
        min: 0,
        max: target,
        bands: [
          { upTo: roundBand(target / 3), tone: 'error' },
          { upTo: roundBand((target * 2) / 3), tone: 'warning' },
          { upTo: null, tone: 'success' },
        ],
      },
    })
  }
  const top = tiles.length ? EXAMPLE_SMALL_TILE_SIZE.h : 0
  input.reports.forEach((tile, index) => {
    tiles.push({
      kind: 'report',
      reportId: tile.reportId,
      x: (index % 2) * EXAMPLE_TILE_SIZE.w,
      y: top + Math.floor(index / 2) * EXAMPLE_TILE_SIZE.h,
      w: EXAMPLE_TILE_SIZE.w,
      h: EXAMPLE_TILE_SIZE.h,
      mode: tile.mode,
    })
  })
  return {
    grid: { cols: 12, rowHeight: 80, gap: 8 },
    tiles: tiles.map((tile, index) => ({ id: `tile_${index + 1}`, ...tile })),
  }
}

function soleMeasureAlias(example: ExampleReport): string {
  const measure = example.definition.type === 'summary' ? example.definition.measures[0] : undefined
  if (!measure?.alias) throw new Error(`[internal] example ${example.key} has no aliased measure`)
  return measure.alias
}

/**
 * Run the booked-orders report once, as the seed owner in the seed scope,
 * and derive the gauge target from its value. A failed run is logged,
 * reported and falls back to {@link EXAMPLE_GAUGE_FALLBACK_TARGET}.
 */
async function resolveExampleGaugeTarget(
  input: SeedExamplesInput,
  example: ExampleReport,
  dataset: Dataset,
  owner: { userId: string; userFeatures: ReadonlySet<string> },
): Promise<number> {
  const scope: SeedScope = { tenantId: input.tenantId, organizationId: input.organizationId }
  try {
    const result = await executeReport(input.container.resolve<QueryEngine>('queryEngine'), {
      dataset,
      definition: example.definition,
      userFeatures: owner.userFeatures,
      userId: owner.userId,
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      resolveFkLabels: false,
      aggregateDeps: { em: input.em, container: input.container },
    })
    return computeExampleGaugeTarget(readMeasureValue(result.rows, soleMeasureAlias(example)))
  } catch (error) {
    logger.warn('Reports example gauge target could not be computed; using the fallback target', { ...scope, report: example.key, err: error })
    getTelemetryRuntime()?.reportError(error, { module: 'reports', code: 'reports.seed_example_failed' })
    return EXAMPLE_GAUGE_FALLBACK_TARGET
  }
}

/** Re-run guard: any report or dashboard in the organization means content exists. */
export async function hasReportsContent(em: EntityManager, scope: SeedScope): Promise<boolean> {
  const where = { tenantId: scope.tenantId, organizationId: scope.organizationId, deletedAt: null } as Record<string, unknown>
  const [reports, dashboards] = await Promise.all([em.count(Report, where), em.count(ReportDashboard, where)])
  return reports > 0 || dashboards > 0
}

/**
 * Owner of the seeded content: the organization's earliest user whose live
 * ACL grants `reports.admin` (the admin role, or a super admin through the
 * immutable `isSuperAdmin` flag). Read through the QueryEngine and the auth
 * module's `rbacService`; role names are never compared.
 */
export async function resolveSeedOwner(container: AwilixContainer, scope: SeedScope): Promise<string | null> {
  const queryEngine = container.resolve<QueryEngine>('queryEngine')
  const rbac = container.resolve<RbacService>('rbacService')
  const result = await queryEngine.query<Record<string, unknown>>(E.auth.user, {
    fields: ['id', 'created_at'],
    sort: [{ field: 'created_at', dir: SortDir.Asc }, { field: 'id', dir: SortDir.Asc }],
    page: { page: 1, pageSize: OWNER_CANDIDATES_PAGE_SIZE },
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
  })
  for (const item of result.items) {
    const userId = item.id
    if (typeof userId !== 'string' || !userId) continue
    if (await rbac.userHasAllFeatures(userId, OWNER_FEATURES, scope)) return userId
  }
  return null
}

function buildSeedCommandContext(container: AwilixContainer, scope: SeedScope, ownerUserId: string): CommandRuntimeContext {
  return {
    container,
    auth: { sub: ownerUserId, userId: ownerUserId, tenantId: scope.tenantId, orgId: scope.organizationId },
    organizationScope: null,
    selectedOrganizationId: scope.organizationId,
    organizationIds: [scope.organizationId],
    systemActor: true,
  }
}

async function findPublicRoot(em: EntityManager, scope: SeedScope): Promise<ReportFolder | null> {
  return em.findOne(ReportFolder, {
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    parentFolderId: null,
    kind: 'public',
    deletedAt: null,
  } as Record<string, unknown>)
}

export type SeedExamplesResult =
  | { status: 'skipped'; reason: 'content_exists' | 'no_datasets' | 'no_owner' | 'no_public_root' }
  | { status: 'seeded'; folderId: string; reportIds: Partial<Record<ExampleReportKey, string>>; dashboardId: string | null }

export type SeedExamplesInput = SeedScope & {
  em: EntityManager
  container: AwilixContainer
  translate: SeedTranslate
}

/**
 * Starter content for `mercato init` (skipped with `--no-examples`): a public
 * "Examples" folder with the six example reports whose datasets are
 * registered, and a "Company Dashboard" showing them. Everything is written
 * through the same commands as the UI, as the owner resolved above.
 */
export async function seedReportExamples(input: SeedExamplesInput): Promise<SeedExamplesResult> {
  const scope: SeedScope = { tenantId: input.tenantId, organizationId: input.organizationId }
  if (await hasReportsContent(input.em, scope)) {
    logger.info('Reports examples skipped: the organization already has reports or dashboards', scope)
    return { status: 'skipped', reason: 'content_exists' }
  }

  const datasets = new Map((await listAllDatasets()).map((dataset) => [dataset.id, dataset]))
  const candidates = buildExampleReports(input.translate).filter((example) => datasets.has(example.datasetId))
  if (!candidates.length) {
    logger.info('Reports examples skipped: none of their datasets is registered', scope)
    return { status: 'skipped', reason: 'no_datasets' }
  }

  const ownerUserId = await resolveSeedOwner(input.container, scope)
  if (!ownerUserId) {
    logger.info('Reports examples skipped: no admin or super admin user in the organization', scope)
    return { status: 'skipped', reason: 'no_owner' }
  }

  const root = await findPublicRoot(input.em, scope)
  if (!root) {
    logger.info('Reports examples skipped: the public root folder is missing', scope)
    return { status: 'skipped', reason: 'no_public_root' }
  }

  const access = await resolveAccessForUser(input.container, input.em, ownerUserId, scope)
  const visible = candidates.filter((example) => {
    const dataset = datasets.get(example.datasetId)
    const ok = Boolean(dataset && isDatasetVisible(dataset, access.userFeatures))
    if (!ok) logger.info('Reports example skipped: the owner cannot see its dataset', { ...scope, report: example.key, datasetId: example.datasetId })
    return ok
  })
  if (!visible.length) return { status: 'skipped', reason: 'no_datasets' }

  const commandBus = input.container.resolve<CommandBus>('commandBus')
  const ctx = buildSeedCommandContext(input.container, scope, ownerUserId)
  const { result: folder } = await commandBus.execute<Record<string, unknown>, { folderId: string }>('reports.folder.create', {
    input: { parentFolderId: root.id, kind: 'public', name: input.translate('reports.examples.folder', 'Examples') },
    ctx,
  })

  const reportIds: Partial<Record<ExampleReportKey, string>> = {}
  const tiles: ExampleDashboardTiles & { reports: Array<{ reportId: string; mode: ExampleReport['tileMode'] }> } = { reports: [] }
  for (const example of visible) {
    try {
      const { result } = await commandBus.execute<Record<string, unknown>, { reportId: string }>('reports.report.create', {
        input: {
          folderId: folder.folderId,
          name: example.name,
          description: example.description,
          type: example.definition.type,
          datasetId: example.datasetId,
          definition: example.definition,
        },
        ctx,
      })
      reportIds[example.key] = result.reportId
      if (example.tileKind === 'metric') {
        tiles.metric = { reportId: result.reportId, measure: soleMeasureAlias(example) }
      } else if (example.tileKind === 'gauge') {
        const target = await resolveExampleGaugeTarget(input, example, datasets.get(example.datasetId)!, { userId: ownerUserId, userFeatures: access.userFeatures })
        tiles.gauge = { reportId: result.reportId, measure: soleMeasureAlias(example), target }
      } else {
        tiles.reports.push({ reportId: result.reportId, mode: example.tileMode })
      }
    } catch (error) {
      logger.warn('Reports example could not be created', { ...scope, report: example.key, err: error })
      getTelemetryRuntime()?.reportError(error, { module: 'reports', code: 'reports.seed_example_failed' })
    }
  }

  let dashboardId: string | null = null
  if (tiles.metric || tiles.gauge || tiles.reports.length) {
    const { result } = await commandBus.execute<Record<string, unknown>, { dashboardId: string }>('reports.dashboard.create', {
      input: {
        folderId: folder.folderId,
        name: input.translate('reports.examples.dashboard.name', 'Company Dashboard'),
        description: input.translate('reports.examples.dashboard.description', 'Sales pipeline and order activity at a glance.'),
        layout: buildExampleDashboardLayout(tiles),
      },
      ctx,
    })
    dashboardId = result.dashboardId
  }
  logger.info('Reports examples seeded', { ...scope, reports: Object.keys(reportIds).length, dashboard: Boolean(dashboardId) })
  return { status: 'seeded', folderId: folder.folderId, reportIds, dashboardId }
}
