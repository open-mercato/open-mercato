import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth'
import { expectId } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  buildMinimalDefinitionPayload,
  createWorkflowDefinitionFixture,
  deleteWorkflowDefinitionIfExists,
} from '@open-mercato/core/helpers/integration/workflowsFixtures'
import en from '../i18n/en.json' with { type: 'json' }

export const integrationMeta = { dependsOnModules: ['workflows'] }

const definitionsPath = '/api/agent_orchestrator/processes'

test('TC-AGENT-12362: create and edit forms offer existing workflows', async ({ page, request, baseURL }, testInfo) => {
  const token = await getAuthToken(request, 'admin')
  const unique = randomUUID()
  const name = `QA process ${unique}`
  const workflow = {
    ...buildMinimalDefinitionPayload(Date.now(), `-picker-${unique}`),
    workflowName: `001 QA workflow ${unique}`,
  }
  const workflowDefinitionId = await createWorkflowDefinitionFixture(request, token, workflow)
  let processId: string | null = null

  try {
    await setAuthSessionCookies(page, token, { baseUrl: baseURL, locale: 'en' })
    await page.goto('/backend/processes/definitions', { waitUntil: 'domcontentloaded' })
    await page.getByRole('button', { name: en['agent_orchestrator.processDefinitions.actions.new'], exact: true }).click()
    await page.getByRole('textbox', { name: /^Name\b/ }).fill(name)
    await page.getByRole('combobox', { name: en['agent_orchestrator.processDefinitions.form.workflowMode'], exact: true }).click()
    await page.getByRole('option', { name: en['agent_orchestrator.processDefinitions.mode.workflow'], exact: true }).click()

    const picker = page.getByRole('combobox', { name: en['agent_orchestrator.processDefinitions.form.workflow'], exact: true })
    const workflowLabel = `${workflow.workflowName} (${workflow.workflowId})`
    const workflowOption = page.getByRole('option', { name: workflowLabel, exact: true })
    await picker.fill(workflow.workflowName)
    await expect(workflowOption).toBeVisible()
    if (process.env.PW_CAPTURE_SCREENSHOTS === '1') {
      await page.screenshot({ path: testInfo.outputPath('existing-workflow-create.png') })
    }
    await workflowOption.click()

    const [created] = await Promise.all([
      page.waitForResponse((response) => (
        response.request().method() === 'POST' && new URL(response.url()).pathname === definitionsPath
      )),
      page.getByRole('button', { name: en['agent_orchestrator.processDefinitions.form.submit'], exact: true }).first().click(),
    ])
    expect(created.status()).toBe(201)
    processId = expectId((await created.json() as { id?: string }).id, 'Created process definition ID')

    const row = page.getByRole('row').filter({ hasText: name })
    await row.getByRole('button', { name: 'Open actions', exact: true }).click()
    await page.getByRole('menuitem', { name: en['agent_orchestrator.processDefinitions.list.actions.edit'], exact: true }).click()
    await expect(picker).toHaveValue(workflowLabel)
    await picker.fill(workflow.workflowName)
    await expect(workflowOption).toBeVisible()
    if (process.env.PW_CAPTURE_SCREENSHOTS === '1') {
      await page.screenshot({ path: testInfo.outputPath('existing-workflow-edit.png') })
    }
  } finally {
    try {
      if (processId) {
        const deleted = await apiRequest(request, 'DELETE', `${definitionsPath}?id=${encodeURIComponent(processId)}`, { token })
        expect(deleted.ok(), 'Owned process definition is deleted').toBe(true)
      }
    } finally {
      await deleteWorkflowDefinitionIfExists(request, token, workflowDefinitionId)
    }
  }
})
