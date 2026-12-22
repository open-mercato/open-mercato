import { test, expect, type APIRequestContext, type Page } from '@playwright/test'
import { login } from '@open-mercato/core/modules/core/__integration__/helpers/auth'
import { apiRequest, getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api'

/**
 * TC-REPORTS-040: the edit screens for what used to be API-only (E2E).
 *
 *  1. New schedule: saving without any recipient shows "Add at least one recipient".
 *  2. Edit a schedule from the list: the report is fixed (shown by name), add a user and a role
 *     recipient next to the e-mail, set a report parameter, rename; the API stores all of it and
 *     the list counts "1 email · 1 user · 1 role". An unknown schedule id shows "not found".
 *  3. Edit a snapshot: retention, the report parameter and Enabled; the API stores them.
 *  4. Dashboards list: the Folder column names the folder; Move… sends the dashboard to another
 *     folder (the dialog lists only folders the admin may edit, never the current one).
 *  5. Dashboard "Export PDF": the button sends the filter-bar selection; the PDF lists the filter
 *     under its title and its report tile is narrowed by it.
 */

type Principals = { users: Array<{ id: string; label: string; email: string | null }>; roles: Array<{ id: string; name: string }> }
type FolderItem = { id: string; name: string; kind: string; ownedByViewer?: boolean; parentFolderId: string | null }
type Execution = { id: string; status: string; error?: string | null }

const stamp = Date.now().toString(36)
const REPORT = `TC040 Kinds ${stamp}`
const SCHEDULE = `TC040 weekly ${stamp}`
const SCHEDULE_RENAMED = `TC040 weekly kinds ${stamp}`
const SNAPSHOT = `TC040 kinds history ${stamp}`
const DASHBOARD = `TC040 Board ${stamp}`
const ARCHIVE = `TC040 Archive ${stamp}`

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

async function waitForExecution(request: APIRequestContext, token: string, id: string): Promise<Execution> {
  let last: Execution | null = null
  await expect
    .poll(async () => {
      const response = await apiRequest(request, 'GET', `/api/reports/executions/${id}`, { token })
      last = (await response.json()) as Execution
      return ['completed', 'failed', 'cancelled', 'skipped'].includes(last.status)
    }, { timeout: 120_000, intervals: [500, 1000] })
    .toBe(true)
  return last!
}

async function rowAction(page: Page, name: string, action: string) {
  await page.getByRole('row').filter({ hasText: name }).getByRole('button', { name: 'Open actions' }).click()
  await page.getByRole('menuitem', { name: action }).click()
}

function fieldGroup(page: Page, label: string) {
  return page.getByRole('group', { name: label })
}

test.describe.serial('TC-REPORTS-040: edit screens for schedules, snapshots and dashboards', () => {
  test.describe.configure({ timeout: 240_000 })
  let token = ''
  let privateFolderId = ''
  let archiveId = ''
  let reportId = ''
  let scheduleId = ''
  let snapshotId = ''
  let dashboardId = ''
  let user: Principals['users'][number]
  let role: Principals['roles'][number]
  const errors: string[] = []

  test.beforeAll(async ({ request }) => {
    token = await getAuthToken(request)
    const folders = ((await (await apiRequest(request, 'GET', '/api/reports/folders?pageSize=100', { token })).json()) as { items: FolderItem[] }).items
    privateFolderId = folders.find((folder) => folder.kind === 'private' && folder.ownedByViewer && !folder.parentFolderId)!.id
    const archive = await apiRequest(request, 'POST', '/api/reports/folders', { token, data: { kind: 'private', name: ARCHIVE } })
    expect(archive.status(), await archive.text()).toBe(201)
    archiveId = ((await archive.json()) as { id: string }).id

    const report = await apiRequest(request, 'POST', '/api/reports/reports', {
      token,
      data: {
        folderId: privateFolderId,
        name: REPORT,
        type: 'grouped',
        datasetId: 'customers.entities',
        parameters: [{ key: 'kind_param', kind: 'string' }],
        definition: {
          type: 'grouped',
          fields: ['kind'],
          groupBy: ['kind'],
          measures: [{ field: 'id', aggregation: 'count', alias: 'entities' }],
          filters: [{ kind: 'parameter', field: 'kind', op: 'eq', parameter: 'kind_param' }],
          sort: [],
        },
      },
    })
    expect(report.status(), await report.text()).toBe(201)
    reportId = ((await report.json()) as { id: string }).id

    const schedule = await apiRequest(request, 'POST', '/api/reports/schedules', {
      token,
      data: {
        reportId,
        name: SCHEDULE,
        cadence: 'daily@07:00',
        timezone: 'UTC',
        recipients: [{ type: 'email', email: `tc040-${stamp}@example.com` }],
        runAs: 'owner',
        enabled: true,
      },
    })
    expect(schedule.status(), await schedule.text()).toBe(201)
    scheduleId = ((await schedule.json()) as { id: string }).id

    const snapshot = await apiRequest(request, 'POST', '/api/reports/snapshots', {
      token,
      data: { reportId, name: SNAPSHOT, cadence: 'daily@04:00', timezone: 'UTC', retentionDays: 365 },
    })
    expect(snapshot.status(), await snapshot.text()).toBe(201)
    snapshotId = ((await snapshot.json()) as { id: string }).id

    const dashboard = await apiRequest(request, 'POST', '/api/reports/dashboards', {
      token,
      data: {
        folderId: privateFolderId,
        name: DASHBOARD,
        layout: { tiles: [{ id: 'tile_kinds', kind: 'report', reportId, x: 0, y: 0, w: 12, h: 4 }] },
        filters: {
          filters: [{
            id: 'kind',
            label: 'Entity kind',
            mode: 'single',
            source: { type: 'static', options: [{ value: 'person', label: 'People only' }, { value: 'company', label: 'Companies only' }] },
            defaultValue: 'person',
          }],
          mappings: { tile_kinds: { kind: 'kind' } },
        },
      },
    })
    expect(dashboard.status(), await dashboard.text()).toBe(201)
    dashboardId = ((await dashboard.json()) as { id: string }).id

    const principals = (await (await apiRequest(request, 'GET', '/api/reports/share-principals', { token })).json()) as Principals
    user = principals.users.find((entry) => (entry.email ?? '').includes('employee')) ?? principals.users[0]
    role = principals.roles.find((entry) => entry.name === 'employee') ?? principals.roles[0]
    expect(user && role, 'share-principals lists users and roles').toBeTruthy()
  })

  test.afterAll(async ({ request }) => {
    if (dashboardId) await apiRequest(request, 'DELETE', `/api/reports/dashboards?id=${dashboardId}`, { token })
    if (snapshotId) await apiRequest(request, 'DELETE', `/api/reports/snapshots?id=${snapshotId}`, { token })
    if (scheduleId) await apiRequest(request, 'DELETE', `/api/reports/schedules?id=${scheduleId}`, { token })
    if (reportId) await apiRequest(request, 'DELETE', `/api/reports/reports?id=${reportId}`, { token })
    if (archiveId) await apiRequest(request, 'DELETE', `/api/reports/folders?id=${archiveId}&withSchedules=true`, { token })
  })

  test.beforeEach(async ({ page }) => {
    page.on('pageerror', (error) => errors.push(error.message))
    await login(page, 'admin')
  })

  test.afterEach(() => {
    expect(errors, 'no uncaught page errors').toEqual([])
  })

  test('a new schedule needs at least one recipient', async ({ page }) => {
    await page.goto(`/backend/reports/schedules/new?reportId=${reportId}`)
    await expect(page.getByRole('combobox', { name: /^Report/ })).toHaveValue(REPORT, { timeout: 30_000 })
    await expect(page.getByLabel('kind_param')).toBeVisible()
    await page.getByRole('textbox', { name: /^Name/ }).fill(`TC040 no recipients ${stamp}`)
    await page.getByRole('button', { name: 'Create schedule' }).first().click()
    await expect(page.getByText('Add at least one recipient: a user, a role or an email address.').first()).toBeVisible()
    await expect(page).toHaveURL(/\/schedules\/new/)
  })

  test('edit a schedule: user and role recipients, report parameter, new name', async ({ page, request }) => {
    await page.goto('/backend/reports/schedules')
    await rowAction(page, SCHEDULE, 'Edit')
    await expect(page).toHaveURL(new RegExp(`/backend/reports/schedules/${scheduleId}$`))
    await expect(page.getByText('The report of a schedule cannot change.', { exact: false })).toBeVisible()
    await expect(page.getByRole('combobox', { name: /^Report/ })).toHaveValue(REPORT, { timeout: 30_000 })

    await page.getByRole('textbox', { name: /^Name/ }).fill(SCHEDULE_RENAMED)
    await fieldGroup(page, 'Recipient users').getByRole('button', { name: user.label, exact: false }).first().click()
    await fieldGroup(page, 'Recipient roles').getByRole('button', { name: role.name, exact: true }).click()
    await page.getByLabel('kind_param').fill('person')
    await page.getByRole('button', { name: 'Save schedule' }).first().click()

    await expect(page.getByText('Schedule saved.').first()).toBeVisible()
    await expect(page).toHaveURL(/\/backend\/reports\/schedules$/)
    const row = page.getByRole('row').filter({ hasText: SCHEDULE_RENAMED })
    await expect(row).toContainText('1 email · 1 user · 1 role')

    const stored = (await (await apiRequest(request, 'GET', `/api/reports/schedules?id=${scheduleId}&pageSize=1`, { token })).json()) as {
      items: Array<{ name: string; reportId: string; params: Record<string, unknown>; recipients: Array<Record<string, string>>; enabled: boolean }>
    }
    const schedule = stored.items[0]
    expect(schedule.name).toBe(SCHEDULE_RENAMED)
    expect(schedule.reportId).toBe(reportId)
    expect(schedule.params).toEqual({ kind_param: 'person' })
    expect(schedule.enabled).toBe(true)
    expect(schedule.recipients).toEqual(expect.arrayContaining([
      { type: 'user', userId: user.id },
      { type: 'role', roleId: role.id },
      { type: 'email', email: `tc040-${stamp}@example.com` },
    ]))
    expect(schedule.recipients).toHaveLength(3)
  })

  test('an unknown schedule id shows "not found"', async ({ page }) => {
    await page.goto('/backend/reports/schedules/00000000-0000-4000-8000-000000000000')
    await expect(page.getByText('Schedule not found or you cannot edit it.')).toBeVisible()
  })

  test('edit a snapshot: retention, parameter and Enabled', async ({ page, request }) => {
    await page.goto('/backend/reports/snapshots')
    await rowAction(page, SNAPSHOT, 'Edit')
    await expect(page).toHaveURL(new RegExp(`/backend/reports/snapshots/${snapshotId}$`))
    await expect(page.getByText('The report of a snapshot cannot change', { exact: false })).toBeVisible()
    await page.getByLabel(/Keep history/).fill('30')
    await page.getByLabel('kind_param').fill('company')
    await page.getByRole('checkbox', { name: 'Enabled' }).uncheck()
    await page.getByRole('button', { name: 'Save snapshot' }).first().click()
    await expect(page.getByText('Snapshot saved.').first()).toBeVisible()
    await expect(page).toHaveURL(/\/backend\/reports\/snapshots$/)

    const stored = (await (await apiRequest(request, 'GET', `/api/reports/snapshots?id=${snapshotId}&pageSize=1`, { token })).json()) as {
      items: Array<{ retentionDays: number; params: Record<string, unknown>; enabled: boolean; nextRunAt: string | null }>
    }
    expect(stored.items[0]).toMatchObject({ retentionDays: 30, params: { kind_param: 'company' }, enabled: false, nextRunAt: null })
  })

  test('move a dashboard to another folder from the list', async ({ page, request }) => {
    await page.goto('/backend/reports/dashboards')
    const row = page.getByRole('row').filter({ hasText: DASHBOARD })
    const folders = ((await (await apiRequest(request, 'GET', '/api/reports/folders?pageSize=100', { token })).json()) as { items: FolderItem[] }).items
    const currentName = folders.find((folder) => folder.id === privateFolderId)!.name
    await expect(row).toContainText(currentName)

    await rowAction(page, DASHBOARD, 'Move…')
    const dialog = page.getByRole('dialog')
    await expect(dialog).toContainText(`Move dashboard "${DASHBOARD}"`)
    await expect(dialog.getByRole('radio', { name: currentName, exact: true })).toHaveCount(0)
    await dialog.getByRole('radio', { name: ARCHIVE, exact: true }).check()
    await dialog.getByRole('button', { name: 'Move', exact: true }).click()
    await expect(page.getByText('Dashboard moved.').first()).toBeVisible()
    await expect(page.getByRole('row').filter({ hasText: DASHBOARD })).toContainText(ARCHIVE)

    const stored = (await (await apiRequest(request, 'GET', `/api/reports/dashboards?id=${dashboardId}&pageSize=1`, { token })).json()) as { items: Array<{ folderId: string }> }
    expect(stored.items[0].folderId).toBe(archiveId)
  })

  test('Export PDF prints the filter-bar selection and narrows the tile by it', async ({ page, request }) => {
    test.setTimeout(240_000)
    await page.goto(`/backend/reports/dashboards/${dashboardId}`)
    await expect(page.getByRole('heading', { name: DASHBOARD })).toBeVisible()
    const exported = page.waitForResponse((response) => response.url().includes(`/api/reports/dashboards/${dashboardId}/export`) && response.request().method() === 'POST')
    await page.getByRole('button', { name: 'Export PDF' }).click()
    const response = await exported
    expect(response.status()).toBe(202)
    expect(response.request().postDataJSON()).toMatchObject({ format: 'pdf', filters: { kind: 'person' } })
    await expect(page.getByText('The export is being prepared.', { exact: false }).first()).toBeVisible()

    const { executionId } = (await response.json()) as { executionId: string }
    const done = await waitForExecution(request, token, executionId)
    expect(done.status, `PDF export (error: ${done.error ?? 'none'})`).toBe('completed')
    const download = await apiRequest(request, 'GET', `/api/reports/executions/${executionId}/download`, { token })
    expect(download.status()).toBe(200)
    const text = await pdfText(new Uint8Array(await download.body()))
    expect(text).toContain('Entity kind')
    expect(text).toContain('People only')
    expect(text.toLowerCase()).toContain('person')
    expect(text.toLowerCase()).not.toContain('company')
  })
})
