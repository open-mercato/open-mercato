import { randomInt } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  buildInspectorUserTaskDefinitionPayload,
  cancelWorkflowInstanceIfExists,
  createWorkflowDefinitionFixture,
  deleteWorkflowDefinitionIfExists,
  findInstanceUserTask,
  startWorkflowInstanceFixture,
} from '@open-mercato/core/helpers/integration/workflowsFixtures'

/**
 * TC-WF-088: the deferred INVOKE_AGENT envelope never leaves the server.
 *
 * Spec `.ai/specs/2026-12-11-workflows-invoke-agent-deferred-outcome.md`: a step
 * attempt waiting for an external agent carries `output_data.deferredInvokeAgent`,
 * which holds the run's principal and subject. `GET /api/workflows/instances/:id/steps`
 * must strip it from `outputData` and serve only `deferredAgent: { state, runId }`,
 * and the run detail page shows "Waiting for external agent" with the run id.
 *
 * WHY THE ENVELOPE IS SEEDED WITH SQL. It is written only by the activity worker
 * when an external agent runtime answers `pending`, and that runtime lives in an
 * optional enterprise peer; no route writes it. The instance and its parked step
 * attempt are real (a USER_TASK parks the run), and only the reserved key is
 * patched onto that attempt, exactly as the worker writes it.
 *
 * Surfaces under test:
 * - GET /api/workflows/instances/[id]/steps
 * - /backend/instances/[id]
 */

export const integrationMeta = {
  description: 'Deferred INVOKE_AGENT envelope is redacted from the steps API and surfaced as a waiting label',
  dependsOnModules: ['workflows'],
}

const RUN_ID = 'external-run-tc-wf-088'
const SECRET_SUBJECT = 'tc-wf-088-private-subject'

type StepRow = {
  id: string
  stepId: string
  status: string
  outputData?: unknown
  deferredAgent?: { state: string; runId: string | null } | null
}

async function seedEnvelope(stepInstanceId: string, instanceId: string, tenantId: string, organizationId: string): Promise<void> {
  const envelope = {
    version: 1,
    state: 'pending',
    runId: RUN_ID,
    job: {
      kind: 'invoke_agent',
      workflowInstanceId: instanceId,
      stepInstanceId,
      stepId: 'qa_step',
      signalName: 'agent_orchestrator.proposal.ready',
      agentId: 'qa.voice_agent',
      onResult: { alwaysAsk: true },
      subject: { id: SECRET_SUBJECT },
      tenantId,
      organizationId,
      userId: 'qa-user',
    },
  }
  await withClient(async (client) => {
    await client.query(
      `update step_instances
          set output_data = coalesce(output_data, '{}'::jsonb) || jsonb_build_object('deferredInvokeAgent', $2::jsonb, 'keptKey', 'kept')
        where id = $1`,
      [stepInstanceId, JSON.stringify(envelope)],
    )
  })
}

test.describe('TC-WF-088: deferred agent envelope redaction', () => {
  test('the steps API never returns the envelope and the run page shows the external wait', async ({ page, request }) => {
    test.setTimeout(120_000)

    const token = await getAuthToken(request, 'admin')
    const stamp = Date.now() + randomInt(1_000)

    let definitionId: string | null = null
    let instanceId: string | null = null

    try {
      const payload = buildInspectorUserTaskDefinitionPayload(stamp, {
        suffix: '-deferred-agent',
        postTaskTrigger: 'manual',
        userTaskConfig: { assignedToRoles: ['admin'], allowedActions: ['complete'] },
      })
      definitionId = await createWorkflowDefinitionFixture(request, token, payload)
      instanceId = await startWorkflowInstanceFixture(request, token, { workflowId: payload.workflowId })
      await findInstanceUserTask(request, token, instanceId, { timeoutMs: 30_000 })

      const before = await apiRequest(request, 'GET', `/api/workflows/instances/${instanceId}/steps`, { token })
      expect(before.status()).toBe(200)
      const beforeBody = await readJsonSafe<{ data?: StepRow[] }>(before)
      const parked = (beforeBody?.data ?? []).find((step) => step.status === 'ACTIVE')
      expect(parked?.id, 'the parked step attempt is listed').toBeTruthy()
      expect(parked?.deferredAgent ?? null).toBeNull()

      const instanceResponse = await apiRequest(request, 'GET', `/api/workflows/instances/${instanceId}`, { token })
      const instanceBody = await readJsonSafe<{ data?: { tenantId?: string; organizationId?: string } }>(instanceResponse)
      await seedEnvelope(
        parked!.id,
        instanceId,
        instanceBody?.data?.tenantId ?? '',
        instanceBody?.data?.organizationId ?? '',
      )

      const after = await apiRequest(request, 'GET', `/api/workflows/instances/${instanceId}/steps`, { token })
      expect(after.status()).toBe(200)
      const rawBody = await after.text()
      expect(rawBody).not.toContain('deferredInvokeAgent')
      expect(rawBody).not.toContain(SECRET_SUBJECT)
      const afterBody = JSON.parse(rawBody) as { data?: StepRow[] }
      const waiting = (afterBody.data ?? []).find((step) => step.id === parked!.id)
      expect(waiting?.deferredAgent).toEqual({ state: 'pending', runId: RUN_ID })
      expect(waiting?.outputData).toMatchObject({ keptKey: 'kept' })

      await login(page, 'admin')
      await page.goto(`/backend/instances/${encodeURIComponent(instanceId)}`)
      await expect(page.getByText('Waiting for external agent').first()).toBeVisible({ timeout: 30_000 })
      await expect(page.getByText(RUN_ID).first()).toBeVisible()
    } finally {
      await cancelWorkflowInstanceIfExists(request, token, instanceId)
      await deleteWorkflowDefinitionIfExists(request, token, definitionId)
    }
  })
})
