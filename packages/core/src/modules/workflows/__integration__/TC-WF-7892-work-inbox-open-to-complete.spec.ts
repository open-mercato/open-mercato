import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import {
  buildInspectorUserTaskDefinitionPayload,
  cancelWorkflowInstanceIfExists,
  createWorkflowDefinitionFixture,
  deleteWorkflowDefinitionIfExists,
  findInstanceUserTask,
  getUserTaskDetail,
  startWorkflowInstanceFixture,
} from '@open-mercato/core/helpers/integration/workflowsFixtures'

/**
 * TC-WF-7892: Work Inbox labels the task-detail link "Open to complete"
 * (PL: "Otwórz, aby zakończyć") instead of "Complete Task", navigates to the
 * task detail page without completing the task, and hides the item on terminal
 * statuses (#7892).
 */
test.describe('TC-WF-7892: Work Inbox "Open to complete" row action', () => {
  test('renders translated navigation label in EN and PL, navigates without completing, and hides on COMPLETED', async ({
    page,
    request,
  }) => {
    test.slow()

    const adminToken = await getAuthToken(request, 'admin')
    const stamp = Date.now()
    const stepName = `QA7892 Open To Complete ${stamp}`
    let definitionId: string | null = null
    let instanceId: string | null = null

    try {
      const payload = buildInspectorUserTaskDefinitionPayload(stamp, {
        suffix: '-7892-open-to-complete',
        stepName,
        userTaskConfig: {
          assignedToRoles: ['admin'],
          priority: 'high',
          formSchema: { properties: { approved: { type: 'boolean' } } },
        },
      })
      definitionId = await createWorkflowDefinitionFixture(request, adminToken, payload)
      instanceId = await startWorkflowInstanceFixture(request, adminToken, {
        workflowId: payload.workflowId,
        initialContext: {},
      })
      const task = await findInstanceUserTask(request, adminToken, instanceId, { statuses: ['PENDING'] })
      const taskId = task?.id
      expect(taskId, 'workflow started and created a pending user task').toBeTruthy()
      if (!taskId) throw new Error('Expected pending user task id')

      // 1) English locale: menu shows "Open to complete" (not "Complete Task") and navigates without mutating status.
      await login(page, 'admin')
      const origin = new URL(page.url()).origin
      await page.context().addCookies([{ name: 'locale', value: 'en', url: origin, sameSite: 'Lax' }])
      await page.goto('/backend/work-inbox', { waitUntil: 'domcontentloaded' })

      const enRow = page.locator('tbody tr').filter({ hasText: stepName }).first()
      await expect(enRow).toBeVisible({ timeout: 30_000 })
      await expect(enRow.locator('[data-actions-cell]')).toHaveCount(1)

      await enRow.getByRole('button', { name: 'Open actions' }).click()
      const enMenu = page.getByRole('menu').last()
      await expect(enMenu).toBeVisible({ timeout: 10_000 })
      const enOpenToComplete = enMenu.getByRole('menuitem', { name: 'Open to complete' })
      await expect(enOpenToComplete).toBeVisible()
      await expect(enMenu.getByRole('menuitem', { name: 'Complete Task' })).toHaveCount(0)

      await enOpenToComplete.click()
      await expect(page).toHaveURL(new RegExp(`/backend/tasks/${taskId}$`), { timeout: 20_000 })
      const afterEnNav = await getUserTaskDetail(request, adminToken, taskId)
      expect(afterEnNav?.status).toBe('PENDING')

      // 2) Polish locale: menu shows "Otwórz, aby zakończyć" (not "Zakończ Zadanie") and navigates without mutating status.
      await page.context().addCookies([{ name: 'locale', value: 'pl', url: origin, sameSite: 'Lax' }])
      await page.goto('/backend/work-inbox', { waitUntil: 'domcontentloaded' })

      const plRow = page.locator('tbody tr').filter({ hasText: stepName }).first()
      await expect(plRow).toBeVisible({ timeout: 30_000 })
      await expect(plRow.locator('[data-actions-cell]')).toHaveCount(1)

      await plRow.getByRole('button', { name: 'Otwórz akcje' }).click()
      const plMenu = page.getByRole('menu').last()
      await expect(plMenu).toBeVisible({ timeout: 10_000 })
      const plOpenToComplete = plMenu.getByRole('menuitem', { name: 'Otwórz, aby zakończyć' })
      await expect(plOpenToComplete).toBeVisible()
      await expect(plMenu.getByRole('menuitem', { name: 'Zakończ Zadanie' })).toHaveCount(0)

      await plOpenToComplete.click()
      await expect(page).toHaveURL(new RegExp(`/backend/tasks/${taskId}$`), { timeout: 20_000 })
      const afterPlNav = await getUserTaskDetail(request, adminToken, taskId)
      expect(afterPlNav?.status).toBe('PENDING')

      // 3) Terminal state: once completed, "Open to complete" is hidden from the row menu.
      const completeRes = await apiRequest(request, 'POST', `/api/workflows/tasks/${taskId}/complete`, {
        token: adminToken,
        data: { formData: { approved: true } },
      })
      expect(completeRes.ok()).toBe(true)

      await page.context().addCookies([{ name: 'locale', value: 'en', url: origin, sameSite: 'Lax' }])
      await page.goto('/backend/work-inbox', { waitUntil: 'domcontentloaded' })
      const completedRow = page.locator('tbody tr').filter({ hasText: stepName }).first()
      await expect(completedRow).toBeVisible({ timeout: 30_000 })
      await expect(completedRow).toContainText(/completed/i)

      await completedRow.getByRole('button', { name: 'Open actions' }).click()
      const completedMenu = page.getByRole('menu').last()
      await expect(completedMenu).toBeVisible({ timeout: 10_000 })
      await expect(completedMenu.getByRole('menuitem', { name: 'View Details' })).toBeVisible()
      await expect(completedMenu.getByRole('menuitem', { name: 'Open to complete' })).toHaveCount(0)
    } finally {
      await cancelWorkflowInstanceIfExists(request, adminToken, instanceId)
      await deleteWorkflowDefinitionIfExists(request, adminToken, definitionId)
    }
  })
})
