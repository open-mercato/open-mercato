import { randomUUID } from 'node:crypto'
import { expect } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { acknowledgeGlobalNotices } from '@open-mercato/core/helpers/integration/auth'
import {
  createRoleFixture,
  createUserFixture,
  deleteRoleIfExists,
  deleteUserIfExists,
  setUserAclVisibility,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { test } from './helpers/processReconnectFixtures'
import en from '../i18n/en.json' with { type: 'json' }

test('TC-AGENT-PROCDEF-006: Run now accepts input and shows the execution in history', async ({
  baseURL,
  context,
  page,
  reconnectTask,
}) => {
  const { id, name, token, tenantId, organizationId } = reconnectTask
  const path = `/api/agent_orchestrator/processes/${id}/executions`
  const input = { customerReference: 'Fixture-11418' }
  expect(baseURL).toBeTruthy()
  await context.addCookies([
    { name: 'auth_token', value: token, url: baseURL! },
    { name: 'om_selected_tenant', value: tenantId, url: baseURL! },
    { name: 'om_selected_org', value: organizationId, url: baseURL! },
    { name: 'locale', value: 'en', url: baseURL! },
  ])
  await acknowledgeGlobalNotices(page)
  await page.goto(`/backend/processes/definitions/${id}`)
  await expect(page.getByRole('heading', { name })).toBeVisible()
  await expect(page.getByText(en['agent_orchestrator.processDefinitions.runs.empty'], { exact: true })).toBeVisible()
  await page.getByRole('button', { name: en['agent_orchestrator.processDefinitions.detail.runNow'] }).click()

  const dialog = page.getByRole('dialog', { name: en['agent_orchestrator.processDefinitions.run.title'] })
  await dialog.getByRole('textbox').fill(JSON.stringify(input))
  const accepted = page.waitForResponse((response) =>
    new URL(response.url()).pathname === path && response.request().method() === 'POST',
  )
  const historyRefresh = page.waitForResponse((response) => {
    const url = new URL(response.url())
    return url.pathname === '/api/agent_orchestrator/executions' && url.searchParams.get('processDefinitionId') === id
  })
  await dialog.getByRole('button', { name: en['agent_orchestrator.processDefinitions.run.submit'], exact: true }).click()

  const response = await accepted
  expect(response.status()).toBe(202)
  expect(response.request().postDataJSON()).toEqual({ input })
  const { executionId } = await response.json() as { executionId: string }
  expect(executionId).toBeTruthy()
  await expect(dialog).toBeHidden()

  const executions = await historyRefresh
  expect(executions.ok()).toBeTruthy()
  expect(await executions.json()).toMatchObject({
    items: expect.arrayContaining([expect.objectContaining({ id: executionId })]),
  })
  await expect(page.getByRole('row').filter({
    hasText: en['agent_orchestrator.processDefinitions.runs.triggeredBy.manual'],
  })).toBeVisible()
})

test('TC-AGENT-PROCDEF-006: Run now is hidden for a process viewer and the API refuses the run', async ({
  baseURL,
  browser,
  request,
  reconnectTask,
}) => {
  const { id, name, token, tenantId, organizationId } = reconnectTask
  const suffix = randomUUID()
  const email = `qa-process-viewer-${suffix}@example.test`
  const password = `ProcessViewer-${suffix}`
  const viewer = await browser.newContext({ baseURL })
  let roleId: string | null = null
  let userId: string | null = null
  expect(baseURL).toBeTruthy()

  try {
    roleId = await createRoleFixture(request, token, { name: `Process Viewer ${suffix}`, tenantId })
    userId = await createUserFixture(request, token, { email, password, organizationId, roles: [roleId] })
    await setUserAclVisibility(request, token, {
      userId,
      organizations: [organizationId],
      features: ['agent_orchestrator.processes.view'],
    })
    const viewerToken = await getAuthToken(viewer.request, email, password)
    await viewer.addCookies([
      { name: 'auth_token', value: viewerToken, url: baseURL! },
      { name: 'om_selected_tenant', value: tenantId, url: baseURL! },
      { name: 'om_selected_org', value: organizationId, url: baseURL! },
      { name: 'locale', value: 'en', url: baseURL! },
    ])
    const page = await viewer.newPage()
    await acknowledgeGlobalNotices(page)
    const navigation = page.waitForResponse((response) =>
      new URL(response.url()).pathname === '/api/auth/admin/nav' && response.ok(),
    )
    await page.goto(`/backend/processes/definitions/${id}`)
    const navigationPayload = await (await navigation).json() as { grantedFeatures: string[] }
    expect(navigationPayload.grantedFeatures).toContain('agent_orchestrator.processes.view')
    expect(navigationPayload.grantedFeatures).not.toContain('agent_orchestrator.processes.run')
    await expect(page.getByRole('heading', { name })).toBeVisible()
    await expect(page.getByRole('button', { name: en['agent_orchestrator.processDefinitions.detail.runNow'] })).toHaveCount(0)

    const result = await apiRequest(viewer.request, 'POST', `/api/agent_orchestrator/processes/${id}/executions`, {
      token: viewerToken,
      data: { input: {} },
    })
    expect(result.status()).toBe(403)
    await expect(page.getByText(en['agent_orchestrator.processDefinitions.runs.empty'], { exact: true })).toBeVisible()
  } finally {
    await viewer.close()
    await deleteUserIfExists(request, token, userId)
    await deleteRoleIfExists(request, token, roleId)
  }
})
