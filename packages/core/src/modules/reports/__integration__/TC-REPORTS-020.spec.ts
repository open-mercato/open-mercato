import { test, expect, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api'

/**
 * TC-REPORTS-020: background execution path used by the scale tiers (QA area "security-scale").
 *
 * The roadmap's 1M-row budgets rely on the async tier: heavy runs escalate to
 * `reports-async-execute`, exports stream in `reports-export-build`. These jobs run in the
 * queue worker process (`mercato queue worker`), outside Next.js.
 *
 *  - PERF-01 (fixed): the worker (and every `mercato reports …` CLI command, incl. `bench:run`)
 *    could not load the dataset registry (`import('@/.mercato/generated/reports-datasets.generated')`
 *    did not resolve outside Next.js): async exports failed with `export_failed`, async runs
 *    never left `running`, dashboard PDF tiles rendered "This tile could not be rendered."
 *  - PERF-03 (fixed): a run that threw before its `try` stayed `running`; later async requests
 *    for the same report + params were deduplicated onto that zombie until the daily reaper.
 */

type FolderItem = { id: string; kind: string; ownedByViewer?: boolean; parentFolderId: string | null }
type Execution = { status: string; error: string | null; rowCount: number | null; downloadUrl: string | null }

async function createReport(request: APIRequestContext, token: string, name: string): Promise<string> {
  const res = await apiRequest(request, 'GET', '/api/reports/folders?pageSize=100', { token })
  const root = ((await res.json()) as { items: FolderItem[] }).items.find((f) => f.kind === 'private' && f.ownedByViewer && !f.parentFolderId)
  expect(root).toBeTruthy()
  const created = await apiRequest(request, 'POST', '/api/reports/reports', {
    token,
    data: {
      folderId: root!.id,
      name,
      type: 'grouped',
      datasetId: 'customers.entities',
      definition: { type: 'grouped', fields: ['kind'], groupBy: ['kind'], measures: [{ field: 'id', aggregation: 'count' }], filters: [], sort: [] },
    },
  })
  expect(created.status(), await created.text()).toBe(201)
  return ((await created.json()) as { id: string }).id
}

async function waitForExecution(request: APIRequestContext, token: string, executionId: string, timeoutMs = 60_000): Promise<Execution> {
  const deadline = Date.now() + timeoutMs
  let last: Execution | null = null
  while (Date.now() < deadline) {
    const res = await apiRequest(request, 'GET', `/api/reports/executions/${executionId}`, { token })
    expect(res.status()).toBe(200)
    last = (await res.json()) as Execution
    if (['completed', 'failed', 'cancelled'].includes(last.status)) return last
    await new Promise((resolve) => setTimeout(resolve, 1000))
  }
  return last!
}

test.describe('TC-REPORTS-020: async tier and background exports', () => {
  test.setTimeout(180_000)

  // PERF-01
  test('an async CSV export completes and downloads', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const reportId = await createReport(request, token, `qa-sec-020-export ${Date.now().toString(36)}`)
    const started = await apiRequest(request, 'POST', `/api/reports/reports/${reportId}/export`, { token, data: { format: 'csv', mode: 'async' } })
    expect(started.status()).toBe(202)
    const { executionId } = (await started.json()) as { executionId: string }
    const execution = await waitForExecution(request, token, executionId)
    expect(execution.error, 'export error code').toBeNull()
    expect(execution.status).toBe('completed')
    const download = await apiRequest(request, 'GET', `/api/reports/executions/${executionId}/download`, { token })
    expect(download.status()).toBe(200)
    // The header row carries column labels (`kind` is labelled "Type"), not raw field keys.
    expect(await download.text()).toMatch(/^\uFEFF?Type,/)
  })

  // PERF-01, PERF-03
  test('an async run completes and a repeat request is not parked on a stuck execution', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const reportId = await createReport(request, token, `qa-sec-020-async ${Date.now().toString(36)}`)
    const first = await apiRequest(request, 'POST', `/api/reports/reports/${reportId}/run`, { token, data: { mode: 'async' } })
    expect(first.status()).toBe(202)
    const firstBody = (await first.json()) as { executionId: string; deduplicated: boolean }
    expect(firstBody.deduplicated).toBe(false)
    const execution = await waitForExecution(request, token, firstBody.executionId, 45_000)
    const second = await apiRequest(request, 'POST', `/api/reports/reports/${reportId}/run`, { token, data: { mode: 'async' } })
    const secondBody = (await second.json()) as { executionId: string; deduplicated: boolean }
    if (execution.status === 'running') {
      expect(secondBody.executionId, 'a repeat async run must not reuse an execution stuck in running').not.toBe(firstBody.executionId)
    }
    expect(execution.status, 'async run outcome').toBe('completed')
    const result = await apiRequest(request, 'GET', `/api/reports/executions/${firstBody.executionId}/result`, { token })
    expect(result.status()).toBe(200)
  })
})
