import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { createPersonFixture, deletePersonIfExists } from '@open-mercato/core/helpers/integration/crmFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { drainIntegrationQueue } from '@open-mercato/core/helpers/integration/queue'
import { computeCredentialRouteKey } from '../lib/route-keys'
import { signPostCallPayload } from '../lib/postCall/signature'
import { buildFakeAgent, configureElevenLabs, resetElevenLabs, startFakeElevenLabs } from './helpers/fakeElevenLabs'
import { deleteConversationFixtures } from './helpers/conversationFixtures'
import { createBinding, deleteBinding, startConversation } from './helpers/conversations'

const BASE_URL = process.env.BASE_URL?.trim() ?? ''

type CommentItem = { id: string; body?: string }
type BindingItem = { id: string; updatedAt: string; writeSubjectNote?: boolean }

/**
 * TC-ELEVENLABS-008 — call summary note on the customer card: a conversation about a `customers:person`
 * subject, finalized by a signed post-call webhook, writes one note on the person's timeline with the
 * outcome, summary, collected data and a link to the conversation; a replayed delivery does not write a
 * second note (the fallback path shares the same claim, covered by unit tests); the binding switch
 * `writeSubjectNote` round-trips through the API.
 * ElevenLabs is a local fake. Source: elevenlabs spec, changelog 2026-12-21.
 */
test.describe('TC-ELEVENLABS-008: ElevenLabs call summary note on the customer', () => {
  test('writes one summary note on the subject person', async ({ request }) => {
    const stamp = Date.now()
    const apiKey = `xi_qa_${stamp}`
    const secret = `whsec_qa_${stamp}`
    const agentId = `agent_qa_${stamp}`
    const fake = await startFakeElevenLabs({ expectedApiKey: apiKey, agents: [buildFakeAgent(agentId, 'QA note agent')] })
    const token = await getAuthToken(request, 'admin')
    const url = `${BASE_URL}/api/elevenlabs/webhooks/post-call/${computeCredentialRouteKey(apiKey)}`
    let bindingId: string | null = null
    let personId: string | null = null
    let remoteConversationId: string | null = null
    let noteId: string | null = null
    try {
      await configureElevenLabs(request, token, { apiKey, region: 'default', postCallWebhookSecret: secret, testApiBaseUrl: fake.baseUrl })
      personId = await createPersonFixture(request, token, { firstName: 'Qa', lastName: `Note${stamp}`, displayName: `Qa Note ${stamp}` })
      const binding = await createBinding(request, token, { key: `qa-note-${stamp}`, remoteAgentId: agentId })
      bindingId = binding.id

      const listed = await apiRequest(request, 'GET', `/api/elevenlabs/bindings?id=${bindingId}`, { token })
      const item = (await readJsonSafe<{ items?: BindingItem[] }>(listed))?.items?.[0]
      expect(item?.writeSubjectNote, 'the note switch defaults on').toBe(true)

      const started = await startConversation(request, token, {
        bindingId,
        subject: { entityType: 'customers:person', id: personId },
      })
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
          { role: 'user', message: 'The second slot works', time_in_call_secs: 3 },
        ],
        metadata: { start_time_unix_secs: startSecs, call_duration_secs: 75, termination_reason: 'end_call tool was called.' },
        analysis: {
          transcript_summary: `QA summary ${stamp}`,
          data_collection_results: { outcome: { value: 'booked' }, chosen_slot: { value: '2026-12-22T10:00' } },
        },
      }
      fake.conversations.set(remoteConversationId!, conversation)
      const rawBody = JSON.stringify({ type: 'post_call_transcription', event_timestamp: startSecs, data: conversation })
      const deliver = () =>
        request.post(url, {
          data: rawBody,
          headers: { 'content-type': 'application/json', 'elevenlabs-signature': signPostCallPayload(secret, rawBody, Math.floor(Date.now() / 1000)) },
        })

      const delivered = await deliver()
      expect(delivered.status(), await delivered.text()).toBe(200)
      await drainIntegrationQueue('elevenlabs-post-call')

      const loadNotes = async (): Promise<CommentItem[]> => {
        const response = await apiRequest(request, 'GET', `/api/customers/comments?entityId=${personId}&pageSize=50`, { token })
        const items = (await readJsonSafe<{ items?: CommentItem[] }>(response))?.items ?? []
        return items.filter((note) => (note.body ?? '').includes(`/backend/elevenlabs/conversations/${conversationId}`))
      }
      await expect.poll(async () => (await loadNotes()).length, { timeout: 30_000 }).toBe(1)
      const [note] = await loadNotes()
      expect(note.body).toContain('booked')
      expect(note.body).toContain(`QA summary ${stamp}`)
      expect(note.body).toContain('chosen\\_slot: 2026-12-22T10:00')
      expect(note.body).toContain('1:15')

      noteId = note.id

      const replay = await deliver()
      expect(replay.status()).toBe(200)
      await drainIntegrationQueue('elevenlabs-post-call')
      expect((await loadNotes()).length, 'a replayed delivery never writes a second note').toBe(1)

      const disabled = await apiRequest(request, 'PUT', '/api/elevenlabs/bindings', {
        token,
        data: { id: bindingId, writeSubjectNote: false },
        headers: { 'x-om-ext-optimistic-lock-expected-updated-at': item!.updatedAt },
      })
      expect(disabled.status(), await disabled.text()).toBe(200)
      const reread = await apiRequest(request, 'GET', `/api/elevenlabs/bindings?id=${bindingId}`, { token })
      expect((await readJsonSafe<{ items?: BindingItem[] }>(reread))?.items?.[0]?.writeSubjectNote).toBe(false)
    } finally {
      if (noteId) await apiRequest(request, 'DELETE', `/api/customers/comments?id=${noteId}`, { token }).catch(() => undefined)
      if (remoteConversationId) await deleteConversationFixtures([remoteConversationId]).catch(() => undefined)
      await deleteBinding(request, token, bindingId)
      await deletePersonIfExists(request, token, personId)
      await resetElevenLabs(request, token)
      await fake.close()
    }
  })
})
