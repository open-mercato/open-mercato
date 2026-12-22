import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { CustomerDeal, CustomerEntity } from '../../../data/entities'
import { requireTimelineParentEntity } from '../../../commands/shared'
import { resolveInteractionCreateOrganization } from '../createOrganization'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(),
}))

const resolveTranslationsMock = jest.mocked(resolveTranslations)

const TENANT_ID = '22222222-2222-4222-8222-222222222222'
const PARENT_ORG_ID = '33333333-3333-4333-8333-333333333333'
const CHILD_ORG_ID = '44444444-4444-4444-8444-444444444444'
const DEAL_ID = '55555555-5555-4555-8555-555555555555'
const ENTITY_ID = '11111111-1111-4111-8111-111111111111'

describe('requireTimelineParentEntity localized error (#11959)', () => {
  beforeEach(() => {
    resolveTranslationsMock.mockReset()
  })

  it('returns the translated customers.errors.customer_not_found message when the customer is missing in scope', async () => {
    resolveTranslationsMock.mockResolvedValue({
      locale: 'pl',
      dict: {},
      translate: (key: string, fallback?: string) =>
        key === 'customers.errors.customer_not_found' ? 'Nie znaleziono klienta' : (fallback ?? key),
    } as never)

    const em = {
      findOne: jest.fn().mockResolvedValue(null),
    }

    await expect(
      requireTimelineParentEntity(em as never, ENTITY_ID, {
        tenantId: TENANT_ID,
        organizationId: PARENT_ORG_ID,
      }),
    ).rejects.toMatchObject({
      status: 404,
      body: { error: 'Nie znaleziono klienta' },
    })
    expect(em.findOne).toHaveBeenCalledWith(CustomerEntity, { id: ENTITY_ID, deletedAt: null, tenantId: TENANT_ID, organizationId: PARENT_ORG_ID })
    expect(em.findOne).toHaveBeenCalledWith(CustomerDeal, { id: ENTITY_ID, deletedAt: null, tenantId: TENANT_ID, organizationId: PARENT_ORG_ID })
  })
})

describe('resolveInteractionCreateOrganization (#11959)', () => {
  it('resolves child-organization deal organizationId when parent organization is selected', async () => {
    const forkedEm = {
      findOne: jest.fn().mockResolvedValue({ id: DEAL_ID, organizationId: CHILD_ORG_ID }),
    }
    const em = { fork: jest.fn().mockReturnValue(forkedEm) }

    const result = await resolveInteractionCreateOrganization(
      { dealId: DEAL_ID, interactionType: 'task', title: 'Child org task' },
      {
        auth: { sub: 'user-1', tenantId: TENANT_ID, isSuperAdmin: false },
        container: { resolve: (key: string) => key === 'rbacService' ? { userHasAllFeatures: async () => true } : em },
        organizationScope: { allowedIds: [PARENT_ORG_ID, CHILD_ORG_ID], filterIds: [PARENT_ORG_ID, CHILD_ORG_ID] },
        selectedOrganizationId: PARENT_ORG_ID,
      },
    )

    expect(result).toMatchObject({
      dealId: DEAL_ID,
      organizationId: CHILD_ORG_ID,
    })
    expect(forkedEm.findOne).toHaveBeenCalledWith(
      CustomerDeal,
      {
        id: DEAL_ID,
        tenantId: TENANT_ID,
        deletedAt: null,
        organizationId: { $in: [PARENT_ORG_ID, CHILD_ORG_ID] },
      },
      { fields: ['id', 'organizationId'] },
    )
  })

  it('preserves an explicit organizationId without querying the database', async () => {
    const fork = jest.fn()
    const result = await resolveInteractionCreateOrganization(
      { dealId: DEAL_ID, organizationId: CHILD_ORG_ID, interactionType: 'task', title: 'Explicit org' },
      {
        auth: { tenantId: TENANT_ID, isSuperAdmin: false },
        container: { resolve: () => ({ fork }) },
        organizationScope: { allowedIds: [PARENT_ORG_ID, CHILD_ORG_ID], filterIds: [PARENT_ORG_ID, CHILD_ORG_ID] },
        selectedOrganizationId: PARENT_ORG_ID,
      },
    )

    expect(result.organizationId).toBe(CHILD_ORG_ID)
    expect(fork).not.toHaveBeenCalled()
  })

  it('does not leak or infer an organization outside filterIds', async () => {
    const forkedEm = {
      findOne: jest.fn().mockResolvedValue(null),
    }
    const em = { fork: jest.fn().mockReturnValue(forkedEm) }

    const result = await resolveInteractionCreateOrganization(
      { dealId: DEAL_ID, entityId: ENTITY_ID, interactionType: 'task', title: 'Out of scope' },
      {
        auth: { tenantId: TENANT_ID, isSuperAdmin: false },
        container: { resolve: () => em },
        organizationScope: { allowedIds: [PARENT_ORG_ID], filterIds: [PARENT_ORG_ID] },
        selectedOrganizationId: PARENT_ORG_ID,
      },
    )

    expect(result.organizationId).toBeUndefined()
    expect(forkedEm.findOne).toHaveBeenCalledTimes(2)
    expect(forkedEm.findOne).toHaveBeenNthCalledWith(
      1,
      CustomerDeal,
      expect.objectContaining({ organizationId: { $in: [PARENT_ORG_ID] } }),
      { fields: ['id', 'organizationId'] },
    )
    expect(forkedEm.findOne).toHaveBeenNthCalledWith(
      2,
      CustomerEntity,
      expect.objectContaining({ organizationId: { $in: [PARENT_ORG_ID] } }),
      { fields: ['id', 'organizationId'] },
    )
  })

  it('does not infer a child organization without an actor even in an elevated context', async () => {
    const findOne = jest.fn().mockResolvedValue({ id: DEAL_ID, organizationId: CHILD_ORG_ID })
    const userHasAllFeatures = jest.fn().mockResolvedValue(true)
    const raw = { dealId: DEAL_ID, interactionType: 'task' }
    const result = await resolveInteractionCreateOrganization(raw, {
      auth: { tenantId: TENANT_ID, isSuperAdmin: true },
      container: { resolve: (key: string) => key === 'em' ? { fork: () => ({ findOne }) } : { userHasAllFeatures } },
      organizationScope: { filterIds: [PARENT_ORG_ID, CHILD_ORG_ID] },
      selectedOrganizationId: PARENT_ORG_ID,
    })
    expect(result).toEqual(raw)
    expect(userHasAllFeatures).not.toHaveBeenCalled()
  })

  it('does not infer a child organization when authorization is unavailable', async () => {
    const findOne = jest.fn().mockResolvedValue({ id: DEAL_ID, organizationId: CHILD_ORG_ID })
    const raw = { dealId: DEAL_ID, interactionType: 'task' }
    const result = await resolveInteractionCreateOrganization(raw, {
      auth: { sub: 'user-1', tenantId: TENANT_ID },
      container: { resolve: (key: string) => key === 'em' ? { fork: () => ({ findOne }) } : undefined },
      organizationScope: { filterIds: [PARENT_ORG_ID, CHILD_ORG_ID] },
      selectedOrganizationId: PARENT_ORG_ID,
    })
    expect(findOne).toHaveBeenCalledTimes(1)
    expect(result).toEqual(raw)
  })

  it('refuses to route write to descendant organization when actor lacks customers.interactions.manage there', async () => {
    const forkedEm = {
      findOne: jest.fn().mockResolvedValue({ id: DEAL_ID, organizationId: CHILD_ORG_ID }),
    }
    const em = { fork: jest.fn().mockReturnValue(forkedEm) }
    const userHasAllFeatures = jest.fn().mockResolvedValue(false)

    const result = await resolveInteractionCreateOrganization(
      { dealId: DEAL_ID, interactionType: 'task', title: 'Unauthorized child write' },
      {
        auth: { sub: 'user-1', tenantId: TENANT_ID, isSuperAdmin: false },
        container: {
          resolve: (key: string) => (key === 'rbacService' ? { userHasAllFeatures } : em),
        },
        organizationScope: { allowedIds: [PARENT_ORG_ID, CHILD_ORG_ID], filterIds: [PARENT_ORG_ID, CHILD_ORG_ID] },
        selectedOrganizationId: PARENT_ORG_ID,
      },
    )

    expect(result.organizationId).toBeUndefined()
    expect(userHasAllFeatures).toHaveBeenCalledWith('user-1', ['customers.interactions.manage'], {
      tenantId: TENANT_ID,
      organizationId: CHILD_ORG_ID,
    })
  })
})
