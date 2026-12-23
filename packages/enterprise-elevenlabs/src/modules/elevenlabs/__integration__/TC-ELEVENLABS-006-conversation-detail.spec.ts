import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { buildFakeAgent, configureElevenLabs, resetElevenLabs, startFakeElevenLabs } from './helpers/fakeElevenLabs'
import { deleteConversationFixtures, seedConversation } from './helpers/conversationFixtures'
import { startConversation } from './helpers/conversations'

type ListBody = { items?: Array<{ id: string; status: string; bindingId: string }>; total?: number }
type DetailBody = { conversation?: { id?: string; status?: string; bindingName?: string | null }; receipts?: unknown[] }

/**
 * TC-ELEVENLABS-006 — conversation list/detail API, organization scoping, and the backend detail page.
 * The visible conversation is started through the real start route. The other-organization row is
 * seeded with SQL: the start route always uses the caller's organization, and the admin fixture has no
 * second organization to start from. Source: elevenlabs spec, Phase 4.
 */
test.describe('TC-ELEVENLABS-006: ElevenLabs conversation detail', () => {
  test('lists and shows a conversation, hides other organizations, renders the detail page', async ({ page, request }) => {
    const stamp = Date.now()
    const apiKey = `xi_qa_${stamp}`
    const agentId = `agent_qa_${stamp}`
    const remoteIds = [`conv_qa_foreign_${stamp}`]
    const conversationIds: string[] = []
    const fake = await startFakeElevenLabs({ expectedApiKey: apiKey, agents: [buildFakeAgent(agentId, 'QA detail agent')] })
    const token = await getAuthToken(request, 'admin')
    const scope = getTokenScope(token)
    let bindingId: string | null = null
    try {
      await configureElevenLabs(request, token, { apiKey, region: 'default', testApiBaseUrl: fake.baseUrl })
      const created = await apiRequest(request, 'POST', '/api/elevenlabs/bindings', {
        token,
        data: { key: `qa-detail-${stamp}`, name: 'QA detail binding', remoteAgentId: agentId },
      })
      expect(created.status(), await created.text()).toBe(201)
      bindingId = (await readJsonSafe<{ id?: string }>(created))?.id ?? null
      const started = await startConversation(request, token, { bindingId })
      expect(started.response.status(), await started.response.text()).toBe(201)
      const conversationId = started.body!.id
      conversationIds.push(conversationId)
      const foreignId = await seedConversation({ tenantId: scope.tenantId, organizationId: randomUUID(), bindingId: bindingId!, remoteConversationId: remoteIds[0] })

      const list = await apiRequest(request, 'GET', `/api/elevenlabs/conversations?bindingId=${bindingId}`, { token })
      expect(list.status()).toBe(200)
      const listBody = await readJsonSafe<ListBody>(list)
      expect(listBody?.items?.map((item) => item.id)).toEqual([conversationId])

      const detail = await apiRequest(request, 'GET', `/api/elevenlabs/conversations/${conversationId}`, { token })
      expect(detail.status()).toBe(200)
      const detailBody = await readJsonSafe<DetailBody>(detail)
      expect(detailBody?.conversation).toEqual(expect.objectContaining({ id: conversationId, status: 'requested', bindingName: 'QA detail binding' }))
      expect(detailBody?.receipts).toEqual([])
      expect(JSON.stringify(detailBody)).not.toContain('"context"')

      const foreign = await apiRequest(request, 'GET', `/api/elevenlabs/conversations/${foreignId}`, { token })
      expect(foreign.status(), 'conversations of another organization are not visible').toBe(404)
      const invalid = await apiRequest(request, 'GET', '/api/elevenlabs/conversations/not-a-uuid', { token })
      expect(invalid.status()).toBe(404)

      await login(page, 'admin')
      await page.goto(`/backend/elevenlabs/conversations/${conversationId}`)
      await expect(page.getByText('QA detail binding').first()).toBeVisible()
      await page.goto(`/backend/elevenlabs/bindings/${bindingId}`)
      await expect(page.getByTestId('elevenlabs-binding-conversations')).toBeVisible()
    } finally {
      await deleteConversationFixtures(remoteIds, conversationIds).catch(() => undefined)
      if (bindingId) await apiRequest(request, 'DELETE', `/api/elevenlabs/bindings?id=${bindingId}`, { token }).catch(() => undefined)
      await resetElevenLabs(request, token)
      await fake.close()
    }
  })
})
