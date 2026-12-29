import type { EntityManager } from '@mikro-orm/postgresql'
import { assertAttachmentOwnerAccess, assertAttachmentOwnersAccess } from '../access-query'
import { createAttachmentAccessContext } from '../access-runner'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ t: (key: string) => key }),
}))

const em = { findOne: jest.fn(async () => null), find: jest.fn(async () => []) } as unknown as EntityManager
const auth = { sub: 'user', tenantId: 'tenant', orgId: 'org' }
const attachment = { id: 'attachment', partitionCode: 'missing', tenantId: 'tenant', organizationId: 'org', entityId: 'example:todo', recordId: 'record', fileName: 'file', mimeType: 'text/plain' }
const context = createAttachmentAccessContext({ resolve: jest.fn() } as never)
const previousPolicy = process.env.OM_ATTACHMENT_STORAGE_POLICY

afterEach(() => {
  if (previousPolicy === undefined) delete process.env.OM_ATTACHMENT_STORAGE_POLICY
  else process.env.OM_ATTACHMENT_STORAGE_POLICY = previousPolicy
})

it.each(['read', 'render', 'metadata', 'reassign', 'delete', 'export'] as const)('keeps missing-partition %s errors within the caller boundary', async (action) => {
  process.env.OM_ATTACHMENT_STORAGE_POLICY = 'strict'
  const result = assertAttachmentOwnerAccess({ em, context, auth, attachment, action })
  await expect(result).rejects.toMatchObject(action === 'delete'
    ? { status: 503, reason: 'partition_missing' }
    : { status: 404, body: { error: 'attachments.access.notFound' } })
})

it('preserves the legacy deletion not-found response', async () => {
  delete process.env.OM_ATTACHMENT_STORAGE_POLICY
  await expect(assertAttachmentOwnerAccess({ em, context, auth, attachment, action: 'delete' }))
    .rejects.toMatchObject({ status: 404, body: { error: 'attachments.access.notFound' } })
})

it.each(['read', 'delete'] as const)(
  'keeps batched missing-partition %s errors identical to single-record checks',
  async (action) => {
    process.env.OM_ATTACHMENT_STORAGE_POLICY = 'strict'
    await expect(assertAttachmentOwnersAccess({ em, context, auth, requests: [{ attachment, action }] }))
      .rejects.toMatchObject(
        action === 'delete'
          ? { status: 503, reason: 'partition_missing' }
          : { status: 404, body: { error: 'attachments.access.notFound' } },
      )
  },
)

it('rejects unprotected owners when requireProtected is true without falling back to parent entity protection', async () => {
  const partition = { code: 'private', isPublic: false, tenantId: 'tenant', organizationId: 'org', accessResolverRequirements: [] }
  const scopedEm = {
    findOne: jest.fn(async () => partition),
    find: jest.fn(async () => [partition]),
  } as unknown as EntityManager
  await expect(assertAttachmentOwnersAccess({
    em: scopedEm,
    context,
    auth,
    requests: [{ attachment: { ...attachment, partitionCode: 'private' }, action: 'reassign', requireProtected: true }],
  })).rejects.toMatchObject({ status: 403 })
})
