import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { drainIntegrationQueue } from '@open-mercato/core/helpers/integration/queue'
import {
  cancelWorkflowInstanceIfExists,
  createWorkflowDefinitionFixture,
  deleteWorkflowDefinitionIfExists,
  pollWorkflowInstance,
  startWorkflowInstanceFixture,
} from '@open-mercato/core/helpers/integration/workflowsFixtures'
import { computeCredentialRouteKey } from '../lib/route-keys'
import { signPostCallPayload } from '../lib/postCall/signature'
import { buildFakeAgent, configureElevenLabs, resetElevenLabs, startFakeElevenLabs } from './helpers/fakeElevenLabs'
import { deleteConversationFixtures } from './helpers/conversationFixtures'
import { anonymousPost, createBinding, deleteBinding } from './helpers/conversations'

const BASE_URL = process.env.BASE_URL?.trim() ?? ''
const INVOKE_AGENT_QUEUE = 'workflow-invoke-agent'
const POST_CALL_QUEUE = 'elevenlabs-post-call'

type StepRow = { stepId: string; status: string; deferredAgent?: { state: string; runId: string | null } | null }
type ConversationRow = { id: string; status: string; inviteeKind?: string; agentRunId: string | null }

type ExampleActivity = { activityType: string; config: Record<string, unknown> }
type ExampleStep = { stepId: string; activities?: ExampleActivity[] }
type ExampleDefinition = {
  workflowId: string
  workflowName: string
  enabled?: boolean
  definition: { steps: ExampleStep[]; transitions: unknown[] }
}

/**
 * The shipped waitlist-recovery example, pointed at this test's binding. The subject is dropped because
 * the test has no customer record; everything else (outcome routes, outputMapping, branch conditions)
 * runs exactly as shipped.
 */
function buildDefinition(stamp: number, bindingKey: string): ExampleDefinition {
  const example = JSON.parse(
    readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', 'examples', 'waitlist-recovery.workflow.json'), 'utf8'),
  ) as ExampleDefinition
  const call = example.definition.steps.find((step) => step.stepId === 'call_waitlisted')
  const activity = call?.activities?.find((entry) => entry.activityType === 'INVOKE_AGENT')
  if (!activity) throw new Error('[internal] the example has no INVOKE_AGENT step')
  activity.config.input = {
    bindingKey,
    variables: { offeredSlotLabel: '{{context.offeredSlotLabel}}' },
  }
  return {
    ...example,
    workflowId: `qa_elevenlabs_waitlist_${stamp}`,
    workflowName: `QA ElevenLabs waitlist ${stamp}`,
    enabled: true,
  }
}

async function listSteps(request: Parameters<typeof apiRequest>[0], token: string, instanceId: string): Promise<StepRow[]> {
  const response = await apiRequest(request, 'GET', `/api/workflows/instances/${instanceId}/steps`, { token })
  return (await readJsonSafe<{ data?: StepRow[] }>(response))?.data ?? []
}

/**
 * TC-ELEVENLABS-007 — workflow experience: an INVOKE_AGENT step on `elevenlabs.voice_conversation`
 * parks (`pending`, AO run `waiting_external`), the conversation is answered through an accept link,
 * the run panel shows the live call phase, and a signed post-call webhook (fake ElevenLabs as in
 * TC-005) completes the run so the workflow resumes on the `booked` branch through `outputMapping`
 * (`callOutcome = data.outcome`). Source: elevenlabs spec, Phase 5.
 */
test.describe('TC-ELEVENLABS-007: workflow resumes on the voice agent outcome', () => {
  test('parks on the call and resumes on the booked branch after the post-call webhook', async ({ page, request }) => {
    test.setTimeout(240_000)
    const stamp = Date.now()
    const apiKey = `xi_qa_wf_${stamp}`
    const secret = `whsec_qa_wf_${stamp}`
    const agentId = `agent_qa_wf_${stamp}`
    const bindingKey = `qa-waitlist-${stamp}`
    const fake = await startFakeElevenLabs({ expectedApiKey: apiKey, agents: [buildFakeAgent(agentId, 'QA waitlist agent')] })
    const token = await getAuthToken(request, 'admin')
    let bindingId: string | null = null
    let definitionId: string | null = null
    let instanceId: string | null = null
    let remoteConversationId: string | null = null
    try {
      await configureElevenLabs(request, token, { apiKey, region: 'default', postCallWebhookSecret: secret, testApiBaseUrl: fake.baseUrl })
      bindingId = (await createBinding(request, token, { key: bindingKey, remoteAgentId: agentId, ringTimeoutSeconds: 300, maxDurationSeconds: 120 })).id

      const definition = buildDefinition(stamp, bindingKey)
      definitionId = await createWorkflowDefinitionFixture(request, token, definition)
      instanceId = await startWorkflowInstanceFixture(request, token, {
        workflowId: definition.workflowId,
        initialContext: { offeredSlotLabel: 'Tuesday 10:00' },
      })
      await pollWorkflowInstance(
        request,
        token,
        instanceId,
        (instance) => instance.status === 'PAUSED' && instance.currentStepId === 'call_waitlisted',
        { timeoutMs: 30_000 },
      )

      let runId: string | null = null
      await expect.poll(async () => {
        await drainIntegrationQueue(INVOKE_AGENT_QUEUE)
        const waiting = (await listSteps(request, token, instanceId!)).find((step) => step.stepId === 'call_waitlisted')
        runId = waiting?.deferredAgent?.state === 'pending' ? waiting.deferredAgent.runId : null
        return runId
      }, { timeout: 60_000, message: 'the INVOKE_AGENT step parks on a pending external run' }).toBeTruthy()

      const listed = await apiRequest(request, 'GET', `/api/elevenlabs/conversations?agentRunId=${runId}`, { token })
      expect(listed.status()).toBe(200)
      const conversation = (await readJsonSafe<{ items?: ConversationRow[] }>(listed))?.items?.[0]
      expect(conversation, 'the runner opened a conversation for the AO run').toBeTruthy()
      expect(conversation!.status).toBe('requested')
      expect(conversation!.agentRunId).toBe(runId)

      const reissued = await apiRequest(request, 'POST', `/api/elevenlabs/conversations/${conversation!.id}/link`, { token, data: {} })
      expect(reissued.status(), await reissued.text()).toBe(200)
      const linkToken = (await readJsonSafe<{ linkToken?: string }>(reissued))?.linkToken
      expect(linkToken).toBeTruthy()
      const accepted = await anonymousPost(request, `/api/elevenlabs/conversations/${conversation!.id}/accept`, {
        headers: { 'X-OM-Conversation-Link': linkToken! },
      })
      expect(accepted.status(), await accepted.text()).toBe(200)
      remoteConversationId = (await readJsonSafe<{ remoteConversationId?: string }>(accepted))?.remoteConversationId ?? null
      expect(remoteConversationId).toBeTruthy()

      await login(page, 'admin')
      await page.goto(`/backend/instances/${encodeURIComponent(instanceId)}`)
      await expect(page.getByText('Waiting for external agent').first()).toBeVisible({ timeout: 30_000 })
      await expect(page.getByTestId('elevenlabs-workflow-call-status').first()).toHaveAttribute('data-call-status', 'on_call', { timeout: 30_000 })

      const startSecs = Math.floor(stamp / 1000)
      const remoteConversation = {
        conversation_id: remoteConversationId,
        agent_id: agentId,
        status: 'done',
        transcript: [
          { role: 'agent', message: 'A slot on Tuesday at 10:00 opened up. Would you like it?', time_in_call_secs: 0 },
          { role: 'user', message: 'Yes please, book it.', time_in_call_secs: 3 },
        ],
        metadata: { start_time_unix_secs: startSecs, call_duration_secs: 8 },
        analysis: { transcript_summary: 'Customer took the Tuesday slot', data_collection_results: { outcome: { value: 'booked' } } },
      }
      fake.conversations.set(remoteConversationId!, remoteConversation)
      const rawBody = JSON.stringify({ type: 'post_call_transcription', event_timestamp: startSecs, data: remoteConversation })
      const delivered = await request.post(`${BASE_URL}/api/elevenlabs/webhooks/post-call/${computeCredentialRouteKey(apiKey)}`, {
        data: rawBody,
        headers: {
          'content-type': 'application/json',
          'elevenlabs-signature': signPostCallPayload(secret, rawBody, Math.floor(Date.now() / 1000)),
        },
      })
      expect(delivered.status(), await delivered.text()).toBe(200)
      expect((await readJsonSafe<{ status?: string }>(delivered))?.status).toBe('accepted')

      await expect.poll(async () => {
        await drainIntegrationQueue(POST_CALL_QUEUE)
        const snapshot = await pollWorkflowInstance(request, token, instanceId!, () => true, { timeoutMs: 1_000, onTimeout: 'returnLast' })
        return snapshot?.status
      }, { timeout: 60_000, message: 'the workflow resumes after the post-call webhook' }).toBe('COMPLETED')
      const finished = await pollWorkflowInstance(request, token, instanceId, (instance) => instance.status === 'COMPLETED')
      expect(finished?.context?.callOutcome, 'outputMapping writes the voice outcome into the run context').toBe('booked')
      expect(finished?.context?.callSummary).toBe('Customer took the Tuesday slot')

      const steps = await listSteps(request, token, instanceId)
      const visited = steps.map((step) => step.stepId)
      expect(visited).toContain('route_outcome')
      expect(visited, 'the booked branch was taken').toContain('slot_filled')
      expect(visited).not.toContain('offer_next')
      expect(visited).not.toContain('follow_up')
      expect(steps.find((step) => step.stepId === 'call_waitlisted')?.deferredAgent ?? null).toBeNull()

      const detail = await apiRequest(request, 'GET', `/api/elevenlabs/conversations/${conversation!.id}`, { token })
      const detailBody = await readJsonSafe<{ conversation?: { status?: string; outcome?: string | null } }>(detail)
      expect(detailBody?.conversation?.status).toBe('completed')
      expect(detailBody?.conversation?.outcome).toBe('booked')
    } finally {
      if (remoteConversationId) await deleteConversationFixtures([remoteConversationId]).catch(() => undefined)
      await cancelWorkflowInstanceIfExists(request, token, instanceId)
      await deleteWorkflowDefinitionIfExists(request, token, definitionId)
      await deleteBinding(request, token, bindingId)
      await resetElevenLabs(request, token)
      await fake.close()
    }
  })
})
