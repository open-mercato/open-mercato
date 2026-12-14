import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  deleteAgentProposalsByIds,
  deleteAgentRunsByIds,
  insertAgentProposalFixtures,
  insertAgentRunFixtures,
} from './helpers/agentPerfFixtures'
import { RUN_ACTIONS_AGENT_ID, runActionsPath } from './helpers/runActionFixtures'

/**
 * TC-AGENT-ACC-016: rejecting a proposal leaves an audit trail (PR #9648 feature row 13).
 *
 * A verdict is a data change, and a reject also records a correction. Both must reach
 * `action_logs` naming the operator and the run, so they show up on the run's actions.
 *
 * No model needed. Fixtures: one run and its pending proposal, seeded through dbFixtures. The
 * reject goes through the caseload detail; both entries must carry a translated action label,
 * never the raw command id (UI QA step 11); the audit rows, correction and draft eval case it
 * writes are removed in `finally` by the proposal's correlation key.
 */

type RunActionItem = {
  id?: string
  commandId?: string
  actionLabel?: string | null
  resourceKind?: string | null
  resourceId?: string | null
  actorUserId?: string | null
  correlation?: Record<string, string>
  agentId?: string | null
}

async function cleanup(runId: string | null, proposalId: string | null): Promise<void> {
  if (proposalId) {
    await withClient(async (client) => {
      await client.query('delete from action_logs where correlation_keys && array[$1]::text[]', [`proposalId:${proposalId}`])
      await client.query(
        'delete from agent_eval_cases where id in (select eval_case_id from agent_corrections where proposal_id = $1)',
        [proposalId],
      )
      await client.query('delete from agent_corrections where proposal_id = $1', [proposalId])
    })
    await deleteAgentProposalsByIds([proposalId])
  }
  if (runId) await deleteAgentRunsByIds([runId])
}

test.describe('TC-AGENT-ACC-016: proposal verdicts are audited', () => {
  test('a reject writes the verdict and the correction to the run actions, by the operator', async ({ page, request }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const { tenantId, organizationId, userId } = getTokenScope(adminToken)
    let runId: string | null = null
    let proposalId: string | null = null
    try {
      const createdAt = new Date()
      ;[runId] = await insertAgentRunFixtures([
        { tenantId, organizationId, agentId: RUN_ACTIONS_AGENT_ID, createdAt },
      ])
      ;[proposalId] = await insertAgentProposalFixtures([
        { tenantId, organizationId, agentId: RUN_ACTIONS_AGENT_ID, runId, disposition: 'pending', createdAt },
      ])

      await login(page, 'admin')
      await page.context().addCookies([{ name: 'locale', value: 'en', url: new URL('/', page.url()).toString() }])
      await page.goto(`/backend/caseload/${proposalId}`)
      await page.getByRole('button', { name: 'Reject', exact: true }).click()
      await page.locator('#ao-reject-reason').fill('TC-AGENT-ACC-016 not actionable')
      const disposeResponse = page.waitForResponse((response) =>
        response.request().method() === 'POST'
        && new URL(response.url()).pathname === `/api/agent_orchestrator/proposals/${proposalId}/dispose`,
      )
      await page.getByRole('button', { name: 'Reject proposal', exact: true }).click()
      const dispose = await disposeResponse
      expect(dispose.status(), await dispose.text()).toBe(200)

      const runActions = await apiRequest(request, 'GET', runActionsPath(runId), { token: adminToken })
      expect(runActions.status(), await runActions.text()).toBe(200)
      const items = (await readJsonSafe<{ items?: RunActionItem[] }>(runActions))?.items ?? []

      const verdict = items.find((item) => item.commandId === 'agent_orchestrator.proposals.dispose')
      expect(verdict, JSON.stringify(items)).toBeTruthy()
      expect(verdict).toMatchObject({
        resourceKind: 'agent_orchestrator.proposal',
        resourceId: proposalId,
        actorUserId: userId,
        agentId: RUN_ACTIONS_AGENT_ID,
      })
      expect(verdict?.correlation).toMatchObject({ proposalId, agentRunId: runId })
      expect(verdict?.actionLabel).toBe('Reject proposal')

      const correction = items.find((item) => item.commandId === 'agent_orchestrator.corrections.create')
      expect(correction, JSON.stringify(items)).toBeTruthy()
      expect(correction).toMatchObject({
        resourceKind: 'agent_orchestrator.correction',
        actorUserId: userId,
        agentId: RUN_ACTIONS_AGENT_ID,
      })
      expect(correction?.correlation).toMatchObject({ proposalId, agentRunId: runId })
      expect(correction?.actionLabel).toBe('Record correction')

      await page.goto(`/backend/traces/${runId}`)
      for (const [label, logId] of [['Reject proposal', verdict?.id], ['Record correction', correction?.id]] as const) {
        expect(logId).toBeTruthy()
        const row = page.getByRole('listitem').filter({ has: page.getByText(label, { exact: true }) })
        await expect(row.getByTestId('run-action-audit-link')).toHaveAttribute('href', `/backend/audit-logs?logId=${logId}`)
      }
    } finally {
      await cleanup(runId, proposalId).catch(() => undefined)
    }
  })
})
