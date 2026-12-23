import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { drainIntegrationQueue } from '@open-mercato/core/helpers/integration/queue'
import { computeCredentialRouteKey } from '../lib/route-keys'
import { signPostCallPayload } from '../lib/postCall/signature'
import { buildFakeAgent, configureElevenLabs, resetElevenLabs, startFakeElevenLabs } from './helpers/fakeElevenLabs'
import { deleteConversationFixtures } from './helpers/conversationFixtures'
import { startConversation } from './helpers/conversations'

const BASE_URL = process.env.BASE_URL?.trim() ?? ''

type DetailBody = {
  conversation?: { status?: string; outcome?: string | null; phoneCallId?: string | null }
  receipts?: Array<{ eventType: string; status: string }>
}

/**
 * TC-ELEVENLABS-005 — post-call webhook: signature verification, tenant resolution from the stored
 * conversation, receipt de-duplication, and the worker that ingests the call into `phone_calls` and
 * finalizes the conversation. The conversation is started and answered through the real Phase 3 routes
 * (the fake mints the remote conversation id). ElevenLabs is a local fake. Source: elevenlabs spec, Phase 4.
 */
test.describe('TC-ELEVENLABS-005: ElevenLabs post-call webhook', () => {
  test('verifies, dedupes and finalizes a post-call transcription', async ({ request }) => {
    const stamp = Date.now()
    const apiKey = `xi_qa_${stamp}`
    const secret = `whsec_qa_${stamp}`
    const agentId = `agent_qa_${stamp}`
    const fake = await startFakeElevenLabs({ expectedApiKey: apiKey, agents: [buildFakeAgent(agentId, 'QA post-call agent')] })
    const token = await getAuthToken(request, 'admin')
    const routeKey = computeCredentialRouteKey(apiKey)
    const url = `${BASE_URL}/api/elevenlabs/webhooks/post-call/${routeKey}`
    let bindingId: string | null = null
    let remoteConversationId: string | null = null
    try {
      await configureElevenLabs(request, token, { apiKey, region: 'default', postCallWebhookSecret: secret, testApiBaseUrl: fake.baseUrl })
      const created = await apiRequest(request, 'POST', '/api/elevenlabs/bindings', {
        token,
        data: { key: `qa-post-call-${stamp}`, name: 'QA post-call binding', remoteAgentId: agentId },
      })
      expect(created.status(), await created.text()).toBe(201)
      bindingId = (await readJsonSafe<{ id?: string }>(created))?.id ?? null
      const started = await startConversation(request, token, { bindingId })
      expect(started.response.status(), await started.response.text()).toBe(201)
      const conversationId = started.body!.id
      const accepted = await apiRequest(request, 'POST', `/api/elevenlabs/conversations/${conversationId}/accept`, { token, data: {} })
      expect(accepted.status(), await accepted.text()).toBe(200)
      remoteConversationId = (await readJsonSafe<{ remoteConversationId?: string }>(accepted))?.remoteConversationId ?? null
      expect(remoteConversationId).toBeTruthy()

      const startSecs = Math.floor(stamp / 1000)
      const conversation = {
        conversation_id: remoteConversationId,
        agent_id: agentId,
        status: 'done',
        transcript: [
          { role: 'agent', message: 'Hello from QA', time_in_call_secs: 0 },
          { role: 'user', message: 'Please book a slot', time_in_call_secs: 2 },
        ],
        metadata: { start_time_unix_secs: startSecs, call_duration_secs: 5 },
        analysis: { transcript_summary: 'QA booking', data_collection_results: { outcome: { value: 'booked' } } },
      }
      fake.conversations.set(remoteConversationId!, conversation)
      const rawBody = JSON.stringify({ type: 'post_call_transcription', event_timestamp: startSecs, data: conversation })
      const post = (body: string, signature: string | null) =>
        request.post(url, {
          data: body,
          headers: { 'content-type': 'application/json', ...(signature ? { 'elevenlabs-signature': signature } : {}) },
        })
      const nowSecs = Math.floor(Date.now() / 1000)

      const missing = await post(rawBody, null)
      expect(missing.status(), 'unsigned deliveries are rejected').toBe(401)
      const wrong = await post(rawBody, signPostCallPayload('whsec_wrong', rawBody, nowSecs))
      expect(wrong.status(), 'a wrong secret is rejected').toBe(401)
      const stale = await post(rawBody, signPostCallPayload(secret, rawBody, nowSecs - 3600))
      expect(stale.status(), 'a stale timestamp is rejected').toBe(401)
      const otherRoute = await request.post(`${BASE_URL}/api/elevenlabs/webhooks/post-call/${computeCredentialRouteKey('xi_other')}`, {
        data: rawBody,
        headers: { 'content-type': 'application/json', 'elevenlabs-signature': signPostCallPayload(secret, rawBody, nowSecs) },
      })
      expect(otherRoute.status(), 'a route key that was never registered is rejected before the body is read').toBe(401)

      const unknownBody = JSON.stringify({ type: 'post_call_transcription', data: { conversation_id: `conv_unknown_${stamp}` } })
      const unsignedUnknown = await post(unknownBody, signPostCallPayload('whsec_wrong', unknownBody, nowSecs))
      expect(unsignedUnknown.status(), 'an unknown conversation is no oracle for an unverified sender').toBe(401)
      const unknown = await post(unknownBody, signPostCallPayload(secret, unknownBody, nowSecs))
      expect(unknown.status()).toBe(200)
      expect((await readJsonSafe<{ status?: string }>(unknown))?.status).toBe('ignored')

      const delivered = await post(rawBody, signPostCallPayload(secret, rawBody, nowSecs))
      expect(delivered.status(), await delivered.text()).toBe(200)
      expect((await readJsonSafe<{ status?: string }>(delivered))?.status).toBe('accepted')

      await drainIntegrationQueue('elevenlabs-post-call')
      let detail: DetailBody | null = null
      await expect.poll(async () => {
        const response = await apiRequest(request, 'GET', `/api/elevenlabs/conversations/${conversationId}`, { token })
        detail = await readJsonSafe<DetailBody>(response)
        return detail?.conversation?.status
      }, { timeout: 30_000 }).toBe('completed')
      expect(detail!.conversation?.outcome).toBe('booked')
      expect(detail!.conversation?.phoneCallId).toBeTruthy()
      expect(detail!.receipts).toEqual([expect.objectContaining({ eventType: 'post_call_transcription', status: 'processed' })])
      expect(fake.requests.some((entry) => entry.method === 'GET' && entry.path.endsWith(`/conversations/${remoteConversationId}`))).toBe(true)

      const phoneCall = await apiRequest(request, 'GET', `/api/phone_calls/calls/${detail!.conversation!.phoneCallId}`, { token })
      expect(phoneCall.status()).toBe(200)

      const replay = await post(rawBody, signPostCallPayload(secret, rawBody, Math.floor(Date.now() / 1000)))
      expect(replay.status()).toBe(200)
      expect((await readJsonSafe<{ status?: string }>(replay))?.status, 'a processed delivery is not re-enqueued').toBe('duplicate')
    } finally {
      if (remoteConversationId) await deleteConversationFixtures([remoteConversationId]).catch(() => undefined)
      if (bindingId) await apiRequest(request, 'DELETE', `/api/elevenlabs/bindings?id=${bindingId}`, { token }).catch(() => undefined)
      await resetElevenLabs(request, token)
      await fake.close()
    }
  })
})
