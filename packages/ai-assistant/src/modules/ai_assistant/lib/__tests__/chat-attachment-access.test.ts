import { validateChatUploads } from '../chat-attachment-access'
import { withUploadProvenance } from '@open-mercato/core/modules/attachments/lib/uploadProvenance'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { filterAttachmentRowsByOwnerAccess } from '../attachment-owner-access'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({ findWithDecryption: jest.fn() }))
jest.mock('../api-key-principal', () => ({ resolveToolPrincipalIds: async () => ({}) }))
jest.mock('../attachment-owner-access', () => ({
  filterAttachmentRowsByOwnerAccess: jest.fn(async (_ctx, allowed) => ({ allowed, denied: [] })),
}))

const container = { resolve: () => ({}) } as never
const auth = { sub: 'sender', tenantId: 'tenant', orgId: 'selected' }
const row = {
  tenantId: 'tenant', organizationId: 'selected', entityId: 'ai-chat-draft', id: 'file', mimeType: 'image/jpeg',
  storageMetadata: withUploadProvenance({}, auth),
}

describe('chat upload authorization', () => {
  it('checks one deduplicated batch with provenance, selected organization and read access', async () => {
    jest.mocked(findWithDecryption).mockResolvedValueOnce([row] as never)
    expect(await validateChatUploads(container, auth, ['file', 'file'])).toEqual(['image/jpeg'])
    expect(findWithDecryption).toHaveBeenCalledWith(expect.anything(), expect.anything(),
      expect.objectContaining({ tenantId: 'tenant', organizationId: 'selected', id: { $in: ['file'] } }),
      { disableIdentityMap: true, fields: expect.arrayContaining(['storageMetadata', 'recordId', 'id']) }, { tenantId: 'tenant', organizationId: 'selected' })
    expect(filterAttachmentRowsByOwnerAccess).toHaveBeenCalledWith(expect.anything(), [row], 'read')
  })

  it.each([
    { storageMetadata: null },
    { storageMetadata: withUploadProvenance({}, { ...auth, sub: 'other' }) },
    { entityId: 'unrelated' }, { organizationId: 'home' }, { tenantId: 'other' },
  ])('refuses rows without a matching owner and scope', async changes => {
    jest.mocked(findWithDecryption).mockResolvedValueOnce([{ ...row, ...changes }] as never)
    expect(await validateChatUploads(container, auth, ['file'])).toBeNull()
  })

  it('retains the live-turn cap even when importing longer histories is supported', async () => {
    jest.mocked(findWithDecryption).mockClear()
    expect(await validateChatUploads(container, auth, Array.from({ length: 21 }, (_, i) => String(i)))).toBeNull()
    expect(findWithDecryption).not.toHaveBeenCalled()
  })

  it('respects denied read access to an otherwise eligible upload', async () => {
    jest.mocked(findWithDecryption).mockResolvedValueOnce([row] as never)
    jest.mocked(filterAttachmentRowsByOwnerAccess).mockResolvedValueOnce({ allowed: [], denied: [row] } as never)
    expect(await validateChatUploads(container, auth, ['file'])).toBeNull()
  })
})
