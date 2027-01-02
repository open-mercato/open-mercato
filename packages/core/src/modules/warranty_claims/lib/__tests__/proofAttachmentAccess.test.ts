import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import type { AttachmentService, ReassignScopedAttachmentsInput } from '@open-mercato/core/modules/attachments'
import { WarrantyClaimRegistration } from '../../data/entities'
import { claimProofAttachmentForRegistration } from '../proofAttachmentAccess'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const OTHER_ORG_ID = '22222222-2222-4222-8222-222222222229'
const USER_ID = '33333333-3333-4333-8333-333333333333'
const REG_ID = '44444444-4444-4444-8444-444444444444'
const OTHER_REG_ID = '44444444-4444-4444-8444-444444444449'
const ATT_ID = '55555555-5555-4555-8555-555555555555'
const DRAFT_ID = '66666666-6666-4666-8666-666666666666'

const scope = { tenantId: TENANT_ID, organizationId: ORG_ID }
const auth = { sub: USER_ID, tenantId: TENANT_ID, orgId: ORG_ID }
const translate = (_key: string, fallback?: string) => fallback ?? _key

function createHarness(reassignImpl?: (input: ReassignScopedAttachmentsInput, em: unknown) => Promise<boolean>) {
  const tx = {
    count: jest.fn(async () => 0),
  }
  const reassignScopedAttachments = jest.fn(
    reassignImpl ?? (async (input: ReassignScopedAttachmentsInput, innerEm: unknown) => {
      await input.assertLockedAttachment?.(
        {
          id: ATT_ID,
          entityId: 'warranty_claims:warranty_claim_registration',
          recordId: DRAFT_ID,
        },
        innerEm as never,
      )
      return true
    }),
  )
  const attachmentService: Partial<AttachmentService> = {
    reassignScopedAttachments: reassignScopedAttachments as AttachmentService['reassignScopedAttachments'],
  }
  const container = {
    resolve: jest.fn((key: string) => {
      if (key === 'attachmentService') return attachmentService
      return undefined
    }),
  }
  return {
    tx,
    reassignScopedAttachments,
    container,
    ctx: { auth, container: container as never },
  }
}

describe('claimProofAttachmentForRegistration', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('skips when proofAttachmentId is null or undefined', async () => {
    const { tx, ctx, reassignScopedAttachments } = createHarness()
    await expect(claimProofAttachmentForRegistration(tx as never, ctx, scope, REG_ID, null, translate)).resolves.toBeUndefined()
    await expect(claimProofAttachmentForRegistration(tx as never, ctx, scope, REG_ID, undefined, translate)).resolves.toBeUndefined()
    expect(reassignScopedAttachments).not.toHaveBeenCalled()
  })

  it('fails closed with 403 when auth subject or attachmentService is unavailable', async () => {
    const { tx, container } = createHarness()
    await expect(
      claimProofAttachmentForRegistration(tx as never, { auth: null, container: container as never }, scope, REG_ID, ATT_ID, translate),
    ).rejects.toMatchObject({ status: 403 })

    const emptyContainer = { resolve: jest.fn(() => undefined) }
    await expect(
      claimProofAttachmentForRegistration(tx as never, { auth, container: emptyContainer as never }, scope, REG_ID, ATT_ID, translate),
    ).rejects.toMatchObject({ status: 403 })
  })

  it('delegates locked validation and reassignment through attachmentService.reassignScopedAttachments', async () => {
    const { tx, ctx, reassignScopedAttachments } = createHarness()

    await expect(
      claimProofAttachmentForRegistration(tx as never, ctx, scope, REG_ID, ATT_ID, translate),
    ).resolves.toBeUndefined()

    expect(reassignScopedAttachments).toHaveBeenCalledWith(
      expect.objectContaining({
        auth: { ...auth, tenantId: TENANT_ID, orgId: ORG_ID },
        attachmentIds: [ATT_ID],
        expectedOwner: { entityId: 'warranty_claims:warranty_claim_registration' },
        destination: { entityId: 'warranty_claims:warranty_claim_registration', recordId: REG_ID },
        moveAssignments: true,
        requireUploadProvenance: true,
        requireAllParentEntities: true,
        assertLockedAttachment: expect.any(Function),
      }),
      tx,
    )
    expect(tx.count).toHaveBeenNthCalledWith(1, WarrantyClaimRegistration, {
      proofAttachmentId: ATT_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      id: { $ne: REG_ID },
    })
    expect(tx.count).toHaveBeenNthCalledWith(2, WarrantyClaimRegistration, {
      id: DRAFT_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
    })
  })

  it('evaluates the target registration organization (not home orgId) for multi-org and API-key callers', async () => {
    const selectedScope = { tenantId: TENANT_ID, organizationId: OTHER_ORG_ID }
    const apiKeyAuth = { sub: 'api_key:key-123', isApiKey: true, keyId: 'key-123', tenantId: TENANT_ID, orgId: ORG_ID }
    const { tx, container, reassignScopedAttachments } = createHarness()

    await expect(
      claimProofAttachmentForRegistration(
        tx as never,
        { auth: apiKeyAuth, container: container as never },
        selectedScope,
        REG_ID,
        ATT_ID,
        translate,
      ),
    ).resolves.toBeUndefined()

    expect(reassignScopedAttachments).toHaveBeenCalledWith(
      expect.objectContaining({
        auth: expect.objectContaining({
          sub: 'api_key:key-123',
          isApiKey: true,
          keyId: 'key-123',
          tenantId: TENANT_ID,
          orgId: OTHER_ORG_ID,
        }),
      }),
      tx,
    )
  })

  it('skips the foreign-owner recordId count when the locked attachment is already owned by the target registration', async () => {
    const { tx, ctx } = createHarness(async (input, innerEm) => {
      await input.assertLockedAttachment?.(
        { id: ATT_ID, entityId: 'warranty_claims:warranty_claim_registration', recordId: REG_ID },
        innerEm as never,
      )
      return true
    })

    await expect(
      claimProofAttachmentForRegistration(tx as never, ctx, scope, REG_ID, ATT_ID, translate),
    ).resolves.toBeUndefined()

    expect(tx.count).toHaveBeenCalledTimes(1)
    expect(tx.count).toHaveBeenCalledWith(WarrantyClaimRegistration, {
      proofAttachmentId: ATT_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      id: { $ne: REG_ID },
    })
  })

  it('refuses when the locked attachment is already referenced by another live or soft-deleted registration', async () => {
    const { tx, ctx } = createHarness()
    tx.count.mockResolvedValueOnce(1)

    await expect(
      claimProofAttachmentForRegistration(tx as never, ctx, scope, REG_ID, ATT_ID, translate),
    ).rejects.toMatchObject({ status: 403 })
  })

  it('refuses when the locked attachment recordId belongs to a different live or soft-deleted registration', async () => {
    const { tx, ctx } = createHarness(async (input, innerEm) => {
      await input.assertLockedAttachment?.(
        { id: ATT_ID, entityId: 'warranty_claims:warranty_claim_registration', recordId: OTHER_REG_ID },
        innerEm as never,
      )
      return true
    })
    tx.count.mockResolvedValueOnce(0).mockResolvedValueOnce(1)

    await expect(
      claimProofAttachmentForRegistration(tx as never, ctx, scope, REG_ID, ATT_ID, translate),
    ).rejects.toMatchObject({ status: 403 })
    expect(tx.count).toHaveBeenNthCalledWith(2, WarrantyClaimRegistration, {
      id: OTHER_REG_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
    })
  })

  it('refuses with localized 403 when reassignScopedAttachments returns false or throws 403/404', async () => {
    const missing = createHarness(async () => false)
    await expect(
      claimProofAttachmentForRegistration(missing.tx as never, missing.ctx, scope, REG_ID, ATT_ID, translate),
    ).rejects.toMatchObject({ status: 403 })

    const denied = createHarness(async () => {
      throw new CrudHttpError(403, { error: 'Forbidden' })
    })
    await expect(
      claimProofAttachmentForRegistration(denied.tx as never, denied.ctx, scope, REG_ID, ATT_ID, translate),
    ).rejects.toMatchObject({
      status: 403,
      body: { error: 'The proof attachment is not accessible for this registration.' },
    })
  })

  it('propagates unexpected storage/transaction errors so the enclosing registration transaction rolls back', async () => {
    const dbFailure = new Error('simulated serialization failure')
    const { tx, ctx } = createHarness(async () => {
      throw dbFailure
    })

    await expect(
      claimProofAttachmentForRegistration(tx as never, ctx, scope, REG_ID, ATT_ID, translate),
    ).rejects.toBe(dbFailure)
  })
})
