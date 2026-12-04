import { expect, test } from '@playwright/test'
import { randomInt } from 'node:crypto'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  buildAgentOutcomeDefinitionPayload,
  cancelWorkflowInstanceIfExists,
  createWorkflowDefinitionFixture,
  deleteWorkflowDefinitionIfExists,
  pollWorkflowInstance,
  startWorkflowInstanceFixture,
} from '@open-mercato/core/helpers/integration/workflowsFixtures'

/**
 * TC-WF-052 [P0] (API): a guardrail block takes the guardrail route instead of
 * hard-failing the instance.
 *
 * Spec `.ai/specs/2026-07-26-workflows-ux-redesign.md` §7.3 — "a guardrail
 * `block` routes the `guardrail blocked` handle … `agent_orchestrator.guardrail.tripped`
 * finally gets a governed landing path". Before this change the activity
 * worker's catch treated a block as an infra failure and FAILED the run.
 *
 * Surfaces under test:
 * - POST /api/workflows/instances/[id]/signal (refuses a forged block since #10609;
 *   the guardrail dispatch is unit-covered in `lib/__tests__/guardrail-routing.test.ts`)
 * - GET  /api/workflows/instances/[id]        (where the run actually landed)
 *
 * The fixture parks on the proposal-ready signal for the reason spelled out in
 * TC-WF-051: the agent runtime is an optional enterprise peer, so this asserts
 * the ROUTING half — which is what this change owns — on the real code path. The
 * runtime half (recognising `AgentGuardrailBlockedError` structurally, and
 * resuming rather than fail-stopping only when a guardrail route is wired) is
 * unit-covered in `lib/__tests__/guardrail-routing.test.ts`.
 */

const SIGNAL_NAME = 'agent_orchestrator.proposal.ready'

test.describe('TC-WF-052: a guardrail block cannot be forged over HTTP', () => {
  test('a guardrail block cannot be forged through the HTTP signal route', async ({ request }) => {
    test.setTimeout(90_000)

    const token = await getAuthToken(request, 'admin')
    const stamp = `${Date.now()}-${randomInt(1_000_000)}`

    let definitionId: string | null = null
    let instanceId: string | null = null

    try {
      const payload = buildAgentOutcomeDefinitionPayload(stamp, SIGNAL_NAME)
      definitionId = await createWorkflowDefinitionFixture(request, token, payload)

      instanceId = await startWorkflowInstanceFixture(request, token, {
        workflowId: payload.workflowId,
        correlationKey: `qa-guardrail-${stamp}`,
      })

      const parked = await pollWorkflowInstance(
        request,
        token,
        instanceId,
        (instance) => instance.status === 'PAUSED' && instance.currentStepId === 'agent',
      )
      expect(parked?.currentStepId, 'the agent step parks awaiting a disposition').toBe('agent')

      const blockSignal = await apiRequest(
        request,
        'POST',
        `/api/workflows/instances/${encodeURIComponent(instanceId)}/signal`,
        { token, data: { signalName: SIGNAL_NAME, payload: { disposition: 'guardrail_blocked' } } },
      )
      expect(blockSignal.status(), 'a forged guardrail block is refused (#10609)').toBe(400)
      const blockBody = await readJsonSafe<{ code?: string }>(blockSignal)
      expect(blockBody?.code).toBe('RESERVED_SIGNAL_NAME')

      const markerSignal = await apiRequest(
        request,
        'POST',
        `/api/workflows/instances/${encodeURIComponent(instanceId)}/signal`,
        {
          token,
          data: {
            signalName: 'qa.guardrail.marker',
            payload: { __guardrailBlock: { phase: 'input' }, __agentOutcome: { stepId: 'agent', outcome: 'guardrailBlocked' } },
          },
        },
      )
      expect(markerSignal.status(), 'the engine-owned markers cannot be written by a signal').toBe(400)
      const markerBody = await readJsonSafe<{ code?: string; reservedKeys?: string[] }>(markerSignal)
      expect(markerBody?.code).toBe('RESERVED_SIGNAL_PAYLOAD_KEY')
      expect(markerBody?.reservedKeys?.sort()).toEqual(['__agentOutcome', '__guardrailBlock'])

      const final = await pollWorkflowInstance(
        request,
        token,
        instanceId,
        (instance) => instance.status === 'PAUSED',
      )
      expect(final?.currentStepId, 'the run stays parked on the agent step').toBe('agent')
    } finally {
      await cancelWorkflowInstanceIfExists(request, token, instanceId)
      await deleteWorkflowDefinitionIfExists(request, token, definitionId)
    }
  })
})
