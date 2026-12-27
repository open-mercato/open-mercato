import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { assertOrderBelongsToCustomer } from '../../../lib/orderOwnership'
import { assertProofAttachmentAuthorized, rebindDraftProofAttachment } from '../../../lib/proofAttachmentAccess'

let capturedHooks: {
  beforeCreate?: (input: Record<string, unknown>, ctx: Record<string, unknown>) => Promise<void>
  beforeUpdate?: (input: Record<string, unknown>, ctx: Record<string, unknown>) => Promise<void>
  afterCreate?: (entity: Record<string, unknown>, ctx: Record<string, unknown>) => Promise<void>
  afterUpdate?: (entity: Record<string, unknown>, ctx: Record<string, unknown>) => Promise<void>
} = {}

jest.mock('@open-mercato/shared/lib/crud/factory', () => ({
  makeCrudRoute: jest.fn((config: { hooks?: typeof capturedHooks }) => {
    capturedHooks = config.hooks ?? {}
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
  assertProofAttachmentAuthorized: jest.fn(async () => undefined),
  rebindDraftProofAttachment: jest.fn(async () => undefined),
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

describe('warranty registrations route proofAttachmentId hooks', () => {
  const em = {
    fork: jest.fn(),
    count: jest.fn(async () => 0),
  }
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

  it('validates proofAttachmentId against the child registration org when a parent org is selected', async () => {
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
    expect(assertProofAttachmentAuthorized).toHaveBeenCalledWith(
      em,
      ctx,
      { tenantId: TENANT_ID, organizationId: CHILD_ORG_ID },
      ATT_ID,
      REG_ID,
      expect.any(Function),
    )
  })

  it('skips rebindDraftProofAttachment on afterUpdate when proofAttachmentId was not part of the update payload', async () => {
    const ctx = {
      auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: PARENT_ORG_ID },
      selectedOrganizationId: PARENT_ORG_ID,
      container,
      input: { id: REG_ID, notes: 'Updated notes only' },
    }

    await capturedHooks.afterUpdate!(
      { id: REG_ID, tenantId: TENANT_ID, organizationId: CHILD_ORG_ID, proofAttachmentId: ATT_ID },
      ctx,
    )

    expect(rebindDraftProofAttachment).not.toHaveBeenCalled()
  })

  it('rebinds proofAttachmentId using the persisted entity organization on afterUpdate when provided', async () => {
    const ctx = {
      auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: PARENT_ORG_ID },
      selectedOrganizationId: PARENT_ORG_ID,
      container,
      input: { id: REG_ID, proofAttachmentId: ATT_ID },
    }

    await capturedHooks.afterUpdate!(
      { id: REG_ID, tenantId: TENANT_ID, organizationId: CHILD_ORG_ID, proofAttachmentId: ATT_ID },
      ctx,
    )

    expect(rebindDraftProofAttachment).toHaveBeenCalledWith(
      em,
      ctx.auth,
      { tenantId: TENANT_ID, organizationId: CHILD_ORG_ID },
      REG_ID,
      ATT_ID,
    )
  })
})
