const authMock = jest.fn()
const createRequestContainerMock = jest.fn()
const reportErrorMock = jest.fn()
const storageFailure = jest.fn()

const LEAKED_DETAIL =
  'insert into "ai_chat_conversations" ("tenant_id") values (\'tenant-secret-1\') - duplicate key value violates unique constraint'

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => authMock(...args),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: (...args: unknown[]) => createRequestContainerMock(...args),
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: (...args: unknown[]) => reportErrorMock(...args) }),
}))

jest.mock('../../../../lib/conversation-storage', () => ({
  createConversationStorage: jest.fn(() => ({
    list: (...args: unknown[]) => storageFailure(...args),
    getById: (...args: unknown[]) => storageFailure(...args),
    createOrGet: (...args: unknown[]) => storageFailure(...args),
    importLocalConversation: (...args: unknown[]) => storageFailure(...args),
    getTranscript: (...args: unknown[]) => storageFailure(...args),
    update: (...args: unknown[]) => storageFailure(...args),
    softDelete: (...args: unknown[]) => storageFailure(...args),
  })),
  serializeAiChatConversation: (row: unknown) => row,
  serializeAiChatMessage: (row: unknown) => row,
}))

import { GET as listConversations, POST as createConversation } from '../route'
import { POST as importConversation } from '../import/route'
import {
  GET as getConversation,
  PATCH as updateConversation,
  DELETE as deleteConversation,
} from '../[conversationId]/route'

const BASE_URL = 'http://localhost/api/ai_assistant/ai/conversations'
const conversationContext = { params: Promise.resolve({ conversationId: 'conv-1' }) }

function jsonRequest(url: string, method: string, body?: unknown): Request {
  return new Request(url, {
    method,
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
}

async function expectGenericInternalError(response: Response, reportCode: string): Promise<void> {
  expect(response.status).toBe(500)
  const body = (await response.json()) as { error?: string; code?: string }
  expect(body.code).toBe('internal_error')
  expect(JSON.stringify(body)).not.toContain('ai_chat_conversations')
  expect(JSON.stringify(body)).not.toContain('tenant-secret-1')
  expect(reportErrorMock).toHaveBeenCalledWith(
    expect.objectContaining({ message: LEAKED_DETAIL }),
    expect.objectContaining({ module: 'ai_assistant', code: reportCode }),
  )
}

describe('AI conversation routes do not leak internal error messages', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    authMock.mockResolvedValue({ sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1' })
    createRequestContainerMock.mockResolvedValue({
      resolve: (name: string) => {
        if (name === 'rbacService') {
          return {
            loadAcl: async () => ({ features: ['ai_assistant.view'], isSuperAdmin: false }),
            hasAllFeatures: (required: string[], features: string[]) =>
              required.every((feature) => features.includes(feature)),
          }
        }
        return null
      },
    })
    storageFailure.mockRejectedValue(new Error(LEAKED_DETAIL))
  })

  it('AC-1: GET /ai/conversations returns a generic 500 and reports the error', async () => {
    const response = await listConversations(jsonRequest(BASE_URL, 'GET') as never)
    await expectGenericInternalError(response, 'ai_assistant.conversation_list_failed')
  })

  it('AC-2: POST /ai/conversations returns a generic 500 and reports the error', async () => {
    const response = await createConversation(
      jsonRequest(BASE_URL, 'POST', { agentId: 'catalog.assistant', conversationId: 'conv-1' }) as never,
    )
    await expectGenericInternalError(response, 'ai_assistant.conversation_create_failed')
  })

  it('AC-3: POST /ai/conversations/import returns a generic 500 and reports the error', async () => {
    const response = await importConversation(
      jsonRequest(`${BASE_URL}/import`, 'POST', {
        conversation: { conversationId: 'conv-1', agentId: 'catalog.assistant' },
        messages: [],
      }) as never,
    )
    await expectGenericInternalError(response, 'ai_assistant.conversation_import_failed')
  })

  it('AC-4: GET /ai/conversations/:id returns a generic 500 and reports the error', async () => {
    const response = await getConversation(
      jsonRequest(`${BASE_URL}/conv-1`, 'GET') as never,
      conversationContext,
    )
    await expectGenericInternalError(response, 'ai_assistant.conversation_load_failed')
  })

  it('AC-5: PATCH /ai/conversations/:id returns a generic 500 and reports the error', async () => {
    const response = await updateConversation(
      jsonRequest(`${BASE_URL}/conv-1`, 'PATCH', { title: 'Renamed' }) as never,
      conversationContext,
    )
    await expectGenericInternalError(response, 'ai_assistant.conversation_update_failed')
  })

  it('AC-6: DELETE /ai/conversations/:id returns a generic 500 and reports the error', async () => {
    const response = await deleteConversation(
      jsonRequest(`${BASE_URL}/conv-1`, 'DELETE') as never,
      conversationContext,
    )
    await expectGenericInternalError(response, 'ai_assistant.conversation_delete_failed')
  })
})
