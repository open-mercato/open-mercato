import { expect, test } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { shortCaseId } from '../components/subjectRef'

test.describe('TC-AGENT-5979: Agent Orchestrator Polish residual labels', () => {
  test('shows a Polish fallback for missing agent names and keeps the case references', async ({
    page,
    context,
    request,
  }, testInfo) => {
    const token = await getAuthToken(request, 'admin')
    const agentsResponse = await apiRequest(request, 'GET', '/api/agent_orchestrator/agents', { token })
    test.skip(agentsResponse.status() === 404, 'Enterprise agent_orchestrator module is disabled in this environment')
    expect(agentsResponse.status(), await agentsResponse.text()).toBe(200)

    const missingAgent = { id: randomUUID(), label: 'Agent weryfikujący' }
    const unlabeledAgent = { id: randomUUID(), label: 'Agent monitorujący' }
    const knownAgent = { id: randomUUID(), label: 'Agent doradzający' }
    const proposals = [missingAgent, unlabeledAgent, knownAgent].map((agent) => ({
      id: randomUUID(),
      agentId: agent.id,
      runId: randomUUID(),
      disposition: 'pending',
    }))
    let agents: Array<{ id: string; label?: string }> = [{ id: unlabeledAgent.id }, knownAgent]
    await login(page, 'admin')
    await context.addCookies([{ name: 'locale', value: 'pl', url: new URL(page.url()).origin }])
    await page.route('**/api/agent_orchestrator/proposals?**', (route) => route.fulfill({
      json: { items: proposals, total: proposals.length },
    }))
    await page.route('**/api/agent_orchestrator/agents', (route) => route.fulfill({ json: { items: agents } }))
    await page.route(/\/api\/agent_orchestrator\/runs\?ids=/, (route) => route.fulfill({
      json: { items: proposals.map(({ runId }) => ({ id: runId })) },
    }))

    await page.goto('/backend/caseload?view=list')
    const rows = proposals.map((proposal) =>
      page.getByRole('row').filter({ hasText: shortCaseId(proposal.runId) }),
    )
    for (const [index, row] of rows.slice(0, 2).entries()) {
      await expect(row.getByText('Nazwa agenta niedostępna', { exact: true })).toBeVisible()
      await expect(row.getByText(proposals[index].agentId, { exact: true })).toHaveCount(0)
    }
    const agentFilter = page.getByRole('button', { name: 'Wszyscy agenci' })
    await agentFilter.click()
    await expect(page.getByRole('button', { name: knownAgent.label, exact: true }).getByRole('checkbox')).toBeVisible()
    await expect(page.getByRole('button', { name: 'Nazwa agenta niedostępna', exact: true })).toHaveCount(0)
    await page.keyboard.press('Escape')
    await testInfo.attach('caseload-missing-agent-name', {
      body: await page.getByRole('table').filter({ has: rows[0] }).screenshot(),
      contentType: 'image/png',
    })

    await page.getByRole('radio', { name: 'Skrzynka', exact: true }).click()
    await page.getByRole('option').filter({ hasText: shortCaseId(proposals[0].runId) }).click()
    await expect(page.getByRole('heading', { name: 'Nazwa agenta niedostępna', exact: true })).toBeVisible()
    await expect(page.getByText('Nazwa agenta niedostępna rekomenduje', { exact: true })).toHaveCount(0)
    await expect(page.getByText(missingAgent.id, { exact: true })).toHaveCount(0)

    agents = [missingAgent, unlabeledAgent, knownAgent]
    await page.getByRole('button', { name: 'Odśwież', exact: true }).click()
    await page.getByRole('option').filter({ hasText: shortCaseId(proposals[0].runId) }).click()
    await expect(page.getByText(`${missingAgent.label} rekomenduje`, { exact: true })).toBeVisible()
    await page.getByRole('radio', { name: 'Lista', exact: true }).click()
    await expect(rows[0].getByText(missingAgent.label, { exact: true })).toBeVisible()
    await expect(rows[1].getByText(unlabeledAgent.label, { exact: true })).toBeVisible()
  })
})
