import { randomUUID } from 'node:crypto'
import { expect, test, type Page } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  buildMinimalDefinitionPayload,
  createWorkflowDefinitionFixture,
  deleteWorkflowDefinitionIfExists,
} from '@open-mercato/core/helpers/integration/workflowsFixtures'
import { openWorkflowStudio, openWorkflowTriggersDialog } from '@open-mercato/core/helpers/integration/workflowsUi'

type StoredDefinition = {
  data?: { definition?: { triggers?: Array<{ config?: { filterConditions?: Array<{ value?: unknown }> } }> } }
}

async function openThresholdRow(page: Page, triggerName: string) {
  await openWorkflowTriggersDialog(page)
  const dialog = page.getByTestId('workflow-triggers-dialog')
  await dialog.getByTestId('trigger-row').filter({ hasText: triggerName }).getByText(triggerName, { exact: true }).click()
  return dialog
}

test('TC-WF-11107 saves an edited numeric trigger threshold as a number', async ({ page, request }) => {
  test.setTimeout(120_000)
  const token = await getAuthToken(request, 'admin')
  const triggerName = `Line count ${randomUUID().slice(0, 8)}`
  const payload = buildMinimalDefinitionPayload(Date.now(), '-operand')
  const id = await createWorkflowDefinitionFixture(request, token, {
    ...payload,
    definition: {
      ...payload.definition,
      triggers: [
        {
          triggerId: 'line_count',
          name: triggerName,
          eventPattern: 'sales.orders.created',
          enabled: true,
          priority: 100,
          config: { filterConditions: [{ field: 'lineCount', operator: 'gt', value: 3 }] },
        },
      ],
    },
  })

  try {
    await login(page, 'admin')
    await openWorkflowStudio(page, id)

    const dialog = await openThresholdRow(page, triggerName)
    const threshold = dialog.locator('input[value="3"]')
    await threshold.fill('5')
    await dialog.getByRole('button', { name: /^save triggers$/i }).click()
    await expect(dialog).toBeHidden({ timeout: 5_000 })

    await page.getByRole('button', { name: 'Update', exact: true }).click()
    await expect(page.getByText(/workflow updated successfully/i).first()).toBeVisible({ timeout: 15_000 })

    await expect.poll(async () => {
      const response = await apiRequest(request, 'GET', `/api/workflows/definitions/${id}`, { token })
      const body = await readJsonSafe<StoredDefinition>(response)
      return body?.data?.definition?.triggers?.[0]?.config?.filterConditions?.[0]?.value
    }).toBe(5)

    await page.reload()
    const reopened = await openThresholdRow(page, triggerName)
    await expect(reopened.locator('input[value="5"]')).toBeVisible()
    await expect(reopened.getByText('Enter a number for this comparison.')).toHaveCount(0)
  } finally {
    await deleteWorkflowDefinitionIfExists(request, token, id)
  }
})
