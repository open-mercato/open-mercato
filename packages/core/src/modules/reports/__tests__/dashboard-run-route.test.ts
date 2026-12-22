/**
 * QA 2026-12-08: `POST /api/reports/dashboards/:id/run` parsed its body with a schema that
 * had no `filters` and no `viewAsUserId`, so zod stripped them and the all-tiles run (embeds,
 * AI, scripts) ignored the filter bar and the view-as selection. They now reach the tile run
 * context through `prepareDashboardRun`, as on the per-tile route. The dashboard PDF export
 * takes the same view-as selection and refuses an identity the screen would refuse.
 */
const runDashboardTileMock = jest.fn()
const dispatchExportMock = jest.fn()
const VIEWER_ID = '55555555-5555-4555-8555-555555555555'

jest.mock('../lib/access', () => ({
  resolveReportsRequestAccess: jest.fn(async () => ({
    ok: true,
    auth: {},
    container: {
      resolve: (name: string) => {
        if (name === 'queryEngine') return {}
        throw new Error(`${name} not registered`)
      },
    },
    em: {},
    access: {
      tenantId: 't1',
      organizationId: 'o1',
      userId: VIEWER_ID,
      userFeatures: new Set(['reports.view', 'reports.dashboard.view_as']),
      roleIds: new Set<string>(),
    },
  })),
  resolveAccessForUser: jest.fn(),
}))
jest.mock('../lib/report-access', () => ({
  loadScopedDashboard: jest.fn(),
  canViewDashboard: jest.fn(async () => true),
  loadScopedEmbed: jest.fn(),
  markArtifactExecuted: jest.fn(async () => undefined),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({ detectLocale: jest.fn(async () => 'en') }))
jest.mock('../lib/export-dispatch', () => ({ dispatchExport: (...args: unknown[]) => dispatchExportMock(...args) }))
jest.mock('../lib/dashboard-tile-run', () => ({
  runDashboardTile: (...args: unknown[]) => runDashboardTileMock(...args),
}))

import { POST } from '../api/dashboards/[id]/run/route'
import { POST as EXPORT } from '../api/dashboards/[id]/export/route'
import { loadScopedDashboard } from '../lib/report-access'
import { dashboardRunSchema } from '../data/validators'
import type { TileRunContext } from '../lib/dashboard-tile-run'

const DASHBOARD_ID = '66666666-6666-4666-8666-666666666666'

const filtersJson = {
  filters: [{ id: 'region', label: 'Region', mode: 'multi', source: { type: 'static', options: [{ value: 'EU' }, { value: 'US' }] } }],
  mappings: {},
}

function dashboard(extra: Record<string, unknown> = {}) {
  return {
    id: DASHBOARD_ID,
    name: 'Sales',
    layoutJson: { tiles: [{ id: 'tile_1', kind: 'text', x: 0, y: 0, w: 4, h: 2, mode: 'inline', text: { markdown: 'Hi' } }] },
    filtersJson,
    parametersJson: null,
    runAsMode: 'viewer',
    runAsUserId: null,
    allowViewAs: false,
    ...extra,
  }
}

function post(body: unknown) {
  return POST(
    new Request(`http://localhost/api/reports/dashboards/${DASHBOARD_ID}/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
    { params: { id: DASHBOARD_ID } },
  )
}

beforeEach(() => {
  dispatchExportMock.mockReset().mockResolvedValue({ executionId: 'exec_1', progressJobId: 'job_1' })
  runDashboardTileMock.mockReset().mockImplementation(async (tile: { id: string }) => ({ tileId: tile.id, status: 'ok' }))
  jest.mocked(loadScopedDashboard).mockResolvedValue(dashboard() as never)
})

describe('POST /api/reports/dashboards/:id/run', () => {
  it('keeps filters and viewAsUserId in the parsed body', () => {
    const parsed = dashboardRunSchema.parse({ filters: { region: ['EU'] }, viewAsUserId: VIEWER_ID, tier: 'run' })
    expect(parsed).toEqual({ filters: { region: ['EU'] }, viewAsUserId: VIEWER_ID, tier: 'run' })
    expect(dashboardRunSchema.safeParse({ viewAsUserId: 'someone' }).success).toBe(false)
  })

  it('passes the filter-bar selection to every tile run context', async () => {
    const res = await post({ params: { year: 2026 }, filters: { region: ['EU'] } })
    expect(res.status).toBe(200)
    expect(runDashboardTileMock).toHaveBeenCalledTimes(1)
    const ctx = runDashboardTileMock.mock.calls[0][1] as TileRunContext
    expect(ctx.filterValues).toEqual({ region: ['EU'] })
    expect(ctx.dashboardParams).toEqual({ year: 2026 })
    expect(ctx.filterConfig.filters.map((filter) => filter.id)).toEqual(['region'])
  })

  it('resolves the identity with viewAsUserId (view-as self on a view-as dashboard)', async () => {
    jest.mocked(loadScopedDashboard).mockResolvedValue(
      dashboard({ runAsMode: 'specified_user', runAsUserId: '77777777-7777-4777-8777-777777777777', allowViewAs: true }) as never,
    )
    const res = await post({ viewAsUserId: VIEWER_ID })
    expect(res.status).toBe(200)
    expect((await res.json()).runAs).toEqual({ kind: 'view_as', userId: VIEWER_ID })
    const ctx = runDashboardTileMock.mock.calls[0][1] as TileRunContext
    expect(ctx.runAccess.userId).toBe(VIEWER_ID)
  })

  it('answers 403 view_as_forbidden when view-as is not allowed on the dashboard', async () => {
    jest.mocked(loadScopedDashboard).mockResolvedValue(
      dashboard({ runAsMode: 'specified_user', runAsUserId: '77777777-7777-4777-8777-777777777777', allowViewAs: false }) as never,
    )
    const res = await post({ viewAsUserId: VIEWER_ID })
    expect(res.status).toBe(403)
    expect((await res.json()).error.code).toBe('view_as_forbidden')
    expect(runDashboardTileMock).not.toHaveBeenCalled()
  })

  it('rejects an invalid filters shape', async () => {
    const res = await post({ filters: { '': 'x' } })
    expect(res.status).toBe(400)
  })
})

describe('POST /api/reports/dashboards/:id/export', () => {
  function exportPdf(body: unknown) {
    return EXPORT(
      new Request(`http://localhost/api/reports/dashboards/${DASHBOARD_ID}/export`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }),
      { params: { id: DASHBOARD_ID } },
    )
  }
  const viewAsDashboard = { runAsMode: 'specified_user', runAsUserId: '77777777-7777-4777-8777-777777777777' }

  it('carries the view-as selection and filters to the export job', async () => {
    jest.mocked(loadScopedDashboard).mockResolvedValue(dashboard({ ...viewAsDashboard, allowViewAs: true }) as never)
    const res = await exportPdf({ format: 'pdf', filters: { region: ['EU'] }, viewAsUserId: VIEWER_ID, timeZone: 'Europe/Warsaw' })
    expect(res.status).toBe(202)
    expect(dispatchExportMock.mock.calls[0][0]).toMatchObject({ filters: { region: ['EU'] }, viewAsUserId: VIEWER_ID, timeZone: 'Europe/Warsaw', format: 'pdf' })
  })

  it('refuses a view-as the screen would refuse, before queueing anything', async () => {
    jest.mocked(loadScopedDashboard).mockResolvedValue(dashboard({ ...viewAsDashboard, allowViewAs: false }) as never)
    const res = await exportPdf({ format: 'pdf', viewAsUserId: VIEWER_ID })
    expect(res.status).toBe(403)
    expect((await res.json()).error.code).toBe('view_as_forbidden')
    expect(dispatchExportMock).not.toHaveBeenCalled()
  })

  it('answers 400 for an unsupported format and for an invalid view-as id', async () => {
    const format = await exportPdf({ format: 'csv' })
    expect(format.status).toBe(400)
    expect((await format.json()).error.code).toBe('REPORT_EXPORT_FORMAT_UNSUPPORTED')
    const body = await exportPdf({ format: 'pdf', viewAsUserId: 'someone' })
    expect(body.status).toBe(400)
    expect((await body.json()).error.code).toBe('BAD_REQUEST')
  })
})
