/** @jest-environment node */

import { Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery, type DatabaseConnection, type Driver, type QueryResult } from 'kysely'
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
  createQueryBuilder: jest.fn(() => ({ select: () => ({ where: () => ({}) }) })),
  getKysely: jest.fn(),
  getMetadata: jest.fn(),
}

const mockContainer = {
  resolve: jest.fn((token: string) => {
    if (token === 'em') return mockEm
    if (token === 'accessScopeQueryHook') return mockFixture?.queryHook ?? null
    if (token === 'accessScopeFieldHook') return mockFixture?.fieldHook ?? null
    if (token === 'queryEngine') return { query: jest.fn(async () => ({ items: [] })) }
    if (token === 'rbacService') {
      return {
        getGrantedFeatures: jest.fn(async () => ['customers.people.view', 'customers.activities.view', 'customers.interactions.view', 'customers.deals.view']),
        userHasAllFeatures: jest.fn(async () => false),
      }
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

function createIdDatabase(allowedIds: string[]) {
  const connection: DatabaseConnection = {
    async executeQuery<R>(_compiled: CompiledQuery): Promise<QueryResult<R>> {
      return { rows: allowedIds.map((id) => ({ id })) as R[] }
    },
    async *streamQuery() {
      throw new Error('not supported')
    },
  }
  const driver: Driver = {
    async init() {},
    async acquireConnection() { return connection },
    async beginTransaction() {},
    async commitTransaction() {},
    async rollbackTransaction() {},
    async releaseConnection() {},
    async destroy() {},
  }
  return new Kysely<Record<string, Record<string, unknown>>>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (instance) => new PostgresIntrospector(instance),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
}

async function callDetail(id: string, query = '') {
  const { GET } = await import('../route')
  const response = await GET(
    new Request(`http://localhost/api/customers/people/${id}${query}`),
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

  it('filters comments and comment counts through customer_comment record access', async () => {
    const allowedCommentId = '40000000-0000-4000-8000-000000000001'
    const deniedCommentId = '40000000-0000-4000-8000-000000000002'
    const createdAt = new Date('2026-04-10T08:00:00.000Z')
    const commentRows = [
      { id: allowedCommentId, body: 'Own deal note', authorUserId: 'user-1', deal: 'deal-own', createdAt },
      { id: deniedCommentId, body: 'Colleague deal note', authorUserId: 'user-2', deal: 'deal-other', createdAt },
    ]
    mockEm.getMetadata.mockReturnValue({
      find: (name: string) => (name === 'CustomerComment' ? { tableName: 'customer_comments' } : undefined),
      getAll: () => new Map([['CustomerComment', { tableName: 'customer_comments' }]]),
    })
    mockEm.getKysely.mockReturnValue(createIdDatabase([allowedCommentId]))
    mockFindWithDecryption.mockImplementation(async (_em: unknown, entity: { name?: string }) => {
      if (entity?.name === 'CustomerComment') return commentRows
      return []
    })
    mockEm.find.mockImplementation(async (entity: { name?: string }) => {
      if (entity?.name === 'CustomerComment') return commentRows.map((row) => ({ id: row.id }))
      return []
    })
    mockFixture = createRecordAccessFixture({
      decisions: {
        'customers:customer_entity': { kind: 'unrestricted' },
        'customers:customer_comment': { kind: 'terms', terms: [{ op: 'eq', column: 'id', value: allowedCommentId }], fingerprint: 'own-comments' },
      },
    })

    const withComments = await callDetail(EXISTING_ID, '?include=comments')
    expect(withComments.status).toBe(200)
    expect(withComments.body.comments).toEqual([
      expect.objectContaining({ id: allowedCommentId, body: 'Own deal note', dealId: 'deal-own' }),
    ])
    expect(withComments.body.counts.comments).toBe(1)

    const countsOnly = await callDetail(EXISTING_ID)
    expect(countsOnly.status).toBe(200)
    expect(countsOnly.body.counts.comments).toBe(1)
  })

  it('counts only the interactions and deals the caller may read', async () => {
    const [ownId, hiddenId] = ['50000000-0000-4000-8000-000000000001', '50000000-0000-4000-8000-000000000002']
    const occurredAt = new Date('2020-01-01T00:00:00.000Z')
    const tables = new Map([
      ['CustomerInteraction', { tableName: 'customer_interactions' }],
      ['CustomerDeal', { tableName: 'customer_deals' }],
    ])
    mockEm.getMetadata.mockReturnValue({
      find: (name: unknown) => (typeof name === 'string' ? tables.get(name) : undefined),
      getAll: () => tables,
    })
    mockEm.count.mockResolvedValue(2)
    mockEm.find.mockImplementation(async (entity: { name?: string }) => {
      if (entity?.name === 'CustomerInteraction') return [{ id: ownId }, { id: hiddenId }]
      if (entity?.name === 'CustomerDealPersonLink') return [{ deal: { id: ownId } }, { deal: { id: hiddenId } }]
      return []
    })
    mockFindWithDecryption.mockImplementation(async (_em: unknown, entity: { name?: string }) => (
      entity?.name === 'CustomerInteraction'
        ? [{ id: hiddenId, interactionType: 'call', status: 'done', occurredAt, createdAt: occurredAt, deletedAt: null }]
        : []
    ))
    const onlyOwn = { kind: 'terms' as const, terms: [{ op: 'eq' as const, column: 'id', value: ownId }], fingerprint: 'own' }
    mockFixture = createRecordAccessFixture({
      decisions: {
        'customers:customer_entity': { kind: 'unrestricted' },
        'customers:customer_interaction': onlyOwn,
        'customers:customer_deal': onlyOwn,
      },
    })
    mockEm.getKysely.mockReturnValue(createIdDatabase([ownId]))

    const result = await callDetail(EXISTING_ID)
    expect(result.status).toBe(200)
    expect(result.body.counts.interactions).toBe(1)
    expect(result.body.counts.activities).toBe(1)
    expect(result.body.counts.deals).toBe(1)
    const dealLinkCall = mockEm.find.mock.calls.find(([entity]) => (entity as { name?: string }).name === 'CustomerDealPersonLink')
    expect(dealLinkCall?.[1]).toEqual({ person: EXISTING_ID, deal: { deletedAt: null } })
  })
})
