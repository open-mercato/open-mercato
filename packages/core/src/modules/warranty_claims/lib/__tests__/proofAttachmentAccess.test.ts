import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { createAttachmentAccessContext, evaluateAttachmentAccess } from '@open-mercato/core/modules/attachments/lib/access-runner'
import { resolveAttachmentPartition } from '@open-mercato/core/modules/attachments/lib/partitionScope'
import { withUploadProvenance } from '@open-mercato/core/modules/attachments/lib/uploadProvenance'
import { assertProofAttachmentAuthorized } from '../proofAttachmentAccess'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
}))
jest.mock('@open-mercato/core/modules/attachments/lib/partitionScope', () => ({
  resolveAttachmentPartition: jest.fn(),
}))
jest.mock('@open-mercato/core/modules/attachments/lib/access-runner', () => ({
  createAttachmentAccessContext: jest.fn(() => ({ container: {} })),
  evaluateAttachmentAccess: jest.fn(),
}))

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const OTHER_ORG_ID = '22222222-2222-4222-8222-222222222229'
const USER_ID = '33333333-3333-4333-8333-333333333333'
const OTHER_USER_ID = '33333333-3333-4333-8333-333333333339'
const REG_ID = '44444444-4444-4444-8444-444444444444'
const OTHER_REG_ID = '44444444-4444-4444-8444-444444444449'
const ATT_ID = '55555555-5555-4555-8555-555555555555'

const scope = { tenantId: TENANT_ID, organizationId: ORG_ID }
const auth = { sub: USER_ID, tenantId: TENANT_ID, orgId: ORG_ID }
const ctx = { auth, container: {} as never }
const translate = (_key: string, fallback?: string) => fallback ?? _key

function makeAttachment(overrides: Record<string, unknown> = {}) {
  return {
    id: ATT_ID,
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    entityId: 'warranty_claims:warranty_claim_registration',
    recordId: 'draft-proof-1',
    partitionCode: 'privateAttachments',
    storageMetadata: withUploadProvenance({}, auth),
    ...overrides,
  }
}

describe('assertProofAttachmentAuthorized', () => {
  const em = { count: jest.fn(async () => 0) }

  beforeEach(() => {
    jest.clearAllMocks()
    em.count.mockResolvedValue(0)
    jest.mocked(resolveAttachmentPartition).mockResolvedValue({ code: 'privateAttachments', isPublic: false } as never)
    jest.mocked(evaluateAttachmentAccess).mockResolvedValue({ ok: true } as never)
  })

  it('skips validation when proofAttachmentId is null or undefined', async () => {
    await expect(assertProofAttachmentAuthorized(em as never, ctx, scope, null, null, translate)).resolves.toBeUndefined()
    await expect(assertProofAttachmentAuthorized(em as never, ctx, scope, undefined, REG_ID, translate)).resolves.toBeUndefined()
    expect(findOneWithDecryption).not.toHaveBeenCalled()
  })

  it('allows caller-uploaded registration draft proof on create', async () => {
    const row = makeAttachment()
    jest.mocked(findOneWithDecryption).mockResolvedValueOnce(row as never)

    await expect(assertProofAttachmentAuthorized(em as never, ctx, scope, ATT_ID, null, translate)).resolves.toBeUndefined()

    expect(createAttachmentAccessContext).toHaveBeenCalledWith(ctx.container)
    expect(evaluateAttachmentAccess).toHaveBeenCalledWith(
      expect.objectContaining({
        auth: { ...auth, tenantId: TENANT_ID, orgId: ORG_ID },
        attachment: row,
        action: 'reassign',
        requireAuthForPublic: true,
        requireParentEntityAccess: true,
      }),
    )
  })

  it('allows an attachment already owned by the target registration on update even without caller provenance', async () => {
    const row = makeAttachment({
      recordId: REG_ID,
      storageMetadata: withUploadProvenance({}, { ...auth, sub: OTHER_USER_ID }),
    })
    jest.mocked(findOneWithDecryption).mockResolvedValueOnce(row as never)

    await expect(assertProofAttachmentAuthorized(em as never, ctx, scope, ATT_ID, REG_ID, translate)).resolves.toBeUndefined()
    expect(em.count).not.toHaveBeenCalled()
  })

  it('refuses when attachment does not exist in caller tenant/organization scope', async () => {
    jest.mocked(findOneWithDecryption).mockResolvedValueOnce(null as never)

    await expect(assertProofAttachmentAuthorized(em as never, ctx, scope, ATT_ID, null, translate))
      .rejects.toMatchObject({ status: 403 })
    expect(evaluateAttachmentAccess).not.toHaveBeenCalled()
  })

  it.each([
    ['different organization', { organizationId: OTHER_ORG_ID }],
    ['different entityId', { entityId: 'customers:customer_entity' }],
    ['chat draft entityId', { entityId: 'ai-chat-draft' }],
    ['missing upload provenance', { storageMetadata: {} }],
    ['different uploader provenance', { storageMetadata: withUploadProvenance({}, { ...auth, sub: OTHER_USER_ID }) }],
  ])('refuses attachment with %s', async (_label, overrides) => {
    jest.mocked(findOneWithDecryption).mockResolvedValueOnce(makeAttachment(overrides) as never)

    await expect(assertProofAttachmentAuthorized(em as never, ctx, scope, ATT_ID, null, translate))
      .rejects.toBeInstanceOf(CrudHttpError)
    expect(evaluateAttachmentAccess).not.toHaveBeenCalled()
  })

  it('refuses an attachment whose recordId belongs to a different existing registration', async () => {
    jest.mocked(findOneWithDecryption).mockResolvedValueOnce(makeAttachment({ recordId: OTHER_REG_ID }) as never)
    em.count.mockResolvedValueOnce(1)

    await expect(assertProofAttachmentAuthorized(em as never, ctx, scope, ATT_ID, REG_ID, translate))
      .rejects.toMatchObject({ status: 403 })
    expect(em.count).toHaveBeenCalled()
  })

  it('refuses when owner-access evaluation denies the caller', async () => {
    jest.mocked(findOneWithDecryption).mockResolvedValueOnce(makeAttachment() as never)
    jest.mocked(evaluateAttachmentAccess).mockResolvedValueOnce({ ok: false, status: 403 } as never)

    await expect(assertProofAttachmentAuthorized(em as never, ctx, scope, ATT_ID, null, translate))
      .rejects.toMatchObject({ status: 403 })
  })
})
