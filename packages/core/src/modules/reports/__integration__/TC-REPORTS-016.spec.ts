import { test, expect, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api'
import { deleteEntityByBody } from '@open-mercato/core/modules/core/__integration__/helpers/crmFixtures'

/**
 * TC-REPORTS-016: execution tiers, paging, cache and materialisation
 * (spec 3, `.ai/specs/2026-12-02-reports-execution-tiers-and-preview.md`).
 *
 *  1. Keyset paging terminates and returns every row exactly once, also when sorting by an encrypted field.
 *  2. `POST /count` answers the exact total.
 *  3. The result cache serves a repeated identical run (`meta.cached: true`).
 *  4. An explicit async run (`mode: 'async'`) reaches a terminal status; a later identical request is not
 *     deduplicated onto a dead execution.
 *  5. Materialisation status never exposes ciphertext in `lastError`.
 */
type FolderItem = { id: string; kind: string; ownedByViewer?: boolean }
type RunBody = { rows: Array<Record<string, unknown>>; total: number; meta: { nextCursor?: string; cached?: boolean } }

async function pageAll(request: APIRequestContext, token: string, reportId: string, pageSize: number) {
  const ids: string[] = []
  let cursor: string | undefined
  let pages = 0
  let firstTotal: number | null = null
  for (;;) {
    const response = await apiRequest(request, 'POST', `/api/reports/reports/${reportId}/run`, {
      token,
      data: { tier: 'run', pageSize, ...(cursor ? { cursor } : {}) },
    })
    expect(response.ok()).toBe(true)
    const body = (await response.json()) as RunBody
    if (firstTotal === null) firstTotal = body.total
    pages += 1
    ids.push(...body.rows.map((row) => String(row.id)))
    cursor = body.meta.nextCursor
    if (!cursor || pages > 60) break
  }
  return { ids, pages, total: firstTotal ?? 0 }
}

test.describe('TC-REPORTS-016: execution tiers, paging, cache, materialisation', () => {
  test('keyset paging, count, cache, async run, materialisation status', async ({ request }) => {
    test.setTimeout(180_000)
    const token = await getAuthToken(request)
    const folders = await apiRequest(request, 'GET', '/api/reports/folders?pageSize=100', { token })
    const myRoot = ((await folders.json()) as { items: FolderItem[] }).items.find((f) => f.kind === 'private' && f.ownedByViewer)
    expect(myRoot).toBeTruthy()
    const suffix = Date.now().toString(36)
    const reportIds: string[] = []
    const createReport = async (name: string, type: string, definition: Record<string, unknown>) => {
      const response = await apiRequest(request, 'POST', '/api/reports/reports', {
        token,
        data: { folderId: myRoot!.id, name: `qa-deliv TC016 ${name} ${suffix}`, type, datasetId: 'customers.entities', definition },
      })
      expect(response.status(), `${name} report create`).toBe(201)
      const id = ((await response.json()) as { id: string }).id
      reportIds.push(id)
      return id
    }

    try {
      // 1. Keyset paging.
      const byKind = await createReport('by kind', 'flat_list', { type: 'flat_list', fields: ['id', 'kind'], filters: [], sort: [{ field: 'kind', dir: 'asc' }] })
      const kindPages = await pageAll(request, token, byKind, 5)
      expect(new Set(kindPages.ids).size).toBe(kindPages.ids.length)
      expect(kindPages.ids.length).toBe(kindPages.total)

      const byName = await createReport('by name', 'flat_list', { type: 'flat_list', fields: ['id', 'display_name'], filters: [], sort: [{ field: 'display_name', dir: 'asc' }] })
      const namePages = await pageAll(request, token, byName, 5)
      expect(namePages.pages, 'paging must terminate').toBeLessThan(60)
      expect(new Set(namePages.ids).size, 'no row may repeat across pages').toBe(namePages.ids.length)
      expect(namePages.ids.length).toBe(kindPages.total)

      // 2. Count all.
      const count = await apiRequest(request, 'POST', `/api/reports/reports/${byKind}/count`, { token, data: {} })
      expect(count.ok()).toBe(true)
      expect(((await count.json()) as { total: number }).total).toBe(kindPages.total)

      // 3. Result cache.
      const grouped = await createReport('grouped', 'grouped', {
        type: 'grouped',
        fields: ['kind'],
        groupBy: ['kind'],
        measures: [{ field: 'id', aggregation: 'count', alias: 'n' }],
        filters: [],
        sort: [],
      })
      const first = await apiRequest(request, 'POST', `/api/reports/reports/${grouped}/run`, { token, data: { tier: 'run' } })
      expect(first.ok()).toBe(true)
      const second = await apiRequest(request, 'POST', `/api/reports/reports/${grouped}/run`, { token, data: { tier: 'run' } })
      expect(((await second.json()) as RunBody).meta.cached, 'second identical run should be served from cache').toBe(true)

      // 4. Async run reaches a terminal status.
      const params = { qa: suffix }
      const dispatched = await apiRequest(request, 'POST', `/api/reports/reports/${byKind}/run`, { token, data: { mode: 'async', params } })
      expect(dispatched.status()).toBe(202)
      const { executionId } = (await dispatched.json()) as { executionId: string }
      let status = 'pending'
      const started = Date.now()
      while (!['completed', 'failed', 'cancelled'].includes(status) && Date.now() - started < 45_000) {
        await new Promise((resolve) => setTimeout(resolve, 1000))
        status = ((await (await apiRequest(request, 'GET', `/api/reports/executions/${executionId}`, { token })).json()) as { status: string }).status
      }
      expect(status, 'async run should finish').toBe('completed')
      const again = await apiRequest(request, 'POST', `/api/reports/reports/${byKind}/run`, { token, data: { mode: 'async', params } })
      const againBody = (await again.json()) as { executionId: string; deduplicated: boolean }
      expect(againBody.deduplicated).toBe(false)

      // 5. Materialisation status.
      const put = await apiRequest(request, 'PUT', `/api/reports/reports/${grouped}/materialization`, {
        token,
        data: { id: grouped, policy: { refreshPolicy: 'interval', intervalMinutes: 15 } },
      })
      expect(put.ok()).toBe(true)
      await new Promise((resolve) => setTimeout(resolve, 5000))
      const mat = await apiRequest(request, 'GET', `/api/reports/reports/${grouped}/materialization`, { token })
      expect(mat.ok()).toBe(true)
      const entries = ((await mat.json()) as { entries: Array<{ lastError: string | null }> }).entries
      for (const entry of entries) {
        if (entry.lastError) expect(entry.lastError, 'lastError must be plain text').not.toMatch(/^[A-Za-z0-9+/]{16}:.+:v1$/)
      }
      await apiRequest(request, 'PUT', `/api/reports/reports/${grouped}/materialization`, { token, data: { id: grouped, policy: null } })
    } finally {
      for (const id of reportIds.reverse()) await deleteEntityByBody(request, token, '/api/reports/reports', id)
    }
  })
})
