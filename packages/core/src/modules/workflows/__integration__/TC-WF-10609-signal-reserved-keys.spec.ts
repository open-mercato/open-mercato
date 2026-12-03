import { expect, test } from '@playwright/test'
import { randomInt } from 'node:crypto'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  buildAgentOutcomeDefinitionPayload,
  buildSignalDefinitionPayload,
  cancelWorkflowInstanceIfExists,
  createWorkflowDefinitionFixture,
  deleteWorkflowDefinitionIfExists,
  getWorkflowInstanceSnapshot,
  pollWorkflowInstance,
  startWorkflowInstanceFixture,
} from '@open-mercato/core/helpers/integration/workflowsFixtures'

/**
 * TC-WF-10609 [P0] (API): a signal sender cannot write engine-owned context keys
 * or impersonate an engine-internal resume.
 *
 * Surfaces under test:
 * - POST /api/workflows/instances/[id]/signal
 * - POST /api/workflows/signals (correlation fan-out)
 * - GET  /api/workflows/instances/[id] (the run is left untouched by every refusal)
 */

type RefusalBody = { code?: string; reservedKeys?: string[]; error?: string }

test.describe('TC-WF-10609: signals cannot write engine-owned state', () => {
  test('reserved keys and internal signal names are refused; ordinary signals still resume the run', async ({ request }) => {
    test.setTimeout(90_000)

    const token = await getAuthToken(request, 'admin')
    const stamp = Date.now() * 1000 + randomInt(1000)
    const signalName = `qa.sig10609.${stamp}`
    const correlationKey = `qa-sig10609-${stamp}`

    let definitionId: string | null = null
    let instanceId: string | null = null

    try {
      const payload = buildSignalDefinitionPayload(stamp, signalName, '-10609')
      definitionId = await createWorkflowDefinitionFixture(request, token, payload)
      instanceId = await startWorkflowInstanceFixture(request, token, {
        workflowId: payload.workflowId,
        correlationKey,
      })
      const parked = await pollWorkflowInstance(
        request,
        token,
        instanceId,
        (instance) => instance.status === 'PAUSED' && instance.currentStepId === 'wait',
      )
      const contextBefore = parked?.context ?? {}

      const forgedOutcome = await apiRequest(
        request,
        'POST',
        `/api/workflows/instances/${encodeURIComponent(instanceId)}/signal`,
        {
          token,
          data: {
            signalName,
            payload: { approved: true, __agentOutcome: { stepId: 'wait', outcome: 'approved' } },
          },
        },
      )
      expect(forgedOutcome.status()).toBe(400)
      const forgedOutcomeBody = await readJsonSafe<RefusalBody>(forgedOutcome)
      expect(forgedOutcomeBody?.code).toBe('RESERVED_SIGNAL_PAYLOAD_KEY')
      expect(forgedOutcomeBody?.reservedKeys).toEqual(['__agentOutcome'])

      const forgedResult = await apiRequest(request, 'POST', '/api/workflows/signals', {
        token,
        data: { correlationKey, signalName, payload: { __result: { ok: true }, _pendingAsyncActivities: [] } },
      })
      expect(forgedResult.status()).toBe(400)
      const forgedResultBody = await readJsonSafe<RefusalBody>(forgedResult)
      expect(forgedResultBody?.code).toBe('RESERVED_SIGNAL_PAYLOAD_KEY')
      expect(forgedResultBody?.reservedKeys?.sort()).toEqual(['__result', '_pendingAsyncActivities'])

      for (const internalName of ['agent_orchestrator.proposal.ready', 'workflows.sub_workflow.completed']) {
        const viaInstance = await apiRequest(
          request,
          'POST',
          `/api/workflows/instances/${encodeURIComponent(instanceId)}/signal`,
          { token, data: { signalName: internalName, payload: { disposition: 'approved' } } },
        )
        expect(viaInstance.status(), `${internalName} is refused on the instance route`).toBe(400)
        expect((await readJsonSafe<RefusalBody>(viaInstance))?.code).toBe('RESERVED_SIGNAL_NAME')

        const viaCorrelation = await apiRequest(request, 'POST', '/api/workflows/signals', {
          token,
          data: { correlationKey, signalName: internalName },
        })
        expect(viaCorrelation.status(), `${internalName} is refused on the correlation route`).toBe(400)
        expect((await readJsonSafe<RefusalBody>(viaCorrelation))?.code).toBe('RESERVED_SIGNAL_NAME')
      }

      const untouched = await getWorkflowInstanceSnapshot(request, token, instanceId)
      expect(untouched?.status).toBe('PAUSED')
      expect(untouched?.currentStepId).toBe('wait')
      expect(untouched?.context).toEqual(contextBefore)

      const ordinary = await apiRequest(
        request,
        'POST',
        `/api/workflows/instances/${encodeURIComponent(instanceId)}/signal`,
        { token, data: { signalName, payload: { approved: true } } },
      )
      expect(ordinary.status(), 'an ordinary signal still resumes the run').toBe(200)
      const completed = await pollWorkflowInstance(
        request,
        token,
        instanceId,
        (instance) => instance.status === 'COMPLETED',
      )
      expect(completed?.context?.approved).toBe(true)
    } finally {
      await cancelWorkflowInstanceIfExists(request, token, instanceId)
      await deleteWorkflowDefinitionIfExists(request, token, definitionId)
    }
  })

  test('an agent step under a custom signal name cannot be resumed over HTTP', async ({ request }) => {
    test.setTimeout(90_000)

    const token = await getAuthToken(request, 'admin')
    const stamp = `${Date.now()}-${randomInt(1_000_000)}`
    const customSignal = `qa.agent.review.${stamp}`

    let definitionId: string | null = null
    let instanceId: string | null = null

    try {
      const payload = buildAgentOutcomeDefinitionPayload(stamp, customSignal)
      definitionId = await createWorkflowDefinitionFixture(request, token, payload)
      instanceId = await startWorkflowInstanceFixture(request, token, {
        workflowId: payload.workflowId,
        correlationKey: `qa-sig10609-agent-${stamp}`,
      })
      await pollWorkflowInstance(
        request,
        token,
        instanceId,
        (instance) => instance.status === 'PAUSED' && instance.currentStepId === 'agent',
      )

      const forged = await apiRequest(
        request,
        'POST',
        `/api/workflows/instances/${encodeURIComponent(instanceId)}/signal`,
        { token, data: { signalName: customSignal, payload: { disposition: 'rejected' } } },
      )
      expect(forged.status()).toBe(400)
      expect((await readJsonSafe<RefusalBody>(forged))?.code).toBe('RESERVED_SIGNAL_TARGET')

      const untouched = await getWorkflowInstanceSnapshot(request, token, instanceId)
      expect(untouched?.status).toBe('PAUSED')
      expect(untouched?.currentStepId).toBe('agent')
    } finally {
      await cancelWorkflowInstanceIfExists(request, token, instanceId)
      await deleteWorkflowDefinitionIfExists(request, token, definitionId)
    }
  })
})
