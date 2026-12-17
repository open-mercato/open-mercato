import { test, expect, type APIRequestContext, type Page } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api'
import { login } from '@open-mercato/core/modules/core/__integration__/helpers/auth'

/**
 * TC-REPORTS-013: dashboards v2 in the browser (spec `.ai/specs/2026-12-02-reports-dashboards-v2.md`).
 *
 *  1. Text tiles render safe markdown: no `javascript:` / protocol-relative links, raw HTML stays text;
 *     a run-as dashboard shows the "Data shown as <user>" banner and hides a PII record list from the viewer.
 *  2. Phone width (container < 640 px) renders the `sm` one-column layout.
 *  3. Drill-down from a tile runs the report with the tile's own parameter bindings.
 *
 * Data uses the `qa-dash-` prefix and is left in place (shared QA database).
 */

type FolderItem = { id: string; kind: string; ownedByViewer?: boolean; parentFolderId?: string | null }
const suffix = () => Date.now().toString(36)

async function myFolder(request: APIRequestContext, token: string, kind: 'private' | 'public'): Promise<string> {
  const res = await apiRequest(request, 'GET', '/api/reports/folders?pageSize=100', { token })
  const items = ((await res.json()) as { items: FolderItem[] }).items
  const folder = kind === 'public' ? items.find((f) => f.kind === 'public' && !f.parentFolderId) : items.find((f) => f.kind === 'private' && f.ownedByViewer)
  expect(folder).toBeTruthy()
  return folder!.id
}

async function create(request: APIRequestContext, token: string, path: string, data: Record<string, unknown>): Promise<string> {
  const res = await apiRequest(request, 'POST', path, { token, data })
  expect(res.status(), `${path}: ${await res.text()}`).toBe(201)
  return ((await res.json()) as { id: string }).id
}

/** Let the grid measure itself (ResizeObserver) and settle after the tiles render. */
async function settleGrid(page: Page) {
  // The backend keeps polling (notifications, progress), so 'networkidle' never settles.
  await page.waitForTimeout(1500)
}

test.describe('TC-REPORTS-013: dashboards v2 UI', () => {
  test.describe.configure({ timeout: 120_000 })

  test('text tile sanitising, run-as banner and field ACL in the browser', async ({ page, request }) => {
    const admin = await getAuthToken(request, 'admin')
    const adminId = JSON.parse(Buffer.from(admin.split('.')[1], 'base64url').toString('utf8')).sub as string
    const pub = await myFolder(request, admin, 'public')
    const dashboardId = await create(request, admin, '/api/reports/dashboards', {
      folderId: pub,
      name: `qa-dash- 013 text ${suffix()}`,
      layout: {
        tiles: [
          { id: 'txt', kind: 'text', title: 'qa notes', x: 0, y: 0, w: 6, h: 3, text: { markdown: '# Heading\n[bad](javascript:alert(1)) [proto](//evil.example) [good](https://example.com) [internal](/backend/reports) <img src=x onerror=alert(1)>' } },
          { id: 'pii', kind: 'record_list', title: 'qa pii list', x: 6, y: 0, w: 6, h: 4, recordList: { datasetId: 'customers.entities', columns: ['display_name', 'primary_email'], limit: 5 } },
        ],
      },
    })
    const runAs = await apiRequest(request, 'PUT', `/api/reports/dashboards/${dashboardId}/run-as`, { token: admin, data: { mode: 'specified_user', runAsUserId: adminId } })
    expect(runAs.ok()).toBe(true)

    const dialogs: string[] = []
    page.on('dialog', (dialog) => { dialogs.push(dialog.message()); void dialog.dismiss() })
    await login(page, 'employee')
    await page.goto(`/backend/reports/dashboards/${dashboardId}`)
    await expect(page.getByText('Heading', { exact: true })).toBeVisible({ timeout: 20_000 })
    await expect(page.getByText(/Data shown as admin@acme\.com/)).toBeVisible()

    const hrefs = await page.locator('main a').evaluateAll((links) => links.map((link) => link.getAttribute('href') ?? ''))
    expect(hrefs.some((href) => href.startsWith('javascript:'))).toBe(false)
    expect(hrefs.some((href) => href.startsWith('//'))).toBe(false)
    expect(hrefs).toContain('https://example.com/')
    expect(hrefs).toContain('/backend/reports')
    await expect(page.locator('main img[src="x"]')).toHaveCount(0)
    await expect(page.getByText('<img src=x onerror=alert(1)>', { exact: false })).toBeVisible()
    expect(dialogs).toEqual([])

    // Field ACL intersection: the viewer lacks customers.view_pii, so the list is refused, never shown.
    await expect(page.getByText(/do not have access/i).first()).toBeVisible({ timeout: 20_000 })
    // The banner names the run-as user (admin@acme.com); no other e-mail (record PII) may appear.
    expect((await page.locator('main').innerText()).replace(/admin@acme\.com/g, '')).not.toMatch(/@[a-z0-9-]+\.[a-z]{2,}/i)
  })

  test('phone width renders the one-column layout', async ({ page, request }) => {
    const admin = await getAuthToken(request, 'admin')
    const pub = await myFolder(request, admin, 'public')
    const text = (id: string, x: number, y: number) => ({ id, kind: 'text', title: `qa tile ${id}`, x, y, w: 4, h: 2, text: { markdown: `tile ${id}` } })
    const dashboardId = await create(request, admin, '/api/reports/dashboards', {
      folderId: pub,
      name: `qa-dash- 013 phone ${suffix()}`,
      layout: { tiles: [text('a', 0, 0), text('b', 4, 0), text('c', 8, 0)] },
    })
    await page.setViewportSize({ width: 420, height: 900 })
    await login(page, 'admin')
    await page.goto(`/backend/reports/dashboards/${dashboardId}`)
    await expect(page.getByText('tile a', { exact: true })).toBeVisible({ timeout: 20_000 })
    await settleGrid(page)
    const boxes = await Promise.all(['tile a', 'tile b', 'tile c'].map(async (label) => page.getByText(label, { exact: true }).boundingBox()))
    const lefts = boxes.map((box) => Math.round(box!.x))
    const tops = boxes.map((box) => Math.round(box!.y))
    // One column: same left edge, stacked top to bottom in reading order.
    expect(new Set(lefts).size, `lefts=${lefts.join(',')}`).toBe(1)
    expect(tops[0]).toBeLessThan(tops[1])
    expect(tops[1]).toBeLessThan(tops[2])
  })

  test('drill-down keeps the tile parameter bindings', async ({ page, request }) => {
    const employee = await getAuthToken(request, 'employee')
    const folderId = await myFolder(request, employee, 'private')
    const reportId = await create(request, employee, '/api/reports/reports', {
      folderId,
      name: `qa-dash- 013 drill ${suffix()}`,
      type: 'grouped',
      datasetId: 'customers.entities',
      parameters: [{ key: 'k', kind: 'string' }],
      definition: {
        type: 'grouped',
        fields: ['kind'],
        groupBy: ['kind'],
        measures: [{ field: 'id', aggregation: 'count', alias: 'n' }],
        filters: [{ kind: 'parameter', field: 'kind', op: 'eq', parameter: 'k' }],
        sort: [],
      },
    })
    const dashboardId = await create(request, employee, '/api/reports/dashboards', {
      folderId,
      name: `qa-dash- 013 drill ${suffix()}`,
      layout: { tiles: [{ id: 't', kind: 'report', reportId, x: 0, y: 0, w: 6, h: 4, paramBindings: { k: { source: 'literal', value: 'company' } } }] },
    })

    await login(page, 'employee')
    await page.goto(`/backend/reports/dashboards/${dashboardId}`)
    const cell = page.getByRole('cell', { name: 'company', exact: true }).first()
    await expect(cell).toBeVisible({ timeout: 20_000 })
    const runRequest = page.waitForRequest((req) => req.url().includes(`/api/reports/reports/${reportId}/run`) && req.method() === 'POST')
    await cell.click()
    const body = JSON.parse((await runRequest).postData() ?? '{}') as { params?: Record<string, unknown> }
    expect(body.params?.k, 'the drilled run must carry the tile binding k=company').toBe('company')
  })
})
