import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext, type Page, type Response } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import {
  createCompanyFixture,
  createPersonFixture,
  deleteEntityIfExists,
} from '@open-mercato/core/helpers/integration/crmFixtures'
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = {
  dependsOnModules: ['customers'],
}

const INTERACTIONS = '/api/customers/interactions'
const TODOS = '/api/customers/todos'

type TaskInteraction = { id: string; status?: string | null }

async function readTaskStatus(request: APIRequestContext, token: string, entityId: string, taskId: string): Promise<string | null> {
  const response = await apiRequest(request, 'GET', `${INTERACTIONS}?entityId=${entityId}&interactionType=task&limit=100`, { token })
  expect(response.status(), 'customer task interactions should load').toBe(200)
  const body = await readJsonSafe<{ items?: TaskInteraction[] }>(response)
  return body?.items?.find((item) => item.id === taskId)?.status ?? null
}

async function saveMarkAsDone(page: Page, title: string, checked: boolean): Promise<void> {
  const taskCard = page.getByRole('article').filter({ hasText: title })
  await taskCard.getByRole('button', { name: 'Edit', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: /edit task/i })
  await expect(dialog).toBeVisible()
  await expect(dialog.getByRole('textbox', { name: 'Title', exact: false })).toHaveValue(title)
  await expect(dialog.getByRole('combobox', { name: /status/i })).toHaveCount(0)
  const markAsDone = dialog.getByRole('checkbox', { name: 'Mark as done' })
  await expect(markAsDone).toBeChecked({ checked: !checked })
  await expect(async () => {
    await markAsDone.setChecked(checked)
    await expect(markAsDone).toBeChecked({ checked, timeout: 1_000 })
  }).toPass()
  const [saved] = await Promise.all([
    page.waitForResponse((response: Response) => response.request().method() === 'PUT' && new URL(response.url()).pathname === TODOS),
    dialog.getByRole('button', { name: /update task/i }).click(),
  ])
  expect(saved.status(), 'legacy task update should succeed').toBe(200)
  expect(saved.request().postDataJSON()).toMatchObject({ is_done: checked })
  await expect(dialog).toBeHidden()
}

for (const kind of ['people', 'companies'] as const) {
  test(`TC-CRM-12735: Mark as done in the legacy ${kind} Edit task dialog updates the task status`, async ({ page, request }) => {
    const token = await getAuthToken(request, 'admin')
    const marker = `QA TC-CRM-12735 ${randomUUID()}`
    const title = `${marker} follow up`
    let entityId: string | null = null
    let taskId: string | null = null

    try {
      entityId = kind === 'people'
        ? await createPersonFixture(request, token, { firstName: 'QA', lastName: 'Mark done', displayName: marker })
        : await createCompanyFixture(request, token, marker)
      const created = await apiRequest(request, 'POST', INTERACTIONS, {
        token,
        data: { entityId, interactionType: 'task', title, status: 'planned' },
      })
      expect(created.status(), 'task fixture should be created').toBe(201)
      taskId = expectId((await readJsonSafe<{ id?: string }>(created))?.id, 'task fixture id')

      await login(page, 'admin')
      const detailUrl = `/backend/customers/${kind}/${entityId}?tab=tasks`
      const taskCard = page.getByRole('article').filter({ hasText: title })

      await page.goto(detailUrl)
      await expect(taskCard).toBeVisible()
      await expect(taskCard.getByRole('checkbox')).not.toBeChecked()

      await saveMarkAsDone(page, title, true)
      await page.reload()
      await expect(taskCard).toBeVisible()
      await expect(taskCard.getByRole('checkbox')).toBeChecked()
      expect(await readTaskStatus(request, token, entityId, taskId)).toBe('done')

      await saveMarkAsDone(page, title, false)
      await page.reload()
      await expect(taskCard).toBeVisible()
      await expect(taskCard.getByRole('checkbox')).not.toBeChecked()
      expect(await readTaskStatus(request, token, entityId, taskId)).toBe('planned')
    } finally {
      await deleteEntityIfExists(request, token, INTERACTIONS, taskId)
      await deleteEntityIfExists(request, token, `/api/customers/${kind}`, entityId)
    }
  })
}
