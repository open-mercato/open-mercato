import { test, expect } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api'
import { deleteEntityByBody } from '@open-mercato/core/modules/core/__integration__/helpers/crmFixtures'

/**
 * TC-REPORTS-008: reporting snapshots and conditional alerts (spec 8 —
 * `.ai/specs/2026-12-02-reports-snapshots-and-alerts.md`).
 *
 *  1. A grouped report can be snapshotted; a flat list cannot (400).
 *  2. The snapshot lists with its `reports.snapshot_<hex>` dataset id; the dataset is visible in
 *     `/api/reports/datasets` and describes `snapshot_at` plus the stored columns.
 *  3. A report over the snapshot dataset saves and runs (captures run in the worker, so rows may be empty).
 *  4. `captureNow` queues a capture (`nextRunAt` moves to now); delete removes the snapshot.
 *  5. A schedule with a condition saves and lists the condition; an unknown measure is refused (400),
 *     and a condition on a flat list is refused (400).
 */
type FolderItem = { id: string; kind: string; ownedByViewer?: boolean; permission?: string }
type SnapshotItem = { id: string; datasetId: string; reportId: string; nextRunAt: string | null; updatedAt?: string | null }
type ScheduleItem = { id: string; condition?: Record<string, unknown> | null }

test.describe('TC-REPORTS-008: snapshots and alerts', () => {
  test('snapshot lifecycle, snapshot dataset, conditional schedules', async ({ request }) => {
    const token = await getAuthToken(request)
    const folders = await apiRequest(request, 'GET', '/api/reports/folders?pageSize=100', { token })
    expect(folders.ok()).toBe(true)
    const folderItems = ((await folders.json()) as { items: FolderItem[] }).items
    const myRoot = folderItems.find((f) => f.kind === 'private' && f.ownedByViewer) ?? folderItems.find((f) => f.permission === 'edit')
    expect(myRoot, 'expected an editable folder (My Reports root)').toBeTruthy()

    const suffix = Date.now().toString(36)
    const reportIds: string[] = []
    const scheduleIds: string[] = []
    let snapshotId: string | null = null

    const createReport = async (name: string, type: string, datasetId: string, definition: Record<string, unknown>) => {
      const response = await apiRequest(request, 'POST', '/api/reports/reports', {
        token,
        data: { folderId: myRoot!.id, name: `TC008 ${name} ${suffix}`, type, datasetId, definition },
      })
      expect(response.status(), `${name} report create should return 201`).toBe(201)
      const id = ((await response.json()) as { id: string }).id
      reportIds.push(id)
      return id
    }

    try {
      const groupedId = await createReport('grouped', 'grouped', 'customers.entities', {
        type: 'grouped',
        fields: ['kind'],
        groupBy: ['kind'],
        measures: [{ field: 'id', aggregation: 'count', alias: 'entities' }],
        filters: [],
        sort: [],
      })
      const flatId = await createReport('flat', 'flat_list', 'customers.entities', { type: 'flat_list', fields: ['id'], filters: [], sort: [] })

      // 1. Snapshot policy.
      const refused = await apiRequest(request, 'POST', '/api/reports/snapshots', {
        token,
        data: { reportId: flatId, name: `TC008 flat ${suffix}`, cadence: 'daily@06:00', timezone: 'UTC' },
      })
      expect(refused.status()).toBe(400)
      const created = await apiRequest(request, 'POST', '/api/reports/snapshots', {
        token,
        data: { reportId: groupedId, name: `TC008 snapshot ${suffix}`, cadence: 'daily@06:00', timezone: 'UTC', retentionDays: 30 },
      })
      expect(created.status(), 'snapshot create should return 201').toBe(201)
      snapshotId = ((await created.json()) as { id: string }).id

      // 2. List + dataset.
      const list = await apiRequest(request, 'GET', `/api/reports/snapshots?reportId=${groupedId}`, { token })
      expect(list.ok()).toBe(true)
      const snapshot = ((await list.json()) as { items: SnapshotItem[] }).items.find((item) => item.id === snapshotId)
      expect(snapshot, 'created snapshot is listed').toBeTruthy()
      expect(snapshot!.datasetId).toBe(`reports.snapshot_${snapshotId!.replace(/-/g, '')}`)
      const datasets = await apiRequest(request, 'GET', '/api/reports/datasets', { token })
      expect(datasets.ok()).toBe(true)
      const datasetIds = (((await datasets.json()) as { items?: Array<{ id: string }> }).items ?? []).map((item) => item.id)
      expect(datasetIds).toContain(snapshot!.datasetId)
      const detail = await apiRequest(request, 'GET', `/api/reports/datasets/${snapshot!.datasetId}`, { token })
      expect(detail.ok()).toBe(true)
      const fieldKeys = (((await detail.json()) as { fields?: Array<{ key: string }> }).fields ?? []).map((field) => field.key)
      expect(fieldKeys).toEqual(expect.arrayContaining(['snapshot_at', 'kind', 'entities']))

      // 3. Trend report over the snapshot dataset.
      const trendId = await createReport('trend', 'grouped', snapshot!.datasetId, {
        type: 'grouped',
        fields: ['snapshot_at', 'entities'],
        groupBy: ['snapshot_at'],
        granularity: { snapshot_at: 'day' },
        measures: [{ field: 'entities', aggregation: 'sum', alias: 'total' }],
        filters: [],
        sort: [{ field: 'snapshot_at', dir: 'asc' }],
      })
      const trendRun = await apiRequest(request, 'POST', `/api/reports/reports/${trendId}/run`, { token, data: { mode: 'sync', tier: 'run' } })
      expect(trendRun.ok(), 'trend report should run').toBe(true)
      expect(Array.isArray(((await trendRun.json()) as { rows?: unknown[] }).rows)).toBe(true)
      const snapOfSnap = await apiRequest(request, 'POST', '/api/reports/snapshots', {
        token,
        data: { reportId: trendId, name: `TC008 nested ${suffix}`, cadence: 'daily@06:00', timezone: 'UTC' },
      })
      expect(snapOfSnap.status()).toBe(400)

      // 4. Capture now.
      const capture = await apiRequest(request, 'PUT', '/api/reports/snapshots', { token, data: { id: snapshotId, captureNow: true } })
      expect(capture.ok(), 'captureNow should succeed').toBe(true)
      const afterCapture = await apiRequest(request, 'GET', `/api/reports/snapshots?reportId=${groupedId}`, { token })
      const queued = ((await afterCapture.json()) as { items: SnapshotItem[] }).items.find((item) => item.id === snapshotId)
      expect(queued?.nextRunAt).toBeTruthy()
      expect(new Date(queued!.nextRunAt!).getTime()).toBeLessThanOrEqual(Date.now() + 60_000)

      // 5. Conditional schedules.
      const recipients = [{ type: 'email', email: `tc008-${suffix}@example.com` }]
      const alert = await apiRequest(request, 'POST', '/api/reports/schedules', {
        token,
        data: {
          reportId: groupedId,
          name: `TC008 alert ${suffix}`,
          cadence: 'daily@07:00',
          timezone: 'UTC',
          recipients,
          runAs: 'owner',
          enabled: false,
          condition: { measure: 'entities', op: '>', value: 1000000, scope: 'any_group', notifyOnce: true, channels: ['email'] },
        },
      })
      expect(alert.status(), 'alert schedule create should return 201').toBe(201)
      const alertId = ((await alert.json()) as { id: string }).id
      scheduleIds.push(alertId)
      const schedules = await apiRequest(request, 'GET', '/api/reports/schedules?pageSize=100', { token })
      const listed = ((await schedules.json()) as { items: ScheduleItem[] }).items.find((item) => item.id === alertId)
      expect(listed?.condition).toMatchObject({ measure: 'entities', op: '>', scope: 'any_group', notifyOnce: true })
      const unknownMeasure = await apiRequest(request, 'POST', '/api/reports/schedules', {
        token,
        data: { reportId: groupedId, name: `TC008 bad ${suffix}`, cadence: 'daily@07:00', timezone: 'UTC', recipients, runAs: 'owner', enabled: false, condition: { measure: 'nope', op: '>', value: 1 } },
      })
      expect(unknownMeasure.status()).toBe(400)
      const onFlat = await apiRequest(request, 'POST', '/api/reports/schedules', {
        token,
        data: { reportId: flatId, name: `TC008 flat alert ${suffix}`, cadence: 'daily@07:00', timezone: 'UTC', recipients, runAs: 'owner', enabled: false, condition: { measure: 'entities', op: '>', value: 1 } },
      })
      expect(onFlat.status()).toBe(400)

      const removed = await apiRequest(request, 'DELETE', `/api/reports/snapshots?id=${snapshotId}`, { token })
      expect(removed.ok(), 'snapshot delete should succeed').toBe(true)
      snapshotId = null
    } finally {
      if (snapshotId) await apiRequest(request, 'DELETE', `/api/reports/snapshots?id=${snapshotId}`, { token })
      for (const id of scheduleIds) await deleteEntityByBody(request, token, '/api/reports/schedules', id)
      for (const id of reportIds.reverse()) await deleteEntityByBody(request, token, '/api/reports/reports', id)
    }
  })
})
