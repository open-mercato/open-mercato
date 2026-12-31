import { test, expect, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api'
import { login } from '@open-mercato/core/modules/core/__integration__/helpers/auth'

/**
 * TC-REPORTS-014: record-page embeds (spec `.ai/specs/2026-12-02-reports-record-page-embeds.md`).
 *
 *  1. Render endpoint: embeds of artifacts the viewer cannot open and embeds whose `requiredFeatures`
 *     the viewer lacks are dropped (no error cards); the run endpoint re-checks visibility (404) and
 *     refuses an empty record binding instead of widening the query.
 *  2. An embedded dashboard's record-list tile is narrowed by the record binding.
 *  3. Company page (browser, employee): visible embed renders the record-scoped number, a card whose
 *     record condition fails and a card on a private report are not shown.
 *
 * Data uses the `qa-dash-` prefix and is left in place (shared QA database).
 */

type FolderItem = { id: string; kind: string; ownedByViewer?: boolean; parentFolderId?: string | null }
type RenderItem = { id: string; title: string; placement: string }
const SPOT = 'detail:customers.company:after-header'
const suffix = () => Date.now().toString(36)

async function folder(request: APIRequestContext, token: string, kind: 'private' | 'public'): Promise<string> {
  const res = await apiRequest(request, 'GET', '/api/reports/folders?pageSize=100', { token })
  const items = ((await res.json()) as { items: FolderItem[] }).items
  const found = kind === 'public' ? items.find((f) => f.kind === 'public' && !f.parentFolderId) : items.find((f) => f.kind === 'private' && f.ownedByViewer)
  expect(found).toBeTruthy()
  return found!.id
}

async function create(request: APIRequestContext, token: string, path: string, data: Record<string, unknown>): Promise<string> {
  const res = await apiRequest(request, 'POST', path, { token, data })
  expect(res.status(), `${path}: ${await res.text()}`).toBe(201)
  return ((await res.json()) as { id: string }).id
}

const groupedByKind = (folderId: string, name: string, withParam: boolean) => ({
  folderId,
  name,
  type: 'grouped',
  datasetId: 'customers.entities',
  ...(withParam ? { parameters: [{ key: 'companyId', kind: 'string' }] } : {}),
  definition: {
    type: 'grouped',
    fields: ['kind'],
    groupBy: ['kind'],
    measures: [{ field: 'id', aggregation: 'count', alias: 'n' }],
    filters: withParam ? [{ kind: 'parameter', field: 'id', op: 'eq', parameter: 'companyId' }] : [],
    sort: [],
  },
})

async function setup(request: APIRequestContext) {
  const admin = await getAuthToken(request, 'admin')
  const employee = await getAuthToken(request, 'employee')
  const tag = suffix()
  const pub = await folder(request, admin, 'public')
  const priv = await folder(request, admin, 'private')
  const companyId = await create(request, admin, '/api/customers/companies', { displayName: `qa-dash- 014 company ${tag}`, status: 'active' })
  const publicReport = await create(request, admin, '/api/reports/reports', groupedByKind(pub, `qa-dash- 014 public ${tag}`, true))
  const privateReport = await create(request, admin, '/api/reports/reports', groupedByKind(priv, `qa-dash- 014 private ${tag}`, false))
  const binding = { companyId: { source: 'record-field', recordField: 'company.id' } }
  const embed = (title: string, extra: Record<string, unknown>) =>
    create(request, admin, '/api/reports/embeds', { hostSpotId: SPOT, artifactType: 'report', artifactId: publicReport, paramBindings: binding, displayTitle: `${title} ${tag}`, ...extra })
  const plain = await embed('qa-dash-014 plain', { placement: 'bottom' })
  const pii = await embed('qa-dash-014 pii', { placement: 'bottom', visibility: { requiredFeatures: ['customers.view_pii'] } })
  const conditionFalse = await embed('qa-dash-014 inactive only', { placement: 'bottom', visibility: { condition: { kind: 'rule', field: 'company.status', op: 'eq', value: 'inactive' } } })
  const privateEmbed = await create(request, admin, '/api/reports/embeds', { hostSpotId: SPOT, artifactType: 'report', artifactId: privateReport, paramBindings: {}, displayTitle: `qa-dash-014 private ${tag}`, placement: 'bottom' })
  return { admin, employee, tag, pub, companyId, publicReport, privateReport, plain, pii, conditionFalse, privateEmbed }
}

async function renderTitles(request: APIRequestContext, token: string, tag: string): Promise<string[]> {
  const res = await apiRequest(request, 'GET', `/api/reports/embeds/render?spot=${encodeURIComponent(SPOT)}&placement=bottom`, { token })
  expect(res.ok()).toBe(true)
  return ((await res.json()) as { embeds: RenderItem[] }).embeds.map((item) => item.title).filter((title) => title.endsWith(tag))
}

test.describe('TC-REPORTS-014: record-page embeds', () => {
  test.describe.configure({ timeout: 120_000 })

  test('render filtering, visibility re-check and empty-binding guard', async ({ request }) => {
    const ctx = await setup(request)

    const adminTitles = await renderTitles(request, ctx.admin, ctx.tag)
    expect(adminTitles.sort()).toEqual([`qa-dash-014 inactive only ${ctx.tag}`, `qa-dash-014 pii ${ctx.tag}`, `qa-dash-014 plain ${ctx.tag}`, `qa-dash-014 private ${ctx.tag}`].sort())

    // Employee: no reports.admin (private folder hidden), no customers.view_pii (feature rule hides that card).
    const employeeTitles = await renderTitles(request, ctx.employee, ctx.tag)
    expect(employeeTitles.sort()).toEqual([`qa-dash-014 inactive only ${ctx.tag}`, `qa-dash-014 plain ${ctx.tag}`].sort())

    const run = (token: string, embedId: string, params: Record<string, unknown>) =>
      apiRequest(request, 'POST', `/api/reports/reports/${ctx.publicReport}/run`, { token, data: { tier: 'interactive', embedId, params } })

    expect((await run(ctx.employee, ctx.pii, { companyId: ctx.companyId })).status(), 'server re-checks requiredFeatures').toBe(404)
    for (const empty of [undefined, '', '   ', null, []]) {
      const res = await run(ctx.employee, ctx.plain, empty === undefined ? {} : { companyId: empty })
      expect(res.status(), `empty binding ${JSON.stringify(empty)}`).toBe(400)
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe('embed_binding_missing')
    }
    const scoped = await run(ctx.employee, ctx.plain, { companyId: ctx.companyId })
    expect(scoped.ok()).toBe(true)
    expect(((await scoped.json()) as { rows: Array<{ kind: string; n: number }> }).rows).toEqual([{ kind: 'company', n: 1 }])

    // An embed id of another artifact is not a key for this report.
    const foreign = await apiRequest(request, 'POST', `/api/reports/reports/${ctx.privateReport}/run`, { token: ctx.admin, data: { tier: 'interactive', embedId: ctx.plain, params: {} } })
    expect(foreign.status()).toBe(404)
  })

  test('embedded dashboard record list is narrowed by the record binding', async ({ request }) => {
    const admin = await getAuthToken(request, 'admin')
    const tag = suffix()
    const pub = await folder(request, admin, 'public')
    const companyId = await create(request, admin, '/api/customers/companies', { displayName: `qa-dash- 014 list ${tag}`, status: 'active' })
    const dashboardId = await create(request, admin, '/api/reports/dashboards', {
      folderId: pub,
      name: `qa-dash- 014 embedded ${tag}`,
      parameters: [{ key: 'companyId', kind: 'string' }],
      layout: {
        tiles: [{
          id: 'l', kind: 'record_list', x: 0, y: 0, w: 12, h: 4,
          recordList: { datasetId: 'customers.entities', columns: ['kind'], filters: [{ kind: 'parameter', field: 'id', op: 'eq', parameter: 'companyId' }], limit: 20 },
        }],
      },
    })
    const embedId = await create(request, admin, '/api/reports/embeds', {
      hostSpotId: SPOT, artifactType: 'dashboard', artifactId: dashboardId, placement: 'bottom',
      paramBindings: { companyId: { source: 'record-field', recordField: 'company.id' } }, displayTitle: `qa-dash-014 dash ${tag}`,
    })
    const res = await apiRequest(request, 'POST', `/api/reports/dashboards/${dashboardId}/tiles/l/run`, { token: admin, data: { tier: 'interactive', embedId, params: { companyId } } })
    expect(res.ok()).toBe(true)
    const body = (await res.json()) as { status: string; rows: Array<{ id?: string; kind: string }> }
    expect(body.status).toBe('ok')
    expect(body.rows.length, 'only the host record may be listed').toBe(1)
  })

  test('company page shows only the embeds the viewer may see, scoped to the record', async ({ page, request }) => {
    const ctx = await setup(request)
    // The card for the visible embed runs lazily with its record binding; capture that run.
    const cardRun = page.waitForResponse((res) => {
      if (!res.url().includes(`/api/reports/reports/${ctx.publicReport}/run`) || res.request().method() !== 'POST') return false
      const body = JSON.parse(res.request().postData() ?? '{}') as { embedId?: string }
      return body.embedId === ctx.plain
    }, { timeout: 30_000 })
    await login(page, 'employee')
    await page.goto(`/backend/customers/companies-v2/${ctx.companyId}`)
    const title = page.getByText(`qa-dash-014 plain ${ctx.tag}`, { exact: true })
    await expect(title).toBeVisible({ timeout: 30_000 })
    await title.scrollIntoViewIfNeeded() // cards run lazily when they scroll into view
    const run = await cardRun
    const sent = JSON.parse(run.request().postData() ?? '{}') as { params?: Record<string, unknown>; tier?: string }
    expect(sent.params?.companyId, 'binding resolved from the loaded record').toBe(ctx.companyId)
    expect(sent.tier).toBe('interactive')
    expect(((await run.json()) as { rows: unknown[] }).rows).toEqual([{ kind: 'company', n: 1 }])
    await page.waitForTimeout(3000) // let every card of the Analytics section render ('networkidle' never settles)
    await expect(page.getByText(`qa-dash-014 pii ${ctx.tag}`, { exact: true })).toHaveCount(0)
    await expect(page.getByText(`qa-dash-014 private ${ctx.tag}`, { exact: true })).toHaveCount(0)
    await expect(page.getByText(`qa-dash-014 inactive only ${ctx.tag}`, { exact: true })).toHaveCount(0)
  })
})
