import { expect, test } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import {
  buildInspectorUserTaskDefinitionPayload,
  cancelWorkflowInstanceIfExists,
  createWorkflowDefinitionFixture,
  deleteWorkflowDefinitionIfExists,
  findInstanceUserTask,
  startWorkflowInstanceFixture,
} from '@open-mercato/core/helpers/integration/workflowsFixtures'

/**
 * TC-WF-7891: Work Inbox renders a single Actions column and hides "Review proposal"
 * on ordinary workflow tasks that have no agent proposal (#7891).
 */
test.describe('TC-WF-7891: Work Inbox row actions menu', () => {
  test('renders one Actions menu per task row and omits Review proposal on tasks without a proposal', async ({
    page,
    request,
  }) => {
    test.slow()

    const adminToken = await getAuthToken(request, 'admin')
    const stamp = Date.now()
    const stepName = `QA7891 Ordinary Task ${stamp}`
    let definitionId: string | null = null
    let instanceId: string | null = null

    try {
      const payload = buildInspectorUserTaskDefinitionPayload(stamp, {
        suffix: '-7891-row-actions',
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
      expect(task?.id, 'workflow started and created a pending user task').toBeTruthy()

      await login(page, 'admin')
      await page.goto('/backend/work-inbox', { waitUntil: 'domcontentloaded' })

      const taskRow = page.locator('tbody tr').filter({ hasText: stepName }).first()
      await expect(taskRow).toBeVisible({ timeout: 30_000 })

      // Must have exactly one Actions cell / one Open actions trigger (no duplicate unnamed column).
      await expect(taskRow.locator('[data-actions-cell]')).toHaveCount(1)
      const actionTriggers = taskRow.getByRole('button', { name: /open actions/i })
      await expect(actionTriggers).toHaveCount(1)
      await expect(taskRow.getByTestId('work-inbox-task-actions')).toHaveCount(0)

      // Open the single Actions menu and verify native task actions appear without "Review proposal".
      await actionTriggers.first().click()
      const menu = page.getByRole('menu').last()
      await expect(menu).toBeVisible({ timeout: 10_000 })
      await expect(menu.getByRole('menuitem', { name: /view details/i })).toBeVisible()
      await expect(menu.getByRole('menuitem', { name: /review proposal/i })).toHaveCount(0)
    } finally {
      await cancelWorkflowInstanceIfExists(request, adminToken, instanceId)
      await deleteWorkflowDefinitionIfExists(request, adminToken, definitionId)
    }
  })
})
