/** @jest-environment node */

import { POST as sendAsUserRoute } from '../api/post/send-as-user/route'

const mockGetAuthFromRequest = jest.fn()
const mockSendAsUser = jest.fn()
const mockValidateRouteMutationGuard = jest.fn()

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn((request: Request) => mockGetAuthFromRequest(request)),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({ resolve: jest.fn() })),
}))

jest.mock('../lib/route-mutation-guard', () => ({
  validateRouteMutationGuard: jest.fn((...args: unknown[]) => mockValidateRouteMutationGuard(...args)),
}))

jest.mock('../lib/send-as-user', () => ({
  sendAsUser: jest.fn((...args: unknown[]) => mockSendAsUser(...args)),
}))

const TENANT_ID = '123e4567-e89b-12d3-a456-426614174001'
const ORG_ID = '223e4567-e89b-12d3-a456-426614174001'
const USER_ID = '323e4567-e89b-12d3-a456-426614174001'
const CHANNEL_ID = '423e4567-e89b-12d3-a456-426614174001'
const VICTIM_PERSON_ID = '523e4567-e89b-12d3-a456-426614174001'

function makeRequest(channelMetadata: Record<string, unknown>): Request {
  return new Request('http://localhost/api/communication_channels/send-as-user', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      userChannelId: CHANNEL_ID,
      to: ['recipient@example.test'],
      subject: 'Hello',
      body: { plain: 'Hi there' },
      channelMetadata,
    }),
  })
}

describe('POST /communication_channels/send-as-user — CRM anchoring hints', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockValidateRouteMutationGuard.mockResolvedValue({ afterSuccess: jest.fn(async () => undefined) })
    mockGetAuthFromRequest.mockResolvedValue({ sub: USER_ID, tenantId: TENANT_ID, orgId: ORG_ID })
    mockSendAsUser.mockResolvedValue({
      ok: true,
      messageId: 'msg-1',
      threadId: 'thread-1',
      channelId: CHANNEL_ID,
      providerKey: 'gmail',
    })
  })

  it('AC-1: drops caller-supplied crmPersonId and crmVisibility before the facade persists the link', async () => {
    const response = await sendAsUserRoute(
      makeRequest({ crmPersonId: VICTIM_PERSON_ID, crmVisibility: 'shared', fromName: 'Orders' }),
    )

    expect(response.status).toBe(202)
    expect(mockSendAsUser).toHaveBeenCalledTimes(1)
    const input = mockSendAsUser.mock.calls[0][2] as { channelMetadata?: Record<string, unknown> }
    expect(input.channelMetadata).toEqual({ fromName: 'Orders' })
  })

  it('AC-1: mutation guards see the sanitized metadata that will actually be sent', async () => {
    await sendAsUserRoute(makeRequest({ crmPersonId: VICTIM_PERSON_ID, crmVisibility: 'private', fromName: 'Orders' }))

    expect(mockValidateRouteMutationGuard).toHaveBeenCalledTimes(1)
    const guardArgs = mockValidateRouteMutationGuard.mock.calls[0][0] as {
      input: { mutationPayload: { channelMetadata?: Record<string, unknown> } }
    }
    expect(guardArgs.input.mutationPayload.channelMetadata).toEqual({ fromName: 'Orders' })
  })
})
