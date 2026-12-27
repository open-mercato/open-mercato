jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveAuthorizedOrganizationIdForRequest: async ({ auth }: { auth: { orgId?: string } }) => auth.orgId ?? null,
  resolveOrganizationScopeForRequest: async ({ auth }: { auth: { orgId?: string } }) => ({ filterIds: auth.orgId ? [auth.orgId] : null }),
}))

import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { createConversationStorage } from '../../../../../../lib/conversation-storage'
import { reportAiAssistantError } from '../../../../../../lib/report-ai-assistant-error'
import { DELETE } from '../[userId]/route'
import { GET, POST } from '../route'

jest.mock('@open-mercato/shared/lib/auth/server')
jest.mock('@open-mercato/shared/lib/di/container')
jest.mock('@open-mercato/shared/lib/encryption/find')
jest.mock('../../../../../../lib/conversation-storage', () => ({
  ...jest.requireActual('../../../../../../lib/conversation-storage'),
  createConversationStorage: jest.fn(),
}))
jest.mock('../../../../../../lib/report-ai-assistant-error')

const getById = jest.fn()
const addParticipant = jest.fn()
const revokeParticipant = jest.fn()

beforeEach(() => {
  jest.clearAllMocks()
  jest.mocked(getAuthFromRequest).mockResolvedValue({
    sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1',
  } as NonNullable<Awaited<ReturnType<typeof getAuthFromRequest>>>)
  jest.mocked(createRequestContainer).mockResolvedValue({
    resolve: () => ({ loadAcl: async () => ({ features: [], isSuperAdmin: true }) }),
  } as unknown as Awaited<ReturnType<typeof createRequestContainer>>)
  jest.mocked(findOneWithDecryption).mockResolvedValue({})
  jest.mocked(createConversationStorage).mockReturnValue({
    getById, addParticipant, revokeParticipant,
  } as unknown as ReturnType<typeof createConversationStorage>)
})

it.each([
  ['GET', GET, getById, 'list'],
  ['POST', POST, addParticipant, 'add'],
  ['DELETE', DELETE, revokeParticipant, 'revoke'],
] as const)('reports an unexpected %s failure and returns a generic response', async (method, handler, repository, operation) => {
  const failure = new Error('Mock repository ownership lookup failure')
  repository.mockRejectedValueOnce(failure)

  const userId = '4015448c-fb15-473a-9bd9-b74fe830fcaa'
  const request = new Request('http://localhost/api/ai_assistant/ai/conversations/example/participants', {
    method,
    body: method === 'POST' ? JSON.stringify({ userId, role: 'viewer' }) : undefined,
  })
  const response = await handler(request as Parameters<typeof handler>[0], {
    params: Promise.resolve({ conversationId: 'example', userId }),
  })

  expect(response.status).toBe(500)
  expect(await response.json()).toEqual({ error: 'Internal server error.', code: 'internal_error' })
  expect(reportAiAssistantError).toHaveBeenCalledWith(failure, `ai_assistant.conversation_participant_${operation}_failed`)
})
