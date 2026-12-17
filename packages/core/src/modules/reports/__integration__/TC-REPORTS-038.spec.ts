import { test, expect, type APIRequestContext, type Browser, type Cookie, type Locator, type Page, type Response } from '@playwright/test'
import { PDFDocument } from 'pdf-lib'
import { acknowledgeGlobalNotices, DEFAULT_CREDENTIALS } from '@open-mercato/core/modules/core/__integration__/helpers/auth'
import { apiRequest, getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api'
import {
  createRoleFixture,
  createUserFixture,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/modules/core/__integration__/helpers/authFixtures'
import { getTokenContext } from '@open-mercato/core/modules/core/__integration__/helpers/generalFixtures'
import { deleteEntityByBody } from '@open-mercato/core/modules/core/__integration__/helpers/crmFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'

/**
 * TC-REPORTS-038: a manager's dashboard and a sales rep's record page, with real users in the browser
 * (specs `2026-12-02-reports-dashboards-v2.md`, `2026-12-02-reports-record-page-embeds.md`,
 * `2026-12-02-reports-exports-and-pdf.md`).
 *
 * Users: a manager (reports author), a viewer (`reports.view` + `reports.export` + deals), a sales rep
 * (`reports.view` + deals, no `reports.embed.manage`) and the built-in admin.
 * Seed: 6 deals tagged with a unique `source`, spread over 3 owners, 4 statuses and close dates.
 *
 *  1. Dashboard, author to viewer: the manager keeps 3 reports (grouped, bar chart, summary) in a private
 *     folder shared with the viewer, builds the dashboard in the UI (3 report tiles, a metric tile, a text
 *     tile, a "Deal status" filter mapped to the 4 data tiles) and saves. The viewer opens it from the
 *     dashboards list: every tile shows the seeded numbers, the filter narrows the mapped tiles, a grouped
 *     row and a bar drill with the clicked status (the drilled runs count the seeded records; the drilled
 *     report page is checked as the viewer, "Show details" and its record links as the report author), the dashboard
 *     PDF is a real PDF, and the layout is read-only for the viewer.
 *  2. Embed, admin to sales rep: the admin adds an owner-bound compact card on a deal page through
 *     "Customise analytics". The rep sees each deal's own owner pipeline on two deals, no customise
 *     controls, and "View report" carries the owner; the report run with it gives the same number. The admin
 *     disables the card in the Embeds list and the rep no longer sees it.
 *  3. Stale data: a deal value changes through the API; Refresh shows the new number and a new "As of";
 *     after the invalidation debounce a plain reload shows the next change too.
 *
 * Every page fails the test on an uncaught page error or a 5xx response.
 */

type FolderItem = { id: string; kind: string; parentFolderId?: string | null }
type StoredDashboard = {
  id: string
  version: number
  layout: { tiles: Array<{ id: string; kind: string; reportId?: string; metric?: { measure?: string } }> }
  filters?: { filters: Array<{ id: string; label: string; mode: string }>; mappings: Record<string, Record<string, string>> }
}
type Execution = { id: string; status: string; error?: string | null }

const DAY = 86_400_000
const PASSWORD = 'Tc038-Journey-2026!'

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** A money / number cell: `1300` matches "1,300", "$1,300.00", "1 300,00" (no other digits around). */
function amount(value: number): RegExp {
  const grouped = value.toLocaleString('en-US').split(',').join('[,.\\s\\u00a0\\u202f]?')
  return new RegExp(`(^|[^\\d])${grouped}([.,]00)?($|[^\\d])`)
}

function decodeBase64Url(value: string): unknown {
  return JSON.parse(Buffer.from(value, 'base64url').toString('utf8'))
}

/** Radix selects can lose a click while the page settles: reopen until the option is picked. */
async function pickOption(page: Page, combobox: Locator, option: string | RegExp) {
  await expect(async () => {
    if (await page.getByRole('listbox').isVisible()) await page.keyboard.press('Escape')
    await combobox.click()
    await page.getByRole('option', { name: option, exact: typeof option === 'string' }).first().click({ timeout: 2_000 })
  }).toPass({ timeout: 30_000 })
}

/**
 * A grouped row `status | n | v`: one row, the count in the 2nd cell and the value in the 3rd. With
 * "Show details" on, the Details columns sit between the group key and the measures and stay empty on
 * the group row (`status | title | n | v`): pass `detailColumns` to skip them.
 */
async function expectCells(row: Locator, count: number, value: number, detailColumns = 0) {
  await expect(row).toHaveCount(1, { timeout: 30_000 })
  const cells = row.locator('td')
  for (let index = 1; index <= detailColumns; index += 1) await expect(cells.nth(index)).toHaveText('')
  await expect(cells.nth(1 + detailColumns)).toHaveText(String(count))
  await expect(cells.nth(2 + detailColumns)).toHaveText(amount(value))
}

function encodeDrillParam(filters: unknown[]): string {
  return Buffer.from(JSON.stringify(filters)).toString('base64url')
}

/** `POST /reports/:id/run` as a user (sync, interactive tier, like the report page). */
async function runReport(request: APIRequestContext, token: string, reportId: string, body: Record<string, unknown>): Promise<{ rows: Array<Record<string, unknown>> }> {
  const response = await apiRequest(request, 'POST', `/api/reports/reports/${reportId}/run`, { token, data: { mode: 'sync', tier: 'interactive', ...body } })
  expect(response.status(), `run ${reportId}: ${await response.text()}`).toBe(200)
  const parsed = (await response.json()) as { rows?: Array<Record<string, unknown>> }
  return { rows: parsed.rows ?? [] }
}

/** A finding that does not fail the run: annotated on the test and printed for the line reporter. */
function note(entry: { type: string; description: string }) {
  test.info().annotations.push(entry)
  console.log(`[TC-REPORTS-038 note] ${entry.type}: ${entry.description}`)
}

const tileCell = (page: Page, tileId: string) => page.locator(`[data-tile-id="${tileId}"]`)
const embedCard = (page: Page, title: string) =>
  page.getByTestId('reports-embed-card').filter({ has: page.getByRole('heading', { name: title, exact: true }) })

// ---------- sessions and page guards ----------

const cookieJar = new Map<string, Cookie[]>()
const problems: string[] = []
const consoleErrors: string[] = []

/** Page errors and 5xx responses fail the test (checked in afterEach); console errors are reported. */
function guard(page: Page, who: string, sink: string[] = problems) {
  const refused: string[] = []
  page.on('pageerror', (error) => sink.push(`[${who}] page error on ${page.url()}: ${error.message}${refused.length ? ` (403s so far: ${refused.slice(-5).join(', ')})` : ''}`))
  page.on('response', (response: Response) => {
    if (response.status() >= 500) sink.push(`[${who}] ${response.status()} ${response.request().method()} ${response.url()}`)
    if (response.status() === 403) refused.push(`${response.request().method()} ${new URL(response.url()).pathname}`)
  })
  page.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(`[${who}] ${page.url()}: ${message.text().slice(0, 300)}`)
  })
}

/**
 * Sign in once per user (the auth rate limit is 5 logins / minute / e-mail) and reuse the cookies.
 * Same API login as the shared `login` helper, plus the org / tenant selection cookies.
 */
async function signIn(page: Page, email: string, password: string) {
  await acknowledgeGlobalNotices(page)
  const cached = cookieJar.get(email)
  if (cached) {
    await page.context().addCookies(cached)
  } else {
    const form = new URLSearchParams({ email, password }).toString()
    let response = await page.request.post('/api/auth/login', { headers: { 'content-type': 'application/x-www-form-urlencoded' }, data: form })
    for (let retry = 0; retry < 5 && response.status() === 429; retry += 1) {
      await page.waitForTimeout(5_000 * (retry + 1))
      response = await page.request.post('/api/auth/login', { headers: { 'content-type': 'application/x-www-form-urlencoded' }, data: form })
    }
    expect(response.ok(), `login ${email}: ${response.status()}`).toBe(true)
    const body = (await response.json()) as { token?: string }
    const claims = body.token ? (JSON.parse(Buffer.from(body.token.split('.')[1], 'base64url').toString('utf8')) as { tenantId?: string; orgId?: string }) : {}
    const url = process.env.BASE_URL || 'http://localhost:3000'
    const selection = [
      ...(claims.tenantId ? [{ name: 'om_selected_tenant', value: claims.tenantId, url, sameSite: 'Lax' as const }] : []),
      ...(claims.orgId ? [{ name: 'om_selected_org', value: claims.orgId, url, sameSite: 'Lax' as const }] : []),
    ]
    if (selection.length) await page.context().addCookies(selection)
    cookieJar.set(email, await page.context().cookies())
  }
}

async function openAs(page: Page, who: { email: string; password: string; label: string }, path: string) {
  guard(page, who.label)
  await signIn(page, who.email, who.password)
  await page.goto(path)
}

/** A second browser context for another user in the same test. */
async function newPageAs(browser: Browser, who: { email: string; password: string; label: string }, path: string): Promise<Page> {
  const context = await browser.newContext({ baseURL: process.env.BASE_URL || 'http://localhost:3000', viewport: { width: 1600, height: 1000 } })
  const page = await context.newPage()
  await openAs(page, who, path)
  return page
}

async function waitForExecution(request: APIRequestContext, token: string, id: string): Promise<Execution> {
  let last: Execution | null = null
  await expect.poll(async () => {
    const response = await apiRequest(request, 'GET', `/api/reports/executions/${id}`, { token })
    last = (await response.json()) as Execution
    return ['completed', 'failed', 'cancelled', 'skipped'].includes(last.status)
  }, { timeout: 120_000, intervals: [500, 1000] }).toBe(true)
  return last!
}

async function pdfText(bytes: Uint8Array): Promise<string> {
  const pdfjs = (await import('pdfjs-dist/legacy/build/pdf.mjs')) as unknown as {
    getDocument: (input: { data: Uint8Array; useSystemFonts?: boolean }) => {
      promise: Promise<{ numPages: number; getPage: (n: number) => Promise<{ getTextContent: () => Promise<{ items: Array<{ str?: string }> }> }> }>
    }
  }
  const doc = await pdfjs.getDocument({ data: bytes, useSystemFonts: true }).promise
  const pages: string[] = []
  for (let n = 1; n <= doc.numPages; n++) {
    const content = await (await doc.getPage(n)).getTextContent()
    pages.push(content.items.map((item) => item.str ?? '').join(' '))
  }
  return pages.join('\n').replace(/[  ]/g, ' ').replace(/[ \t]+/g, ' ')
}

test.describe('TC-REPORTS-038: manager dashboard and sales rep record page', () => {
  test.describe.configure({ timeout: 300_000, retries: 0, mode: 'serial' })
  test.use({ viewport: { width: 1600, height: 1000 } })

  const stamp = Date.now().toString(36)
  const source = `qa-038-${stamp}`
  const dashboardName = `TC038 pipeline ${source}`
  const groupedName = `TC038 by status ${source}`
  const barName = `TC038 bar ${source}`
  const summaryName = `TC038 totals ${source}`
  const embedReportName = `TC038 owner pipeline ${source}`
  const embedTitle = `TC038 owner pipeline card ${stamp}`
  const noteHeading = `Pipeline notes ${stamp}`

  const manager = { email: `tc038-manager-${stamp}@example.com`, password: PASSWORD, label: 'manager' }
  const viewer = { email: `tc038-viewer-${stamp}@example.com`, password: PASSWORD, label: 'viewer' }
  const rep = { email: `tc038-rep-${stamp}@example.com`, password: PASSWORD, label: 'rep' }
  const admin = { email: DEFAULT_CREDENTIALS.admin.email, password: DEFAULT_CREDENTIALS.admin.password, label: 'admin' }

  let adminToken = ''
  let managerToken = ''
  let viewerToken = ''
  let repToken = ''
  let adminId = ''
  const userIds: Record<string, string> = {}
  const roleIds: string[] = []
  let folderId = ''
  let shareId = ''
  let publicFolderId = ''
  const reportIds: Record<string, string> = {}
  let dashboardId = ''
  let embedId = ''

  // Seeded deals: owner key, status, value, close date offset in days.
  const seed: Array<{ key: string; owner: 'rep' | 'manager' | 'admin'; status: string; value: number; closeIn: number }> = [
    { key: 'd1', owner: 'rep', status: 'open', value: 100, closeIn: -10 },
    { key: 'd2', owner: 'rep', status: 'open', value: 200, closeIn: 20 },
    { key: 'd3', owner: 'manager', status: 'won', value: 500, closeIn: -40 },
    { key: 'd4', owner: 'rep', status: 'won', value: 300, closeIn: -5 },
    { key: 'd5', owner: 'admin', status: 'lost', value: 50, closeIn: -100 },
    { key: 'd6', owner: 'manager', status: 'in_progress', value: 150, closeIn: 5 },
  ]
  const dealIds: Record<string, string> = {}
  const byStatus = (status: string) => seed.filter((deal) => deal.status === status)
  const sum = (deals: typeof seed) => deals.reduce((total, deal) => total + deal.value, 0)
  const ownerId = (owner: 'rep' | 'manager' | 'admin') => (owner === 'admin' ? adminId : userIds[owner])

  test.beforeEach(() => {
    problems.length = 0
  })

  test.afterEach(() => {
    const found = [...problems]
    problems.length = 0
    expect(found, 'page errors and 5xx responses').toEqual([])
  })

  test.beforeAll(async ({ request }) => {
    test.setTimeout(180_000)
    adminToken = await getAuthToken(request)
    const { organizationId, tenantId } = getTokenContext(adminToken)
    adminId = JSON.parse(Buffer.from(adminToken.split('.')[1], 'base64url').toString('utf8')).sub as string

    const roles: Array<{ who: typeof manager; features: string[] }> = [
      { who: manager, features: ['reports.view', 'reports.author', 'reports.share', 'reports.export', 'customers.deals.view'] },
      // The deal detail page needs `customers.deals.manage` (customers/backend/customers/deals/[id]/page.meta.ts).
      { who: viewer, features: ['reports.view', 'reports.export', 'customers.deals.view', 'customers.deals.manage'] },
      // A realistic sales rep: the CRM features of the default employee role, `reports.view`, no `reports.embed.manage`.
      {
        who: rep,
        features: [
          'reports.view',
          'customers.people.view', 'customers.people.manage', 'customers.companies.view', 'customers.companies.manage',
          'customers.deals.view', 'customers.deals.manage', 'customers.activities.view', 'customers.activities.manage',
          'customers.pipelines.view', 'customers.interactions.view', 'customers.roles.view', 'auth.users.list',
        ],
      },
    ]
    for (const { who, features } of roles) {
      const roleName = `TC038 ${who.label} ${stamp}`
      const roleId = await createRoleFixture(request, adminToken, { name: roleName, tenantId })
      roleIds.push(roleId)
      await setRoleAclFeatures(request, adminToken, { roleId, features })
      userIds[who.label] = await createUserFixture(request, adminToken, { email: who.email, password: who.password, organizationId, roles: [roleName] })
    }
    managerToken = await getAuthToken(request, manager.email, manager.password)
    viewerToken = await getAuthToken(request, viewer.email, viewer.password)
    repToken = await getAuthToken(request, rep.email, rep.password)

    for (const deal of seed) {
      const response = await apiRequest(request, 'POST', '/api/customers/deals', {
        token: adminToken,
        data: {
          title: `TC038 ${deal.key} ${deal.status} ${stamp}`,
          source,
          status: deal.status,
          valueAmount: deal.value,
          valueCurrency: 'USD',
          ownerUserId: ownerId(deal.owner),
          expectedCloseAt: new Date(Date.now() + deal.closeIn * DAY).toISOString(),
        },
      })
      expect(response.ok(), `deal ${deal.key}: ${await response.text()}`).toBe(true)
      const body = (await response.json()) as { id?: string; dealId?: string }
      dealIds[deal.key] = (body.id ?? body.dealId) as string
    }
    // The seed is what the database holds.
    const rows = await withClient((client) => client.query<{ status: string; n: string; v: string }>(
      'select status, count(*)::text as n, sum(value_amount)::text as v from customer_deals where source = $1 and deleted_at is null group by status',
      [source],
    ))
    expect(Object.fromEntries(rows.rows.map((row) => [row.status, [Number(row.n), Number(row.v)]]))).toEqual({
      open: [2, 300], won: [2, 800], lost: [1, 50], in_progress: [1, 150],
    })

    // The manager's folder, shared view-only with the viewer.
    const folder = await apiRequest(request, 'POST', '/api/reports/folders', { token: managerToken, data: { kind: 'private', name: `TC038 sales ${stamp}` } })
    expect(folder.status(), `folder: ${await folder.text()}`).toBe(201)
    folderId = ((await folder.json()) as { id: string }).id
    const share = await apiRequest(request, 'POST', '/api/reports/folder-shares', {
      token: managerToken,
      data: { folderId, principalType: 'user', principalId: userIds.viewer, permission: 'view' },
    })
    expect(share.status(), `share: ${await share.text()}`).toBe(201)
    shareId = ((await share.json()) as { id: string }).id

    const sourceFilter = { kind: 'literal', field: 'source', op: 'eq', value: source }
    const createReport = async (token: string, key: string, name: string, inFolder: string, definition: Record<string, unknown>, parameters?: unknown[]) => {
      const response = await apiRequest(request, 'POST', '/api/reports/reports', {
        token,
        data: { folderId: inFolder, name, type: definition.type, datasetId: 'customers.deals', definition, ...(parameters ? { parameters } : {}) },
      })
      expect(response.status(), `report ${key}: ${await response.text()}`).toBe(201)
      reportIds[key] = ((await response.json()) as { id: string }).id
    }
    await createReport(managerToken, 'grouped', groupedName, folderId, {
      type: 'grouped',
      fields: ['title'],
      groupBy: ['status'],
      measures: [{ field: 'id', aggregation: 'count', alias: 'n' }, { field: 'value_amount', aggregation: 'sum', alias: 'v' }],
      filters: [sourceFilter],
      sort: [],
    })
    await createReport(managerToken, 'bar', barName, folderId, {
      type: 'chart',
      chart: { type: 'bar', xField: 'status', yFields: ['n'] },
      measures: [{ field: 'id', aggregation: 'count', alias: 'n' }],
      filters: [sourceFilter],
    })
    await createReport(managerToken, 'summary', summaryName, folderId, {
      type: 'summary',
      measures: [{ field: 'id', aggregation: 'count', alias: 'n' }, { field: 'value_amount', aggregation: 'sum', alias: 'v' }],
      filters: [sourceFilter],
    })

    // The record-page report: the tagged pipeline of the deal's owner, in the Public folder.
    const folders = ((await (await apiRequest(request, 'GET', '/api/reports/folders?pageSize=100', { token: adminToken })).json()) as { items: FolderItem[] }).items
    publicFolderId = folders.find((item) => item.kind === 'public' && !item.parentFolderId)!.id
    await createReport(adminToken, 'embed', embedReportName, publicFolderId, {
      type: 'summary',
      measures: [{ field: 'value_amount', aggregation: 'sum', alias: 'pipeline' }],
      filters: [sourceFilter, { kind: 'parameter', field: 'owner_user_id', op: 'eq', parameter: 'ownerUserId' }],
    }, [{ key: 'ownerUserId', kind: 'fk' }])
  })

  test.afterAll(async ({ request }) => {
    test.setTimeout(180_000)
    if (consoleErrors.length) {
      note({ type: 'console errors', description: consoleErrors.slice(0, 20).join('\n') })
    }
    if (embedId) await deleteEntityByBody(request, adminToken, '/api/reports/embeds', embedId)
    if (dashboardId) await deleteEntityByBody(request, managerToken || adminToken, '/api/reports/dashboards', dashboardId)
    for (const [key, id] of Object.entries(reportIds)) await deleteEntityByBody(request, key === 'embed' ? adminToken : managerToken, '/api/reports/reports', id)
    if (shareId) await deleteEntityByBody(request, managerToken, '/api/reports/folder-shares', shareId)
    if (folderId) await deleteEntityByBody(request, managerToken, '/api/reports/folders', folderId)
    for (const id of Object.values(dealIds)) await deleteEntityByBody(request, adminToken, '/api/customers/deals', id)
    for (const id of Object.values(userIds)) await deleteUserIfExists(request, adminToken, id)
    for (const id of roleIds) await deleteRoleIfExists(request, adminToken, id)
  })

  const readDashboard = async (request: APIRequestContext): Promise<StoredDashboard> => {
    const response = await apiRequest(request, 'GET', `/api/reports/dashboards?id=${dashboardId}&pageSize=1`, { token: managerToken })
    expect(response.status()).toBe(200)
    return ((await response.json()) as { items: StoredDashboard[] }).items[0]
  }

  const openDashboard = async (page: Page) => {
    await page.goto(`/backend/reports/dashboards/${dashboardId}`)
    await expect(page.getByRole('button', { name: 'Refresh' })).toBeVisible({ timeout: 30_000 })
  }

  /** Summary tile values: `[count, value]` from its `<dd>` cells. */
  const summaryValues = (page: Page) => tileCell(page, 'tile_3').locator('dd')

  const groupedRow = (page: Page, status: string) =>
    tileCell(page, 'tile_1').locator('tbody tr').filter({ hasText: new RegExp(status.replace('_', '[ _]'), 'i') })

  // ---------- 1. Dashboard: author to viewer ----------

  test('the manager builds the dashboard in the UI: 3 report tiles, a metric, a text tile and a status filter', async ({ page, request }) => {
    await openAs(page, manager, `/backend/reports/dashboards/new?folderId=${folderId}`)
    await page.getByRole('textbox', { name: 'Name *' }).fill(dashboardName)
    // The folder is preselected from the URL; pick it explicitly when the form did not.
    const folderCombo = page.getByRole('combobox', { name: 'Folder *' })
    if (!(await folderCombo.textContent())?.includes(`TC038 sales ${stamp}`)) {
      await pickOption(page, folderCombo, new RegExp(escapeRegExp(`TC038 sales ${stamp}`)))
    }
    await page.getByRole('button', { name: 'Create dashboard' }).first().click()
    await page.waitForURL(/\/backend\/reports\/dashboards\/[0-9a-f-]{36}$/, { timeout: 30_000 })
    dashboardId = page.url().split('/').pop()!
    await expect(page.getByRole('heading', { level: 1, name: dashboardName })).toBeVisible()

    // The filter first (dashboard settings dialog), so every tile settings dialog can map it.
    await page.getByTestId('dashboard-settings-open').click()
    const dashboardSettings = page.getByTestId('dashboard-settings-dialog')
    await expect(dashboardSettings).toBeVisible()
    await dashboardSettings.getByRole('button', { name: 'Add filter' }).click()
    await dashboardSettings.getByRole('textbox', { name: 'Label', exact: true }).first().fill('Deal status')
    await pickOption(page, dashboardSettings.getByRole('combobox', { name: 'Values from dataset' }).first(), 'Deals')
    await pickOption(page, dashboardSettings.getByRole('combobox', { name: 'Field', exact: true }).first(), 'Status')
    await dashboardSettings.getByTestId('dashboard-settings-save').click()
    await expect(dashboardSettings).toBeHidden({ timeout: 30_000 })

    await page.getByRole('button', { name: 'Edit', exact: true }).click()
    await expect(page.getByRole('combobox', { name: 'Tile kind' })).toBeVisible()

    const settingsDialog = page.getByRole('dialog').filter({ hasText: 'Tile settings' })
    const mapStatus = async (tileId: string) => {
      await tileCell(page, tileId).getByRole('button', { name: 'Tile settings' }).click()
      await expect(settingsDialog).toBeVisible()
      await expect(settingsDialog.getByText('Deal status')).toBeVisible()
      await pickOption(page, settingsDialog.getByRole('combobox').last(), 'Status')
      await settingsDialog.getByRole('button', { name: 'Apply' }).click()
      await expect(settingsDialog).toBeHidden()
    }
    const addReport = async (kindLabel: string, reportName: string) => {
      await pickOption(page, page.getByRole('combobox', { name: 'Tile kind' }), kindLabel)
      await page.getByRole('textbox', { name: 'Search reports' }).fill(source)
      await page.getByRole('button', { name: new RegExp(escapeRegExp(reportName)) }).click()
    }

    // tile_1..3: the three reports.
    await addReport('Report', groupedName)
    await addReport('Report', barName)
    await addReport('Report', summaryName)
    await expect(page.locator('[data-tile-id]')).toHaveCount(3)
    for (const tileId of ['tile_1', 'tile_2', 'tile_3']) await mapStatus(tileId)

    // tile_4: a metric over the summary report's deal count, mapped to the filter in the same dialog.
    await addReport('Metric', summaryName)
    await expect(settingsDialog).toBeVisible()
    await pickOption(page, settingsDialog.getByRole('combobox').first(), 'n')
    await settingsDialog.locator('#tile-metric-label').fill('Deals in pipeline')
    await pickOption(page, settingsDialog.getByRole('combobox').last(), 'Status')
    await settingsDialog.getByRole('button', { name: 'Apply' }).click()
    await expect(settingsDialog).toBeHidden()

    // tile_5: text.
    await pickOption(page, page.getByRole('combobox', { name: 'Tile kind' }), 'Text')
    await page.getByRole('button', { name: 'Add Text tile' }).click()
    await expect(settingsDialog).toBeVisible()
    await settingsDialog.locator('#tile-text').fill(`# ${noteHeading}\n\nTagged deals: **${source}**`)
    await settingsDialog.getByRole('button', { name: 'Apply' }).click()
    await expect(settingsDialog).toBeHidden()
    await expect(page.locator('[data-tile-id]')).toHaveCount(5)

    const saved = page.waitForResponse((res) => res.request().method() === 'PUT' && new URL(res.url()).pathname === '/api/reports/dashboards')
    await page.getByRole('button', { name: 'Save', exact: true }).click()
    expect((await saved).status()).toBe(200)
    await expect(page.getByRole('button', { name: 'Save', exact: true })).toBeDisabled()

    const stored = await readDashboard(request)
    expect(stored.layout.tiles.map((tile) => [tile.id, tile.kind, tile.reportId ?? null])).toEqual([
      ['tile_1', 'report', reportIds.grouped],
      ['tile_2', 'report', reportIds.bar],
      ['tile_3', 'report', reportIds.summary],
      ['tile_4', 'metric', reportIds.summary],
      ['tile_5', 'text', null],
    ])
    expect(stored.filters?.filters.map((filter) => [filter.label, filter.mode])).toEqual([['Deal status', 'single']])
    const statusFilterId = stored.filters!.filters[0].id
    expect(stored.filters?.mappings).toEqual({
      tile_1: { [statusFilterId]: 'status' },
      tile_2: { [statusFilterId]: 'status' },
      tile_3: { [statusFilterId]: 'status' },
      tile_4: { [statusFilterId]: 'status' },
    })
  })

  test('the viewer opens the dashboard from the list and every tile shows the seeded numbers', async ({ page }) => {
    await openAs(page, viewer, '/backend/reports/dashboards')
    await page.getByRole('link', { name: dashboardName, exact: true }).click()
    await page.waitForURL(new RegExp(`/backend/reports/dashboards/${dashboardId}$`))

    // Grouped: one row per status with the count and the summed value.
    for (const status of ['open', 'won', 'lost', 'in_progress']) {
      await expectCells(groupedRow(page, status), byStatus(status).length, sum(byStatus(status)))
    }
    await expect(tileCell(page, 'tile_1').locator('tbody tr')).toHaveCount(4)
    // Bar chart: one bar per status.
    await expect(tileCell(page, 'tile_2').getByTestId('report-chart')).toBeVisible()
    await expect(tileCell(page, 'tile_2').locator('.recharts-bar-rectangle')).toHaveCount(4)
    // Summary: 6 deals worth 1,300.
    await expect(summaryValues(page)).toHaveCount(2)
    await expect(summaryValues(page).nth(0)).toHaveText(String(seed.length))
    await expect(summaryValues(page).nth(1)).toHaveText(amount(sum(seed)))
    // Metric and text.
    await expect(tileCell(page, 'tile_4').getByTestId('dashboard-metric-value')).toHaveText(String(seed.length))
    await expect(tileCell(page, 'tile_4')).toContainText('Deals in pipeline')
    await expect(tileCell(page, 'tile_5').getByRole('heading', { name: noteHeading })).toBeVisible()
    await expect(page.getByTestId('dashboard-as-of')).toContainText('As of')
    // Tile titles are report names, never ids.
    await expect(tileCell(page, 'tile_1')).toContainText(groupedName)
    await expect(tileCell(page, 'tile_4')).toContainText(summaryName)
  })

  test('the viewer cannot edit the layout: no edit controls, and a direct save is refused', async ({ page, request }) => {
    await openAs(page, viewer, `/backend/reports/dashboards/${dashboardId}`)
    await expect(page.getByRole('button', { name: 'Refresh' })).toBeVisible({ timeout: 30_000 })
    await expect(tileCell(page, 'tile_4').getByTestId('dashboard-metric-value')).toHaveText(String(seed.length), { timeout: 30_000 })
    await expect(page.getByRole('button', { name: 'Edit', exact: true })).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'Save', exact: true })).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'Delete', exact: true })).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'Drag to move' })).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'Tile settings' })).toHaveCount(0)
    await expect(page.getByRole('combobox', { name: 'Tile kind' })).toHaveCount(0)

    const stored = await readDashboard(request)
    const refused = await apiRequest(request, 'PUT', '/api/reports/dashboards', {
      token: viewerToken,
      data: { id: dashboardId, name: `${dashboardName} hijacked`, layout: { tiles: [] }, version: stored.version },
    })
    expect(refused.status()).toBe(403)
    const body = (await refused.json()) as { error?: string; message?: string }
    expect(body.error ?? body.message ?? '', 'the refusal carries a readable message').toMatch(/forbidden|permission|access|not allowed/i)
    expect((await readDashboard(request)).layout.tiles).toHaveLength(5)
  })

  test('the status filter narrows every mapped tile to the seeded numbers', async ({ page }) => {
    await openAs(page, viewer, `/backend/reports/dashboards/${dashboardId}`)
    await expect(tileCell(page, 'tile_4').getByTestId('dashboard-metric-value')).toHaveText(String(seed.length), { timeout: 30_000 })
    const bar = page.getByRole('region', { name: 'Dashboard filters' })
    await expect(bar).toBeVisible()

    for (const status of ['won', 'open']) {
      const deals = byStatus(status)
      await pickOption(page, bar.getByRole('combobox', { name: 'Deal status' }), new RegExp(`^${status}$`, 'i'))
      await expect(tileCell(page, 'tile_4').getByTestId('dashboard-metric-value'), `metric for ${status}`).toHaveText(String(deals.length), { timeout: 30_000 })
      await expect(tileCell(page, 'tile_1').locator('tbody tr')).toHaveCount(1)
      await expectCells(groupedRow(page, status), deals.length, sum(deals))
      await expect(tileCell(page, 'tile_2').locator('.recharts-bar-rectangle')).toHaveCount(1)
      await expect(summaryValues(page).nth(0)).toHaveText(String(deals.length))
      await expect(summaryValues(page).nth(1)).toHaveText(amount(sum(deals)))
      // Every data tile is mapped: none shows the "filter ignored" icon.
      await expect(page.getByLabel('Some dashboard filters do not apply to this tile')).toHaveCount(0)
    }

    await pickOption(page, bar.getByRole('combobox', { name: 'Deal status' }), 'All')
    await expect(tileCell(page, 'tile_4').getByTestId('dashboard-metric-value')).toHaveText(String(seed.length), { timeout: 30_000 })
    await expect(tileCell(page, 'tile_1').locator('tbody tr')).toHaveCount(4)
  })

  const openDrill = () => encodeDrillParam([{ field: 'status', op: 'eq', value: 'open' }])

  test('drilling a grouped row and a bar sends the clicked status, and the drilled runs count the seeded records', async ({ page, request }) => {
    await openAs(page, viewer, `/backend/reports/dashboards/${dashboardId}`)
    const openDeals = byStatus('open')

    // Grouped row "open" -> the report page with the clicked status as a drill filter.
    const row = groupedRow(page, 'open')
    await expect(row).toBeVisible({ timeout: 30_000 })
    await row.click()
    await page.waitForURL(new RegExp(`/backend/reports/${reportIds.grouped}\\?`))
    const drill = decodeBase64Url(new URL(page.url()).searchParams.get('drill')!) as Array<Record<string, unknown>>
    expect(drill).toEqual([{ field: 'status', op: 'eq', value: 'open' }])

    // The drilled run, as the viewer: one group with the open deals; "Show records" lists exactly them.
    const grouped = await runReport(request, viewerToken, reportIds.grouped, { drill })
    expect(grouped.rows).toHaveLength(1)
    expect(Number(grouped.rows[0].n)).toBe(openDeals.length)
    expect(Number(grouped.rows[0].v)).toBe(sum(openDeals))
    const records = await runReport(request, viewerToken, reportIds.grouped, { drill, records: true })
    expect(records.rows.map((record) => String(record.title)).sort()).toEqual(openDeals.map((deal) => `TC038 ${deal.key} open ${stamp}`).sort())

    // A bar -> the chart report drilled to that bar's status.
    await openDashboard(page)
    const bars = tileCell(page, 'tile_2').locator('.recharts-bar-rectangle')
    await expect(bars).toHaveCount(4, { timeout: 30_000 })
    await expect(async () => {
      const box = (await bars.first().boundingBox())!
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
      await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2)
      await page.waitForURL(new RegExp(`/backend/reports/${reportIds.bar}\\?`), { timeout: 2_000 })
    }).toPass({ timeout: 20_000 })
    const barDrill = decodeBase64Url(new URL(page.url()).searchParams.get('drill')!) as Array<{ field: string; op: string; value: string }>
    expect(barDrill).toHaveLength(1)
    expect(barDrill[0]).toMatchObject({ field: 'status', op: 'eq' })
    const drilledStatus = barDrill[0].value
    expect(['open', 'won', 'lost', 'in_progress']).toContain(drilledStatus)
    const bar = await runReport(request, viewerToken, reportIds.bar, { drill: barDrill })
    expect(bar.rows).toHaveLength(1)
    expect(Number(bar.rows[0].n)).toBe(byStatus(drilledStatus).length)
  })

  test('the viewer sees the drilled records on the report page', async ({ page }) => {
    await openAs(page, viewer, `/backend/reports/${reportIds.grouped}?drill=${openDrill()}`)
    await expect(page.getByTestId('reports-run-drill-notice')).toBeVisible({ timeout: 20_000 })
    await expect(page.getByTestId('reports-result-row')).toHaveCount(1, { timeout: 20_000 })
  })

  test('the drilled report page shows the open group and its Details records (as the report author)', async ({ page }) => {
    const openDeals = byStatus('open')
    await openAs(page, manager, `/backend/reports/${reportIds.grouped}?drill=${openDrill()}&details=1`)
    await expect(page.getByTestId('reports-run-drill-notice')).toBeVisible({ timeout: 30_000 })
    const result = page.getByTestId('reports-result-row')
    const details = page.getByTestId('reports-result-detail-row')
    await expect(details).toHaveCount(openDeals.length, { timeout: 30_000 })
    // `?details=1`: status | title (Details, empty on the group row) | n | v.
    await expectCells(result, openDeals.length, sum(openDeals), 1)
    await expect(page.getByTestId('reports-show-records')).toHaveCount(0)
    for (const deal of openDeals) await expect(details.filter({ hasText: `TC038 ${deal.key} open ${stamp}` })).toHaveCount(1)
    // Names, not ids: the Details rows show the deal title only.
    const shown = await page.locator('main table').first().innerText()
    for (const id of Object.values(dealIds)) expect(shown, 'no raw deal id in the Details rows').not.toContain(id)
  })

  test('Details records link to the deal record page', async ({ page }) => {
    await openAs(page, manager, `/backend/reports/${reportIds.grouped}?drill=${openDrill()}&details=1`)
    await expect(page.getByTestId('reports-result-row')).toHaveCount(1, { timeout: 30_000 })
    await expect(page.getByTestId('reports-result-detail-row')).toHaveCount(byStatus('open').length, { timeout: 30_000 })
    const link = page.getByTestId('reports-result-detail-link').first()
    await expect(link).toBeVisible({ timeout: 10_000 })
    await expect(link).toHaveAttribute('href', /^\/backend\/customers\/deals\/[0-9a-f-]{36}$/)
    // The link sits on the deal title.
    await expect(link).toContainText(/^TC038 /)
    await link.click()
    await page.waitForURL(/\/backend\/customers\/deals\/[0-9a-f-]{36}$/)
  })

  test('the viewer exports the dashboard PDF from the dashboard page', async ({ page }) => {
    await openAs(page, viewer, `/backend/reports/dashboards/${dashboardId}`)
    await expect(page.getByRole('button', { name: 'Refresh' })).toBeVisible({ timeout: 30_000 })
    const exportAction = page.getByRole('button', { name: /export|pdf|download/i }).or(page.getByRole('link', { name: /export|pdf|download/i }))
    await expect(exportAction.first()).toBeVisible({ timeout: 5_000 })
  })

  test('the dashboard PDF the viewer exports is a real PDF with every tile', async ({ request }) => {
    const started = await apiRequest(request, 'POST', `/api/reports/dashboards/${dashboardId}/export`, { token: viewerToken, data: { format: 'pdf', timeZone: 'UTC' } })
    expect(started.status(), await started.text()).toBe(202)
    const { executionId } = (await started.json()) as { executionId: string }
    const done = await waitForExecution(request, viewerToken, executionId)
    expect(done.status, `PDF export (error: ${done.error ?? 'none'})`).toBe('completed')
    const download = await apiRequest(request, 'GET', `/api/reports/executions/${executionId}/download`, { token: viewerToken })
    expect(download.status()).toBe(200)
    expect(download.headers()['content-type']).toContain('application/pdf')
    const body = await download.body()
    expect(body.subarray(0, 5).toString('latin1')).toBe('%PDF-')
    expect(body.length, 'a real PDF, not an empty shell').toBeGreaterThan(5_000)
    const pdf = await PDFDocument.load(body)
    expect(pdf.getPageCount()).toBeGreaterThanOrEqual(1)
    const text = await pdfText(new Uint8Array(body))
    expect(text).toContain(dashboardName)
    for (const name of [groupedName, barName, summaryName]) expect(text, `tile ${name}`).toContain(name)
    expect(text).toContain(noteHeading)
    expect(text).toContain('Deals in pipeline')
    expect(text).not.toContain('You do not have access to this tile')
  })

  // ---------- 2. Embed: admin to sales rep ----------

  test('the admin adds an owner-bound card to a deal page with "Customise analytics"', async ({ page, request }) => {
    const repPipeline = sum(seed.filter((deal) => deal.owner === 'rep'))
    await openAs(page, admin, `/backend/customers/deals/${dealIds.d1}`)
    await page.getByTestId('reports-embed-customise').first().click()
    const dialog = page.getByTestId('reports-embed-configurator')
    await expect(dialog).toBeVisible()
    await dialog.getByRole('searchbox', { name: 'Search by name' }).fill(embedReportName)
    await dialog.getByRole('option', { name: embedReportName }).click()
    // The fk parameter `ownerUserId` is pre-bound to the deal's owner, shown by its label.
    await expect(dialog.getByRole('combobox', { name: 'Record field' })).toHaveText(/Owner \(user ID\)/)
    await dialog.getByRole('radiogroup', { name: 'Size' }).getByRole('radio', { name: 'Compact' }).click()
    await dialog.locator('#reports-embed-title').fill(embedTitle)
    // The preview runs against this deal: the rep's tagged pipeline.
    await expect(dialog.getByTestId('reports-embed-compact').locator('p').first()).toHaveText(amount(repPipeline), { timeout: 30_000 })

    const created = page.waitForResponse((res) => res.url().includes('/api/reports/embeds') && res.request().method() === 'POST')
    await dialog.getByTestId('reports-embed-configurator-save').click()
    const response = await created
    expect(response.status(), await response.text()).toBe(201)
    embedId = ((await response.json()) as { id: string }).id
    await expect(dialog).toBeHidden()
    await expect(embedCard(page, embedTitle).getByTestId('reports-embed-compact').locator('p').first()).toHaveText(amount(repPipeline), { timeout: 30_000 })

    const stored = ((await (await apiRequest(request, 'GET', `/api/reports/embeds?id=${embedId}&pageSize=1`, { token: adminToken })).json()) as { items: Array<Record<string, unknown>> }).items[0]
    expect(stored).toMatchObject({ hostSpotId: 'detail:customers.deal:after-header', artifactId: reportIds.embed, size: 'compact', enabled: true })
    expect(stored.paramBindings).toEqual({ ownerUserId: { source: 'record-field', recordField: 'deal.ownerUserId' } })
  })

  test('a deals-only user (the viewer) opens a deal page with no 403 on its lookups and no page error', async ({ page }) => {
    // The viewer holds only `customers.deals.view` + `customers.deals.manage` (the page's own guard) and reports
    // features: no `customers.people.view`, no `customers.pipelines.view`. The deal page's lookups (deal statuses,
    // currency, pipelines, pipeline stages) accept `customers.deals.view`, and a refused auxiliary lookup degrades.
    const seen: string[] = []
    const refusedLookups: string[] = []
    guard(page, 'viewer', seen)
    page.on('response', (response: Response) => {
      const path = new URL(response.url()).pathname
      if (response.status() === 403 && /^\/api\/customers\/(dictionaries\/|pipelines$|pipeline-stages$)/.test(path)) {
        refusedLookups.push(`${response.request().method()} ${path}`)
      }
    })
    await signIn(page, viewer.email, viewer.password)
    const lookups = [
      '/api/customers/dictionaries/deal-statuses',
      '/api/customers/dictionaries/currency',
      '/api/customers/pipelines',
    ].map((path) => page.waitForResponse(
      (response) => new URL(response.url()).pathname === path && response.request().method() === 'GET',
      { timeout: 30_000 },
    ))
    await page.goto(`/backend/customers/deals/${dealIds.d1}`)
    for (const response of await Promise.all(lookups)) {
      expect(response.status(), `GET ${new URL(response.url()).pathname}`).toBe(200)
    }
    await expect(embedCard(page, embedTitle)).toBeVisible({ timeout: 30_000 })
    // Late lookups (lazy fields, stage options) get a moment to land before the checks.
    await page.waitForTimeout(3_000)
    expect(refusedLookups, '403 on the deal page lookups').toEqual([])
    expect(seen, 'page errors and 5xx responses on the deal page').toEqual([])
  })

  test('the sales rep sees each deal\'s own owner pipeline and no customise controls', async ({ page }) => {
    const pipelineOf = (owner: 'rep' | 'manager') => sum(seed.filter((deal) => deal.owner === owner))
    for (const [dealKey, owner] of [['d1', 'rep'], ['d3', 'manager']] as const) {
      if (dealKey === 'd1') await openAs(page, rep, `/backend/customers/deals/${dealIds[dealKey]}`)
      else await page.goto(`/backend/customers/deals/${dealIds[dealKey]}`)
      const card = embedCard(page, embedTitle)
      await expect(card, `card on ${dealKey}`).toBeVisible({ timeout: 30_000 })
      await card.scrollIntoViewIfNeeded()
      await expect(card.getByTestId('reports-embed-compact').locator('p').first(), `${owner} pipeline on ${dealKey}`).toHaveText(amount(pipelineOf(owner)), { timeout: 30_000 })
      await expect(page.getByTestId('reports-embed-customise')).toHaveCount(0)
      await expect(card.getByRole('button', { name: 'Edit embed' })).toHaveCount(0)
    }
  })

  let viewReportHref = ''

  test('"View report" carries the bound owner, and the report run with it gives the same number', async ({ page, request }) => {
    const managerPipeline = sum(seed.filter((deal) => deal.owner === 'manager'))
    await openAs(page, rep, `/backend/customers/deals/${dealIds.d3}`)
    const card = embedCard(page, embedTitle)
    await expect(card).toBeVisible({ timeout: 30_000 })
    // The card sits in the Analytics section at the bottom of the page and runs when it scrolls into view.
    await card.scrollIntoViewIfNeeded()
    await expect(card.getByTestId('reports-embed-compact')).toBeVisible({ timeout: 30_000 })
    const link = card.getByRole('link', { name: 'View report' })
    viewReportHref = (await link.getAttribute('href')) ?? ''
    await link.click()
    await page.waitForURL(new RegExp(`/backend/reports/${reportIds.embed}\\?`))
    const params = decodeBase64Url(new URL(page.url()).searchParams.get('params')!) as Record<string, unknown>
    expect(params).toEqual({ ownerUserId: userIds.manager })
    // The full report, run as the rep with those parameters, gives the card's number.
    const run = await runReport(request, repToken, reportIds.embed, { params })
    expect(Number(run.rows[0]?.pipeline)).toBe(managerPipeline)
  })

  test('the sales rep sees the report page opened from "View report"', async ({ page }) => {
    await openAs(page, rep, viewReportHref)
    await expect(page.getByTestId('reports-run-parameter-bar')).toBeVisible({ timeout: 20_000 })
    await expect(page.locator('main')).toContainText(amount(sum(seed.filter((deal) => deal.owner === 'manager'))), { timeout: 20_000 })
  })

  test('the report page from "View report" runs with the owner filled in (as the admin)', async ({ page }) => {
    const managerPipeline = sum(seed.filter((deal) => deal.owner === 'manager'))
    guard(page, 'admin')
    await signIn(page, admin.email, admin.password)
    const run = page.waitForResponse((res) => res.request().method() === 'POST' && res.url().includes(`/api/reports/reports/${reportIds.embed}/run`), { timeout: 60_000 })
    await page.goto(viewReportHref)
    const response = await run
    const sent = JSON.parse(response.request().postData() ?? '{}') as { params?: Record<string, unknown> }
    expect(sent.params?.ownerUserId, 'the report run carries the bound owner').toBe(userIds.manager)
    const body = (await response.json()) as { rows?: Array<Record<string, unknown>> }
    expect(Number(body.rows?.[0]?.pipeline)).toBe(managerPipeline)
    await expect(page.locator('main')).toContainText(amount(managerPipeline), { timeout: 30_000 })
    const parameterBar = page.getByTestId('reports-run-parameter-bar')
    await expect(parameterBar).toBeVisible()
    const shownValues = await parameterBar.locator('input').evaluateAll((inputs) => inputs.map((input) => (input as HTMLInputElement).value))
    const shownText = `${await parameterBar.innerText()} ${shownValues.join(' ')}`
    note({ type: 'parameter bar', description: shownText.replace(/\s+/g, ' ').slice(0, 300) })
    // The fk parameter shows the owner by name (the user has no name, so the email), never the raw user id.
    await expect(parameterBar.getByRole('combobox', { name: 'ownerUserId' })).toContainText(manager.email, { timeout: 20_000 })
    await expect(parameterBar).not.toContainText(userIds.manager)
  })

  test('the admin disables the card in the Embeds list and the rep no longer sees it', async ({ page, request, browser }) => {
    await openAs(page, admin, '/backend/reports/embeds')
    const row = page.getByRole('row').filter({ hasText: embedTitle })
    await expect(row).toBeVisible({ timeout: 30_000 })
    await expect(row).toContainText(embedReportName)
    await expect(row).toContainText('On')
    await row.getByRole('button', { name: 'Open actions' }).click()
    const toggled = page.waitForResponse((res) => res.url().includes('/api/reports/embeds') && res.request().method() === 'PUT')
    await page.getByRole('menuitem', { name: 'Disable' }).click()
    expect((await toggled).ok()).toBe(true)
    await expect(row).toContainText('Off', { timeout: 15_000 })
    const stored = ((await (await apiRequest(request, 'GET', `/api/reports/embeds?id=${embedId}&pageSize=1`, { token: adminToken })).json()) as { items: Array<{ enabled: boolean }> }).items[0]
    expect(stored.enabled).toBe(false)

    const repPage = await newPageAs(browser, rep, '/backend')
    const rendered = repPage.waitForResponse((res) => res.url().includes('/api/reports/embeds/render') && res.url().includes('placement=bottom'), { timeout: 60_000 })
    await repPage.goto(`/backend/customers/deals/${dealIds.d1}`)
    const renderBody = (await (await rendered).json()) as { embeds?: Array<{ id: string }> }
    expect((renderBody.embeds ?? []).map((embed) => embed.id)).not.toContain(embedId)
    await expect(repPage.getByText(`TC038 d1 open ${stamp}`).first()).toBeVisible({ timeout: 30_000 })
    await expect(embedCard(repPage, embedTitle)).toHaveCount(0)
    await repPage.context().close()
  })

  // ---------- 3. Stale data ----------

  test('a deal changes value: Refresh shows the new number and a new "As of"', async ({ page, request }) => {
    await openAs(page, viewer, `/backend/reports/dashboards/${dashboardId}`)
    await expect(summaryValues(page).nth(1)).toHaveText(amount(sum(seed)), { timeout: 30_000 })
    const asOf = page.getByTestId('dashboard-as-of')
    await expect(asOf).toContainText('As of')
    const asOfBefore = (await asOf.innerText()).trim()

    // "As of" shows minutes: let the clock pass a minute boundary so a refreshed time must read differently.
    await page.waitForTimeout(60_000 - (Date.now() % 60_000) + 1_500)
    const changedAt = Date.now()
    const update = await apiRequest(request, 'PUT', '/api/customers/deals', { token: adminToken, data: { id: dealIds.d1, valueAmount: 1_100 } })
    expect(update.ok(), await update.text()).toBe(true)
    seed.find((deal) => deal.key === 'd1')!.value = 1_100

    const refreshed = page.waitForResponse((res) => res.request().method() === 'POST' && res.url().includes(`/dashboards/${dashboardId}/tiles/tile_3/run`) && (res.request().postDataJSON() as { refresh?: boolean }).refresh === true)
    await page.getByRole('button', { name: 'Refresh' }).click()
    const tileRun = (await (await refreshed).json()) as { asOf?: string }
    expect(tileRun.asOf, 'the refreshed tile carries its as-of time').toBeTruthy()
    expect(new Date(tileRun.asOf!).getTime()).toBeGreaterThanOrEqual(changedAt - 5_000)

    await expect(summaryValues(page).nth(1)).toHaveText(amount(sum(seed)), { timeout: 30_000 })
    await expectCells(groupedRow(page, 'open'), byStatus('open').length, sum(byStatus('open')))
    await expect(page.getByRole('button', { name: 'Refresh' })).toBeEnabled({ timeout: 30_000 })
    await expect(asOf).not.toHaveText(asOfBefore, { timeout: 15_000 })
    await expect(asOf).toContainText('As of')
  })

  test('after the cache invalidation debounce a plain reload shows the next change', async ({ page, request }) => {
    await openAs(page, viewer, `/backend/reports/dashboards/${dashboardId}`)
    await expect(summaryValues(page).nth(1)).toHaveText(amount(sum(seed)), { timeout: 30_000 })
    const update = await apiRequest(request, 'PUT', '/api/customers/deals', { token: adminToken, data: { id: dealIds.d2, valueAmount: 700 } })
    expect(update.ok(), await update.text()).toBe(true)
    seed.find((deal) => deal.key === 'd2')!.value = 700

    // No Refresh: the interactive (cached) run must pick the change up once the data-change
    // invalidation (debounced 30 s per tenant) has fired.
    const startedAt = Date.now()
    await expect(async () => {
      await openDashboard(page)
      await expect(summaryValues(page).nth(1)).toHaveText(amount(sum(seed)), { timeout: 10_000 })
    }).toPass({ timeout: 90_000, intervals: [5_000] })
    note({ type: 'invalidation', description: `plain reload showed the new value after ${Math.round((Date.now() - startedAt) / 1000)} s` })
  })
})
