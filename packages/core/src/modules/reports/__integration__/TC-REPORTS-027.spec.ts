import { test, expect, type APIRequestContext } from '@playwright/test'
import { login } from '@open-mercato/core/modules/core/__integration__/helpers/auth'
import { apiRequest, getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api'
import { deleteEntityByBody } from '@open-mercato/core/modules/core/__integration__/helpers/crmFixtures'
import { withClient } from '@open-mercato/core/modules/core/__integration__/helpers/dbFixtures'
import { reportsRowTenantId, tickExecutionsPrune, tickScheduleRunner } from './helpers/schedulerTicks'

/**
 * TC-REPORTS-027: reporting snapshots captured for real by a "Reports schedule
 * runner" tick and the `reports-snapshot-capture` worker. The ephemeral app runs no
 * scheduler, so the test sends the ticks the scheduler would send (`helpers/schedulerTicks.ts`).
 *
 *  1. "Capture now" stores one row per group (rows are encrypted at rest, so
 *     they are read back through the snapshot dataset).
 *  1b. An FK group with a label join (seeded activities by customer) is stored
 *     as the customer's display name, as the live run labels it, not the uuid.
 *  2. A second capture appends; a trend report over the snapshot dataset sums
 *     both captures.
 *  3. Buckets on a snapshot dataset answer 422 `dataset_not_aggregatable`; the
 *     body names the reason `snapshot_unsupported`.
 *  4. The prune job deletes rows older than the snapshot's retention and keeps
 *     the fresh ones.
 *  5. Snapshot list UI: Capture now, Disable / Enable, Build trend report, Delete.
 */

type FolderItem = { id: string; kind: string; ownedByViewer?: boolean }
type SnapshotItem = {
  id: string
  datasetId: string
  name: string
  enabled: boolean
  nextRunAt: string | null
  lastRunAt: string | null
  lastRowCount: number | null
  lastError: string | null
}

const CAPTURE_TIMEOUT = 200_000
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function jwtSubject(token: string): string {
  return (JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8')) as { sub: string }).sub
}

/** Stored row count (rows are encrypted at rest, so only the count is read from the database). */
async function storedCount(snapshotId: string): Promise<number> {
  return withClient(async (client) => {
    const result = await client.query<{ n: string }>('select count(*) as n from reports_snapshot_rows where snapshot_id = $1', [snapshotId])
    return Number(result.rows[0].n)
  })
}

test.describe.serial('TC-REPORTS-027: snapshots captured for real', () => {
  test.describe.configure({ timeout: 300_000, retries: 0 })
  const source = `qa027-${Date.now().toString(36)}`
  let request: APIRequestContext
  let admin = ''
  let adminId = ''
  let reportId = ''
  let trendId = ''
  let snapshotId = ''
  let datasetId = ''
  let uiSnapshotId = ''
  const uiSnapshotName = `TC027 ui ${source}`
  const dealIds: string[] = []
  let activityReportId = ''
  let fkSnapshotId = ''
  let folderId = ''

  async function getSnapshot(id: string): Promise<SnapshotItem | undefined> {
    const response = await apiRequest(request, 'GET', `/api/reports/snapshots?reportId=${reportId}&pageSize=100`, { token: admin })
    expect(response.ok()).toBe(true)
    return ((await response.json()) as { items: SnapshotItem[] }).items.find((item) => item.id === id)
  }

  /** Stored rows, decrypted, read through the snapshot dataset as a flat list. */
  async function datasetRows(): Promise<Array<Record<string, unknown>>> {
    const response = await apiRequest(request, 'POST', '/api/reports/preview', {
      token: admin,
      data: { datasetId, definition: { type: 'flat_list', fields: ['snapshot_at', 'owner_user_id', 'deals', 'amount'], filters: [], sort: [] } },
    })
    expect(response.ok(), await response.text()).toBe(true)
    return ((await response.json()) as { rows: Array<Record<string, unknown>> }).rows
  }

  /** Send one runner tick, then wait until the snapshot has a capture newer than `since`. */
  async function waitForCapture(id: string, since: Date): Promise<SnapshotItem> {
    await tickScheduleRunner(await reportsRowTenantId('reports_snapshots', id))
    await expect
      .poll(async () => {
        const item = await getSnapshot(id)
        return item?.lastRunAt ? new Date(item.lastRunAt).getTime() >= since.getTime() - 1_000 : false
      }, { timeout: CAPTURE_TIMEOUT, intervals: [5_000] })
      .toBe(true)
    return (await getSnapshot(id))!
  }

  async function captureNow(id: string): Promise<SnapshotItem> {
    const since = new Date()
    const response = await apiRequest(request, 'PUT', '/api/reports/snapshots', { token: admin, data: { id, captureNow: true } })
    expect(response.ok(), 'captureNow').toBe(true)
    return waitForCapture(id, since)
  }

  async function createSnapshot(name: string): Promise<{ id: string; datasetId: string }> {
    const response = await apiRequest(request, 'POST', '/api/reports/snapshots', {
      token: admin,
      data: { reportId, name, cadence: 'daily@04:00', timezone: 'UTC', retentionDays: 1 },
    })
    expect(response.status(), await response.text()).toBe(201)
    return (await response.json()) as { id: string; datasetId: string }
  }

  test.beforeAll(async ({ playwright }) => {
    request = await playwright.request.newContext({ baseURL: process.env.BASE_URL ?? 'http://127.0.0.1:5001' })
    admin = await getAuthToken(request, 'admin')
    adminId = jwtSubject(admin)
    for (const value of [100, 200, 300]) {
      const response = await apiRequest(request, 'POST', '/api/customers/deals', {
        token: admin,
        data: { title: `TC027 ${value}`, source, status: 'open', valueAmount: value, valueCurrency: 'USD', ownerUserId: adminId },
      })
      expect(response.ok(), 'deal fixture').toBe(true)
      dealIds.push(((await response.json()) as { id: string }).id)
    }
    const folders = await apiRequest(request, 'GET', '/api/reports/folders?pageSize=100', { token: admin })
    folderId = ((await folders.json()) as { items: FolderItem[] }).items.find((f) => f.kind === 'private' && f.ownedByViewer)!.id
    const report = await apiRequest(request, 'POST', '/api/reports/reports', {
      token: admin,
      data: {
        folderId,
        name: `TC027 by owner ${source}`,
        type: 'grouped',
        datasetId: 'customers.deals',
        definition: {
          type: 'grouped',
          fields: ['owner_user_id'],
          groupBy: ['owner_user_id'],
          measures: [{ field: 'id', aggregation: 'count', alias: 'deals' }, { field: 'value_amount', aggregation: 'sum', alias: 'amount' }],
          filters: [{ kind: 'literal', field: 'source', op: 'eq', value: source }],
          sort: [],
        },
      },
    })
    expect(report.status()).toBe(201)
    reportId = ((await report.json()) as { id: string }).id
  })

  test.afterAll(async () => {
    for (const id of [snapshotId, uiSnapshotId, fkSnapshotId]) if (id) await deleteEntityByBody(request, admin, '/api/reports/snapshots', id).catch(() => undefined)
    for (const id of [trendId, reportId, activityReportId]) if (id) await deleteEntityByBody(request, admin, '/api/reports/reports', id).catch(() => undefined)
    for (const id of dealIds) await deleteEntityByBody(request, admin, '/api/customers/deals', id).catch(() => undefined)
    await request.dispose()
  })

  test('capture now stores one row per group', async () => {
    const created = await createSnapshot(`TC027 snapshot ${source}`)
    snapshotId = created.id
    datasetId = created.datasetId
    const item = await captureNow(snapshotId)
    expect(item.lastRowCount).toBe(1)
    expect(item.lastError).toBeNull()
    expect(await storedCount(snapshotId)).toBe(1)
    const rows = await datasetRows()
    expect(rows).toHaveLength(1)
    const row = rows[0]
    expect(Number(row.deals)).toBe(3)
    expect(Number(row.amount)).toBe(600)
    // customers.deals.owner_user_id resolves to the user's name, else the email (labelSource);
    // FK group keys are stored as their display label.
    expect(row.owner_user_id).toBe('admin@acme.com')
  })

  test('an FK group with a label join is stored as its display label', async () => {
    // Seeded activities (customer_activities) grouped by their customer: `entity_id` joins
    // customers.entities with labelField display_name, so the live run carries meta.fkLabels.
    const definition = {
      type: 'grouped',
      fields: ['entity_id'],
      groupBy: ['entity_id'],
      measures: [{ field: 'id', aggregation: 'count', alias: 'n' }],
      filters: [],
      sort: [],
    }
    const live = await apiRequest(request, 'POST', '/api/reports/preview', { token: admin, data: { datasetId: 'customers.activities', definition } })
    expect(live.ok(), await live.text()).toBe(true)
    const liveBody = (await live.json()) as { rows: Array<{ entity_id: string }>; meta: { fkLabels?: Record<string, string> } }
    const labels = liveBody.meta.fkLabels ?? {}
    expect(liveBody.rows.length, 'seeded activities exist').toBeGreaterThan(0)
    const expected = liveBody.rows.map((row) => labels[row.entity_id] ?? row.entity_id).sort()
    expect(expected.some((value) => !UUID.test(value)), 'the live run resolves at least one label').toBe(true)

    const report = await apiRequest(request, 'POST', '/api/reports/reports', {
      token: admin,
      data: { folderId, name: `TC027 activities by customer ${source}`, type: 'grouped', datasetId: 'customers.activities', definition },
    })
    expect(report.status(), await report.text()).toBe(201)
    activityReportId = ((await report.json()) as { id: string }).id
    const created = await apiRequest(request, 'POST', '/api/reports/snapshots', {
      token: admin,
      data: { reportId: activityReportId, name: `TC027 fk ${source}`, cadence: 'daily@04:00', timezone: 'UTC' },
    })
    expect(created.status(), await created.text()).toBe(201)
    const fk = (await created.json()) as { id: string; datasetId: string }
    fkSnapshotId = fk.id
    expect((await apiRequest(request, 'PUT', '/api/reports/snapshots', { token: admin, data: { id: fkSnapshotId, captureNow: true } })).ok()).toBe(true)
    await tickScheduleRunner(await reportsRowTenantId('reports_snapshots', fkSnapshotId))
    await expect
      .poll(async () => storedCount(fkSnapshotId), { timeout: CAPTURE_TIMEOUT, intervals: [5_000] })
      .toBe(expected.length)
    const preview = await apiRequest(request, 'POST', '/api/reports/preview', {
      token: admin,
      data: { datasetId: fk.datasetId, definition: { type: 'flat_list', fields: ['entity_id', 'n'], filters: [], sort: [] } },
    })
    expect(preview.ok(), await preview.text()).toBe(true)
    const stored = ((await preview.json()) as { rows: Array<{ entity_id: string }> }).rows.map((row) => row.entity_id).sort()
    expect(stored, 'FK groups are stored as their labels').toEqual(expected)
  })

  test('a second capture appends and the trend report sums both captures', async () => {
    await captureNow(snapshotId)
    expect(await storedCount(snapshotId)).toBe(2)

    const trend = await apiRequest(request, 'POST', '/api/reports/reports', {
      token: admin,
      data: {
        folderId,
        name: `TC027 trend ${source}`,
        type: 'grouped',
        datasetId,
        definition: {
          type: 'grouped',
          fields: ['snapshot_at', 'deals'],
          groupBy: ['snapshot_at'],
          granularity: { snapshot_at: 'day' },
          measures: [{ field: 'deals', aggregation: 'sum', alias: 'total' }],
          filters: [],
          sort: [{ field: 'snapshot_at', dir: 'asc' }],
        },
      },
    })
    expect(trend.status(), await trend.text()).toBe(201)
    trendId = ((await trend.json()) as { id: string }).id
    const run = await apiRequest(request, 'POST', `/api/reports/reports/${trendId}/run`, { token: admin, data: { mode: 'sync', tier: 'run' } })
    expect(run.ok(), await run.text()).toBe(true)
    const rows = ((await run.json()) as { rows: Array<Record<string, unknown>> }).rows
    const detail = rows.filter((row) => row._level === undefined || row._level === 0)
    expect(detail).toHaveLength(1)
    expect(Number(detail[0].total)).toBe(6)
  })

  const bucketPreview = () =>
    apiRequest(request, 'POST', '/api/reports/preview', {
      token: admin,
      data: {
        datasetId,
        definition: {
          type: 'grouped',
          fields: ['size'],
          groupBy: ['size'],
          measures: [{ field: 'deals', aggregation: 'sum', alias: 'n' }],
          buckets: [{ alias: 'size', field: 'deals', kind: 'ranges', ranges: [{ upTo: 1, label: 'small' }], otherLabel: 'large' }],
          filters: [],
          sort: [],
        },
      },
    })

  test('buckets on a snapshot dataset answer 422 dataset_not_aggregatable', async () => {
    const response = await bucketPreview()
    expect(response.status()).toBe(422)
    const body = (await response.json()) as { error: { code: string; message: string } }
    expect(body.error.code).toBe('dataset_not_aggregatable')
    expect(body.error.message).toContain('not supported on snapshot datasets')
  })

  test('the 422 names its reason snapshot_unsupported', async () => {
    const response = await bucketPreview()
    const body = (await response.json()) as { error: { reason?: string } }
    expect(body.error.reason).toBe('snapshot_unsupported')
  })

  test('the prune job deletes rows older than the retention and keeps fresh ones', async () => {
    await withClient(async (client) => {
      const fresh = await client.query<{ tenant_id: string; organization_id: string }>(
        'select tenant_id, organization_id from reports_snapshot_rows where snapshot_id = $1 limit 1',
        [snapshotId],
      )
      const scope = fresh.rows[0]
      await client.query(
        `insert into reports_snapshot_rows (id, tenant_id, organization_id, snapshot_id, snapshot_at, row_json, created_at)
         values (gen_random_uuid(), $1, $2, $3, now() - interval '3 days', '{"deals": 99}'::jsonb, now() - interval '3 days')`,
        [scope.tenant_id, scope.organization_id, snapshotId],
      )
    })
    expect(await storedCount(snapshotId)).toBe(3)
    // Run the daily prune job now instead of at 03:17.
    await tickExecutionsPrune(await reportsRowTenantId('reports_snapshots', snapshotId))
    await expect.poll(async () => storedCount(snapshotId), { timeout: 120_000, intervals: [3_000] }).toBe(2)
    expect((await datasetRows()).map((row) => Number(row.deals))).toEqual([3, 3])
  })

  test('snapshot list UI: capture now, disable, enable, build trend report, delete', async ({ page }) => {
    uiSnapshotId = (await createSnapshot(uiSnapshotName)).id
    await login(page, 'admin')
    await page.goto('/backend/reports/snapshots')
    const row = page.getByRole('row', { name: new RegExp(uiSnapshotName) })
    await expect(row).toBeVisible({ timeout: 30_000 })
    const action = async (label: string | RegExp) => {
      await row.getByRole('button', { name: 'Open actions' }).click()
      await page.getByRole('menuitem', { name: label }).click()
    }

    const since = new Date()
    await action('Capture now')
    await expect(page.getByText('Capture queued; it runs within a minute.')).toBeVisible()
    const captured = await waitForCapture(uiSnapshotId, since)
    expect(captured.lastRowCount).toBe(1)
    await page.reload()
    await expect(row).toContainText('1 rows', { timeout: 30_000 })

    await action('Disable')
    await expect(row).toContainText('Off')
    expect((await getSnapshot(uiSnapshotId))?.enabled).toBe(false)
    expect((await getSnapshot(uiSnapshotId))?.nextRunAt).toBeNull()
    await action('Enable')
    await expect(row).toContainText('On')
    const enabled = await getSnapshot(uiSnapshotId)
    expect(enabled?.enabled).toBe(true)
    expect(enabled?.nextRunAt).toBeTruthy()

    await action('Build trend report')
    await expect(page).toHaveURL(new RegExp(`/backend/reports/new\\?datasetId=${encodeURIComponent(`reports.snapshot_${uiSnapshotId.replace(/-/g, '')}`)}`))
    await page.goBack()

    await expect(row).toBeVisible({ timeout: 30_000 })
    await action('Delete')
    await page.getByRole('alertdialog').getByRole('button', { name: /Delete|Confirm/ }).click()
    await expect(page.getByText('Snapshot deleted.')).toBeVisible()
    await expect(row).toHaveCount(0)
    expect(await getSnapshot(uiSnapshotId)).toBeUndefined()
    uiSnapshotId = ''
  })
})
