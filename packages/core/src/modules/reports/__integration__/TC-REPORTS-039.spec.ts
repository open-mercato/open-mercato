import { test, expect, type APIRequestContext, type Page } from '@playwright/test'
import { login } from '@open-mercato/core/modules/core/__integration__/helpers/auth'
import { apiRequest, getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api'

/**
 * TC-REPORTS-039: an admin reorganises reports from the folder navigator (E2E).
 *
 * One serial journey through the reports list, checked against the API after every step:
 *  1. A sub-folder created inside a selected folder is shown indented under it.
 *  2. Rename a folder (Escape cancels, Enter saves).
 *  3. Move a folder under another; the dialog never offers the folder itself or a descendant.
 *  4. Report row actions: Move… to the sub-folder, Duplicate (opens the copy), Schedule… (preselects the report).
 *  5. Delete the top folder: the active schedule inside asks a second confirmation; Cancel keeps
 *     everything, "Delete with schedules" removes the sub-tree, its reports and the schedule.
 *  6. Undo from the operation banner restores the folders, reports and the schedule.
 *
 * Parent spec Mockup 1 ("Right-click on a folder: New folder, Rename, Move, Share…, Delete";
 * "Right-click on a report row: Run, Edit, Move…, Duplicate, Schedule…, Delete").
 */

type FolderItem = { id: string; name: string; parentFolderId: string | null }
type ReportItem = { id: string; name: string; folderId: string; definition: unknown }

const stamp = Date.now().toString(36)
const TOP = `TC039 Sales ${stamp}`
const OTHER = `TC039 Archive ${stamp}`
const SUB = `TC039 Q1 ${stamp}`
const SUB_RENAMED = `TC039 Q1 reviews ${stamp}`
const REPORT = `TC039 Pipeline ${stamp}`

async function listFolders(request: APIRequestContext, token: string): Promise<FolderItem[]> {
  const response = await apiRequest(request, 'GET', '/api/reports/folders?pageSize=100', { token })
  return ((await response.json()) as { items: FolderItem[] }).items
}

async function findReports(request: APIRequestContext, token: string, q: string): Promise<ReportItem[]> {
  const response = await apiRequest(request, 'GET', `/api/reports/reports?q=${encodeURIComponent(q)}&pageSize=50`, { token })
  return ((await response.json()) as { items: ReportItem[] }).items
}

async function listSchedules(request: APIRequestContext, token: string): Promise<Array<{ id: string; reportId: string; enabled: boolean }>> {
  const response = await apiRequest(request, 'GET', '/api/reports/schedules?pageSize=100', { token })
  return ((await response.json()) as { items: Array<{ id: string; reportId: string; enabled: boolean }> }).items
}

function folderRow(page: Page, name: string) {
  return page.locator('li[data-folder-id]').filter({ has: page.getByRole('button', { name, exact: true }) })
}

async function folderAction(page: Page, name: string, action: string) {
  const row = folderRow(page, name)
  await row.hover()
  await row.getByRole('button', { name: 'Open actions' }).click()
  await page.getByRole('menuitem', { name: action }).click()
}

async function reportAction(page: Page, name: string, action: string) {
  await page.getByRole('row').filter({ hasText: name }).getByRole('button', { name: 'Open actions' }).click()
  await page.getByRole('menuitem', { name: action }).click()
}

async function confirmDialog(page: Page) {
  return page.getByRole('alertdialog').or(page.getByRole('dialog')).last()
}

test.describe.serial('TC-REPORTS-039: reorganise reports from the folder navigator', () => {
  test.describe.configure({ timeout: 240_000 })
  let token = ''
  let topId = ''
  let otherId = ''
  let reportId = ''
  let scheduleId = ''
  const errors: string[] = []

  test.beforeAll(async ({ request }) => {
    token = await getAuthToken(request)
    const create = async (name: string) => {
      const response = await apiRequest(request, 'POST', '/api/reports/folders', { token, data: { kind: 'private', name } })
      expect(response.status(), await response.text()).toBe(201)
      return ((await response.json()) as { id: string }).id
    }
    topId = await create(TOP)
    otherId = await create(OTHER)
    const report = await apiRequest(request, 'POST', '/api/reports/reports', {
      token,
      data: {
        folderId: topId,
        name: REPORT,
        type: 'summary',
        datasetId: 'customers.deals',
        definition: { type: 'summary', measures: [{ field: 'id', aggregation: 'count', alias: 'deals' }], filters: [] },
      },
    })
    expect(report.status(), await report.text()).toBe(201)
    reportId = ((await report.json()) as { id: string }).id
    const schedule = await apiRequest(request, 'POST', '/api/reports/schedules', {
      token,
      data: {
        reportId,
        name: `TC039 weekly ${stamp}`,
        cadence: 'daily@07:00',
        timezone: 'UTC',
        recipients: [{ type: 'email', email: `tc039-${stamp}@example.com` }],
        runAs: 'owner',
        enabled: true,
      },
    })
    expect(schedule.status(), await schedule.text()).toBe(201)
    scheduleId = ((await schedule.json()) as { id: string }).id
  })

  test.afterAll(async ({ request }) => {
    const folders = await listFolders(request, token).catch(() => [] as FolderItem[])
    for (const folder of folders.filter((entry) => entry.name.includes(stamp) && entry.parentFolderId === null)) {
      await apiRequest(request, 'DELETE', `/api/reports/folders?id=${folder.id}&withSchedules=true`, { token }).catch(() => undefined)
    }
  })

  test('folders: create inside, rename, move', async ({ page, request }) => {
    page.on('pageerror', (error) => errors.push(error.message))
    page.on('response', (response) => { if (response.status() >= 500) errors.push(`${response.status()} ${response.url()}`) })
    await login(page, 'admin')
    await page.goto('/backend/reports')

    // 1. Select the top folder and create a sub-folder in it: it is listed right below, indented.
    await page.getByRole('button', { name: TOP, exact: true }).click()
    await page.getByRole('button', { name: 'New folder' }).click()
    const createDialog = page.getByRole('dialog', { name: 'New folder' })
    await expect(createDialog).toContainText(TOP)
    await createDialog.getByLabel('Name').fill(SUB)
    await createDialog.getByRole('button', { name: 'Create folder' }).click()
    await expect(createDialog).toBeHidden()
    await expect(folderRow(page, SUB)).toBeVisible()
    await expect.poll(async () => (await listFolders(request, token)).find((f) => f.name === SUB)?.parentFolderId).toBe(topId)
    const order = await page.locator('li[data-folder-id]').evaluateAll((items) => items.map((item) => ({
      name: item.textContent?.trim() ?? '',
      indent: parseInt((item as HTMLElement).style.paddingLeft || '0', 10),
    })))
    const topIndex = order.findIndex((entry) => entry.name.startsWith(TOP))
    expect(order[topIndex + 1].name.startsWith(SUB), 'the sub-folder follows its parent').toBe(true)
    expect(order[topIndex + 1].indent).toBeGreaterThan(order[topIndex].indent)

    // 2. Rename: Escape cancels, Enter saves.
    await folderAction(page, SUB, 'Rename')
    const renameDialog = page.getByRole('dialog', { name: 'Rename folder' })
    await renameDialog.getByLabel('Name').fill(`${SUB} cancelled`)
    await page.keyboard.press('Escape')
    await expect(renameDialog).toBeHidden()
    await expect(folderRow(page, SUB)).toBeVisible()
    await folderAction(page, SUB, 'Rename')
    await renameDialog.getByLabel('Name').fill(SUB_RENAMED)
    await renameDialog.getByLabel('Name').press('Enter')
    await expect(renameDialog).toBeHidden()
    await expect(page.getByText('Folder renamed.').first()).toBeVisible()
    await expect(folderRow(page, SUB_RENAMED)).toBeVisible()
    expect((await listFolders(request, token)).some((f) => f.name === SUB_RENAMED)).toBe(true)

    // 3. Move the top folder: neither itself nor its sub-folder is offered. Then move the other folder under it.
    await folderAction(page, TOP, 'Move…')
    const moveTop = page.getByRole('dialog', { name: `Move folder "${TOP}"` })
    await expect(moveTop.getByRole('radio', { name: OTHER })).toBeVisible()
    await expect(moveTop.getByRole('radio', { name: TOP })).toHaveCount(0)
    await expect(moveTop.getByRole('radio', { name: SUB_RENAMED })).toHaveCount(0)
    await expect(moveTop.getByRole('radio', { name: 'Top level' })).toHaveCount(0)
    await moveTop.getByRole('button', { name: 'Cancel' }).click()
    await expect(moveTop).toBeHidden()

    await folderAction(page, OTHER, 'Move…')
    const moveOther = page.getByRole('dialog', { name: `Move folder "${OTHER}"` })
    await expect(moveOther.getByRole('button', { name: 'Move', exact: true })).toBeDisabled()
    await moveOther.getByRole('radio', { name: TOP }).click()
    await moveOther.getByRole('button', { name: 'Move', exact: true }).click()
    await expect(moveOther).toBeHidden()
    await expect(page.getByText('Folder moved.').first()).toBeVisible()
    await expect.poll(async () => (await listFolders(request, token)).find((f) => f.id === otherId)?.parentFolderId).toBe(topId)
    expect(errors).toEqual([])
  })

  test('report row: move, duplicate, schedule', async ({ page, request }) => {
    page.on('pageerror', (error) => errors.push(error.message))
    await login(page, 'admin')
    await page.goto('/backend/reports')
    await page.getByRole('button', { name: TOP, exact: true }).click()
    await expect(page.getByRole('row').filter({ hasText: REPORT })).toBeVisible()

    // Move… to the renamed sub-folder.
    await reportAction(page, REPORT, 'Move…')
    const move = page.getByRole('dialog', { name: `Move report "${REPORT}"` })
    await expect(move.getByRole('radio', { name: TOP })).toHaveCount(0)
    await move.getByRole('radio', { name: SUB_RENAMED }).click()
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+Enter' : 'Control+Enter')
    await expect(move).toBeHidden()
    await expect(page.getByText('Report moved.').first()).toBeVisible()
    const sub = (await listFolders(request, token)).find((f) => f.name === SUB_RENAMED)!
    await expect.poll(async () => (await findReports(request, token, REPORT)).find((r) => r.id === reportId)?.folderId).toBe(sub.id)
    await expect(page.getByRole('row').filter({ hasText: REPORT })).toHaveCount(0)

    // Duplicate: the copy opens in the builder, in the same folder, with the same definition.
    await page.getByRole('button', { name: SUB_RENAMED, exact: true }).click()
    await reportAction(page, REPORT, 'Duplicate')
    const duplicate = page.getByTestId('reports-duplicate-dialog')
    await expect(duplicate).toBeVisible()
    await expect(page.getByTestId('reports-duplicate-name')).toHaveValue(`${REPORT} (copy)`)
    await page.getByTestId('reports-duplicate-name').fill(`Copy of ${REPORT}`)
    await expect(duplicate.getByRole('radio', { name: SUB_RENAMED })).toBeChecked()
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+Enter' : 'Control+Enter')
    await page.waitForURL(/\/backend\/reports\/[0-9a-f-]{36}\?view=configure$/)
    const copyId = new URL(page.url()).pathname.split('/').pop()!
    expect(copyId).not.toBe(reportId)
    await expect(page.getByRole('heading', { name: `Copy of ${REPORT}` })).toBeVisible({ timeout: 30_000 })
    const reports = await findReports(request, token, REPORT)
    const original = reports.find((r) => r.id === reportId)!
    const copy = reports.find((r) => r.id === copyId)!
    expect(copy.folderId).toBe(sub.id)
    expect(copy.definition).toEqual(original.definition)

    // Schedule… opens the new schedule form with the report chosen.
    await page.goto('/backend/reports')
    await page.getByRole('button', { name: SUB_RENAMED, exact: true }).click()
    await reportAction(page, `Copy of ${REPORT}`, 'Schedule…')
    await page.waitForURL(new RegExp(`/backend/reports/schedules/new\\?reportId=${copyId}`))
    await expect(page.getByRole('combobox', { name: /^Report/ })).toHaveValue(`Copy of ${REPORT}`, { timeout: 30_000 })
    expect(errors).toEqual([])
  })

  test('delete the folder tree with its schedule, then undo', async ({ page, request }) => {
    page.on('pageerror', (error) => errors.push(error.message))
    await login(page, 'admin')
    await page.goto('/backend/reports')
    await expect(folderRow(page, TOP)).toBeVisible()

    // The active schedule asks a second confirmation; Cancel keeps everything.
    await folderAction(page, TOP, 'Delete')
    await (await confirmDialog(page)).getByRole('button', { name: 'Confirm' }).click()
    const second = await confirmDialog(page)
    await expect(second).toContainText('The folder has active schedules')
    await expect(second).toContainText('active schedules: 1, active snapshot captures: 0')
    await second.getByRole('button', { name: 'Cancel' }).click()
    await expect(folderRow(page, TOP)).toBeVisible()
    expect((await listFolders(request, token)).some((f) => f.id === topId)).toBe(true)

    await folderAction(page, TOP, 'Delete')
    await (await confirmDialog(page)).getByRole('button', { name: 'Confirm' }).click()
    await (await confirmDialog(page)).getByRole('button', { name: 'Delete with schedules' }).click()
    await expect(page.getByText('Folder deleted.').first()).toBeVisible()
    await expect(folderRow(page, TOP)).toHaveCount(0)
    await expect(folderRow(page, SUB_RENAMED)).toHaveCount(0)
    await expect(folderRow(page, OTHER)).toHaveCount(0)
    const afterDelete = await listFolders(request, token)
    expect(afterDelete.filter((f) => f.name.includes(stamp))).toEqual([])
    expect(await findReports(request, token, REPORT)).toEqual([])
    expect((await listSchedules(request, token)).some((s) => s.id === scheduleId)).toBe(false)

    // Undo restores the whole tree, both reports and the schedule.
    await page.getByRole('button', { name: /Undo/ }).click({ timeout: 10_000 })
    await expect.poll(async () => (await listFolders(request, token)).filter((f) => f.name.includes(stamp)).length).toBe(3)
    await expect.poll(async () => (await findReports(request, token, REPORT)).length).toBe(2)
    const schedule = (await listSchedules(request, token)).find((s) => s.id === scheduleId)
    expect(schedule?.enabled).toBe(true)
    await page.reload()
    await expect(folderRow(page, TOP)).toBeVisible({ timeout: 30_000 })
    await expect(folderRow(page, SUB_RENAMED)).toBeVisible()
    expect(errors).toEqual([])
  })
})
