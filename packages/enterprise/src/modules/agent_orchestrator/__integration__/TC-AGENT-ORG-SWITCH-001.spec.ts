import { randomUUID } from 'node:crypto'
import { expect, test, type Page } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
  setUserAclVisibility,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { getTokenContext } from '@open-mercato/core/helpers/integration/generalFixtures'
import { deleteAgentRunsByIds } from './helpers/agentPerfFixtures'

/**
 * TC-AGENT-ORG-SWITCH-001: top-bar organization switch refetches Agent
 * Orchestrator cockpit pages in place without a page reload (#12823).
 *
 * Signs in as a non-superadmin user with visibility over two distinct
 * organizations (Org A with priced runs, Org B empty or with a distinct run),
 * visits `/backend/costs` and `/backend/traces` (plus `/backend/overview`), and
 * switches organizations via the top-bar `OrganizationSwitcher` without
 * reloading. Asserts that fresh org-scoped requests fire immediately and stale
 * Org A data is replaced by Org B's isolated view.
 */

async function loginAsScopedUser(
  page: Page,
  email: string,
  password: string,
  tenantId: string,
  organizationId: string,
): Promise<void> {
  const form = new URLSearchParams()
  form.set('email', email)
  form.set('password', password)
  const response = await page.request.post('/api/auth/login', {
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    data: form.toString(),
  })
  expect(response.ok(), `login should succeed for ${email}: ${response.status()}`).toBeTruthy()
  const baseUrl = process.env.BASE_URL || 'http://localhost:3000'
  await page.context().addCookies([
    { name: 'om_demo_notice_ack', value: 'ack', url: baseUrl, sameSite: 'Lax' as const },
    { name: 'om_cookie_notice_ack', value: 'ack', url: baseUrl, sameSite: 'Lax' as const },
    { name: 'om_feedback_suppress', value: '1', url: baseUrl, sameSite: 'Lax' as const },
    { name: 'om_selected_tenant', value: tenantId, url: baseUrl, sameSite: 'Lax' as const },
    { name: 'om_selected_org', value: organizationId, url: baseUrl, sameSite: 'Lax' as const },
  ])
}

async function seedPricedRun(params: {
  tenantId: string
  organizationId: string
  agentId: string
  costAmount: string
  model: string
}): Promise<string> {
  const id = randomUUID()
  const now = new Date()
  await withClient(async (client) => {
    await client.query(
      `insert into agent_runs (
        id, tenant_id, organization_id, agent_id, status, input,
        created_at, updated_at, completed_at, source, model,
        input_tokens, output_tokens, cost_minor,
        cost_amount, cost_currency_code, cost_currency_decimal_places, currency
      ) values (
        $1, $2, $3, $4, 'ok', $5::jsonb,
        $6, $6, $6, 'runtime', $7,
        1500, 500, 1250,
        $8, 'USD', 6, 'USD'
      )`,
      [
        id,
        params.tenantId,
        params.organizationId,
        params.agentId,
        JSON.stringify({ seededBy: 'TC-AGENT-ORG-SWITCH-001' }),
        now,
        params.model,
        params.costAmount,
      ],
    )
  })
  return id
}

async function switchOrganizationInTopBar(page: Page, targetOrgName: string): Promise<void> {
  await page.getByRole('button', { name: /^Organization:/ }).first().click()
  await page.getByRole('button', { name: targetOrgName, exact: true }).click()
}

test.describe('TC-AGENT-ORG-SWITCH-001: cockpit pages refetch on top-bar org switch without reload', () => {
  test('switches org in place on /backend/costs, /backend/traces, and /backend/overview', async ({ page, request }) => {
    const superadminToken = await getAuthToken(request, 'superadmin')
    const { tenantId } = getTokenContext(superadminToken)
    expect(tenantId, 'superadmin token must carry a tenantId').toBeTruthy()

    const stamp = randomUUID().slice(0, 8)
    const agentOrgA = `org.a.switch.${stamp}`
    const agentOrgB = `org.b.switch.${stamp}`
    const orgAName = `AO Switch Org A ${stamp}`
    const orgBName = `AO Switch Org B ${stamp}`
    const roleName = `ao-org-switch-${stamp}`
    const userEmail = `ao-org-switch-${stamp}@example.com`
    const userPassword = `SwitchPass!${stamp}9`

    let orgAId: string | null = null
    let orgBId: string | null = null
    let roleId: string | null = null
    let userId: string | null = null
    const runIds: string[] = []

    try {
      orgAId = await createOrganizationFixture(request, superadminToken, { name: orgAName, tenantId: tenantId! })
      orgBId = await createOrganizationFixture(request, superadminToken, { name: orgBName, tenantId: tenantId! })
      roleId = await createRoleFixture(request, superadminToken, { name: roleName, tenantId: tenantId! })
      const features = [
        'agent_orchestrator.agents.view',
        'agent_orchestrator.trace.view',
        'agent_orchestrator.proposals.view',
        'directory.organizations.view',
      ]
      await setRoleAclFeatures(request, superadminToken, {
        roleId,
        features,
        organizations: [orgAId, orgBId],
      })
      userId = await createUserFixture(request, superadminToken, {
        email: userEmail,
        password: userPassword,
        organizationId: orgAId,
        roles: [roleName],
        name: `AO Switch User ${stamp}`,
      })
      await setUserAclVisibility(request, superadminToken, {
        userId,
        features,
        organizations: [orgAId, orgBId],
      })

      const orgARunId = await seedPricedRun({
        tenantId: tenantId!,
        organizationId: orgAId,
        agentId: agentOrgA,
        costAmount: '12.500000',
        model: `org-a-model-${stamp}`,
      })
      runIds.push(orgARunId)

      await loginAsScopedUser(page, userEmail, userPassword, tenantId!, orgAId)

      // 1. /backend/costs: Org A shows $12.50 & agentOrgA -> switch to empty Org B without reload.
      await page.goto('/backend/costs')
      await expect(page.getByText('$12.50').first()).toBeVisible()
      await expect(page.getByText(agentOrgA)).toBeVisible()

      const costStatsRequest = page.waitForResponse(
        (response) =>
          response.request().method() === 'GET' &&
          new URL(response.url()).pathname === '/api/agent_orchestrator/cost-stats' &&
          response.ok(),
      )
      await switchOrganizationInTopBar(page, orgBName)
      await costStatsRequest

      await expect(page.getByText('$12.50')).toHaveCount(0)
      await expect(page.getByText(agentOrgA)).toHaveCount(0)
      await expect(page.getByText('No agent runs in this period.').first()).toBeVisible()

      // Seed two distinct runs in Org B so /backend/traces proves Org B <-> Org A
      // switching and /backend/overview proves a visible count transition (1 -> 2).
      const orgBRunId1 = await seedPricedRun({
        tenantId: tenantId!,
        organizationId: orgBId,
        agentId: agentOrgB,
        costAmount: '3.250000',
        model: `org-b-model-${stamp}`,
      })
      const orgBRunId2 = await seedPricedRun({
        tenantId: tenantId!,
        organizationId: orgBId,
        agentId: agentOrgB,
        costAmount: '1.750000',
        model: `org-b-model-${stamp}`,
      })
      runIds.push(orgBRunId1, orgBRunId2)

      // 2. /backend/traces: currently Org B -> sees agentOrgB, switch to Org A -> sees agentOrgA without reload.
      await page.goto('/backend/traces')
      await expect(page.getByText(agentOrgB).first()).toBeVisible()
      await expect(page.getByText(agentOrgA)).toHaveCount(0)

      const tracesRequest = page.waitForResponse(
        (response) =>
          response.request().method() === 'GET' &&
          new URL(response.url()).pathname === '/api/agent_orchestrator/runs' &&
          response.ok(),
      )
      await switchOrganizationInTopBar(page, orgAName)
      await tracesRequest

      await expect(page.getByText(agentOrgA).first()).toBeVisible()
      await expect(page.getByText(agentOrgB)).toHaveCount(0)

      // 3. /backend/overview: currently Org A (1 run) -> switch to Org B (2 runs) without reload.
      await page.goto('/backend/overview')
      await expect(page.getByText(/1 processes handled/i)).toBeVisible()

      const overviewRequest = page.waitForResponse(
        (response) =>
          response.request().method() === 'GET' &&
          new URL(response.url()).pathname === '/api/agent_orchestrator/metrics/overview' &&
          response.ok(),
      )
      await switchOrganizationInTopBar(page, orgBName)
      await overviewRequest

      await expect(page.getByRole('button', { name: new RegExp(`^Organization:.*${orgBName}`) }).first()).toBeVisible()
      await expect(page.getByText(/2 processes handled/i)).toBeVisible()
    } finally {
      if (runIds.length > 0) await deleteAgentRunsByIds(runIds).catch(() => undefined)
      await deleteUserIfExists(request, superadminToken, userId)
      await deleteRoleIfExists(request, superadminToken, roleId)
      await deleteOrganizationIfExists(request, superadminToken, orgBId)
      await deleteOrganizationIfExists(request, superadminToken, orgAId)
    }
  })
})
