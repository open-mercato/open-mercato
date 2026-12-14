import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { buildFakeAgent, configureElevenLabs, resetElevenLabs, startFakeElevenLabs } from './helpers/fakeElevenLabs'
import { anonymousPost, createBinding, deleteBinding, startConversation } from './helpers/conversations'

type AcceptBody = { ok?: boolean; conversationToken?: string; remoteConversationId?: string; dynamicVariables?: Record<string, unknown> }

/**
 * TC-ELEVENLABS-003 — browser conversations: start, invitee binding (user and single-use link),
 * accept/decline/client-ended, with ElevenLabs replaced by a local fake. Source: elevenlabs spec, Phase 3.
 */
test.describe('TC-ELEVENLABS-003: ElevenLabs conversations', () => {
  test('only the bound invitee answers; the token is minted server-side; link tokens are single-use', async ({ request }) => {
    const stamp = Date.now()
    const apiKey = `xi_qa_${stamp}`
    const agentId = `agent_qa_conv_${stamp}`
    const fake = await startFakeElevenLabs({ expectedApiKey: apiKey, agents: [buildFakeAgent(agentId, 'QA voice agent')] })
    const token = await getAuthToken(request, 'admin')
    const employeeToken = await getAuthToken(request, 'employee')
    let bindingId: string | null = null
    try {
      await configureElevenLabs(request, token, { apiKey, region: 'default', testApiBaseUrl: fake.baseUrl })
      bindingId = (await createBinding(request, token, { key: `qa-conv-${stamp}`, remoteAgentId: agentId })).id

      const unknown = await apiRequest(request, 'POST', '/api/elevenlabs/conversations/start', { token, data: { bindingKey: `qa-missing-${stamp}` } })
      expect(unknown.status(), 'an unknown binding is refused').toBe(404)

      const started = await startConversation(request, token, { bindingId, variables: { slot: '10:00' } })
      expect(started.response.status(), await started.response.text()).toBe(201)
      const conversation = started.body!
      expect(conversation.status).toBe('requested')
      expect(conversation.inviteeKind).toBe('user')
      expect(conversation.linkToken).toBeUndefined()

      const notInvitee = await apiRequest(request, 'POST', `/api/elevenlabs/conversations/${conversation.id}/accept`, { token: employeeToken, data: {} })
      expect(notInvitee.status(), 'another user cannot answer').toBe(404)
      const anonymous = await anonymousPost(request, `/api/elevenlabs/conversations/${conversation.id}/accept`)
      expect(anonymous.status(), 'an anonymous caller cannot answer a user conversation').toBe(404)
      const missing = await anonymousPost(request, `/api/elevenlabs/conversations/00000000-0000-4000-8000-000000000000/accept`)
      expect(
        { status: missing.status(), body: await readJsonSafe<unknown>(missing) },
        'an unknown conversation is indistinguishable from a refused one',
      ).toEqual({ status: anonymous.status(), body: await readJsonSafe<unknown>(anonymous) })

      const accepted = await apiRequest(request, 'POST', `/api/elevenlabs/conversations/${conversation.id}/accept`, { token, data: {} })
      expect(accepted.status(), await accepted.text()).toBe(200)
      const acceptBody = await readJsonSafe<AcceptBody>(accepted)
      expect(acceptBody?.conversationToken).toMatch(/^conv_token_qa_/)
      expect(acceptBody?.remoteConversationId).toMatch(/^conv_qa_/)
      expect(JSON.stringify(acceptBody), 'input variables stay server-side').not.toContain('10:00')
      const mint = fake.requests.find((entry) => entry.path === '/v1/convai/conversation/token')
      expect(mint?.query.agent_id).toBe(agentId)
      expect(mint?.apiKey, 'the token is minted with the server-side key').toBe(apiKey)

      const again = await apiRequest(request, 'POST', `/api/elevenlabs/conversations/${conversation.id}/accept`, { token, data: {} })
      expect(again.status(), 'a conversation is answered once').toBe(409)

      const ended = await apiRequest(request, 'POST', `/api/elevenlabs/conversations/${conversation.id}/client-ended`, { token, data: {} })
      expect(ended.status()).toBe(200)
      expect((await readJsonSafe<{ status?: string }>(ended))?.status).toBe('ending')

      const linked = await startConversation(request, token, { bindingId, invitee: { kind: 'link' } })
      expect(linked.response.status(), await linked.response.text()).toBe(201)
      const linkConversation = linked.body!
      expect(linkConversation.inviteeKind).toBe('link')
      expect(linkConversation.linkToken).toBeTruthy()
      const acceptPath = `/api/elevenlabs/conversations/${linkConversation.id}/accept`

      expect((await anonymousPost(request, acceptPath)).status(), 'a link conversation needs its token').toBe(404)
      expect((await anonymousPost(request, acceptPath, { headers: { 'X-OM-Conversation-Link': 'not-the-token' } })).status()).toBe(404)

      const reissued = await apiRequest(request, 'POST', `/api/elevenlabs/conversations/${linkConversation.id}/link`, { token, data: {} })
      expect(reissued.status(), await reissued.text()).toBe(200)
      const freshToken = (await readJsonSafe<{ linkToken?: string }>(reissued))?.linkToken
      expect(freshToken).toBeTruthy()
      expect(
        (await anonymousPost(request, acceptPath, { headers: { 'X-OM-Conversation-Link': linkConversation.linkToken! } })).status(),
        'the previous link stops working once a new one is issued',
      ).toBe(404)

      const declined = await anonymousPost(request, `/api/elevenlabs/conversations/${linkConversation.id}/decline`, {
        headers: { 'X-OM-Conversation-Link': freshToken! },
      })
      expect(declined.status(), await declined.text()).toBe(200)
      const afterDecline = await anonymousPost(request, acceptPath, { headers: { 'X-OM-Conversation-Link': freshToken! } })
      expect(afterDecline.status(), 'a declined conversation cannot be answered').toBe(409)
      const reissueAfter = await apiRequest(request, 'POST', `/api/elevenlabs/conversations/${linkConversation.id}/link`, { token, data: {} })
      expect(reissueAfter.status()).toBe(409)
    } finally {
      await deleteBinding(request, token, bindingId)
      await resetElevenLabs(request, token)
      await fake.close()
    }
  })
})
