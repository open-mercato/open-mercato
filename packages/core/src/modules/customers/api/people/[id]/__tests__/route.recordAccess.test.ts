/** @jest-environment node */

import { createRecordAccessFixture, type RecordAccessFixture } from '@open-mercato/shared/lib/access/__fixtures__/recordAccessFixture'

const mockGetAuthFromRequest = jest.fn()
const mockResolveOrganizationScopeForRequest = jest.fn()
const mockResolveCustomerInteractionFeatureFlags = jest.fn()
const mockFindOneWithDecryption = jest.fn()
const mockFindWithDecryption = jest.fn()
const mockIsOrganizationReadAccessAllowed = jest.fn()

let mockFixture: RecordAccessFixture | null = null

const mockEm = {
  findOne: jest.fn(),
  find: jest.fn(),
  count: jest.fn(),
  createQueryBuilder: jest.fn(() => ({
    select: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
  })),
}

const mockContainer = {
  resolve: jest.fn((token: string) => {
    if (token === 'em') return mockEm
    if (token === 'accessScopeQueryHook') return mockFixture?.queryHook ?? null
    if (token === 'accessScopeFieldHook') return mockFixture?.fieldHook ?? null
    if (token === 'queryEngine') return { query: jest.fn(async () => ({ items: [] })) }
    if (token === 'rbacService') return {
      getGrantedFeatures: async () => ['customers.*'],
      userHasAllFeatures: async () => true,
    }
    return null
  }),
}

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn((request: Request) => mockGetAuthFromRequest(request)),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => mockContainer),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn((args: unknown) => mockResolveOrganizationScopeForRequest(args)),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScopeGuard', () => ({
  isOrganizationReadAccessAllowed: jest.fn((...args: unknown[]) => mockIsOrganizationReadAccessAllowed(...args)),
}))

jest.mock('../../../../lib/interactionFeatureFlags', () => ({
  resolveCustomerInteractionFeatureFlags: jest.fn((...args: unknown[]) => mockResolveCustomerInteractionFeatureFlags(...args)),
}))

jest.mock('@open-mercato/shared/lib/crud/custom-fields', () => ({
  loadCustomFieldValues: jest.fn(async () => ({})),
}))

jest.mock('../../../../lib/customFieldRouting', () => ({
  resolvePersonCustomFieldRouting: jest.fn(async () => new Map()),
  mergePersonCustomFieldValues: jest.fn(() => ({})),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn((...args: unknown[]) => mockFindWithDecryption(...args)),
  findOneWithDecryption: jest.fn((...args: unknown[]) => mockFindOneWithDecryption(...args)),
}))

jest.mock('../../../../lib/interactionReadModel', () => ({
  hydrateCanonicalInteractions: jest.fn(async () => []),
}))

jest.mock('../../../../lib/personCompanies', () => ({
  loadPersonCompanyLinks: jest.fn(async () => []),
  summarizePersonCompanies: jest.fn(() => []),
}))

const EXISTING_ID = '2408107d-0000-4000-8000-0000000000aa'
const NON_EXISTENT_ID = '9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d'

function buildPerson(id: string) {
  const createdAt = new Date('2026-04-10T08:00:00.000Z')
  return {
    id,
    kind: 'person',
    deletedAt: null,
    tenantId: 'tenant-1',
    organizationId: 'org-1',
    displayName: 'Ada Lovelace',
    description: null,
    ownerUserId: null,
    primaryEmail: null,
    primaryPhone: null,
    status: null,
    lifecycleStage: null,
    source: null,
    temperature: null,
    renewalQuarter: null,
    nextInteractionAt: null,
    nextInteractionName: null,
    nextInteractionRefId: null,
    nextInteractionIcon: null,
    nextInteractionColor: null,
    isActive: true,
    createdAt,
    updatedAt: createdAt,
  }
}

async function callDetail(id: string) {
  const { GET } = await import('../route')
  const response = await GET(
    new Request(`http://localhost/api/customers/people/${id}`),
    { params: { id } },
  )
  const body = await response.json()
  return { status: response.status, body }
}

describe('GET /api/customers/people/[id] — record access', () => {
  beforeEach(() => {
    jest.resetModules()
    mockFixture = null
    mockFindOneWithDecryption.mockReset()
    mockFindWithDecryption.mockReset()
    mockFindWithDecryption.mockResolvedValue([])
    mockEm.count.mockResolvedValue(0)
    mockEm.find.mockResolvedValue([])
    mockGetAuthFromRequest.mockResolvedValue({ sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1', isApiKey: false })
    mockResolveOrganizationScopeForRequest.mockResolvedValue({ filterIds: ['org-1'], selectedId: 'org-1', tenantId: 'tenant-1' })
    mockResolveCustomerInteractionFeatureFlags.mockResolvedValue({ unified: false })
    mockIsOrganizationReadAccessAllowed.mockReturnValue(true)
    mockFindOneWithDecryption.mockImplementation(async (_em: unknown, _entity: unknown, where: Record<string, unknown>) =>
      where?.id === EXISTING_ID ? buildPerson(EXISTING_ID) : null,
    )
  })

  it('answers the not-found response when the provider denies the record', async () => {
    mockFixture = createRecordAccessFixture({
      decisions: { 'customers:customer_entity': { kind: 'deny', reason: 'not-shared' } },
    })

    const denied = await callDetail(EXISTING_ID)
    const missing = await callDetail(NON_EXISTENT_ID)

    expect(denied.status).toBe(404)
    expect(denied.body).toEqual({ error: 'Person not found' })
    expect(denied.body).toEqual(missing.body)
    expect(mockFixture.decideCalls[0]?.subject).toMatchObject({ kind: 'principal', userId: 'user-1', tenantId: 'tenant-1' })
    expect(mockFindWithDecryption).not.toHaveBeenCalled()
  })

  async function callDetailWithOwner() {
    const { User } = await import('@open-mercato/core/modules/auth/data/entities')
    mockFindOneWithDecryption.mockImplementation(async (_em: unknown, _entity: unknown, where: Record<string, unknown>) =>
      where?.id === EXISTING_ID ? { ...buildPerson(EXISTING_ID), ownerUserId: 'owner-1' } : null,
    )
    mockFindWithDecryption.mockImplementation(async (_em: unknown, entity: unknown) =>
      entity === User ? [{ id: 'owner-1', tenantId: 'tenant-1', name: 'Olivia Owner', email: 'olivia@example.com' }] : [],
    )
    return callDetail(EXISTING_ID)
  }

  it('returns the owner when the field hook leaves the owner field visible', async () => {
    mockFixture = createRecordAccessFixture({
      fieldLevels: { 'customers:customer_entity': { primaryEmail: 'hidden' } },
    })

    const { status, body } = await callDetailWithOwner()

    expect(status).toBe(200)
    expect(body.owner).toEqual({ id: 'owner-1', name: 'Olivia Owner', email: 'olivia@example.com' })
  })

  it.each(['hidden', 'masked'] as const)('omits the owner when the field hook makes the owner field %s', async (level) => {
    mockFixture = createRecordAccessFixture({
      fieldLevels: { 'customers:customer_entity': { ownerUserId: level } },
    })

    const { status, body } = await callDetailWithOwner()

    expect(status).toBe(200)
    expect(body.owner).toBeNull()
    expect(JSON.stringify(body)).not.toContain('Olivia Owner')
    expect(JSON.stringify(body)).not.toContain('olivia@example.com')
  })
})
