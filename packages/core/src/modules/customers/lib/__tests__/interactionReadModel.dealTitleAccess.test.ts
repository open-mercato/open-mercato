import type { EntityManager } from '@mikro-orm/postgresql'
import { CustomerDeal } from '../../data/entities'
import type { CustomerInteraction } from '../../data/entities'
import { hydrateCanonicalInteractions } from '../interactionReadModel'

const mockFindWithDecryption = jest.fn()

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (...args: unknown[]) => mockFindWithDecryption(...args),
}))

jest.mock('@open-mercato/shared/lib/crud/custom-fields', () => ({
  loadCustomFieldValues: jest.fn(async () => ({})),
}))

const tenantId = 'tenant-a'
const organizationId = 'organization-a'
const dealId = 'deal-1'

function makeInteraction(): CustomerInteraction {
  return {
    id: 'interaction-1',
    tenantId,
    organizationId,
    authorUserId: null,
    entity: 'person-1',
    dealId,
    interactionType: 'call',
    status: 'done',
    createdAt: new Date('2026-10-28T12:00:00Z'),
    updatedAt: new Date('2026-10-28T12:00:00Z'),
  } as unknown as CustomerInteraction
}

describe('canonical interaction deal title access', () => {
  beforeEach(() => {
    mockFindWithDecryption.mockReset()
    mockFindWithDecryption.mockImplementation(async (_em: unknown, entity: unknown) => {
      if (entity === CustomerDeal) return [{ id: dealId, title: 'Secret renewal' }]
      return []
    })
  })

  it('loads deal titles when the caller has customers.deals.view', async () => {
    const userHasAllFeatures = jest.fn(async () => true)
    const result = await hydrateCanonicalInteractions({
      em: { find: jest.fn() } as unknown as EntityManager,
      container: { resolve: jest.fn(() => ({ userHasAllFeatures })) },
      auth: { tenantId, orgId: organizationId, sub: 'user-1' },
      selectedOrganizationId: organizationId,
      interactions: [makeInteraction()],
    })

    expect(userHasAllFeatures).toHaveBeenCalledWith('user-1', ['customers.deals.view'], { tenantId, organizationId })
    expect(mockFindWithDecryption).toHaveBeenCalledWith(
      expect.anything(),
      CustomerDeal,
      { id: { $in: [dealId] } },
      undefined,
      { tenantId, organizationId },
    )
    expect(result[0]?.dealTitle).toBe('Secret renewal')
  })

  it('returns a null deal title and skips the deal lookup without customers.deals.view', async () => {
    const userHasAllFeatures = jest.fn(async () => false)
    const result = await hydrateCanonicalInteractions({
      em: { find: jest.fn() } as unknown as EntityManager,
      container: { resolve: jest.fn(() => ({ userHasAllFeatures })) },
      auth: { tenantId, orgId: organizationId, sub: 'user-1' },
      selectedOrganizationId: organizationId,
      interactions: [makeInteraction()],
    })

    expect(userHasAllFeatures).toHaveBeenCalledWith('user-1', ['customers.deals.view'], { tenantId, organizationId })
    expect(mockFindWithDecryption).not.toHaveBeenCalledWith(
      expect.anything(),
      CustomerDeal,
      expect.anything(),
      expect.anything(),
      expect.anything(),
    )
    expect(result[0]?.dealTitle).toBeNull()
    expect(result[0]?.dealId).toBe(dealId)
  })
})
