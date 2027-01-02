jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveAuthorizedOrganizationIdForRequest: async ({ auth }: { auth: { orgId?: string } }) => auth.orgId ?? null,
  resolveOrganizationScopeForRequest: async ({ auth }: { auth: { orgId?: string } }) => ({ filterIds: auth.orgId ? [auth.orgId] : null }),
}))

const authMock = jest.fn()
const loadAclMock = jest.fn()
const findOneWithDecryptionMock = jest.fn()
const addParticipantMock = jest.fn()
const revokeParticipantMock = jest.fn()
const emitMock = jest.fn()

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => authMock(...args),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({
    resolve: (name: string) => {
      if (name === 'rbacService') {
        return {
          loadAcl: (...args: unknown[]) => loadAclMock(...args),
          hasAllFeatures: (required: string[], features: string[]) =>
            required.every((feature) => features.includes(feature)),
        }
      }
      if (name === 'em') return {}
      return null
    },
  })),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => findOneWithDecryptionMock(...args),
}))

jest.mock('@open-mercato/core/modules/auth/data/entities', () => ({
  User: class User {},
}))

jest.mock('../../../../../../lib/conversation-storage', () => {
  class AiChatConversationAccessError extends Error {}
  class AiChatConversationDuplicateParticipantError extends Error {}
  class AiChatParticipantNotFoundError extends Error {}
  return {
    AiChatConversationAccessError,
    AiChatConversationDuplicateParticipantError,
    AiChatParticipantNotFoundError,
    createConversationStorage: jest.fn(() => ({
      addParticipant: (...args: unknown[]) => addParticipantMock(...args),
      revokeParticipant: (...args: unknown[]) => revokeParticipantMock(...args),
    })),
  }
})

jest.mock('../../../../../../events', () => ({
  emitAiAssistantEvent: (...args: unknown[]) => emitMock(...args),
}))

import { POST } from '../route'
import { DELETE } from '../[userId]/route'

const OWNER_ID = '11111111-1111-4111-8111-111111111111'
const PARTICIPANT_ID = '22222222-2222-4222-8222-222222222222'
const CONVERSATION_ID = 'conv-1'

function findEmittedPayload(eventId: string): Record<string, unknown> {
  const call = emitMock.mock.calls.find((entry) => entry[0] === eventId)
  expect(call).toBeDefined()
  return call![1] as Record<string, unknown>
}

describe('conversation share events are addressed only to the users involved', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    authMock.mockResolvedValue({ sub: OWNER_ID, tenantId: 'tenant-1', orgId: 'org-1' })
    loadAclMock.mockResolvedValue({
      features: ['ai_assistant.view', 'ai_assistant.conversations.share'],
      isSuperAdmin: false,
    })
    findOneWithDecryptionMock.mockResolvedValue({ id: PARTICIPANT_ID })
    addParticipantMock.mockResolvedValue({
      userId: PARTICIPANT_ID,
      role: 'viewer',
      lastReadAt: null,
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
    })
    revokeParticipantMock.mockResolvedValue(undefined)
    emitMock.mockResolvedValue(undefined)
  })

  it('AC-1: ai_assistant.conversation.shared carries recipientUserIds limited to the sharer and the new participant', async () => {
    const request = new Request(
      `http://localhost/api/ai_assistant/ai/conversations/${CONVERSATION_ID}/participants`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ userId: PARTICIPANT_ID, role: 'viewer' }),
      },
    )
    const response = await POST(request as any, {
      params: Promise.resolve({ conversationId: CONVERSATION_ID }),
    })
    expect(response.status).toBe(201)

    const payload = findEmittedPayload('ai_assistant.conversation.shared')
    expect(payload.tenantId).toBe('tenant-1')
    expect(payload.organizationId).toBe('org-1')
    expect(Array.isArray(payload.recipientUserIds)).toBe(true)
    expect([...(payload.recipientUserIds as string[])].sort()).toEqual([OWNER_ID, PARTICIPANT_ID].sort())
    expect(emitMock).toHaveBeenCalledWith(
      'ai_assistant.conversation.shared',
      expect.objectContaining({ tenantId: 'tenant-1', organizationId: 'org-1' }),
      { persistent: true, tenantId: 'tenant-1', organizationId: 'org-1' },
    )
  })

  it('AC-2: ai_assistant.conversation.unshared carries recipientUserIds limited to the revoker and the removed participant', async () => {
    const request = new Request(
      `http://localhost/api/ai_assistant/ai/conversations/${CONVERSATION_ID}/participants/${PARTICIPANT_ID}`,
      { method: 'DELETE' },
    )
    const response = await DELETE(request as any, {
      params: Promise.resolve({ conversationId: CONVERSATION_ID, userId: PARTICIPANT_ID }),
    })
    expect(response.status).toBe(204)

    const payload = findEmittedPayload('ai_assistant.conversation.unshared')
    expect(payload.tenantId).toBe('tenant-1')
    expect(Array.isArray(payload.recipientUserIds)).toBe(true)
    expect([...(payload.recipientUserIds as string[])].sort()).toEqual([OWNER_ID, PARTICIPANT_ID].sort())
  })
})
