import { test, expect, request as playwrightRequest, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api'
import { deleteEntityByBody } from '@open-mercato/core/modules/core/__integration__/helpers/crmFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'

/**
 * TC-REPORTS-028b: execution limits that need an app started with small limits
 * (spec `.ai/specs/2026-12-02-reports-execution-tiers-and-preview.md`, exports spec for the file cap).
 *
 * Runs only with `OM_QA_SMALL_LIMITS=1` in the test process, against an app started with:
 *   OM_REPORTS_RUN_MAX_SCAN=100000 OM_REPORTS_INTERACTIVE_MAX_SCAN=100000 OM_REPORTS_SEQSCAN_WARN_ROWS=100000
 *   OM_REPORTS_RUN_TIMEOUT_MS=20 OM_REPORTS_TENANT_CONCURRENCY=1 OM_REPORTS_BUSY_WAIT_MS=1
 *   OM_REPORTS_ENCRYPTED_SORT_MAX_ROWS=3 OM_REPORTS_EXPORT_MAX_MB=0.002
 * and at least 500 000 orders in the admin organization
 * (`mercato reports bench:seed --tenant <t> --org <o> --orders 1000000 --other-orders 0 --lines 0`).
 * The S3 case also needs `OM_QA_S3=1`, S3Mock on 127.0.0.1:39000 and the app started with the S3 env
 * (see the QA notes); it switches the `privateAttachments` partition to `s3` and back.
 *
 *  1. Cost guard: a `run` over the scan budget escalates to an async run (202); an interactive preview
 *     answers as a sample (`meta.mode: "sample"`); a drilled run over budget answers `too_heavy`.
 *  2. Timeout: `POST /count` over the run budget answers 504 `report_timeout` and leaves no running statement.
 *  3. Concurrency: parallel previews over the tenant limit answer 429 `reports_busy` with `Retry-After`.
 *  4. A list sorted by an encrypted field over the cap answers 422 `encrypted_sort_too_large`.
 *  5. An export over `OM_REPORTS_EXPORT_MAX_MB` fails with `export_file_too_large`.
 *  6. (S3) a stored export downloads through a 302 to a signed URL that answers with content-length.
 */

type RunBody = { status?: string; mode?: string; reason?: string; rows?: unknown[]; meta?: Record<string, unknown>; executionId?: string; error?: { code?: string; reason?: string } }
type Execution = { status: string; error?: unknown }

test.describe('TC-REPORTS-028b: limits under a small-limit app', () => {
  test.skip(process.env.OM_QA_SMALL_LIMITS !== '1', 'needs an app started with small limits (see the file header)')
  test.describe.configure({ timeout: 180_000, retries: 0 })
  const source = `qa-limits-028b-${Date.now().toString(36)}`
  let request: APIRequestContext
  let token = ''
  let folderId = ''
  const reportIds: string[] = []

  async function createReport(name: string, datasetId: string, definition: Record<string, unknown>): Promise<string> {
    const response = await apiRequest(request, 'POST', '/api/reports/reports', {
      token,
      data: { folderId, name: `TC028b ${name} ${source}`, type: definition.type, datasetId, definition },
    })
    expect(response.status(), `create ${name}: ${await response.text()}`).toBe(201)
    const id = ((await response.json()) as { id: string }).id
    reportIds.push(id)
    return id
  }

  async function run(id: string, body: Record<string, unknown> = {}) {
    const response = await apiRequest(request, 'POST', `/api/reports/reports/${id}/run`, { token, data: { mode: 'sync', ...body } })
    return { status: response.status(), body: (await response.json().catch(() => ({}))) as RunBody }
  }

  async function waitForExecution(executionId: string, timeoutMs = 90_000): Promise<Execution> {
    let last: Execution = { status: 'unknown' }
    await expect
      .poll(async () => {
        const response = await apiRequest(request, 'GET', `/api/reports/executions/${executionId}`, { token })
        last = (await response.json()) as Execution
        return ['completed', 'failed', 'cancelled'].includes(last.status)
      }, { timeout: timeoutMs, intervals: [1_000, 2_000] })
      .toBe(true)
    return last
  }

  const ordersByStatus = (alias = 'n') => ({
    type: 'grouped',
    fields: ['status'],
    groupBy: ['status'],
    measures: [{ field: 'id', aggregation: 'count', alias }],
    filters: [],
    sort: [],
  })

  test.beforeAll(async () => {
    request = await playwrightRequest.newContext({ baseURL: process.env.BASE_URL || 'http://localhost:3000' })
    token = await getAuthToken(request)
    const folders = await apiRequest(request, 'GET', '/api/reports/folders?pageSize=100', { token })
    const items = ((await folders.json()) as { items: Array<{ id: string; kind: string; ownedByViewer?: boolean }> }).items
    folderId = items.find((folder) => folder.kind === 'private' && folder.ownedByViewer)!.id
    const orders = await withClient((client) => client.query<{ n: string }>('select count(*)::text as n from sales_orders where deleted_at is null'))
    expect(Number(orders.rows[0].n), 'bench:seed orders are loaded').toBeGreaterThan(500_000)
  })

  test.afterAll(async () => {
    for (const id of reportIds) await deleteEntityByBody(request, token, '/api/reports/reports', id)
    await request.dispose()
  })

  test('cost guard: run escalates to async, interactive answers a sample, a drill over budget is too_heavy', async () => {
    const id = await createReport('guard', 'sales.orders', ordersByStatus())
    const escalated = await run(id)
    expect(escalated.status, JSON.stringify(escalated.body)).toBe(202)
    expect(escalated.body.mode).toBe('async')
    expect(['scan_rows', 'seq_scan', 'timeout']).toContain(escalated.body.reason)
    const execution = await waitForExecution(escalated.body.executionId!)
    expect(execution.status, JSON.stringify(execution)).toBe('completed')

    const preview = await apiRequest(request, 'POST', '/api/reports/preview', {
      token,
      data: { datasetId: 'sales.orders', definition: ordersByStatus('sampled') },
    })
    expect(preview.status()).toBe(200)
    const previewBody = (await preview.json()) as RunBody
    expect(previewBody.meta?.mode, JSON.stringify(previewBody.meta)).toBe('sample')

    const drilled = await run(id, { drill: [{ field: 'status', op: 'eq', value: 'draft' }] })
    expect(drilled.status).toBe(200)
    expect(drilled.body.status).toBe('too_heavy')
    expect(drilled.body.meta?.drilled).toBe(true)
  })

  test('count over the run budget answers 504 and leaves no running statement', async () => {
    const id = await createReport('count', 'sales.orders', { type: 'flat_list', fields: ['id', 'order_number'], filters: [], sort: [] })
    const count = await apiRequest(request, 'POST', `/api/reports/reports/${id}/count`, { token, data: {} })
    expect(count.status(), await count.text()).toBe(504)
    expect(JSON.stringify(await count.json())).toContain('report_timeout')
    await expect
      .poll(
        async () =>
          (
            await withClient((client) =>
              client.query<{ n: string }>(
                `select count(*)::text as n from pg_stat_activity
                  where state = 'active' and query ilike '%sales_orders%' and query not ilike '%pg_stat_activity%'
                    and now() - query_start > interval '1 second'`,
              ),
            )
          ).rows[0].n,
        { timeout: 5_000 },
      )
      .toBe('0')
  })

  test('parallel previews over the tenant limit answer 429 reports_busy with Retry-After', async () => {
    const responses = await Promise.all(
      Array.from({ length: 8 }, (_, index) =>
        apiRequest(request, 'POST', '/api/reports/preview', { token, data: { datasetId: 'sales.orders', definition: ordersByStatus(`busy_${index}`) } }),
      ),
    )
    const busy = responses.filter((response) => response.status() === 429)
    expect(busy.length, `statuses: ${responses.map((response) => response.status()).join(',')}`).toBeGreaterThan(0)
    expect(Number(busy[0].headers()['retry-after'])).toBeGreaterThan(0)
    expect(JSON.stringify(await busy[0].json())).toContain('reports_busy')
  })

  test('a list sorted by an encrypted field over the cap answers 422', async () => {
    const id = await createReport('enc-sort', 'customers.entities', {
      type: 'flat_list',
      fields: ['id', 'display_name'],
      filters: [],
      sort: [{ field: 'display_name', dir: 'asc' }],
    })
    const sorted = await run(id, { tier: 'interactive' })
    expect(sorted.status, JSON.stringify(sorted.body)).toBe(422)
    expect(JSON.stringify(sorted.body)).toContain('encrypted_sort_too_large')
  })

  test('an export over OM_REPORTS_EXPORT_MAX_MB fails with export_file_too_large', async () => {
    const id = await createReport('export-cap', 'sales.orders', { type: 'flat_list', fields: ['id', 'order_number'], filters: [], sort: [] })
    const started = await apiRequest(request, 'POST', `/api/reports/reports/${id}/export`, { token, data: { format: 'csv', mode: 'async' } })
    expect(started.status()).toBe(202)
    const { executionId } = (await started.json()) as { executionId: string }
    const execution = await waitForExecution(executionId, 150_000)
    expect(execution.status).toBe('failed')
    expect(JSON.stringify(execution.error)).toContain('export_file_too_large')
  })

  test('S3: a stored export downloads through a 302 to a signed URL with content-length', async () => {
    test.skip(process.env.OM_QA_S3 !== '1', 'needs S3Mock and the S3 env')
    const previous = await withClient((client) =>
      client.query<{ storage_driver: string }>(`select storage_driver from attachment_partitions where code = 'privateAttachments'`),
    )
    await withClient((client) => client.query(`update attachment_partitions set storage_driver = 's3' where code = 'privateAttachments'`))
    try {
      // One status group: a few bytes, far below the 2 KB export cap.
      const id = await createReport('s3', 'sales.orders', { type: 'summary', measures: [{ field: 'id', aggregation: 'count', alias: 'n' }], filters: [] })
      const started = await apiRequest(request, 'POST', `/api/reports/reports/${id}/export`, { token, data: { format: 'csv', mode: 'async' } })
      expect(started.status()).toBe(202)
      const { executionId } = (await started.json()) as { executionId: string }
      const execution = await waitForExecution(executionId)
      expect(execution.status, JSON.stringify(execution)).toBe('completed')
      const download = await request.fetch(`/api/reports/executions/${executionId}/download`, {
        headers: { Authorization: `Bearer ${token}` },
        maxRedirects: 0,
      })
      expect(download.status()).toBe(302)
      expect(download.headers()['cache-control']).toContain('no-store')
      const location = download.headers().location
      expect(location).toContain('X-Amz-Signature')
      const file = await request.fetch(location)
      expect(file.status()).toBe(200)
      expect(Number(file.headers()['content-length'])).toBeGreaterThan(0)
      expect(file.headers()['content-disposition']).toContain('attachment')
    } finally {
      await withClient((client) =>
        client.query(`update attachment_partitions set storage_driver = $1 where code = 'privateAttachments'`, [previous.rows[0]?.storage_driver ?? 'local']),
      )
    }
  })
})
