import { expect, test, type Page } from '@playwright/test'
import { randomInt } from 'node:crypto'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import {
  deleteAgentOrchestratorRowsForOrganization,
  insertAgentRunFixtures,
} from './helpers/agentPerfFixtures'

/**
 * TC-AGENT-TRACE-009: Eval run `source` exposure, API filtering, and Traces UI badge/filter.
 * Issue: #12597
 *
 * Verifies:
 * 1. `GET /api/agent_orchestrator/runs` returns `source` (`'runtime' | 'eval'`) on each item.
 * 2. `?source=eval` and `?source=runtime` narrow results accurately while preserving org scoping.
 * 3. Invalid `?source=` values are rejected with HTTP 400.
 * 4. Traces list defaults to All, marks eval replay rows with an "Eval" badge, narrows rows and
 *    facet counts when switching between All / Production / Eval, and displays the "Eval" badge
 *    in the trace detail header.
 */

const AGENT_ID = 'deals.health_check'

async function loginAs(page: Page, email: string, password: string): Promise<void> {
  await page.goto('/login', { waitUntil: 'domcontentloaded' })
  await page.waitForSelector('form[data-auth-ready="1"]', { state: 'visible', timeout: 5_000 })
  await page.getByLabel('Email').fill(email)
  await page.getByLabel('Password', { exact: true }).fill(password)
  await page.getByLabel('Password', { exact: true }).press('Enter')
  await expect(page).toHaveURL(/\/backend/, { timeout: 10_000 })
}

test.describe('TC-AGENT-TRACE-009: eval run source exposure and Traces filter', () => {
  test('exposes source in GET /runs, validates and org-scopes ?source=, and filters/badges eval rows in UI', async ({ page, request }) => {
    test.slow()

    const superadminToken = await getAuthToken(request, 'superadmin')
    const stamp = `${Date.now()}-${randomInt(1_000_000)}`
    const password = 'StrongSecret123!'
    let tenantId = getTokenContext(superadminToken).tenantId
    if (!tenantId) {
      const existing = await apiRequest(request, 'GET', '/api/directory/organizations?page=1&pageSize=1', { token: superadminToken })
      const body = await readJsonSafe<{ items?: Array<{ tenantId?: string | null }> }>(existing)
      tenantId = body?.items?.[0]?.tenantId ?? ''
    }
    expect(tenantId, 'a tenant id is required to place throwaway orgs').toBeTruthy()

    let orgId: string | null = null
    let otherOrgId: string | null = null
    let roleId: string | null = null
    let userId: string | null = null
    const email = `tc-trace-009-${stamp}@example.com`

    try {
      orgId = await createOrganizationFixture(request, superadminToken, {
        name: `TC-TRACE-009 ${stamp}`,
        tenantId,
      })
      otherOrgId = await createOrganizationFixture(request, superadminToken, {
        name: `TC-TRACE-009 Other ${stamp}`,
        tenantId,
      })
      roleId = await createRoleFixture(request, superadminToken, {
        name: `tc-trace-009-${stamp}`,
        tenantId,
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId,
        features: [
          'agent_orchestrator.trace.view',
          'agent_orchestrator.agents.view',
          'agent_orchestrator.proposals.view',
        ],
        organizations: [orgId],
      })
      userId = await createUserFixture(request, superadminToken, {
        email,
        password,
        organizationId: orgId,
        roles: [roleId],
        name: 'QA TC-AGENT-TRACE-009',
      })

      const now = Date.now()
      const [runtimeRunId, evalRunId, foreignEvalRunId] = await insertAgentRunFixtures([
        {
          tenantId: tenantId!,
          organizationId: orgId,
          agentId: AGENT_ID,
          source: 'runtime',
          status: 'ok',
          createdAt: new Date(now - 120_000),
        },
        {
          tenantId: tenantId!,
          organizationId: orgId,
          agentId: AGENT_ID,
          source: 'eval',
          status: 'error',
          createdAt: new Date(now - 60_000),
        },
        {
          tenantId: tenantId!,
          organizationId: otherOrgId,
          agentId: AGENT_ID,
          source: 'eval',
          status: 'ok',
          createdAt: new Date(now - 30_000),
        },
      ])

      const userToken = await getAuthToken(request, email, password)

      // 1. Default GET /runs returns both runs in the user's org with `source` projected, never leaking otherOrgId.
      const allResp = await apiRequest(request, 'GET', '/api/agent_orchestrator/runs?window=24h', { token: userToken })
      expect(allResp.status()).toBe(200)
      const allBody = await readJsonSafe<{ items?: Array<{ id: string; source?: string | null }> }>(allResp)
      const byId = new Map((allBody?.items ?? []).map((item) => [item.id, item]))
      expect(byId.get(runtimeRunId)?.source).toBe('runtime')
      expect(byId.get(evalRunId)?.source).toBe('eval')
      expect(byId.has(foreignEvalRunId)).toBe(false)

      // 2. ?source=eval returns only the org's eval run (never the foreign org's eval run).
      const evalResp = await apiRequest(request, 'GET', '/api/agent_orchestrator/runs?window=24h&source=eval', {
        token: userToken,
      })
      expect(evalResp.status()).toBe(200)
      const evalBody = await readJsonSafe<{ items?: Array<{ id: string; source?: string | null }> }>(evalResp)
      expect((evalBody?.items ?? []).map((item) => item.id)).toEqual([evalRunId])
      expect(evalBody?.items?.[0]?.source).toBe('eval')

      // 3. ?source=runtime returns only the org's production run.
      const runtimeResp = await apiRequest(request, 'GET', '/api/agent_orchestrator/runs?window=24h&source=runtime', {
        token: userToken,
      })
      expect(runtimeResp.status()).toBe(200)
      const runtimeBody = await readJsonSafe<{ items?: Array<{ id: string; source?: string | null }> }>(runtimeResp)
      expect((runtimeBody?.items ?? []).map((item) => item.id)).toEqual([runtimeRunId])
      expect(runtimeBody?.items?.[0]?.source).toBe('runtime')

      // 4. Invalid source value is rejected with HTTP 400.
      const invalidResp = await apiRequest(request, 'GET', '/api/agent_orchestrator/runs?source=invalid', {
        token: userToken,
      })
      expect(invalidResp.status()).toBe(400)

      // 5. UI: Traces list shows both rows by default, marks only the eval row, and narrows rows + facet counts.
      await loginAs(page, email, password)
      await page.goto('/backend/traces', { waitUntil: 'domcontentloaded' })

      const sourceControl = page.getByTestId('traces-source-filter')
      await expect(sourceControl).toBeVisible({ timeout: 15_000 })

      const dataRows = page.locator('table tbody tr').filter({ has: page.locator('td:nth-child(2)') })
      await expect(dataRows).toHaveCount(2, { timeout: 15_000 })
      await expect(page.getByTestId('trace-row-eval-badge')).toHaveCount(1)
      await expect(page.getByTestId('trace-row-eval-badge').first()).toHaveText('Eval')
      await expect(page.getByRole('tab', { name: /All\s*2/i })).toBeVisible()
      await expect(page.getByRole('tab', { name: /Errors\s*1/i })).toBeVisible()

      // Switch to Production: only runtime row remains, no Eval badge, Errors count drops to 0.
      await sourceControl.getByRole('radio', { name: 'Production' }).click()
      await expect(dataRows).toHaveCount(1, { timeout: 15_000 })
      await expect(page.getByTestId('trace-row-eval-badge')).toHaveCount(0)
      await expect(page.getByRole('tab', { name: /All\s*1/i })).toBeVisible()
      await expect(page.getByRole('tab', { name: /Errors\s*0/i })).toBeVisible()

      // Switch to Eval: only eval row remains with Eval badge and Errors count returns to 1.
      await sourceControl.getByRole('radio', { name: 'Eval' }).click()
      await expect(dataRows).toHaveCount(1, { timeout: 15_000 })
      await expect(page.getByTestId('trace-row-eval-badge')).toHaveCount(1)
      await expect(page.getByRole('tab', { name: /All\s*1/i })).toBeVisible()
      await expect(page.getByRole('tab', { name: /Errors\s*1/i })).toBeVisible()

      // Open trace detail for the eval run and confirm the header Eval badge renders.
      await dataRows.first().click()
      await expect(page).toHaveURL(new RegExp(`/backend/traces/${evalRunId}`), { timeout: 10_000 })
      await expect(page.getByTestId('trace-detail-eval-badge')).toBeVisible({ timeout: 15_000 })
      await expect(page.getByTestId('trace-detail-eval-badge')).toHaveText('Eval')
    } finally {
      await deleteAgentOrchestratorRowsForOrganization(orgId).catch(() => {})
      await deleteAgentOrchestratorRowsForOrganization(otherOrgId).catch(() => {})
      await deleteUserIfExists(request, superadminToken, userId).catch(() => {})
      await deleteRoleIfExists(request, superadminToken, roleId).catch(() => {})
      await deleteOrganizationIfExists(request, superadminToken, orgId).catch(() => {})
      await deleteOrganizationIfExists(request, superadminToken, otherOrgId).catch(() => {})
    }
  })
})
