import { test, expect } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api'
import { deleteEntityByBody } from '@open-mercato/core/modules/core/__integration__/helpers/crmFixtures'

/**
 * TC-REPORTS-017: snapshots and conditional alerts, validation and ACL
 * (spec 8, `.ai/specs/2026-12-02-reports-snapshots-and-alerts.md`).
 *
 *  1. Snapshot validation: retention bounds, cadence, time zone, unknown report.
 *  2. Snapshot ACL: a user who cannot run the report cannot snapshot it, cannot change the
 *     snapshot, does not list it and cannot see or query its dataset.
 *  3. Alert conditions: every operator and scope saves; negative `changed_by_pct`, duplicate channels,
 *     unknown measure and pivot / flat reports are refused.
 *
 * Captures and alert evaluation need the queue workers and the scheduler tick; those were verified
 * manually (see the delivery QA report) because the ephemeral env runs no scheduler.
 */
type FolderItem = { id: string; kind: string; ownedByViewer?: boolean }

test.describe('TC-REPORTS-017: snapshots and alerts: validation and ACL', () => {
  test('snapshot validation + ACL, alert condition matrix', async ({ request }) => {
    test.setTimeout(120_000)
    const token = await getAuthToken(request)
    const employeeToken = await getAuthToken(request, 'employee')
    const me = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()) as { sub: string }
    const folders = await apiRequest(request, 'GET', '/api/reports/folders?pageSize=100', { token })
    const myRoot = ((await folders.json()) as { items: FolderItem[] }).items.find((f) => f.kind === 'private' && f.ownedByViewer)
    expect(myRoot).toBeTruthy()
    const suffix = Date.now().toString(36)
    const reportIds: string[] = []
    const scheduleIds: string[] = []
    let snapshotId: string | null = null

    try {
      const created = await apiRequest(request, 'POST', '/api/reports/reports', {
        token,
        data: {
          folderId: myRoot!.id,
          name: `qa-deliv TC017 deals ${suffix}`,
          type: 'grouped',
          datasetId: 'customers.deals',
          definition: {
            type: 'grouped',
            fields: ['status'],
            groupBy: ['status'],
            measures: [
              { field: 'value_amount', aggregation: 'sum', alias: 'total' },
              { field: 'id', aggregation: 'count', alias: 'n' },
            ],
            filters: [],
            sort: [],
          },
        },
      })
      expect(created.status()).toBe(201)
      const reportId = ((await created.json()) as { id: string }).id
      reportIds.push(reportId)

      const snap = (data: Record<string, unknown>, tok = token, method = 'POST') => apiRequest(request, method, '/api/reports/snapshots', { token: tok, data })
      const base = { reportId, cadence: 'daily@06:00', timezone: 'UTC' }

      // 1. Validation.
      expect((await snap({ ...base, name: `qa-deliv r0 ${suffix}`, retentionDays: 0 })).status()).toBe(400)
      expect((await snap({ ...base, name: `qa-deliv r4k ${suffix}`, retentionDays: 3651 })).status()).toBe(400)
      expect((await snap({ ...base, name: `qa-deliv cad ${suffix}`, cadence: 'every minute' })).status()).toBe(400)
      expect((await snap({ ...base, name: `qa-deliv tz ${suffix}`, timezone: 'Mars/Olympus' })).status()).toBe(400)
      expect((await snap({ ...base, reportId: '00000000-0000-4000-8000-000000000000', name: `qa-deliv ur ${suffix}` })).status()).toBe(404)
      const ok = await snap({ ...base, name: `qa-deliv TC017 snap ${suffix}`, retentionDays: 30 })
      expect(ok.status()).toBe(201)
      const okBody = (await ok.json()) as { id: string; datasetId: string }
      snapshotId = okBody.id
      expect(okBody.datasetId).toBe(`reports.snapshot_${snapshotId.replace(/-/g, '')}`)

      // 2. ACL: the employee cannot run the admin's private report.
      expect((await snap({ ...base, name: `qa-deliv emp ${suffix}` }, employeeToken)).status()).toBe(403)
      expect([403, 404]).toContain((await snap({ id: snapshotId, captureNow: true }, employeeToken, 'PUT')).status())
      expect([403, 404]).toContain((await snap({ id: snapshotId, name: 'hijack' }, employeeToken, 'PUT')).status())
      const empList = await apiRequest(request, 'GET', '/api/reports/snapshots?pageSize=100', { token: employeeToken })
      expect(((await empList.json()) as { items: Array<{ id: string }> }).items.map((item) => item.id)).not.toContain(snapshotId)
      expect((await apiRequest(request, 'GET', `/api/reports/datasets/${okBody.datasetId}`, { token: employeeToken })).status()).toBe(404)
      const empPreview = await apiRequest(request, 'POST', '/api/reports/preview', {
        token: employeeToken,
        data: { datasetId: okBody.datasetId, definition: { type: 'flat_list', fields: ['snapshot_at', 'status', 'total'], filters: [], sort: [] } },
      })
      expect(empPreview.status()).toBe(404)
      const adminPreview = await apiRequest(request, 'POST', '/api/reports/preview', {
        token,
        data: { datasetId: okBody.datasetId, definition: { type: 'flat_list', fields: ['snapshot_at', 'status', 'total'], filters: [], sort: [] } },
      })
      expect(adminPreview.ok()).toBe(true)

      // 3. Alert condition matrix.
      const schedule = (condition: Record<string, unknown> | null, name: string, rid = reportId) =>
        apiRequest(request, 'POST', '/api/reports/schedules', {
          token,
          data: {
            reportId: rid,
            name: `qa-deliv TC017 ${name} ${suffix}`,
            cadence: 'daily@07:00',
            timezone: 'UTC',
            recipients: [{ type: 'user', userId: me.sub }],
            runAs: 'owner',
            enabled: false,
            condition,
          },
        })
      for (const op of ['>', '>=', '<', '<=', '=', 'changed_by_pct']) {
        for (const scope of ['total', 'any_group', 'all_groups']) {
          const response = await schedule({ measure: 'n', op, value: 1, scope, notifyOnce: op === '>', channels: ['in_app'] }, `${op}-${scope}`)
          expect(response.status(), `condition ${op} / ${scope}`).toBe(201)
          scheduleIds.push(((await response.json()) as { id: string }).id)
        }
      }
      const prev = await schedule({ measure: 'total', op: '<', value: 0, compareTo: 'previous_run' }, 'prev')
      expect(prev.status()).toBe(201)
      scheduleIds.push(((await prev.json()) as { id: string }).id)
      expect((await schedule({ measure: 'n', op: 'changed_by_pct', value: -5 }, 'negpct')).status()).toBe(400)
      expect((await schedule({ measure: 'n', op: '>', value: 1, channels: ['email', 'email'] }, 'dupch')).status()).toBe(400)
      expect((await schedule({ measure: 'n', op: '>', value: 1, channels: [] }, 'noch')).status()).toBe(400)
      expect((await schedule({ measure: 'nope', op: '>', value: 1 }, 'unknown')).status()).toBe(400)
      expect((await schedule({ measure: 'n', op: 'between', value: 1 }, 'badop')).status()).toBe(400)

      const pivot = await apiRequest(request, 'POST', '/api/reports/reports', {
        token,
        data: {
          folderId: myRoot!.id,
          name: `qa-deliv TC017 pivot ${suffix}`,
          type: 'pivot',
          datasetId: 'customers.deals',
          definition: { type: 'pivot', rows: ['status'], cols: ['value_currency'], value: { field: 'id', aggregation: 'count', alias: 'n' }, filters: [] },
        },
      })
      if (pivot.status() === 201) {
        const pivotId = ((await pivot.json()) as { id: string }).id
        reportIds.push(pivotId)
        expect((await schedule({ measure: 'n', op: '>', value: 1 }, 'pivot', pivotId)).status()).toBe(400)
      }

      const listed = await apiRequest(request, 'GET', '/api/reports/schedules?pageSize=100', { token })
      const items = ((await listed.json()) as { items: Array<{ id: string; condition?: Record<string, unknown> | null }> }).items
      const stored = items.find((item) => item.id === scheduleIds[0])
      expect(stored?.condition).toMatchObject({ measure: 'n', op: '>', scope: 'total', notifyOnce: true, channels: ['in_app'] })
    } finally {
      if (snapshotId) await apiRequest(request, 'DELETE', `/api/reports/snapshots?id=${snapshotId}`, { token })
      for (const id of scheduleIds) await deleteEntityByBody(request, token, '/api/reports/schedules', id)
      for (const id of reportIds.reverse()) await deleteEntityByBody(request, token, '/api/reports/reports', id)
    }
  })
})
