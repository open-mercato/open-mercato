/**
 * QA 2026-12-08: the dashboard PDF ran every tile as the requester, while the screen runs
 * them as the dashboard identity (run-as owner / view-as user, evaluated live) with the
 * viewer's field ACL intersected. The PDF now matches the screen.
 */
const executeReportMock = jest.fn()
const runDashboardTileMock = jest.fn()
const renderReportPdfMock = jest.fn()
const findOneWithDecryptionMock = jest.fn()

jest.mock('@open-mercato/shared/lib/email/send', () => ({ sendEmail: jest.fn() }))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  detectLocale: jest.fn(async () => 'en'),
  loadDictionary: jest.fn(async () => ({
    'reports.exports.failureReasons.run_as_user_invalid': 'The user this dashboard runs as is no longer available',
  })),
}))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => findOneWithDecryptionMock(...args),
  findWithDecryption: jest.fn(async () => []),
}))
jest.mock('../lib/access', () => ({ resolveAccessForUser: jest.fn() }))
jest.mock('../lib/report-access', () => ({
  loadScopedReport: jest.fn(),
  canRunReport: jest.fn(async () => true),
  loadScopedDashboard: jest.fn(),
  canViewDashboard: jest.fn(async () => true),
  resolveFolderPath: jest.fn(async () => null),
}))
jest.mock('../lib/datasets-registry', () => ({ loadDataset: jest.fn() }))
jest.mock('../lib/execute', () => ({
  ...jest.requireActual('../lib/execute'),
  executeReport: (...args: unknown[]) => executeReportMock(...args),
}))
jest.mock('../lib/dashboard-tile-run', () => ({
  runDashboardTile: (...args: unknown[]) => runDashboardTileMock(...args),
}))
jest.mock('../lib/pdf/render', () => ({
  ...jest.requireActual('../lib/pdf/render'),
  renderReportPdf: (...args: unknown[]) => renderReportPdfMock(...args),
  tryResolvePdfRenderer: () => null,
}))

import type { EntityManager } from '@mikro-orm/postgresql'
import type { ReportDashboard } from '../data/entities'
import type { ReportsAccess } from '../lib/access'
import { resolveAccessForUser } from '../lib/access'
import { buildDashboardFile, ExportJobError, exportErrorCode, exportFailureMessage, runExportJob } from '../lib/export-job'
import { canDownloadExecutionFile } from '../lib/export-access'
import { canRunReport, loadScopedDashboard, loadScopedReport } from '../lib/report-access'
import { loadDataset } from '../lib/datasets-registry'
import type { TileRunContext } from '../lib/dashboard-tile-run'

const OWNER_ID = '11111111-1111-4111-8111-111111111111'
const VIEWER_ID = '22222222-2222-4222-8222-222222222222'
const DASHBOARD_ID = '33333333-3333-4333-8333-333333333333'
const REVENUE_REPORT = '44444444-4444-4444-8444-444444444444'
const MARGIN_REPORT = '55555555-5555-4555-8555-555555555555'
const EXECUTION_ID = '66666666-6666-4666-8666-666666666666'

function access(userId: string, features: string[]): ReportsAccess {
  return { userId, tenantId: 't1', organizationId: 'o1', userFeatures: new Set(features), roleIds: new Set<string>() } as unknown as ReportsAccess
}
const owner = access(OWNER_ID, ['reports.view', 'sales.orders.view', 'sales.margin.view'])
const viewer = access(VIEWER_ID, ['reports.view', 'sales.orders.view'])

const dataset = {
  id: 'sales.orders',
  entityId: 'sales:sales_order',
  fields: [
    { key: 'status', kind: 'text' },
    { key: 'amount', kind: 'float' },
    { key: 'margin', kind: 'float' },
  ],
  fieldAcl: { margin: ['sales.margin.view'] },
}

function summaryOf(field: string, alias: string) {
  return { type: 'summary', fields: [], measures: [{ field, aggregation: 'sum', alias }], filters: [], sort: [] }
}

const reports: Record<string, Record<string, unknown>> = {
  [REVENUE_REPORT]: { id: REVENUE_REPORT, name: 'Revenue', datasetId: 'sales.orders', definitionJson: summaryOf('amount', 'revenue'), parametersJson: null },
  [MARGIN_REPORT]: { id: MARGIN_REPORT, name: 'Margin', datasetId: 'sales.orders', definitionJson: summaryOf('margin', 'margin_total'), parametersJson: null },
}

const users: Record<string, { id: string; name: string; email: string; organizationId: string | null }> = {
  [OWNER_ID]: { id: OWNER_ID, name: 'Olivia Owner', email: 'olivia@example.com', organizationId: 'o1' },
  [VIEWER_ID]: { id: VIEWER_ID, name: 'Victor Viewer', email: 'victor@example.com', organizationId: 'o1' },
}

function dashboard(tiles: Array<Record<string, unknown>>, extra: Record<string, unknown> = {}): ReportDashboard {
  return {
    id: DASHBOARD_ID,
    name: 'Sales',
    description: null,
    layoutJson: { tiles },
    filtersJson: null,
    parametersJson: null,
    runAsMode: 'specified_user',
    runAsUserId: OWNER_ID,
    allowViewAs: false,
    ...extra,
  } as unknown as ReportDashboard
}

const reportTile = (id: string, reportId: string) => ({ id, kind: 'report', reportId, x: 0, y: 0, w: 6, h: 4, mode: 'inline' })
const metricTile = { id: 'metric', kind: 'metric', reportId: REVENUE_REPORT, x: 6, y: 0, w: 3, h: 2, mode: 'inline', metric: { measure: 'revenue' } }

const em = { fork() { return this } } as unknown as EntityManager
// Tile errors come back as their key, so a forbidden tile is told apart from a generic failure.
const translate = (key: string, fallback?: string) => (key.startsWith('reports.pdf.tileError.') ? key : fallback ?? key)
const ctx = { resolve: <T,>(name: string): T => { if (name === 'queryEngine') return {} as T; throw new Error(`${name} not registered`) } }

function build(tiles: Array<Record<string, unknown>>, runAccess: ReportsAccess | undefined) {
  return buildDashboardFile({
    ctx,
    em,
    dashboard: dashboard(tiles),
    access: viewer,
    runAccess,
    params: {},
    locale: 'en',
    timeZone: 'UTC',
    translate,
    signal: new AbortController().signal,
    onProgress: async () => undefined,
  })
}

function renderedCriteria(): Array<{ label: string; value: string }> {
  return renderReportPdfMock.mock.calls[0][0].fallback.criteria
}

beforeEach(() => {
  jest.clearAllMocks()
  executeReportMock.mockResolvedValue({ mode: 'sync', rows: [{ revenue: 10 }], total: 1, meta: { duration_ms: 0, truncated: false, cap: 50, columns: [], fields: [] } })
  runDashboardTileMock.mockResolvedValue({ tileId: 'metric', kind: 'metric', status: 'ok', metric: { value: 10, label: 'Revenue', target: null, previous: null } })
  renderReportPdfMock.mockResolvedValue({ body: Buffer.from('%PDF'), chartsUnavailable: false })
  findOneWithDecryptionMock.mockImplementation(async (_em: unknown, _entity: unknown, where: { id: string }) => users[where.id] ?? null)
  jest.mocked(loadScopedReport).mockImplementation(async (_em, id: string) => (reports[id] ?? null) as never)
  jest.mocked(canRunReport).mockResolvedValue(true)
  jest.mocked(loadDataset).mockResolvedValue(dataset as never)
})

describe('dashboard PDF identity', () => {
  it('runs report and metric tiles as the run-as owner, with the requester as the viewer', async () => {
    const built = await build([reportTile('revenue', REVENUE_REPORT), metricTile], owner)

    expect(executeReportMock).toHaveBeenCalledTimes(1)
    expect(executeReportMock.mock.calls[0][1]).toMatchObject({ userId: OWNER_ID, userFeatures: owner.userFeatures })
    expect(jest.mocked(loadScopedReport).mock.calls[0][2]).toBe(owner)
    const tileCtx = runDashboardTileMock.mock.calls[0][1] as TileRunContext
    expect(tileCtx.runAccess).toBe(owner)
    expect(tileCtx.viewerAccess).toBe(viewer)
    // The dataset must be visible to both identities, as on screen.
    expect(jest.mocked(loadDataset).mock.calls.map((call) => (call[2] as { access: ReportsAccess }).access.userId)).toEqual([OWNER_ID, VIEWER_ID])

    expect(renderedCriteria()[0]).toEqual({ label: 'Run as', value: 'Olivia Owner' })
    expect(renderReportPdfMock.mock.calls[0][0].fallback.meta).toContain('Run by: Victor Viewer')
    expect(built.meta).toEqual({ renderedReportIds: [REVENUE_REPORT], runAs: { viewAsUserId: null } })
  })

  it('still enforces the requester field ACL: a field only the owner may see prints as forbidden', async () => {
    const built = await build([reportTile('revenue', REVENUE_REPORT), reportTile('margin', MARGIN_REPORT)], owner)

    expect(executeReportMock).toHaveBeenCalledTimes(1)
    const tiles = renderReportPdfMock.mock.calls[0][0].fallback.blocks as Array<{ title: string; error?: string }>
    expect(tiles[0].error).toBeUndefined()
    expect(tiles[1].error).toBe('reports.pdf.tileError.forbidden')
    expect(built.meta?.renderedReportIds).toEqual([REVENUE_REPORT])
  })

  it('refuses a tile whose dataset the requester cannot see, even when the owner can', async () => {
    jest.mocked(loadDataset).mockImplementation(async (_id, _features, options) => ((options as { access: ReportsAccess }).access.userId === OWNER_ID ? dataset : null) as never)
    await build([reportTile('revenue', REVENUE_REPORT)], owner)
    expect(executeReportMock).not.toHaveBeenCalled()
    expect(renderReportPdfMock.mock.calls[0][0].fallback.blocks[0].error).toBe('reports.pdf.tileError.forbidden')
  })

  it('prints the report name only when the requester may run the report too', async () => {
    jest.mocked(canRunReport).mockImplementation(async (_em, _report, who) => (who as ReportsAccess).userId === OWNER_ID)
    await build([reportTile('revenue', REVENUE_REPORT)], owner)
    const block = renderReportPdfMock.mock.calls[0][0].fallback.blocks[0]
    expect(block).toMatchObject({ title: 'Report' })
    expect(block.error).toBeUndefined()
  })

  it('adds no "Run as" criterion and no run-as marker when the tiles run as the requester', async () => {
    const built = await build([reportTile('revenue', REVENUE_REPORT)], undefined)
    expect(executeReportMock.mock.calls[0][1]).toMatchObject({ userId: VIEWER_ID })
    expect(renderedCriteria()).toEqual([])
    expect(built.meta).toEqual({ renderedReportIds: [REVENUE_REPORT] })
  })
})

describe('dashboard export job identity', () => {
  function fakeJob() {
    const execution: Record<string, unknown> = { id: EXECUTION_ID, status: 'pending', progressJobId: 'job_1', cancelRequestedAt: null }
    const jobEm = {
      fork() { return this },
      findOne: jest.fn(async () => execution),
      flush: jest.fn(async () => undefined),
    }
    const progress = { startJob: jest.fn(), failJob: jest.fn(), markCancelled: jest.fn(), completeJob: jest.fn(), updateProgress: jest.fn(), isCancellationRequested: jest.fn(async () => false) }
    const container = {
      resolve: <T,>(name: string): T => {
        if (name === 'em') return jobEm as T
        if (name === 'progressService') return progress as T
        if (name === 'queryEngine') return {} as T
        throw new Error(`${name} not registered`)
      },
    }
    return { execution, progress, container }
  }

  it('fails the export with run_as_user_invalid when the run-as user is gone', async () => {
    const { execution, progress, container } = fakeJob()
    jest.mocked(resolveAccessForUser).mockResolvedValue(viewer)
    jest.mocked(loadScopedDashboard).mockResolvedValue(dashboard([reportTile('revenue', REVENUE_REPORT)]) as never)
    findOneWithDecryptionMock.mockImplementation(async (_em: unknown, _entity: unknown, where: { id: string }) => (where.id === OWNER_ID ? null : users[where.id] ?? null))

    await runExportJob(
      { executionId: EXECUTION_ID, dashboardId: DASHBOARD_ID, tenantId: 't1', organizationId: 'o1', format: 'pdf', requestedByUserId: VIEWER_ID, locale: 'en' },
      container,
    )

    expect(execution).toMatchObject({ status: 'failed', errorText: 'run_as_user_invalid' })
    expect(progress.failJob).toHaveBeenCalledWith('job_1', { errorMessage: 'The user this dashboard runs as is no longer available' }, { tenantId: 't1', organizationId: 'o1' })
    expect(executeReportMock).not.toHaveBeenCalled()
    expect(renderReportPdfMock).not.toHaveBeenCalled()
  })

  it('maps identity errors to their code and keeps untranslated codes as they are', () => {
    expect(exportErrorCode(new ExportJobError('view_as_forbidden'))).toBe('view_as_forbidden')
    expect(exportFailureMessage('something_new', translate)).toBe('something_new')
  })
})

describe('download of a run-as dashboard PDF', () => {
  const execution = {
    requestedByUserId: VIEWER_ID,
    scheduleId: null,
    reportId: null,
    dashboardId: DASHBOARD_ID,
    resultMetaJson: { renderedReportIds: [REVENUE_REPORT], runAs: { viewAsUserId: null } },
  }

  beforeEach(() => {
    jest.mocked(loadScopedDashboard).mockResolvedValue(dashboard([reportTile('revenue', REVENUE_REPORT)]) as never)
    jest.mocked(resolveAccessForUser).mockResolvedValue(owner)
  })

  it('re-resolves the dashboard identity and checks tile reports as it', async () => {
    jest.mocked(canRunReport).mockImplementation(async (_em, _report, who) => (who as ReportsAccess).userId === OWNER_ID)
    expect(await canDownloadExecutionFile(em, execution, viewer, ctx)).toBe(true)
  })

  it('is denied without a container, when the run-as user is gone, or when the requester loses the dataset', async () => {
    expect(await canDownloadExecutionFile(em, execution, viewer)).toBe(false)

    findOneWithDecryptionMock.mockResolvedValueOnce(null)
    expect(await canDownloadExecutionFile(em, execution, viewer, ctx)).toBe(false)

    jest.mocked(loadDataset).mockImplementation(async (_id, _features, options) => ((options as { access: ReportsAccess }).access.userId === OWNER_ID ? dataset : null) as never)
    expect(await canDownloadExecutionFile(em, execution, viewer, ctx)).toBe(false)
  })
})
