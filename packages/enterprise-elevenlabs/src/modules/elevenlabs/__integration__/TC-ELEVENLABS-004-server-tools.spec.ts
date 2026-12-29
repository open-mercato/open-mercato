import { randomBytes } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { buildFakeAgent, configureElevenLabs, resetElevenLabs, startFakeElevenLabs } from './helpers/fakeElevenLabs'
import { anonymousPost, createBinding, deleteBinding, startConversation } from './helpers/conversations'

type ToolBody = { ok?: boolean; error?: string }

/**
 * TC-ELEVENLABS-004 — the public server-tool route: route key + tool secret (incl. rotation grace),
 * conversation resolution by the server-set `conversation_id`, and safe refusal codes. ElevenLabs is
 * replaced by a local fake. Source: elevenlabs spec, Phase 3.
 */
test.describe('TC-ELEVENLABS-004: ElevenLabs server-tool route', () => {
  test('authenticates the call, resolves the conversation and refuses safely', async ({ request }) => {
    const stamp = Date.now()
    const apiKey = `xi_qa_${stamp}`
    const agentId = `agent_qa_tools_${stamp}`
    const toolSecret = `omts_qa_${stamp}_${randomBytes(12).toString('hex')}`
    const fake = await startFakeElevenLabs({ expectedApiKey: apiKey, agents: [buildFakeAgent(agentId, 'QA tools agent')] })
    const token = await getAuthToken(request, 'admin')
    let bindingId: string | null = null
    try {
      await configureElevenLabs(request, token, { apiKey, region: 'default', testApiBaseUrl: fake.baseUrl, toolSecret })
      const binding = await createBinding(request, token, { key: `qa-tools-${stamp}`, remoteAgentId: agentId })
      bindingId = binding.id
      expect(binding.toolEndpointPath).toMatch(/^\/api\/elevenlabs\/b\/[A-Za-z0-9_-]+\/tools$/)
      const toolPath = (name: string) => `${binding.toolEndpointPath}/${name}`
      const call = (name: string, data: unknown, secret: string | null = toolSecret) =>
        anonymousPost(request, toolPath(name), { data, headers: secret ? { 'X-OM-Tool-Secret': secret } : {} })

      expect((await call('customers.search', { conversation_id: 'conv_x' }, null)).status(), 'no secret').toBe(401)
      expect((await call('customers.search', { conversation_id: 'conv_x' }, 'omts_wrong')).status(), 'wrong secret').toBe(401)
      const unknownKey = await anonymousPost(request, '/api/elevenlabs/b/unknownroutekey0000000000/tools/customers.search', {
        data: { conversation_id: 'conv_x' },
        headers: { 'X-OM-Tool-Secret': toolSecret },
      })
      expect(unknownKey.status(), 'unknown route key').toBe(401)

      const noConversation = await call('customers.search', { query: 'ada' })
      expect(noConversation.status()).toBe(200)
      expect(await readJsonSafe<ToolBody>(noConversation)).toEqual({ ok: false, error: 'invalid_arguments' })

      const foreign = await call('customers.search', { conversation_id: `conv_not_ours_${stamp}` })
      expect(foreign.status()).toBe(200)
      expect(await readJsonSafe<ToolBody>(foreign)).toEqual({ ok: false, error: 'not_allowed' })

      const started = await startConversation(request, token, { bindingId })
      expect(started.response.status(), await started.response.text()).toBe(201)
      const conversationId = started.body!.id
      const accepted = await apiRequest(request, 'POST', `/api/elevenlabs/conversations/${conversationId}/accept`, { token, data: {} })
      expect(accepted.status(), await accepted.text()).toBe(200)
      const remoteConversationId = (await readJsonSafe<{ remoteConversationId?: string }>(accepted))?.remoteConversationId
      expect(remoteConversationId).toBeTruthy()

      const notAllowListed = await call('customers.search', { conversation_id: remoteConversationId, query: 'ada' })
      expect(notAllowListed.status()).toBe(200)
      expect(await readJsonSafe<ToolBody>(notAllowListed), 'a tool outside the binding allow-list is refused').toEqual({ ok: false, error: 'not_allowed' })

      const rotated = await apiRequest(request, 'POST', '/api/elevenlabs/credentials/tool-secret', { token, data: {} })
      expect(rotated.status()).toBe(200)
      expect((await readJsonSafe<{ rotated?: boolean }>(rotated))?.rotated).toBe(true)
      const withPrevious = await call('customers.search', { conversation_id: remoteConversationId, query: 'ada' })
      expect(withPrevious.status(), 'the previous secret is accepted during the rotation grace window').toBe(200)

      const ended = await apiRequest(request, 'POST', `/api/elevenlabs/conversations/${conversationId}/client-ended`, { token, data: {} })
      expect(ended.status()).toBe(200)
      const afterEnd = await call('customers.search', { conversation_id: remoteConversationId, query: 'ada' })
      expect(afterEnd.status()).toBe(200)
      expect(await readJsonSafe<ToolBody>(afterEnd), 'an ended conversation accepts no tool calls').toEqual({ ok: false, error: 'expired' })
    } finally {
      await deleteBinding(request, token, bindingId)
      await resetElevenLabs(request, token)
      await fake.close()
    }
  })
})
