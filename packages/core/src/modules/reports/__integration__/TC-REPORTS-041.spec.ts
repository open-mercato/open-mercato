import { test, expect, type APIRequestContext } from '@playwright/test'
import { login } from '@open-mercato/core/modules/core/__integration__/helpers/auth'
import { apiRequest, getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api'
import {
  createPipelineFixture,
  createPipelineStageFixture,
  deleteEntityByBody,
} from '@open-mercato/core/helpers/integration/crmFixtures'

/**
 * TC-REPORTS-041: defined enum order (spec `2026-12-11-reports-review-feedback-round-2.md` #4).
 *
 *  1. Deals grouped by pipeline stage come back in the pipeline's stage order (not A–Z)
 *     when the report has no sort.
 *  2. An explicit ascending sort wins (A–Z); `dir: 'defined'` restores the stage order.
 *  3. Reordering the stages changes the next run's order (resolved per run, org-scoped).
 *  4. The Filters & Sorting tab offers "Defined order" for the stage group key.
 */

type Row = Record<string, unknown>
type FolderItem = { id: string; kind: string; ownedByViewer?: boolean }

const stamp = Date.now().toString(36)
const source = `qa-order-041-${stamp}`
const STAGES = [
  { label: `Zulu ${stamp}`, order: 0 },
  { label: `Alpha ${stamp}`, order: 1 },
  { label: `Mike ${stamp}`, order: 2 },
]

test.describe('TC-REPORTS-041: defined enum order', () => {
  test.describe.configure({ timeout: 180_000, retries: 0 })
  let token = ''
  let folderId = ''
  let pipelineId: string | null = null
  const stageIds: string[] = []
  const dealIds: string[] = []
  const reportIds: string[] = []

  const SRC = () => ({ kind: 'literal', field: 'source', op: 'eq', value: source })
  const grouped = (sort: Array<{ field: string; dir: string }>) => ({
    type: 'grouped',
    fields: [],
    groupBy: ['pipeline_stage'],
    measures: [{ field: 'id', aggregation: 'count', alias: 'deals' }],
    filters: [SRC()],
    sort,
  })

  async function previewStages(request: APIRequestContext, sort: Array<{ field: string; dir: string }>): Promise<string[]> {
    const response = await apiRequest(request, 'POST', '/api/reports/preview', {
      token,
      data: { datasetId: 'customers.deals', definition: grouped(sort) },
    })
    expect(response.status(), await response.text()).toBe(200)
    const body = (await response.json()) as { rows?: Row[] }
    return (body.rows ?? []).map((row) => String(row.pipeline_stage))
  }

  test.beforeAll(async ({ request }) => {
    token = await getAuthToken(request)
    const folders = await apiRequest(request, 'GET', '/api/reports/folders?pageSize=100', { token })
    folderId = ((await folders.json()) as { items: FolderItem[] }).items.find((f) => f.kind === 'private' && f.ownedByViewer)!.id
    pipelineId = await createPipelineFixture(request, token, { name: `TC041 pipeline ${stamp}` })
    for (const stage of STAGES) stageIds.push(await createPipelineStageFixture(request, token, { pipelineId, label: stage.label, order: stage.order }))
    for (const [index, stageId] of stageIds.entries()) {
      const response = await apiRequest(request, 'POST', '/api/customers/deals', {
        token,
        data: { title: `TC041 deal ${index} ${stamp}`, source, pipelineId, pipelineStageId: stageId, valueAmount: 100, valueCurrency: 'USD' },
      })
      expect(response.ok(), await response.text()).toBe(true)
      dealIds.push(((await response.json()) as { id: string }).id)
    }
  })

  test.afterAll(async ({ request }) => {
    try {
      for (const id of reportIds) await deleteEntityByBody(request, token, '/api/reports/reports', id)
      for (const id of dealIds) await deleteEntityByBody(request, token, '/api/customers/deals', id)
      for (const id of stageIds) await deleteEntityByBody(request, token, '/api/customers/pipeline-stages', id)
    } finally {
      await deleteEntityByBody(request, token, '/api/customers/pipelines', pipelineId)
    }
  })

  test('groups follow the stage order; an explicit sort wins; defined restores it', async ({ request }) => {
    const labels = STAGES.map((stage) => stage.label)
    expect(await previewStages(request, [])).toEqual(labels)
    expect(await previewStages(request, [{ field: 'pipeline_stage', dir: 'asc' }])).toEqual([...labels].sort((a, b) => a.localeCompare(b)))
    expect(await previewStages(request, [{ field: 'pipeline_stage', dir: 'defined' }])).toEqual(labels)
    expect(await previewStages(request, [{ field: 'deals', dir: 'desc' }, { field: 'pipeline_stage', dir: 'defined' }])).toEqual(labels)
  })

  test('reordering the stages changes the next run', async ({ request }) => {
    const reorder = await apiRequest(request, 'POST', '/api/customers/pipeline-stages/reorder', {
      token,
      data: { stages: [{ id: stageIds[2], order: 0 }, { id: stageIds[0], order: 1 }, { id: stageIds[1], order: 2 }] },
    })
    expect(reorder.ok(), await reorder.text()).toBe(true)
    expect(await previewStages(request, [])).toEqual([STAGES[2].label, STAGES[0].label, STAGES[1].label])
  })

  test('a saved report keeps dir "defined" and the sort editor offers it', async ({ page, request }) => {
    const created = await apiRequest(request, 'POST', '/api/reports/reports', {
      token,
      data: { folderId, name: `TC041 stages ${stamp}`, type: 'grouped', datasetId: 'customers.deals', definition: grouped([{ field: 'pipeline_stage', dir: 'defined' }]) },
    })
    expect(created.status(), await created.text()).toBe(201)
    const reportId = ((await created.json()) as { id: string }).id
    reportIds.push(reportId)
    const run = await apiRequest(request, 'POST', `/api/reports/reports/${reportId}/run`, { token, data: { mode: 'sync' } })
    expect(run.status()).toBe(200)
    const rows = ((await run.json()) as { rows?: Row[] }).rows ?? []
    expect(rows.map((row) => row.pipeline_stage)).toEqual([STAGES[2].label, STAGES[0].label, STAGES[1].label])

    await login(page, 'admin')
    await page.goto(`/backend/reports/${reportId}?view=configure`)
    await page.getByRole('combobox', { name: 'Report type' }).waitFor()
    await page.getByRole('tab', { name: /Filters & Sorting/ }).click()
    const direction = page.getByTestId('reports-sort-row').first().getByRole('combobox', { name: 'Direction' })
    await expect(direction).toHaveValue('defined')
    await expect(direction.getByRole('option', { name: 'Defined order' })).toHaveCount(1)
    await expect(page.getByTestId('reports-sort-enum-order')).toBeVisible()
  })
})
