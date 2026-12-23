import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test'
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
  insertAgentProposalFixtures,
  insertAgentRunFixtures,
} from './helpers/agentPerfFixtures'

/**
 * TC-AGENT-CASELOAD-015: proposed fields for a string (encrypted-at-rest) payload.
 * Source: PR #11259 — Caseload hid the proposed value for encrypted proposals.
 *
 * `agent_proposals.payload` is encrypted at rest, and the decryptor hands it back
 * as a raw JSON string that is never parsed, so the proposals API returns
 * `payload` as a string. The fixture stores the envelope as a jsonb STRING, which
 * reaches the client in exactly that shape whether or not tenant encryption is on.
 *
 * With two options the inbox headline names the action, the "Proposed decision"
 * block shows the leading option until the operator picks one, switches with the
 * pick, and the approved proposal keeps the chosen option's fields.
 */

const AGENT_ID = 'deals.health_check'

const TWO_OPTION_ENVELOPE = {
  options: [
    {
      id: 'advance',
      label: 'Advance the deal',
      confidence: 0.42,
      actions: [{ type: 'set_stage', payload: { stage: 'Proposal' } }],
    },
    {
      id: 'regress',
      label: 'Move back a stage',
      confidence: 0.38,
      actions: [{ type: 'set_stage', payload: { stage: 'Discovery' } }],
    },
  ],
  rationale: 'Two plausible next steps for a stalled deal.',
}

async function loginAs(page: Page, email: string, password: string): Promise<void> {
  await page.goto('/login', { waitUntil: 'domcontentloaded' })
  await page.waitForSelector('form[data-auth-ready="1"]', { state: 'visible', timeout: 5_000 })
  await page.getByLabel('Email').fill(email)
  await page.getByLabel('Password', { exact: true }).fill(password)
  await page.getByLabel('Password', { exact: true }).press('Enter')
  await expect(page).toHaveURL(/\/backend/, { timeout: 10_000 })
}

function proposedDecision(page: Page): Locator {
  return page.getByText('Proposed decision', { exact: true }).locator('xpath=..')
}

async function fetchProposal(
  request: APIRequestContext,
  token: string,
  proposalId: string,
): Promise<{ payloadType: string; disposition: string | null; selectedOptionId: string | null }> {
  const response = await apiRequest(request, 'GET', `/api/agent_orchestrator/proposals?ids=${proposalId}&page=1&pageSize=1`, {
    token,
  })
  const body = await readJsonSafe<{
    items?: Array<{ payload?: unknown; disposition?: string; selected_option_id?: string | null }>
  }>(response)
  const item = body?.items?.[0]
  return {
    payloadType: typeof item?.payload,
    disposition: item?.disposition ?? null,
    selectedOptionId: item?.selected_option_id ?? null,
  }
}

test.describe('TC-AGENT-CASELOAD-015: proposed fields for a string payload', () => {
  test('headline, option switch and approved view read a JSON-string payload', async ({ page, request }) => {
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
    expect(tenantId, 'a tenant id is required to place the throwaway org').toBeTruthy()

    let orgId: string | null = null
    let roleId: string | null = null
    let userId: string | null = null
    const email = `tc-caseload-015-${stamp}@example.com`

    try {
      orgId = await createOrganizationFixture(request, superadminToken, {
        name: `TC-CASELOAD-015 ${stamp}`,
        tenantId,
      })
      roleId = await createRoleFixture(request, superadminToken, {
        name: `tc-caseload-015-${stamp}`,
        tenantId,
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId,
        features: [
          'agent_orchestrator.proposals.view',
          'agent_orchestrator.proposals.dispose',
          'agent_orchestrator.agents.view',
        ],
        organizations: null,
      })
      userId = await createUserFixture(request, superadminToken, {
        email,
        password,
        organizationId: orgId,
        roles: [roleId],
        name: 'QA TC-AGENT-CASELOAD-015',
      })

      const createdAt = new Date(Date.now() - 10 * 60_000)
      const runIds = await insertAgentRunFixtures([
        { tenantId: tenantId!, organizationId: orgId!, agentId: AGENT_ID, createdAt },
      ])
      const [proposalId] = await insertAgentProposalFixtures([
        {
          tenantId: tenantId!,
          organizationId: orgId!,
          agentId: AGENT_ID,
          runId: runIds[0],
          payload: JSON.stringify(TWO_OPTION_ENVELOPE),
          confidence: 0.42,
          disposition: 'pending' as const,
          guardResults: [{ kind: 'schema', result: 'pass' }],
          createdAt,
        },
      ])
      const memberToken = await getAuthToken(request, email, password)
      const seeded = await fetchProposal(request, memberToken, proposalId)
      expect(seeded.payloadType, 'the API must hand the payload back as a string, as it does for encrypted rows').toBe('string')

      await loginAs(page, email, password)
      await page.goto('/backend/caseload', { waitUntil: 'domcontentloaded' })

      const row = page.getByRole('listbox').getByRole('option')
      await expect(row).toHaveCount(1, { timeout: 15_000 })
      await expect(row.first()).toContainText('Set stage')
      await row.first().click()
      await expect(page.getByRole('heading', { level: 2 })).toContainText('Set stage')

      await expect(page.getByText('Choose which option to run before approving.')).toBeVisible()
      await expect(proposedDecision(page)).toContainText('Stage')
      await expect(proposedDecision(page)).toContainText('Proposal')

      const optionRadios = page.getByRole('radiogroup', { name: 'Options the agent considered' }).getByRole('radio')
      await expect(optionRadios).toHaveCount(2)
      await optionRadios.nth(1).click()
      await expect(proposedDecision(page)).toContainText('Discovery')
      await expect(proposedDecision(page)).not.toContainText('Proposal')

      await optionRadios.nth(0).click()
      await expect(proposedDecision(page)).toContainText('Proposal')

      await optionRadios.nth(1).click()
      await expect(proposedDecision(page)).toContainText('Discovery')
      await page.getByRole('button', { name: /^Approve(?!d)/ }).click()
      await expect
        .poll(async () => fetchProposal(request, memberToken, proposalId), { timeout: 15_000 })
        .toMatchObject({ disposition: 'approved', selectedOptionId: 'regress' })

      await page.getByRole('button', { name: /^Approved/ }).click()
      await page.getByRole('listbox').getByRole('option').first().click()
      await expect(page.getByRole('heading', { level: 2 })).toContainText('Set stage')
      await expect(proposedDecision(page)).toContainText('Discovery')
    } finally {
      await deleteAgentOrchestratorRowsForOrganization(orgId).catch(() => {})
      await deleteUserIfExists(request, superadminToken, userId).catch(() => {})
      await deleteRoleIfExists(request, superadminToken, roleId).catch(() => {})
      await deleteOrganizationIfExists(request, superadminToken, orgId).catch(() => {})
    }
  })
})
