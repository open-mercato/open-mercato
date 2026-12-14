import { test, expect, type Page } from '@playwright/test'
import { login } from '@open-mercato/core/modules/core/__integration__/helpers/auth'
import { apiRequest, getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api'
import { deleteEntityByBody } from '@open-mercato/core/modules/core/__integration__/helpers/crmFixtures'

/**
 * TC-REPORTS-022: schedule, snapshot, dashboard and embed forms in the browser.
 *
 *  1. New schedule with an alert condition: the measure picker names the measure
 *     (not its alias), the schedule is created and listed with its alert summary.
 *  2. New snapshot on a grouped report is created and listed.
 *  3. New dashboard opens its (empty) page and is listed.
 *  4. New embed on the company page for a report is created and listed.
 */

type FolderItem = { id: string; kind: string; ownedByViewer?: boolean }
type ListResponse = { items: Array<{ id: string; name?: string; title?: string; reportId?: string; displayTitle?: string | null; condition?: { measure: string } | null }> }

async function pickOption(page: Page, comboboxName: string, option: string | RegExp) {
  await expect(async () => {
    await page.keyboard.press('Escape')
    await page.getByRole('combobox', { name: comboboxName }).click()
    await page.getByRole('option', { name: option }).first().click({ timeout: 2_000 })
  }).toPass({ timeout: 30_000 })
}

/** Searchable combobox input: type to search on the server, then pick the option. */
async function searchOption(page: Page, comboboxName: string | RegExp, query: string, option: string | RegExp) {
  await expect(async () => {
    const input = page.getByRole('combobox', { name: comboboxName })
    await input.fill('')
    await input.fill(query)
    await page.getByRole('option', { name: option }).first().click({ timeout: 3_000 })
  }).toPass({ timeout: 30_000 })
}

test.describe('TC-REPORTS-022: schedule, snapshot, dashboard and embed forms', () => {
  test.describe.configure({ timeout: 180_000, retries: 0 })
  const source = `qa-ui-022-${Date.now().toString(36)}`
  const reportName = `TC022 grouped ${source}`
  let token = ''
  let reportId = ''
  const cleanup: Array<{ path: string; id: string }> = []

  test.beforeAll(async ({ request }) => {
    token = await getAuthToken(request)
    const folders = await apiRequest(request, 'GET', '/api/reports/folders?pageSize=100', { token })
    const folderId = ((await folders.json()) as { items: FolderItem[] }).items.find((f) => f.kind === 'private' && f.ownedByViewer)!.id
    const response = await apiRequest(request, 'POST', '/api/reports/reports', {
      token,
      data: {
        folderId,
        name: reportName,
        type: 'grouped',
        datasetId: 'customers.deals',
        definition: { type: 'grouped', fields: ['status'], groupBy: ['status'], measures: [{ field: 'value_amount', aggregation: 'sum' }], filters: [], sort: [] },
      },
    })
    expect(response.status()).toBe(201)
    reportId = ((await response.json()) as { id: string }).id
  })

  test.afterAll(async ({ request }) => {
    for (const entry of cleanup.reverse()) await deleteEntityByBody(request, token, entry.path, entry.id)
    if (reportId) await deleteEntityByBody(request, token, '/api/reports/reports', reportId)
  })

  const findListed = async (request: Parameters<typeof apiRequest>[0], path: string, name: string) => {
    const response = await apiRequest(request, 'GET', `${path}?pageSize=100`, { token })
    const items = ((await response.json()) as ListResponse).items
    return items.find((item) => item.name === name || item.title === name || item.displayTitle === name) ?? null
  }

  test('a schedule with an alert condition names the measure and is listed', async ({ page, request }) => {
    const name = `TC022 schedule ${source}`
    await login(page, 'admin')
    await page.goto('/backend/reports/schedules/new')
    await searchOption(page, /^Report/, source, reportName)
    await page.getByRole('textbox', { name: 'Name *' }).fill(name)
    await page.getByRole('textbox', { name: /^Recipient emails/ }).fill('admin@acme.com')
    await page.getByRole('checkbox', { name: 'Send only when a condition is met' }).check()
    const measure = page.getByRole('combobox', { name: 'Measure' })
    await expect(measure).not.toHaveText(/sum_value_amount/)
    await expect(measure).toContainText(/Value/)
    await page.getByRole('spinbutton', { name: 'Value' }).fill('1000')
    await page.getByRole('button', { name: 'Create schedule' }).first().click()
    await page.waitForURL(/\/backend\/reports\/schedules$/)
    const listed = await findListed(request, '/api/reports/schedules', name)
    expect(listed, 'schedule stored').not.toBeNull()
    cleanup.push({ path: '/api/reports/schedules', id: listed!.id })
    expect(listed!.condition?.measure).toBe('sum_value_amount')
    await expect(page.getByRole('row', { name: new RegExp(name) })).toBeVisible()
    await expect(page.getByRole('row', { name: new RegExp(name) }).getByTestId('reports-schedule-alert-summary')).toContainText('1000')
  })

  test('a snapshot of a grouped report is created and listed', async ({ page, request }) => {
    const name = `TC022 snapshot ${source}`
    await login(page, 'admin')
    await page.goto('/backend/reports/snapshots/new')
    await searchOption(page, /^Report/, source, reportName)
    await page.getByRole('textbox', { name: 'Name *' }).fill(name)
    await page.getByRole('button', { name: 'Create snapshot' }).first().click()
    await page.waitForURL(/\/backend\/reports\/snapshots$/)
    const listed = await findListed(request, '/api/reports/snapshots', name)
    expect(listed, 'snapshot stored').not.toBeNull()
    cleanup.push({ path: '/api/reports/snapshots', id: listed!.id })
    await expect(page.getByRole('row', { name: new RegExp(name) })).toBeVisible()
  })

  test('a new dashboard opens its empty page and is listed', async ({ page, request }) => {
    const name = `TC022 dashboard ${source}`
    await login(page, 'admin')
    await page.goto('/backend/reports/dashboards/new')
    await page.getByRole('textbox', { name: 'Name *' }).fill(name)
    await pickOption(page, 'Folder *', /My Reports/)
    await page.getByRole('button', { name: 'Create dashboard' }).first().click()
    await page.waitForURL(/\/backend\/reports\/dashboards\/[0-9a-f-]{36}$/)
    cleanup.push({ path: '/api/reports/dashboards', id: page.url().split('/').pop()! })
    await expect(page.getByRole('heading', { level: 1, name })).toBeVisible()
    await expect(page.getByText('0 tiles')).toHaveCount(0)
    await page.goto('/backend/reports/dashboards')
    await page.getByRole('searchbox', { name: /Search dashboards/ }).fill(source)
    await expect(page.getByRole('row', { name: new RegExp(name) })).toBeVisible()
    expect(await findListed(request, '/api/reports/dashboards', name)).not.toBeNull()
  })

  test('an embed of a report on the company page is created and listed', async ({ page, request }) => {
    const title = `TC022 embed ${source}`
    await login(page, 'admin')
    await page.goto('/backend/reports/embeds/new')
    await page.getByRole('button', { name: /Customer.*company/ }).click()
    await searchOption(page, /^Report/, source, reportName)
    await page.getByRole('textbox', { name: 'Display title' }).fill(title)
    await expect(page.getByRole('button', { name: 'Save embed' })).toBeEnabled()
    await page.getByRole('button', { name: 'Save embed' }).click()
    await page.waitForURL(/\/backend\/reports\/embeds$/)
    const listed = await findListed(request, '/api/reports/embeds', title)
    expect(listed, 'embed stored').not.toBeNull()
    cleanup.push({ path: '/api/reports/embeds', id: listed!.id })
    const row = page.getByRole('row', { name: new RegExp(title) })
    await expect(row).toBeVisible()
    await expect(row).toContainText(reportName)
    await expect(row).not.toContainText(reportId)
  })
})
