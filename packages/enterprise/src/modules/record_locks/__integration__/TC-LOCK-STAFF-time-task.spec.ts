import { expect, test as base, type Locator, type Page } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  Cleanup,
  addProjectMember,
  createProject,
  createStaffPerson,
  deleteTask,
  findStatus,
  loginStaffInBrowser,
  moveTask,
  type StaffPerson,
} from '@open-mercato/core/modules/staff/__integration__/support/fixtures'
import { getRecordLockSettings, saveRecordLockSettings } from './helpers/recordLocks'

export const integrationMeta = {
  dependsOnModules: ['record_locks', 'staff'],
}

const TASKS_PATH = '/api/staff/timesheets/tasks'

type DrawerTask = {
  id: string
  title: string
  projectId: string
  editor: StaffPerson
  coworker: StaffPerson
}

const test = base.extend<{ drawerTask: DrawerTask }>({
  drawerTask: async ({ request }, run) => {
    const admin = await getAuthToken(request, 'admin')
    const superadmin = await getAuthToken(request, 'superadmin')
    const originalSettings = await getRecordLockSettings(request, superadmin)
    const cleanup = new Cleanup()

    try {
      await saveRecordLockSettings(request, superadmin, {
        ...originalSettings,
        enabled: true,
        strategy: 'optimistic',
        enabledResources: ['staff.timesheets.task'],
      })

      const editor = await createStaffPerson(request, admin, cleanup, 'task-editor', ['admin'])
      const coworker = await createStaffPerson(request, admin, cleanup, 'task-coworker', ['admin'])
      const project = await createProject(request, admin, cleanup, 'task-locks')
      await addProjectMember(request, admin, project.id, editor.staffMemberId)
      await addProjectMember(request, admin, project.id, coworker.staffMemberId)

      const title = `Task drawer regression ${project.code}`
      const created = await apiRequest(request, 'POST', TASKS_PATH, {
        token: editor.token,
        data: { timeProjectId: project.id, title, assigneeStaffMemberId: editor.staffMemberId },
      })
      await expect(created).toBeOK()
      const id = expectId((await readJsonSafe<{ id?: string }>(created))?.id, 'Expected a task ID')
      cleanup.add(() => deleteTask(request, admin, id))

      await run({ id, title, projectId: project.id, editor, coworker })
    } finally {
      await cleanup.run()
      await saveRecordLockSettings(request, superadmin, originalSettings)
    }
  },
})

async function openDrawer(page: Page, task: DrawerTask) {
  await loginStaffInBrowser(page, task.editor)
  await page.goto(`/backend/staff/time-tracking/projects/${task.projectId}/board?task=${task.id}`)
  const drawer = page.getByRole('dialog', { name: task.title, exact: true })
  await expect(drawer).toBeVisible()
  return {
    drawer,
    status: drawer.getByRole('combobox', { name: 'Status', exact: true }),
    assignee: drawer.getByRole('combobox', { name: 'Assignee', exact: true }),
    notice: drawer.getByTestId('task-drawer-notice'),
  }
}

async function saveSelection(
  page: Page,
  field: Locator,
  label: string,
  path: string,
  method: 'PUT' | 'PATCH',
) {
  await expect(field).toBeEnabled()
  await field.click()
  const [response] = await Promise.all([
    page.waitForResponse((response) =>
      response.request().method() === method && new URL(response.url()).pathname === path,
    ),
    page.getByRole('option', { name: label, exact: true }).click(),
  ])
  return response
}

test('a single editor can keep saving after changing the assignee (#8101)', async ({ page, drawerTask }) => {
  const { status, assignee, notice } = await openDrawer(page, drawerTask)
  const statusPath = `${TASKS_PATH}/${drawerTask.id}/status`

  expect((await saveSelection(page, status, 'In progress', statusPath, 'PATCH')).status()).toBe(200)
  await expect(status).toHaveText('In progress')
  expect((await saveSelection(page, assignee, drawerTask.coworker.displayName, TASKS_PATH, 'PUT')).status()).toBe(200)
  await expect(assignee).toHaveText(drawerTask.coworker.displayName)
  expect((await saveSelection(page, status, 'In review', statusPath, 'PATCH')).status()).toBe(200)
  await expect(status).toHaveText('In review')
  expect((await saveSelection(page, status, 'Done', statusPath, 'PATCH')).status()).toBe(200)
  await expect(status).toHaveText('Done')
  await expect(notice).toHaveCount(0)

  await page.reload()
  await expect(status).toHaveText('Done')
  await expect(assignee).toHaveText(drawerTask.coworker.displayName)
})

test('the drawer refreshes after a conflict and accepts later saves (#8045)', async ({ page, request, drawerTask }) => {
  const { drawer, status, notice } = await openDrawer(page, drawerTask)
  const statusPath = `${TASKS_PATH}/${drawerTask.id}/status`
  const doneStatus = await findStatus(request, drawerTask.coworker.token, drawerTask.projectId, 'done')

  expect((await saveSelection(page, status, 'In progress', statusPath, 'PATCH')).status()).toBe(200)
  await expect(status).toHaveText('In progress')

  await page.route(`**${statusPath}`, async (route) => {
    const incoming = await moveTask(request, drawerTask.coworker.token, drawerTask.id, doneStatus)
    await expect(incoming).toBeOK()
    await route.continue()
  }, { times: 1 })

  const rejected = await saveSelection(page, status, 'Backlog', statusPath, 'PATCH')
  expect(rejected.status()).toBe(409)
  expect(await rejected.json()).toMatchObject({ code: 'optimistic_lock_conflict' })
  await expect(notice).toContainText('Someone else changed this task.')
  await expect(status).toHaveText('Done')

  await drawer.getByTestId('record-conflict-banner').getByRole('button', { name: 'Dismiss', exact: true }).click()
  expect((await saveSelection(page, status, 'Backlog', statusPath, 'PATCH')).status()).toBe(200)
  await expect(status).toHaveText('Backlog')
  await expect(notice).toHaveCount(0)

  await page.reload()
  await expect(status).toHaveText('Backlog')
  expect((await saveSelection(page, status, 'In review', statusPath, 'PATCH')).status()).toBe(200)
  await expect(status).toHaveText('In review')
})
