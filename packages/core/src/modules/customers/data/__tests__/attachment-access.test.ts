import type { AttachmentAccessInput } from '@open-mercato/core/modules/attachments'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { attachmentAccessResolvers } from '../attachment-access'
import { CustomerDeal, CustomerEntity } from '../entities'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({ findOneWithDecryption: jest.fn() }))

const contactResolver = attachmentAccessResolvers[0]
const dealResolver = attachmentAccessResolvers[1]
const recordId = '11111111-1111-4111-8111-111111111111'
const tenantId = '22222222-2222-4222-8222-222222222222'
const organizationId = '33333333-3333-4333-8333-333333333333'
const em = {} as NonNullable<AttachmentAccessInput['em']>
const findOwner = jest.mocked(findOneWithDecryption)

function makeInput(entityId: string, userFeatures: string[], id = recordId): AttachmentAccessInput {
  return {
    action: 'read',
    subject: {
      auth: { sub: 'staff-user', tenantId, orgId: organizationId },
      tenantId,
      organizationId,
      userFeatures,
      isSuperAdmin: false,
    },
    attachment: { id: 'attachment', entityId, recordId: id, partitionCode: 'privateAttachments', tenantId, organizationId, fileName: 'file.txt', mimeType: 'text/plain' },
    partition: { code: 'privateAttachments', isPublic: false },
    targets: [{ entityId, recordId: id, origin: 'primary' }],
    container: {} as AttachmentAccessInput['container'],
    em,
    cache: new Map(),
    signal: new AbortController().signal,
  }
}

beforeEach(() => findOwner.mockReset())

it.each([
  ['person', 'customers.people.view'],
  ['company', 'customers.companies.view'],
])('allows a %s attachment under its current detail permission', async (kind, feature) => {
  findOwner.mockResolvedValue({ kind })
  await expect(contactResolver.resolve(makeInput(contactResolver.targetEntity, [feature]))).resolves.toEqual({ ok: true })
  expect(findOwner).toHaveBeenCalledWith(
    em, CustomerEntity, { id: recordId, tenantId, organizationId, deletedAt: null },
    { fields: ['id', 'kind'] }, { tenantId, organizationId },
  )
})

it('requires the permission for the stored contact kind', async () => {
  findOwner.mockResolvedValue({ kind: 'company' })
  await expect(contactResolver.resolve(makeInput(contactResolver.targetEntity, ['customers.people.view'])))
    .resolves.toMatchObject({ ok: false, status: 404 })
})

it('denies a deal that cannot be found in the attachment scope', async () => {
  findOwner.mockResolvedValue(null)
  await expect(dealResolver.resolve(makeInput(dealResolver.targetEntity, ['customers.deals.view'])))
    .resolves.toMatchObject({ ok: false, status: 404 })
  expect(findOwner).toHaveBeenCalledWith(
    em, CustomerDeal, { id: recordId, tenantId, organizationId, deletedAt: null },
    { fields: ['id'] }, { tenantId, organizationId },
  )
})

it('rejects attachments without a valid owner identifier before loading records', async () => {
  await expect(dealResolver.resolve(makeInput(dealResolver.targetEntity, ['customers.deals.view'], 'invalid')))
    .resolves.toMatchObject({ ok: false, status: 404 })
  expect(findOwner).not.toHaveBeenCalled()
})
