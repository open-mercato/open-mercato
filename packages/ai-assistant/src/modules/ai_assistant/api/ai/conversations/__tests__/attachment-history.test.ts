import { NextRequest } from 'next/server'
import { withUploadProvenance } from '@open-mercato/core/modules/attachments/lib/uploadProvenance'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { aiChatMessageAppendSchema } from '../../../../data/validators'
import { filterAttachmentRowsByOwnerAccess } from '../../../../lib/attachment-owner-access'
import { POST } from '../import/route'

const auth = { sub: 'staff-1', tenantId: 'tenant-1', orgId: 'org-1' }
const importLocalConversation = jest.fn()

jest.mock('../../../request-scope', () => ({
  getAiRequestAuth: async () => auth,
  getAiRequestContainer: async () => ({
    resolve: (name: string) => name === 'rbacService'
      ? { loadAcl: async () => ({ isSuperAdmin: false, features: ['ai_assistant.view'] }) }
      : {},
  }),
}))
jest.mock('../../../../lib/conversation-storage', () => ({
  createConversationStorage: () => ({ importLocalConversation }),
  serializeAiChatConversation: (row: unknown) => row,
}))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({ findWithDecryption: jest.fn() }))
jest.mock('../../../../lib/attachment-owner-access', () => ({
  filterAttachmentRowsByOwnerAccess: jest.fn(async (_ctx, allowed) => ({ allowed, denied: [] })),
}))

const conversation = { conversationId: 'conv-1', agentId: 'catalog.assistant' }
const message = { clientMessageId: 'msg-1', role: 'user', content: 'Imported message' }
const ids = Array.from({ length: 32 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`)
const uploads = ids.map(id => ({
  id, tenantId: auth.tenantId, organizationId: auth.orgId, entityId: 'ai-chat-draft', mimeType: 'image/png',
  storageMetadata: withUploadProvenance({}, auth),
}))

function importHistory(attachmentIds: string[]) {
  return POST(new NextRequest('http://localhost/api/ai_assistant/ai/conversations/import', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ conversation, messages: [{ ...message, attachmentIds }] }),
  }))
}

describe('attachment history import', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    importLocalConversation.mockResolvedValue({ conversation, importedMessageCount: 1, skippedMessageCount: 0 })
  })

  it('round-trips 32 opaque transcript IDs without resolving them as files', async () => {
    const references = ids.map((_, i) => `  local-photo-${i}  `)
    const trimmed = references.map(value => value.trim())
    expect(aiChatMessageAppendSchema.parse({ ...message, attachmentIds: references }).attachmentIds).toEqual(trimmed)
    expect((await importHistory(references)).status).toBe(200)
    expect(importLocalConversation).toHaveBeenCalledWith(
      expect.objectContaining({ messages: [{ ...message, attachmentIds: trimmed }] }),
      { tenantId: auth.tenantId, organizationId: auth.orgId, userId: auth.sub },
    )
    expect(findWithDecryption).not.toHaveBeenCalled()
  })

  it('authorizes all 32 server references in a single scoped read', async () => {
    jest.mocked(findWithDecryption).mockResolvedValueOnce(uploads as never)
    expect((await importHistory(ids)).status).toBe(200)
    expect(findWithDecryption).toHaveBeenCalledTimes(1)
    expect(filterAttachmentRowsByOwnerAccess).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: auth.tenantId, organizationId: auth.orgId, userId: auth.sub }), uploads, 'read',
    )
    expect(importLocalConversation).toHaveBeenCalledWith(
      expect.objectContaining({ messages: [{ ...message, attachmentIds: ids }] }), expect.anything(),
    )
  })

  it('checks ownership of server uploads mixed with local history before persisting anything', async () => {
    jest.mocked(findWithDecryption).mockResolvedValueOnce([
      { ...uploads[0], storageMetadata: withUploadProvenance({}, { ...auth, sub: 'another-uploader' }) },
    ] as never)
    const response = await importHistory(['local-file', ids[0]])
    expect(response.status).toBe(403)
    expect(await response.json()).toMatchObject({ code: 'attachment_access_denied' })
    expect(importLocalConversation).not.toHaveBeenCalled()
  })

  it('retains the original maximum of 32 references per message', async () => {
    const response = await importHistory([...ids, 'one-too-many'])
    expect(response.status).toBe(400)
    expect(findWithDecryption).not.toHaveBeenCalled()
    expect(importLocalConversation).not.toHaveBeenCalled()
  })
})
