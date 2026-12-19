import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { deleteConversationCascadeInDb } from './helpers/aiAssistantFixtures'

const CONVERSATIONS = '/api/ai_assistant/ai/conversations'
const CHAT = '/api/ai_assistant/ai/chat'

interface SerializedConversation {
  conversationId: string
  agentId: string
  title: string | null
  visibility: string
  isOwner: boolean | null
}

/**
 * TC-AI-7775: Read-only conversations owned by another user never expose the
 * message composer during tab hydration and are rejected with 403 by the chat API (#7775).
 */
test.describe('TC-AI-7775: read-only AI conversation ownership enforcement', () => {
  test('API: list returns isOwner per caller and POST /api/ai_assistant/ai/chat rejects non-owner writes with 403', async ({
    request,
  }) => {
    test.slow()

    const adminToken = await getAuthToken(request, 'admin')
    const superadminToken = await getAuthToken(request, 'superadmin')
    const { tenantId } = getTokenScope(adminToken)

    const agentId = 'catalog.merchandising_assistant'
    const adminConvId = `it-7775-admin-${randomUUID()}`
    const superConvId = `it-7775-super-${randomUUID()}`

    try {
      const createAdmin = await apiRequest(request, 'POST', CONVERSATIONS, {
        token: adminToken,
        data: { agentId, conversationId: adminConvId, title: 'Admin owned conversation' },
      })
      expect(createAdmin.status()).toBe(201)

      const createSuper = await apiRequest(request, 'POST', CONVERSATIONS, {
        token: superadminToken,
        data: { agentId, conversationId: superConvId, title: 'Superadmin owned conversation' },
      })
      expect(createSuper.status()).toBe(201)

      // Superadmin listing conversations receives accurate isOwner flags.
      const listRes = await apiRequest(
        request,
        'GET',
        `${CONVERSATIONS}?agent=${encodeURIComponent(agentId)}&limit=50`,
        { token: superadminToken },
      )
      expect(listRes.status()).toBe(200)
      const list = await readJsonSafe<{ items: SerializedConversation[] }>(listRes)
      const listedAdminConv = list?.items.find((c) => c.conversationId === adminConvId)
      const listedSuperConv = list?.items.find((c) => c.conversationId === superConvId)
      expect(listedAdminConv?.isOwner, 'other user conversation has isOwner=false in GET list').toBe(false)
      expect(listedSuperConv?.isOwner, 'caller own conversation has isOwner=true in GET list').toBe(true)

      // Direct POST /api/ai_assistant/ai/chat?agent=... by non-owner is refused before running the agent.
      const chatRes = await apiRequest(
        request,
        'POST',
        `${CHAT}?agent=${encodeURIComponent(agentId)}`,
        {
          token: superadminToken,
          data: {
            conversationId: adminConvId,
            messages: [{ role: 'user', content: 'Unauthorized reply attempt' }],
          },
        },
      )
      expect(chatRes.status(), 'non-owner write is rejected with 403').toBe(403)
      const chatBody = await readJsonSafe<{ code?: string }>(chatRes)
      expect(chatBody?.code).toBe('conversation_read_only')
    } finally {
      if (tenantId) {
        await deleteConversationCascadeInDb({ conversationId: adminConvId, tenantId })
        await deleteConversationCascadeInDb({ conversationId: superConvId, tenantId })
      }
    }
  })

  test('UI: deep-linking to another user conversation hides the composer even while transcript hydration is pending', async ({
    page,
  }) => {
    test.slow()

    const convId = `it-7775-ui-${randomUUID()}`
    const agentId = 'customers.account_assistant'
    let releaseTranscript!: () => void
    const transcriptHold = new Promise<void>((resolve) => {
      releaseTranscript = resolve
    })
    let markTranscriptRequested!: () => void
    const transcriptRequested = new Promise<void>((resolve) => {
      markTranscriptRequested = resolve
    })
    let chatPostCalls = 0

    try {
      await login(page, 'superadmin')

      await page.route('**/api/ai_assistant/health', (route) =>
        route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ healthy: true }) }),
      )
      await page.route('**/api/ai_assistant/ai/agents', (route) =>
        route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            agents: [
              {
                id: agentId,
                moduleId: 'customers',
                label: 'Account assistant',
                description: 'Helps with customer accounts.',
                executionMode: 'chat',
                mutationPolicy: 'read-only',
                allowedTools: [],
                requiredFeatures: [],
                acceptedMediaTypes: [],
                hasOutputSchema: false,
              },
            ],
            total: 1,
            aiConfigured: true,
          }),
        }),
      )
      await page.route(
        (url) => url.pathname === '/api/ai_assistant/ai/conversations',
        (route) =>
          route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ items: [], nextCursor: null, nextPageToken: null }),
          }),
      )
      await page.route(`**/api/ai_assistant/ai/conversations/${convId}**`, async (route) => {
        const url = route.request().url()
        // First request is the launcher's pre-check; subsequent request is useAiChat transcript hydration.
        if (url.includes('limit=')) {
          markTranscriptRequested()
          await transcriptHold
        }
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            conversation: {
              conversationId: convId,
              agentId,
              title: 'Admin shared chat',
              status: 'open',
              visibility: 'shared',
              pageContext: null,
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
              lastMessageAt: null,
              importedFromLocalAt: null,
              isOwner: false,
            },
            messages: [
              {
                id: randomUUID(),
                role: 'user',
                content: 'Hello from owner',
                createdAt: new Date().toISOString(),
              },
            ],
            nextCursor: null,
          }),
        })
      })
      await page.route('**/api/ai_assistant/ai/chat**', async (route) => {
        chatPostCalls += 1
        await route.fulfill({
          status: 403,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'Read-only conversation', code: 'conversation_read_only' }),
        })
      })

      await page.goto(`/backend?openAiConversation=${encodeURIComponent(convId)}`, {
        waitUntil: 'domcontentloaded',
      })

      const sheet = page.locator('[data-ai-launcher-sheet]')
      await expect(sheet).toBeVisible({ timeout: 15_000 })
      await transcriptRequested

      // While transcript hydration is still pending, the composer MUST NOT be rendered.
      await expect(sheet.locator('#ai-chat-composer')).toHaveCount(0)

      // Release hydration and verify the read-only notice renders while composer stays absent.
      releaseTranscript()
      await expect(sheet.locator('[data-ai-chat-read-only-notice]')).toBeVisible({ timeout: 15_000 })
      await expect(sheet.locator('#ai-chat-composer')).toHaveCount(0)
      expect(chatPostCalls, 'no chat message was dispatched').toBe(0)
    } finally {
      releaseTranscript()
    }
  })
})
