import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

/**
 * TC-AGENT-5979: Agent Orchestrator Polish interface translates residual English labels (#5979).
 *
 * Verifies on `/backend/agents/<id>` in Polish (`pl` locale):
 * - Activity tab ("Aktywność") renders "Wszystkie (N)" instead of English "All (N)".
 * - Evaluation tab ("Ewaluacja") renders "Uruchomienia" instead of English "Runs".
 */

test.describe('TC-AGENT-5979: Agent Orchestrator Polish residual labels', () => {
  test('renders Polish Activity facet and Evaluation section labels on agent detail page', async ({
    page,
    context,
    request,
    baseURL,
  }) => {
    const token = await getAuthToken(request, 'admin')
    const agentsResponse = await apiRequest(request, 'GET', '/api/agent_orchestrator/agents', { token })
    test.skip(agentsResponse.status() === 404, 'Enterprise agent_orchestrator module is disabled in this environment')
    expect(agentsResponse.status(), await agentsResponse.text()).toBe(200)

    const agentsBody = await readJsonSafe<{ items?: Array<{ id?: string }> }>(agentsResponse)
    const agentId = agentsBody?.items?.[0]?.id ?? null
    expect(agentId, 'at least one registered agent is required').toBeTruthy()

    await login(page, 'admin')

    const origin = baseURL ?? new URL(page.url()).origin
    try {
      await context.addCookies([{ name: 'locale', value: 'pl', url: origin }])
      await page.goto(`/backend/agents/${encodeURIComponent(agentId as string)}`, {
        waitUntil: 'domcontentloaded',
      })

      const activityTab = page.getByRole('tab', { name: 'Aktywność' })
      await expect(activityTab).toBeVisible({ timeout: 15_000 })
      await activityTab.click()

      await expect(page.getByRole('radio', { name: /^Wszystkie\s*\(\d+\)$/ })).toBeVisible({ timeout: 10_000 })
      await expect(page.getByRole('radio', { name: /^All\s*\(\d+\)$/ })).toHaveCount(0)

      const evaluationTab = page.getByRole('tab', { name: 'Ewaluacja' })
      await expect(evaluationTab).toBeVisible()
      await evaluationTab.click()

      await expect(page.locator('main').getByText('Uruchomienia', { exact: true }).first()).toBeVisible({
        timeout: 10_000,
      })
      await expect(page.locator('main').getByText('Runs', { exact: true })).toHaveCount(0)

      const configTab = page.getByRole('tab', { name: 'Konfiguracja' })
      await expect(configTab).toBeVisible()
      await configTab.click()
      await expect(page.locator('main').getByText('Rodzaj wyniku', { exact: true }).first()).toBeVisible({
        timeout: 10_000,
      })
      await expect(page.locator('main').getByText('Token usage', { exact: true })).toHaveCount(0)
      await expect(page.locator('main').getByText('Result kind', { exact: true })).toHaveCount(0)
    } finally {
      await context.addCookies([{ name: 'locale', value: 'en', url: origin }]).catch(() => {})
    }
  })
})
