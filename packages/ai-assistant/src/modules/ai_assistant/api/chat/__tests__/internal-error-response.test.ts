jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveAuthorizedOrganizationIdForRequest: async ({ auth }: { auth: { orgId?: string } }) => auth.orgId ?? null,
  resolveOrganizationScopeForRequest: async ({ auth }: { auth: { orgId?: string } }) => ({ filterIds: auth.orgId ? [auth.orgId] : null }),
}))

import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { createOpenCodeClient, type OpenCodeClient } from '../../../lib/opencode-client'
import { reportAiAssistantError } from '../../../lib/report-ai-assistant-error'
import { POST } from '../route'

jest.mock('@open-mercato/shared/lib/auth/server')
jest.mock('@open-mercato/shared/lib/di/container')
jest.mock('@open-mercato/core/modules/api_keys/services/apiKeyService', () => ({
  createSessionApiKey: jest.fn().mockResolvedValue(undefined),
  generateSessionToken: jest.fn().mockReturnValue('test-session'),
}))
jest.mock('../../../lib/user-role-ids', () => ({ getUserRoleIds: jest.fn().mockResolvedValue([]) }))
jest.mock('../../../lib/rate-limit', () => ({ checkAiChatRateLimit: jest.fn().mockResolvedValue(null) }))
jest.mock('../../../lib/opencode-client')
jest.mock('../../../lib/report-ai-assistant-error')

const createSession = jest.fn()
const sendMessage = jest.fn()
const subscribeToEvents = jest.fn()

beforeEach(() => {
  jest.clearAllMocks()
  jest.mocked(getAuthFromRequest).mockResolvedValue({
    sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1',
  } as NonNullable<Awaited<ReturnType<typeof getAuthFromRequest>>>)
  jest.mocked(createRequestContainer).mockResolvedValue({
    resolve: () => ({}),
  } as unknown as Awaited<ReturnType<typeof createRequestContainer>>)
  jest.mocked(createOpenCodeClient).mockReturnValue({
    createSession, sendMessage, subscribeToEvents,
  } as unknown as OpenCodeClient)
})

function sendChatRequest() {
  const request = new Request('http://localhost/api/ai_assistant/chat', {
    method: 'POST',
    body: JSON.stringify({ messages: [{ role: 'user', content: 'Test message' }] }),
  })
  return POST(request as Parameters<typeof POST>[0])
}

async function readErrorEvents(response: Response) {
  const events = (await response.text()).split('\n\n')
  return events.filter((event) => event.includes('"type":"error"'))
}

it('reports a failed OpenCode request and streams a generic error', async () => {
  const failure = new Error('Mock OpenCode request failure')
  createSession.mockRejectedValueOnce(failure)

  const response = await sendChatRequest()

  expect(response.headers.get('content-type')).toBe('text/event-stream')
  expect(await readErrorEvents(response)).toEqual(['data: {"type":"error","error":"OpenCode request failed"}'])
  expect(reportAiAssistantError).toHaveBeenCalledWith(failure, 'ai_assistant.opencode_request_failed')
})

it('reports a provider failure and streams a generic error', async () => {
  const failure = { name: 'MockProviderError', message: 'Mock provider failure' }
  const unsubscribe = jest.fn()
  createSession.mockResolvedValueOnce({ id: 'test-session' })
  subscribeToEvents.mockImplementationOnce((onEvent: Parameters<OpenCodeClient['subscribeToEvents']>[0]) => {
    sendMessage.mockImplementationOnce(() => onEvent({
      type: 'message.updated',
      properties: { info: { role: 'assistant', error: failure } },
    }))
    return unsubscribe
  })

  const response = await sendChatRequest()

  expect(await readErrorEvents(response)).toEqual(['data: {"type":"error","error":"OpenCode request failed"}'])
  expect(reportAiAssistantError).toHaveBeenCalledTimes(1)
  const [reportedError, reportedCode] = jest.mocked(reportAiAssistantError).mock.calls[0]
  expect(reportedError).toBeInstanceOf(Error)
  expect((reportedError as Error).name).toBe('MockProviderError')
  expect((reportedError as Error).message).toBe('Mock provider failure')
  expect(reportedCode).toBe('ai_assistant.opencode_provider_failed')
  expect(unsubscribe).toHaveBeenCalled()
})
