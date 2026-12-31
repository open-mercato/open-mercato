import { test, expect } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api'
import { deleteEntityByBody } from '@open-mercato/core/modules/core/__integration__/helpers/crmFixtures'

/**
 * TC-REPORTS-005: dashboards v2 (spec 5 — `.ai/specs/2026-12-02-reports-dashboards-v2.md`).
 *
 *  1. Every tile runs through its own `POST /dashboards/:id/tiles/:tileId/run`
 *     (report, metric, text kinds) with a per-tile status.
 *  2. A dashboard filter mapped to a tile narrows it; an unmapped tile lists it as ignored.
 *  3. `GET /datasets/:id/values` feeds the filter picker.
 *  4. Drill-down: `POST /reports/:id/run` with `drill` returns only the clicked group.
 *  5. Run-as: the identity endpoint reports `viewer` and accepts switching back to it;
 *     a `specified_user` change without a user is rejected.
 */
type FolderItem = { id: string; kind: string; ownedByViewer?: boolean; permission?: string }
type TileResult = { tileId: string; status: string; rows?: Array<Record<string, unknown>>; metric?: { value: number | null }; filters: { applied: string[]; ignored: string[] } }

test.describe('TC-REPORTS-005: dashboards v2', () => {
  test('per-tile runs, filters, values, drill-down and run-as', async ({ request }) => {
    const token = await getAuthToken(request)
    const folders = await apiRequest(request, 'GET', '/api/reports/folders?pageSize=100', { token })
    expect(folders.ok()).toBe(true)
    const folderItems = ((await folders.json()) as { items: FolderItem[] }).items
    const myRoot = folderItems.find((f) => f.kind === 'private' && f.ownedByViewer) ?? folderItems.find((f) => f.permission === 'edit')
    expect(myRoot, 'expected an editable folder (My Reports root)').toBeTruthy()

    let reportId: string | null = null
    let dashboardId: string | null = null
    try {
      const created = await apiRequest(request, 'POST', '/api/reports/reports', {
        token,
        data: {
          folderId: myRoot!.id,
          name: `TC005 ${Date.now().toString(36)}`,
          type: 'grouped',
          datasetId: 'customers.entities',
          definition: {
            type: 'grouped',
            fields: [],
            groupBy: ['kind'],
            measures: [{ field: 'id', aggregation: 'count', alias: 'entities' }],
            filters: [],
            sort: [],
          },
        },
      })
      expect(created.status(), 'report create should return 201').toBe(201)
      reportId = ((await created.json()) as { id: string }).id

      const values = await apiRequest(request, 'GET', '/api/reports/datasets/customers.entities/values?field=kind&limit=20', { token })
      expect(values.ok()).toBe(true)
      const valueItems = ((await values.json()) as { items: Array<{ value: unknown; count: number | null }> }).items
      expect(Array.isArray(valueItems)).toBe(true)
      const pickedKind = (valueItems.find((item) => typeof item.value === 'string')?.value as string | undefined) ?? 'person'

      const dashboard = await apiRequest(request, 'POST', '/api/reports/dashboards', {
        token,
        data: {
          folderId: myRoot!.id,
          name: `TC005 dashboard ${Date.now().toString(36)}`,
          layout: {
            tiles: [
              { id: 'tile_report', kind: 'report', reportId, x: 0, y: 0, w: 6, h: 4 },
              { id: 'tile_metric', kind: 'metric', reportId, x: 6, y: 0, w: 3, h: 2, metric: { measure: 'entities', comparison: 'none', target: { source: 'number', value: 10 } } },
              { id: 'tile_text', kind: 'text', x: 9, y: 0, w: 3, h: 2, text: { markdown: '# Notes\n- one' } },
            ],
          },
          filters: {
            filters: [{ id: 'kind', label: 'Kind', mode: 'single', source: { type: 'field', datasetId: 'customers.entities', field: 'kind' } }],
            mappings: { tile_report: { kind: 'kind' } },
          },
          refreshIntervalMinutes: 15,
        },
      })
      expect(dashboard.status(), 'dashboard create should return 201').toBe(201)
      dashboardId = ((await dashboard.json()) as { id: string }).id

      const runTile = async (tileId: string, filters: Record<string, unknown> = {}) => {
        const response = await apiRequest(request, 'POST', `/api/reports/dashboards/${dashboardId}/tiles/${tileId}/run`, {
          token,
          data: { filters, tier: 'run' },
        })
        expect(response.ok(), `tile ${tileId} should run`).toBe(true)
        return (await response.json()) as TileResult
      }

      const text = await runTile('tile_text')
      expect(text.status).toBe('ok')

      const metric = await runTile('tile_metric', { kind: pickedKind })
      expect(metric.status).toBe('ok')
      expect(typeof metric.metric?.value === 'number' || metric.metric?.value === null).toBe(true)
      expect(metric.filters.ignored).toEqual(['kind'])

      const filtered = await runTile('tile_report', { kind: pickedKind })
      expect(filtered.status).toBe('ok')
      expect(filtered.filters.applied).toEqual(['kind'])
      for (const row of filtered.rows ?? []) expect(row.kind).toBe(pickedKind)

      const missing = await apiRequest(request, 'POST', `/api/reports/dashboards/${dashboardId}/tiles/nope/run`, { token, data: {} })
      expect(missing.status()).toBe(404)

      const drilled = await apiRequest(request, 'POST', `/api/reports/reports/${reportId}/run`, {
        token,
        data: { mode: 'sync', tier: 'run', drill: [{ field: 'kind', op: 'eq', value: pickedKind }] },
      })
      expect(drilled.ok()).toBe(true)
      const drilledRows = ((await drilled.json()) as { rows?: Array<Record<string, unknown>> }).rows ?? []
      for (const row of drilledRows) expect(row.kind).toBe(pickedKind)

      const identity = await apiRequest(request, 'GET', `/api/reports/dashboards/${dashboardId}/run-as`, { token })
      expect(identity.ok()).toBe(true)
      expect(((await identity.json()) as { mode: string }).mode).toBe('viewer')

      const invalid = await apiRequest(request, 'PUT', `/api/reports/dashboards/${dashboardId}/run-as`, { token, data: { mode: 'specified_user' } })
      expect(invalid.status()).toBe(400)

      const back = await apiRequest(request, 'PUT', `/api/reports/dashboards/${dashboardId}/run-as`, { token, data: { mode: 'viewer' } })
      expect(back.ok()).toBe(true)
    } finally {
      await deleteEntityByBody(request, token, '/api/reports/dashboards', dashboardId)
      await deleteEntityByBody(request, token, '/api/reports/reports', reportId)
    }
  })
})
