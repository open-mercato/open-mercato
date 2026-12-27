import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { assertOrderBelongsToCustomer } from '../../../lib/orderOwnership'
import { claimProofAttachmentForRegistration } from '../../../lib/proofAttachmentAccess'

let capturedHooks: {
  beforeCreate?: (input: Record<string, unknown>, ctx: Record<string, unknown>) => Promise<void>
  afterCreateInTransaction?: (entity: Record<string, unknown>, ctx: Record<string, unknown>) => Promise<void>
  beforeUpdate?: (input: Record<string, unknown>, ctx: Record<string, unknown>) => Promise<void>
  afterUpdateInTransaction?: (entity: Record<string, unknown>, ctx: Record<string, unknown>) => Promise<void>
  afterCreate?: (entity: Record<string, unknown>, ctx: Record<string, unknown>) => Promise<void>
} = {}

let capturedUpdate: {
  applyToEntity?: (entity: Record<string, unknown>, input: Record<string, unknown>, ctx: Record<string, unknown>) => void
} = {}

jest.mock('@open-mercato/shared/lib/crud/factory', () => ({
  makeCrudRoute: jest.fn((config: { hooks?: typeof capturedHooks; update?: typeof capturedUpdate }) => {
    capturedHooks = config.hooks ?? {}
    capturedUpdate = config.update ?? {}
    return { GET: jest.fn(), POST: jest.fn(), PUT: jest.fn(), DELETE: jest.fn() }
  }),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  })),
}))

jest.mock('../../../lib/orderOwnership', () => ({
  assertOrderBelongsToCustomer: jest.fn(async () => undefined),
}))

jest.mock('../../../lib/proofAttachmentAccess', () => ({
  claimProofAttachmentForRegistration: jest.fn(async () => undefined),
}))

jest.mock('../../../events', () => ({
  emitWarrantyClaimsEvent: jest.fn(async () => undefined),
}))

import '../route'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const PARENT_ORG_ID = '22222222-2222-4222-8222-222222222221'
const CHILD_ORG_ID = '22222222-2222-4222-8222-222222222222'
const USER_ID = '33333333-3333-4333-8333-333333333333'
const REG_ID = '44444444-4444-4444-8444-444444444444'
const ATT_ID = '55555555-5555-4555-8555-555555555555'
const OTHER_ATT_ID = '55555555-5555-4555-8555-555555555559'

describe('warranty registrations route transactional proofAttachmentId hooks', () => {
  const em = {
    fork: jest.fn(),
    count: jest.fn(async () => 0),
  }
  const tx = { isInTransaction: () => true }
  const container = {
    resolve: jest.fn((key: string) => {
      if (key === 'em') return em
      throw new Error(`Unexpected resolve: ${key}`)
    }),
  }

  beforeEach(() => {
    jest.clearAllMocks()
    em.fork.mockReturnValue(em)
  })

  it('claims proofAttachmentId inside the create transaction using the persisted entity scope', async () => {
    const ctx = {
      auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: PARENT_ORG_ID },
      selectedOrganizationId: CHILD_ORG_ID,
      container,
      em: tx,
      input: { proofAttachmentId: ATT_ID },
    }

    await capturedHooks.afterCreateInTransaction!(
      { id: REG_ID, tenantId: TENANT_ID, organizationId: CHILD_ORG_ID, proofAttachmentId: ATT_ID },
      ctx,
    )

    expect(claimProofAttachmentForRegistration).toHaveBeenCalledWith(
      tx,
      ctx,
      { tenantId: TENANT_ID, organizationId: CHILD_ORG_ID },
      REG_ID,
      ATT_ID,
      expect.any(Function),
    )
  })

  it('propagates proof-claim failures from afterCreateInTransaction so the registration transaction rolls back', async () => {
    const claimError = new Error('attachment rebind failed')
    jest.mocked(claimProofAttachmentForRegistration).mockRejectedValueOnce(claimError)
    const ctx = {
      auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: PARENT_ORG_ID },
      selectedOrganizationId: PARENT_ORG_ID,
      container,
      em: tx,
      input: { proofAttachmentId: ATT_ID },
    }

    await expect(
      capturedHooks.afterCreateInTransaction!(
        { id: REG_ID, tenantId: TENANT_ID, organizationId: PARENT_ORG_ID, proofAttachmentId: ATT_ID },
        ctx,
      ),
    ).rejects.toBe(claimError)
  })

  it('validates child-org order ownership on beforeUpdate when a parent org is selected', async () => {
    jest.mocked(findOneWithDecryption).mockResolvedValueOnce({
      id: REG_ID,
      tenantId: TENANT_ID,
      organizationId: CHILD_ORG_ID,
      serialNumber: 'SER-1',
      customerId: null,
      orderId: null,
      proofAttachmentId: null,
    } as never)

    const ctx = {
      auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: PARENT_ORG_ID },
      selectedOrganizationId: PARENT_ORG_ID,
      organizationIds: [PARENT_ORG_ID, CHILD_ORG_ID],
      container,
    }

    await capturedHooks.beforeUpdate!({ id: REG_ID, proofAttachmentId: ATT_ID }, ctx)

    expect(findOneWithDecryption).toHaveBeenCalledWith(
      em,
      expect.anything(),
      expect.objectContaining({
        id: REG_ID,
        tenantId: TENANT_ID,
        organizationId: { $in: [PARENT_ORG_ID, CHILD_ORG_ID] },
        deletedAt: null,
      }),
      {},
      { tenantId: TENANT_ID, organizationId: PARENT_ORG_ID },
    )
    expect(assertOrderBelongsToCustomer).toHaveBeenCalledWith(
      em,
      { tenantId: TENANT_ID, organizationId: CHILD_ORG_ID },
      null,
      null,
    )
  })

  it('skips proof claim in afterUpdateInTransaction when proofAttachmentId was omitted or unchanged', async () => {
    const ctx = {
      auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: PARENT_ORG_ID },
      selectedOrganizationId: PARENT_ORG_ID,
      container,
      em: tx,
      input: { id: REG_ID, notes: 'Updated notes only' },
    }

    await capturedHooks.afterUpdateInTransaction!(
      { id: REG_ID, tenantId: TENANT_ID, organizationId: CHILD_ORG_ID, proofAttachmentId: ATT_ID },
      ctx,
    )
    expect(claimProofAttachmentForRegistration).not.toHaveBeenCalled()

    const entity = {
      id: REG_ID,
      tenantId: TENANT_ID,
      organizationId: CHILD_ORG_ID,
      proofAttachmentId: ATT_ID,
    }
    capturedUpdate.applyToEntity!(entity, { id: REG_ID, proofAttachmentId: ATT_ID }, ctx)
    await capturedHooks.afterUpdateInTransaction!(entity, { ...ctx, input: { id: REG_ID, proofAttachmentId: ATT_ID } })
    expect(claimProofAttachmentForRegistration).not.toHaveBeenCalled()
  })

  it('claims a changed proofAttachmentId inside the update transaction using the persisted child organization and propagates failures', async () => {
    const entity = {
      id: REG_ID,
      tenantId: TENANT_ID,
      organizationId: CHILD_ORG_ID,
      proofAttachmentId: ATT_ID,
    }
    const ctx = {
      auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: PARENT_ORG_ID },
      selectedOrganizationId: PARENT_ORG_ID,
      container,
      em: tx,
      input: { id: REG_ID, proofAttachmentId: OTHER_ATT_ID },
    }

    capturedUpdate.applyToEntity!(entity, ctx.input, ctx)
    await capturedHooks.afterUpdateInTransaction!(entity, ctx)

    expect(claimProofAttachmentForRegistration).toHaveBeenCalledWith(
      tx,
      ctx,
      { tenantId: TENANT_ID, organizationId: CHILD_ORG_ID },
      REG_ID,
      OTHER_ATT_ID,
      expect.any(Function),
    )

    const updateError = new Error('rebind commit error')
    jest.mocked(claimProofAttachmentForRegistration).mockRejectedValueOnce(updateError)
    capturedUpdate.applyToEntity!(entity, { id: REG_ID, proofAttachmentId: ATT_ID }, ctx)
    await expect(
      capturedHooks.afterUpdateInTransaction!(entity, { ...ctx, input: { id: REG_ID, proofAttachmentId: ATT_ID } }),
    ).rejects.toBe(updateError)
  })
})
