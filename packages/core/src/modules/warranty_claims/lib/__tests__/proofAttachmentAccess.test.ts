import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { createAttachmentAccessContext, evaluateAttachmentAccess } from '@open-mercato/core/modules/attachments/lib/access-runner'
import { resolveAttachmentPartition } from '@open-mercato/core/modules/attachments/lib/partitionScope'
import { withUploadProvenance } from '@open-mercato/core/modules/attachments/lib/uploadProvenance'
import { WarrantyClaimRegistration } from '../../data/entities'
import { assertProofAttachmentAuthorized, rebindDraftProofAttachment } from '../proofAttachmentAccess'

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

  it('allows caller-uploaded registration draft proof on create and enforces requireAllParentEntities', async () => {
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
        requireAllParentEntities: true,
      }),
    )
  })

  it('evaluates selected organization (not home orgId) for non-superadmin multi-org callers', async () => {
    const selectedScope = { tenantId: TENANT_ID, organizationId: OTHER_ORG_ID }
    const multiOrgAuth = { sub: USER_ID, tenantId: TENANT_ID, orgId: ORG_ID }
    const row = makeAttachment({
      organizationId: OTHER_ORG_ID,
      storageMetadata: withUploadProvenance({}, { ...multiOrgAuth, orgId: OTHER_ORG_ID }),
    })
    jest.mocked(findOneWithDecryption).mockResolvedValueOnce(row as never)

    await expect(
      assertProofAttachmentAuthorized(em as never, { auth: multiOrgAuth, container: {} as never }, selectedScope, ATT_ID, null, translate),
    ).resolves.toBeUndefined()

    expect(evaluateAttachmentAccess).toHaveBeenCalledWith(
      expect.objectContaining({
        auth: expect.objectContaining({ sub: USER_ID, tenantId: TENANT_ID, orgId: OTHER_ORG_ID }),
      }),
    )
  })

  it('allows API-key callers with matching upload provenance and owner access', async () => {
    const apiKeyAuth = { sub: 'api_key:key-123', isApiKey: true, keyId: 'key-123', tenantId: TENANT_ID, orgId: ORG_ID }
    const row = makeAttachment({
      storageMetadata: withUploadProvenance({}, apiKeyAuth),
    })
    jest.mocked(findOneWithDecryption).mockResolvedValueOnce(row as never)

    await expect(
      assertProofAttachmentAuthorized(em as never, { auth: apiKeyAuth, container: {} as never }, scope, ATT_ID, null, translate),
    ).resolves.toBeUndefined()
    expect(evaluateAttachmentAccess).toHaveBeenCalledWith(
      expect.objectContaining({
        auth: expect.objectContaining({ sub: 'api_key:key-123', isApiKey: true, keyId: 'key-123' }),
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
    // Only the cross-registration proofAttachmentId reuse check ran; recordId owner lookup was skipped
    expect(em.count).toHaveBeenCalledTimes(1)
    expect(em.count).toHaveBeenCalledWith(WarrantyClaimRegistration, {
      proofAttachmentId: ATT_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      id: { $ne: REG_ID },
    })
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

  it('refuses an attachment already referenced as proofAttachmentId by another live or soft-deleted registration', async () => {
    jest.mocked(findOneWithDecryption).mockResolvedValueOnce(makeAttachment() as never)
    em.count.mockResolvedValueOnce(1)

    await expect(assertProofAttachmentAuthorized(em as never, ctx, scope, ATT_ID, null, translate))
      .rejects.toMatchObject({ status: 403 })
    expect(em.count).toHaveBeenCalledWith(WarrantyClaimRegistration, {
      proofAttachmentId: ATT_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
    })
    expect(evaluateAttachmentAccess).not.toHaveBeenCalled()
  })

  it('refuses an attachment whose recordId belongs to a different live or soft-deleted registration', async () => {
    jest.mocked(findOneWithDecryption).mockResolvedValueOnce(makeAttachment({ recordId: OTHER_REG_ID }) as never)
    em.count.mockResolvedValueOnce(0).mockResolvedValueOnce(1)

    await expect(assertProofAttachmentAuthorized(em as never, ctx, scope, ATT_ID, REG_ID, translate))
      .rejects.toMatchObject({ status: 403 })
    expect(em.count).toHaveBeenNthCalledWith(2, WarrantyClaimRegistration, {
      id: OTHER_REG_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
    })
  })

  it('refuses when owner-access evaluation denies the caller', async () => {
    jest.mocked(findOneWithDecryption).mockResolvedValueOnce(makeAttachment() as never)
    jest.mocked(evaluateAttachmentAccess).mockResolvedValueOnce({ ok: false, status: 403 } as never)

    await expect(assertProofAttachmentAuthorized(em as never, ctx, scope, ATT_ID, null, translate))
      .rejects.toMatchObject({ status: 403 })
  })
})

describe('rebindDraftProofAttachment', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  function createRebindHarness(txOverrides: Record<string, unknown> = {}) {
    const flush = jest.fn(async () => undefined)
    const nativeUpdate = jest.fn(async () => 1)
    const tx = {
      count: jest.fn(async () => 0),
      flush,
      nativeUpdate,
      ...txOverrides,
    }
    const em = {
      fork: jest.fn(() => ({
        transactional: jest.fn(async (fn: (innerTx: unknown) => Promise<void>) => fn(tx)),
      })),
    }
    return { em, tx, flush, nativeUpdate }
  }

  it('rebinds a draft registration proof attachment recordId and owner assignment to the created registration', async () => {
    const draftId = '66666666-6666-4666-8666-666666666666'
    const row = makeAttachment({
      recordId: draftId,
      storageMetadata: withUploadProvenance(
        {
          assignments: [
            { type: 'warranty_claims:warranty_claim_registration', id: draftId },
          ],
        },
        auth,
      ),
    })
    const { em, flush, nativeUpdate } = createRebindHarness()
    jest.mocked(findOneWithDecryption).mockResolvedValueOnce(row as never)

    await rebindDraftProofAttachment(em as never, auth, scope, REG_ID, ATT_ID)

    expect(row.recordId).toBe(REG_ID)
    expect((row.storageMetadata as { assignments?: Array<{ type: string; id: string }> }).assignments).toEqual([
      { type: 'warranty_claims:warranty_claim_registration', id: REG_ID },
    ])
    expect(flush).toHaveBeenCalledTimes(1)
    expect(nativeUpdate).not.toHaveBeenCalled()
  })

  it('rebinds a draft proof attachment cleanly when storageMetadata has no assignments array', async () => {
    const draftId = '66666666-6666-4666-8666-666666666666'
    const row = makeAttachment({
      recordId: draftId,
      storageMetadata: withUploadProvenance({}, auth),
    })
    const { em, flush } = createRebindHarness()
    jest.mocked(findOneWithDecryption).mockResolvedValueOnce(row as never)

    await rebindDraftProofAttachment(em as never, auth, scope, REG_ID, ATT_ID)

    expect(row.recordId).toBe(REG_ID)
    expect(flush).toHaveBeenCalledTimes(1)
  })

  it('refuses to rebind when upload provenance is missing or belongs to another user', async () => {
    const draftId = '66666666-6666-4666-8666-666666666666'
    const row = makeAttachment({
      recordId: draftId,
      storageMetadata: withUploadProvenance({}, { ...auth, sub: OTHER_USER_ID }),
    })
    const { em, flush, nativeUpdate } = createRebindHarness()
    jest.mocked(findOneWithDecryption).mockResolvedValueOnce(row as never)

    await rebindDraftProofAttachment(em as never, auth, scope, REG_ID, ATT_ID)

    expect(row.recordId).toBe(draftId)
    expect(flush).not.toHaveBeenCalled()
    expect(nativeUpdate).not.toHaveBeenCalled()
  })

  it('clears the duplicate proofAttachmentId on this registration if a concurrent writer already claimed the attachment', async () => {
    const draftId = '66666666-6666-4666-8666-666666666666'
    const row = makeAttachment({
      recordId: draftId,
      storageMetadata: withUploadProvenance({}, auth),
    })
    const { em, flush, nativeUpdate } = createRebindHarness({
      count: jest.fn(async () => 1),
    })
    jest.mocked(findOneWithDecryption).mockResolvedValueOnce(row as never)

    await rebindDraftProofAttachment(em as never, auth, scope, REG_ID, ATT_ID)

    expect(row.recordId).toBe(draftId)
    expect(flush).not.toHaveBeenCalled()
    expect(nativeUpdate).toHaveBeenCalledWith(
      WarrantyClaimRegistration,
      { id: REG_ID, tenantId: TENANT_ID, organizationId: ORG_ID },
      { proofAttachmentId: null },
    )
  })
})
