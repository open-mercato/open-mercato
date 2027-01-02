const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const USER_ID = '33333333-3333-4333-8333-333333333333'
const GROUP_ID = '44444444-4444-4444-8444-444444444444'
const TERMS_ID = '55555555-5555-4555-8555-555555555555'

const runRouteMutationGuardsMock = jest.fn()

const reportErrorMock = jest.fn()

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: (...args: unknown[]) => reportErrorMock(...args) }),
}))
jest.mock('@open-mercato/shared/lib/auth/server', () => ({ getAuthFromRequest: jest.fn() }))
jest.mock('@open-mercato/shared/lib/di/container', () => ({ createRequestContainer: jest.fn() }))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))
const announceTermsUpdatedMock = jest.fn(async (..._args: unknown[]) => {})
jest.mock('../../../../../lib/groupEvents', () => ({
  announceCustomerGroupTermsUpdated: (...args: unknown[]) => announceTermsUpdatedMock(...args),
}))
const isPriceKindInTenantMock = jest.fn(async (..._args: unknown[]) => true)
jest.mock('../../../../../lib/priceKindScope', () => ({
  isPriceKindInTenant: (...args: unknown[]) => isPriceKindInTenantMock(...args),
}))
const resolveOrganizationScopeMock = jest.fn(async (): Promise<unknown> => null)
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: (...args: unknown[]) => resolveOrganizationScopeMock(...(args as [])),
}))
const resolveTermsMock = jest.fn()
jest.mock('@open-mercato/shared/lib/crud/route-mutation-guard', () => ({
  runRouteMutationGuards: (...args: unknown[]) => runRouteMutationGuardsMock(...args),
}))

import { GET, PUT } from '../route'
import { upsertCustomerGroupTerms, type TermsWriteInput } from '../../../../../commands/groupTerms'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import type { ResolvedTerms } from '../../../../../services/customerGroupsService'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { CustomerGroup, CustomerGroupTerms } from '../../../../../data/entities'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'

const mockAuth = getAuthFromRequest as jest.MockedFunction<typeof getAuthFromRequest>
const mockContainer = createRequestContainer as jest.MockedFunction<typeof createRequestContainer>

function routeCtx() {
  return { params: Promise.resolve({ id: GROUP_ID }) } as never
}

function jsonRequest(body: unknown, headers: Record<string, string> = {}) {
  return new Request('http://localhost/api/customer-groups/x/terms', {
    method: 'PUT',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  })
}

type FakeEmOptions = {
  group?: Partial<CustomerGroup> | null
  terms?: Partial<CustomerGroupTerms> | null
}

function createFakeEm({ group = null, terms = null, sourceGroups = [] }: FakeEmOptions & { sourceGroups?: Partial<CustomerGroup>[] }) {
  const findOne = jest.fn(async (entity: unknown) => {
    if (entity === CustomerGroup) return group
    if (entity === CustomerGroupTerms) return terms
    return null
  })
  const create = jest.fn((_entity: unknown, data: Record<string, unknown>) => ({
    id: TERMS_ID,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    ...data,
  }))
  const persist = jest.fn()
  const flush = jest.fn(async () => {})
  const find = jest.fn(async () => sourceGroups)
  const em: Record<string, unknown> = {
    findOne, find, create, persist, flush, assign: Object.assign,
    getConnection: () => ({ execute: async () => [{ deleted_at: null }] }),
    getTransactionContext: () => undefined,
  }
  em.fork = () => em
  return em as unknown as {
    findOne: typeof findOne
    create: typeof create
    persist: typeof persist
    flush: typeof flush
  }
}

function setupContainer(em: unknown) {
  mockContainer.mockResolvedValue({
    resolve: (name: string) => {
      if (name === 'em') return em
      if (name === 'dataEngine') return undefined
      if (name === 'commandBus') return {
        execute: async (id: string, { input, ctx }: { input: TermsWriteInput; ctx: CommandRuntimeContext }) => {
          expect(id).toBe(upsertCustomerGroupTerms.id)
          const result = await upsertCustomerGroupTerms.execute(input, ctx)
          const metadata = await upsertCustomerGroupTerms.buildLog!({ input, ctx, result, snapshots: {} })
          return { result, logEntry: { ...metadata, id: TERMS_ID, undoToken: 'terms-undo', commandId: id } }
        },
      }
      if (name === 'customerGroupsService') return { resolveTerms: resolveTermsMock }
      throw new Error(`unexpected resolve: ${name}`)
    },
  } as never)
}

const existingGroup: Partial<CustomerGroup> = {
  id: GROUP_ID,
  tenantId: TENANT_ID,
  organizationId: ORG_ID,
  code: 'wholesale',
  name: 'Wholesale',
  deletedAt: null,
}

const existingTerms: Partial<CustomerGroupTerms> = {
  id: TERMS_ID,
  groupId: GROUP_ID,
  tenantId: TENANT_ID,
  organizationId: ORG_ID,
  priceKindId: null,
  paymentTermsDays: 30,
  allowPurchaseOnAccount: true,
  defaultCreditLimit: '1500.00',
  creditCurrencyCode: 'USD',
  approvalRequiredAbove: null,
  minOrderValue: null,
  metadata: null,
  createdAt: new Date('2025-01-01T00:00:00.000Z'),
  updatedAt: new Date('2025-06-01T00:00:00.000Z'),
}

const oldOriginalEnv = process.env.OM_OPTIMISTIC_LOCK

function tenantDefaultResolvedTerms(): ResolvedTerms {
  return {
    priceKindId: null,
    paymentTermsDays: null,
    allowPurchaseOnAccount: false,
    approvalRequiredAbove: null,
    minOrderValue: null,
    approvalPolicy: 'buyer',
    termsCurrencyCode: null,
    allowQuoteRequests: false,
    requiresPoNumber: false,
    sources: {
      priceKindId: null,
      paymentTermsDays: null,
      allowPurchaseOnAccount: null,
      approvalRequiredAbove: null,
      minOrderValue: null,
      approvalPolicy: null,
      termsCurrencyCode: null,
      allowQuoteRequests: null,
      requiresPoNumber: null,
    },
  }
}

beforeEach(() => {
  jest.clearAllMocks()
  resolveOrganizationScopeMock.mockResolvedValue({
    selectedId: ORG_ID,
    filterIds: [ORG_ID],
    allowedIds: null,
    tenantId: TENANT_ID,
  })
  resolveTermsMock.mockResolvedValue(tenantDefaultResolvedTerms())
  process.env.OM_OPTIMISTIC_LOCK = 'all'
  mockAuth.mockResolvedValue({ sub: USER_ID, tenantId: TENANT_ID, orgId: ORG_ID } as never)
  runRouteMutationGuardsMock.mockResolvedValue({
    ok: true,
    modifiedPayload: undefined,
    runAfterSuccess: jest.fn(async () => {}),
  })
})

afterAll(() => {
  process.env.OM_OPTIMISTIC_LOCK = oldOriginalEnv
})

describe('GET /api/customer-groups/[id]/terms', () => {
  it('returns 404 when the group does not exist', async () => {
    setupContainer(createFakeEm({ group: null }))

    const res = await GET(new Request('http://localhost/api/customer-groups/x/terms'), routeCtx())
    expect(res.status).toBe(404)
  })

  it('returns { terms: null } when the group has no terms row (inheriting)', async () => {
    setupContainer(createFakeEm({ group: existingGroup, terms: null }))

    const res = await GET(new Request('http://localhost/api/customer-groups/x/terms'), routeCtx())
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.terms).toBeNull()
    expect(body.inherited.approvalPolicy).toEqual({ value: 'buyer', source: 'tenant_default', sourceGroup: null })
    expect(resolveTermsMock).toHaveBeenCalledWith({
      customerId: null,
      tenantId: TENANT_ID,
      groupIds: [],
      organizationId: ORG_ID,
    })
  })

  it('returns the values a child group inherits from its parent chain and the base currency', async () => {
    const parentId = '66666666-6666-4666-8666-666666666666'
    resolveTermsMock.mockResolvedValue({
      ...tenantDefaultResolvedTerms(),
      approvalPolicy: 'merchant',
      approvalRequiredAbove: 500,
      termsCurrencyCode: 'PLN',
      sources: {
        ...tenantDefaultResolvedTerms().sources,
        approvalPolicy: parentId,
        approvalRequiredAbove: parentId,
        termsCurrencyCode: 'base_currency',
      },
    })
    setupContainer(
      createFakeEm({
        group: { ...existingGroup, parentId },
        terms: null,
        sourceGroups: [{ id: parentId, code: 'parent', name: 'Parent group' }],
      }),
    )

    const res = await GET(new Request('http://localhost/api/customer-groups/x/terms'), routeCtx())
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(resolveTermsMock).toHaveBeenCalledWith(expect.objectContaining({ groupIds: [parentId] }))
    expect(body.inherited.approvalPolicy).toEqual({
      value: 'merchant',
      source: 'group',
      sourceGroup: { id: parentId, code: 'parent', name: 'Parent group' },
    })
    expect(body.inherited.approvalRequiredAbove.value).toBe(500)
    expect(body.inherited.termsCurrencyCode).toEqual({ value: 'PLN', source: 'base_currency', sourceGroup: null })
    expect(body.inherited.requiresPoNumber).toEqual({ value: false, source: 'tenant_default', sourceGroup: null })
  })

  it('returns the serialized terms row when one exists', async () => {
    setupContainer(createFakeEm({ group: existingGroup, terms: existingTerms }))

    const res = await GET(new Request('http://localhost/api/customer-groups/x/terms'), routeCtx())
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.terms).toMatchObject({
      id: TERMS_ID,
      groupId: GROUP_ID,
      paymentTermsDays: 30,
      allowPurchaseOnAccount: true,
      defaultCreditLimit: 1500,
      defaultCreditLimitExact: '1500',
      creditCurrencyCode: 'USD',
      approvalRequiredAboveExact: null,
      updatedAt: '2025-06-01T00:00:00.000Z',
    })
  })

  it('returns money fields beyond float precision as exact string siblings', async () => {
    setupContainer(
      createFakeEm({
        group: existingGroup,
        terms: {
          ...existingTerms,
          defaultCreditLimit: '12345678901234567.123456789',
          minOrderValue: '0.000000000000000001',
        },
      }),
    )

    const res = await GET(new Request('http://localhost/api/customer-groups/x/terms'), routeCtx())
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.terms.defaultCreditLimitExact).toBe('12345678901234567.123456789')
    expect(body.terms.minOrderValueExact).toBe('0.000000000000000001')
  })
})

describe('PUT /api/customer-groups/[id]/terms', () => {
  it('returns 404 when the group does not exist', async () => {
    setupContainer(createFakeEm({ group: null }))

    const res = await PUT(jsonRequest({ paymentTermsDays: 10 }), routeCtx())
    expect(res.status).toBe(404)
    expect(runRouteMutationGuardsMock).not.toHaveBeenCalled()
  })

  it('creates a terms row when none exists yet (no lock check needed)', async () => {
    const em = createFakeEm({ group: existingGroup, terms: null })
    setupContainer(em)

    const res = await PUT(
      jsonRequest({ paymentTermsDays: 15, allowPurchaseOnAccount: true, defaultCreditLimit: 2000 }),
      routeCtx(),
    )

    expect(res.status).toBe(200)
    expect(em.create).toHaveBeenCalledWith(
      CustomerGroupTerms,
      expect.objectContaining({
        groupId: GROUP_ID,
        tenantId: TENANT_ID,
        paymentTermsDays: 15,
        allowPurchaseOnAccount: true,
        defaultCreditLimit: '2000',
      }),
    )
    expect(em.persist).toHaveBeenCalled()
    expect(em.flush).toHaveBeenCalled()
    expect(runRouteMutationGuardsMock).toHaveBeenCalledWith(
      expect.objectContaining({
        auth: { userId: USER_ID, tenantId: TENANT_ID, organizationId: ORG_ID },
        input: expect.objectContaining({
          resourceKind: 'customer_groups:customer_group_terms',
          resourceId: GROUP_ID,
          operation: 'create',
        }),
      }),
    )
    const body = await res.json()
    expect(body.terms.id).toBe(TERMS_ID)
    expect(res.headers.get('x-om-operation')).toContain('terms-undo')
  })

  it('updates only the submitted fields on an existing row', async () => {
    const em = createFakeEm({ group: existingGroup, terms: { ...existingTerms } })
    setupContainer(em)

    const res = await PUT(
      jsonRequest(
        { paymentTermsDays: 45 },
        { [OPTIMISTIC_LOCK_HEADER_NAME]: existingTerms.updatedAt!.toISOString() },
      ),
      routeCtx(),
    )

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.terms.paymentTermsDays).toBe(45)
    // Untouched fields survive the partial update.
    expect(body.terms.creditCurrencyCode).toBe('USD')
    expect(body.terms.defaultCreditLimit).toBe(1500)
    expect(em.create).not.toHaveBeenCalled()
    expect(runRouteMutationGuardsMock).toHaveBeenCalledWith(
      expect.objectContaining({
        input: expect.objectContaining({
          resourceKind: 'customer_groups:customer_group_terms',
          resourceId: TERMS_ID,
          operation: 'update',
        }),
      }),
    )
  })

  // Release 5 (D-R5-1/D-R5-4/D-R5-20/D-R5-28): `approvalPolicy`/`termsCurrencyCode`/
  // `allowQuoteRequests`/`requiresPoNumber` are accepted by the zod schema
  // (`customerGroupTermsBaseShape`) and persisted on `CustomerGroupTerms`, but the
  // route's own `toEntityData`/`applyTermsUpdate`/`serializeTerms` never read or wrote
  // them — a PUT accepted the four fields (the body schema is `.passthrough()`) and
  // returned 200, but silently discarded them, and a follow-up GET always answered
  // null regardless of what was sent.
  it('persists and round-trips the four Release 5 terms fields on create and update', async () => {
    const em = createFakeEm({ group: existingGroup, terms: null })
    setupContainer(em)

    const createRes = await PUT(
      jsonRequest({
        approvalPolicy: 'both',
        termsCurrencyCode: 'PLN',
        allowQuoteRequests: false,
        requiresPoNumber: true,
      }),
      routeCtx(),
    )

    expect(createRes.status).toBe(200)
    expect(em.create).toHaveBeenCalledWith(
      CustomerGroupTerms,
      expect.objectContaining({
        approvalPolicy: 'both',
        termsCurrencyCode: 'PLN',
        allowQuoteRequests: false,
        requiresPoNumber: true,
      }),
    )
    const createBody = await createRes.json()
    expect(createBody.terms.approvalPolicy).toBe('both')
    expect(createBody.terms.termsCurrencyCode).toBe('PLN')
    expect(createBody.terms.allowQuoteRequests).toBe(false)
    expect(createBody.terms.requiresPoNumber).toBe(true)

    const em2 = createFakeEm({
      group: existingGroup,
      terms: { ...existingTerms, approvalPolicy: 'both', termsCurrencyCode: 'PLN', allowQuoteRequests: false, requiresPoNumber: true },
    })
    setupContainer(em2)
    const updateRes = await PUT(
      jsonRequest(
        { approvalPolicy: 'merchant', allowQuoteRequests: true },
        { [OPTIMISTIC_LOCK_HEADER_NAME]: existingTerms.updatedAt!.toISOString() },
      ),
      routeCtx(),
    )
    expect(updateRes.status).toBe(200)
    const updateBody = await updateRes.json()
    expect(updateBody.terms.approvalPolicy).toBe('merchant')
    expect(updateBody.terms.allowQuoteRequests).toBe(true)
    // Untouched fields survive the partial update.
    expect(updateBody.terms.termsCurrencyCode).toBe('PLN')
    expect(updateBody.terms.requiresPoNumber).toBe(true)
  })

  it('clears allowPurchaseOnAccount back to inheriting when the update sends null', async () => {
    const em = createFakeEm({ group: existingGroup, terms: { ...existingTerms } })
    setupContainer(em)

    const res = await PUT(
      jsonRequest(
        { allowPurchaseOnAccount: null },
        { [OPTIMISTIC_LOCK_HEADER_NAME]: existingTerms.updatedAt!.toISOString() },
      ),
      routeCtx(),
    )

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.terms.allowPurchaseOnAccount).toBeNull()
    expect(body.terms.paymentTermsDays).toBe(30)
  })

  it('creates a terms row that leaves allowPurchaseOnAccount unset when it is omitted', async () => {
    const em = createFakeEm({ group: existingGroup, terms: null })
    setupContainer(em)

    const res = await PUT(jsonRequest({ paymentTermsDays: 15 }), routeCtx())

    expect(res.status).toBe(200)
    expect(em.create).toHaveBeenCalledWith(
      CustomerGroupTerms,
      expect.objectContaining({ paymentTermsDays: 15, allowPurchaseOnAccount: null }),
    )
  })

  it('409s on a stale optimistic-lock token against an existing row', async () => {
    const em = createFakeEm({ group: existingGroup, terms: { ...existingTerms } })
    setupContainer(em)

    const res = await PUT(
      jsonRequest(
        { paymentTermsDays: 45 },
        { [OPTIMISTIC_LOCK_HEADER_NAME]: '2020-01-01T00:00:00.000Z' },
      ),
      routeCtx(),
    )

    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body.code).toBe('optimistic_lock_conflict')
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('does not require a lock token on first creation', async () => {
    const em = createFakeEm({ group: existingGroup, terms: null })
    setupContainer(em)

    const res = await PUT(jsonRequest({ paymentTermsDays: 5 }), routeCtx())

    expect(res.status).toBe(200)
    expect(em.flush).toHaveBeenCalled()
  })

  it('409s a first-save lock token when another editor already created the row (#7078)', async () => {
    const em = createFakeEm({ group: existingGroup, terms: { ...existingTerms } })
    setupContainer(em)

    const res = await PUT(
      jsonRequest(
        { paymentTermsDays: 42 },
        { [OPTIMISTIC_LOCK_HEADER_NAME]: '1970-01-01T00:00:00.000Z' },
      ),
      routeCtx(),
    )

    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body.code).toBe('optimistic_lock_conflict')
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('creates the row when a first-save lock token finds no row yet', async () => {
    const em = createFakeEm({ group: existingGroup, terms: null })
    setupContainer(em)

    const res = await PUT(
      jsonRequest(
        { paymentTermsDays: 41 },
        { [OPTIMISTIC_LOCK_HEADER_NAME]: '1970-01-01T00:00:00.000Z' },
      ),
      routeCtx(),
    )

    expect(res.status).toBe(200)
    expect(em.flush).toHaveBeenCalled()
  })

  it('returns the guard response when a mutation guard blocks the write', async () => {
    setupContainer(createFakeEm({ group: existingGroup, terms: null }))
    const blockedResponse = Response.json({ error: 'blocked' }, { status: 422 })
    runRouteMutationGuardsMock.mockResolvedValueOnce({
      ok: false,
      errorStatus: 422,
      errorBody: { error: 'blocked' },
      response: blockedResponse,
    })

    const res = await PUT(jsonRequest({ paymentTermsDays: 5 }), routeCtx())
    expect(res).toBe(blockedResponse)
  })
  it('stores and returns an assortment scope on create', async () => {
    const CATEGORY_ID = '77777777-7777-4777-8777-777777777777'
    const em = createFakeEm({ group: existingGroup, terms: null })
    setupContainer(em)

    const res = await PUT(jsonRequest({ assortmentScope: { categoryIds: [CATEGORY_ID] } }), routeCtx())

    expect(res.status).toBe(200)
    expect(em.create).toHaveBeenCalledWith(
      CustomerGroupTerms,
      expect.objectContaining({ assortmentScope: { categoryIds: [CATEGORY_ID] } }),
    )
    const body = await res.json()
    expect(body.terms.assortmentScope).toEqual({ categoryIds: [CATEGORY_ID] })
  })

  it('clears the assortment scope on update and keeps it when omitted', async () => {
    const TAG_ID = '88888888-8888-4888-8888-888888888888'
    const lockHeader = { [OPTIMISTIC_LOCK_HEADER_NAME]: existingTerms.updatedAt!.toISOString() }
    setupContainer(createFakeEm({ group: existingGroup, terms: { ...existingTerms, assortmentScope: { tagIds: [TAG_ID] } } }))

    const keptRes = await PUT(jsonRequest({ paymentTermsDays: 45 }, lockHeader), routeCtx())
    expect((await keptRes.json()).terms.assortmentScope).toEqual({ tagIds: [TAG_ID] })

    setupContainer(createFakeEm({ group: existingGroup, terms: { ...existingTerms, assortmentScope: { tagIds: [TAG_ID] } } }))
    const clearedRes = await PUT(jsonRequest({ assortmentScope: null }, lockHeader), routeCtx())
    expect(clearedRes.status).toBe(200)
    expect((await clearedRes.json()).terms.assortmentScope).toBeNull()
  })

  it('answers 400 for an assortment scope carrying allOf', async () => {
    const em = createFakeEm({ group: existingGroup, terms: null })
    setupContainer(em)

    const res = await PUT(jsonRequest({ assortmentScope: { allOf: [{ categoryIds: [] }] } }), routeCtx())

    expect(res.status).toBe(400)
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('answers 400 for a non-uuid priceKindId without querying the price kind', async () => {
    const em = createFakeEm({ group: existingGroup, terms: null })
    setupContainer(em)

    const res = await PUT(jsonRequest({ priceKindId: 'abc' }), routeCtx())

    expect(res.status).toBe(400)
    expect(isPriceKindInTenantMock).not.toHaveBeenCalled()
    expect(em.flush).not.toHaveBeenCalled()
    expect(reportErrorMock).not.toHaveBeenCalled()
  })

  it('answers 400 for a price kind outside the tenant after validation', async () => {
    const PRICE_KIND_ID = '66666666-6666-4666-8666-666666666666'
    isPriceKindInTenantMock.mockResolvedValueOnce(false)
    const em = createFakeEm({ group: existingGroup, terms: null })
    setupContainer(em)

    const res = await PUT(jsonRequest({ priceKindId: PRICE_KIND_ID }), routeCtx())

    expect(res.status).toBe(400)
    expect(isPriceKindInTenantMock).toHaveBeenCalledWith(em, PRICE_KIND_ID, TENANT_ID)
    expect(em.flush).not.toHaveBeenCalled()
    expect(announceTermsUpdatedMock).not.toHaveBeenCalled()
  })

  it('announces the terms change once the write committed', async () => {
    const em = createFakeEm({ group: existingGroup, terms: { ...existingTerms } })
    setupContainer(em)

    const res = await PUT(
      jsonRequest({ paymentTermsDays: 45 }, { [OPTIMISTIC_LOCK_HEADER_NAME]: existingTerms.updatedAt!.toISOString() }),
      routeCtx(),
    )

    expect(res.status).toBe(200)
    expect(announceTermsUpdatedMock).toHaveBeenCalledTimes(1)
    expect(announceTermsUpdatedMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ id: TERMS_ID, groupId: GROUP_ID, tenantId: TENANT_ID }),
    )
    expect(em.flush.mock.invocationCallOrder[0]).toBeLessThan(announceTermsUpdatedMock.mock.invocationCallOrder[0])
  })

  it('still answers 200 and reports it when announcing a committed write fails', async () => {
    setupContainer(createFakeEm({ group: existingGroup, terms: { ...existingTerms } }))
    const failure = new Error('cache unavailable')
    announceTermsUpdatedMock.mockRejectedValueOnce(failure)

    const res = await PUT(
      jsonRequest({ paymentTermsDays: 45 }, { [OPTIMISTIC_LOCK_HEADER_NAME]: existingTerms.updatedAt!.toISOString() }),
      routeCtx(),
    )

    expect(res.status).toBe(200)
    expect(reportErrorMock).toHaveBeenCalledWith(
      failure,
      expect.objectContaining({ module: 'customer_groups', code: 'customer_groups.terms_announce_failed' }),
    )
  })

  it('undoes a terms edit with exact amounts and invalidates the terms index', async () => {
    const terms = { ...existingTerms, defaultCreditLimit: '9007199254740993.01' }
    const em = createFakeEm({ group: existingGroup, terms })
    const markOrmEntityChange = jest.fn()
    const ctx = {
      container: { resolve: (name: string) => name === 'em' ? em : name === 'dataEngine' ? { markOrmEntityChange } : undefined },
      auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: ORG_ID },
      selectedOrganizationId: ORG_ID,
      organizationScope: null,
      organizationIds: [ORG_ID],
    } as unknown as CommandRuntimeContext
    const input = { groupId: GROUP_ID, observedTermsId: TERMS_ID, payload: { defaultCreditLimit: '1200.23', paymentTermsDays: 15 } }
    const result = await upsertCustomerGroupTerms.execute(input, ctx)
    expect(terms).toMatchObject({ defaultCreditLimit: '1200.23', paymentTermsDays: 15 })
    const log = await upsertCustomerGroupTerms.buildLog!({ input, ctx, result, snapshots: {} })
    await upsertCustomerGroupTerms.undo!({ input, ctx, logEntry: { commandPayload: log?.payload } })
    expect(terms).toMatchObject({ defaultCreditLimit: '9007199254740993.01', paymentTermsDays: 30 })
    expect(markOrmEntityChange).toHaveBeenLastCalledWith(expect.objectContaining({
      action: 'updated', indexer: { entityType: 'customer_groups:customer_group_terms' },
    }))
  })

  it('undoes a first save by retiring the terms row', async () => {
    const em = createFakeEm({ group: existingGroup })
    const ctx = {
      container: { resolve: (name: string) => name === 'em' ? em : undefined },
      auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: ORG_ID },
      selectedOrganizationId: ORG_ID,
      organizationScope: null,
      organizationIds: [ORG_ID],
    } as unknown as CommandRuntimeContext
    const input = { groupId: GROUP_ID, observedTermsId: null, payload: { paymentTermsDays: 15 } }
    const result = await upsertCustomerGroupTerms.execute(input, ctx)
    em.findOne.mockImplementation(async (entity) => entity === CustomerGroupTerms ? result.terms : existingGroup)
    const log = await upsertCustomerGroupTerms.buildLog!({ input, ctx, result, snapshots: {} })
    await upsertCustomerGroupTerms.undo!({ input, ctx, logEntry: { commandPayload: log?.payload } })
    expect(result.terms.deletedAt).toBeInstanceOf(Date)
  })

  it('does not announce a write rejected by the optimistic lock', async () => {
    setupContainer(createFakeEm({ group: existingGroup, terms: { ...existingTerms } }))

    const res = await PUT(
      jsonRequest({ paymentTermsDays: 45 }, { [OPTIMISTIC_LOCK_HEADER_NAME]: '2020-01-01T00:00:00.000Z' }),
      routeCtx(),
    )

    expect(res.status).toBe(409)
    expect(announceTermsUpdatedMock).not.toHaveBeenCalled()
  })

  it('maps a unique violation from a concurrent first save to a 409 conflict, not a 400/500', async () => {
    const em = createFakeEm({ group: existingGroup, terms: null })
    em.flush.mockRejectedValueOnce(
      Object.assign(new Error('duplicate key value violates unique constraint'), {
        code: '23505',
        constraint: 'customer_group_terms_group_unique',
      }),
    )
    setupContainer(em)

    const res = await PUT(jsonRequest({ paymentTermsDays: 5 }), routeCtx())

    expect(res.status).toBe(409)
    const body = await res.json()
    expect(typeof body.error).toBe('string')
    expect(reportErrorMock).not.toHaveBeenCalled()
  })

  it('returns 500 and reports an unexpected write failure', async () => {
    const em = createFakeEm({ group: existingGroup, terms: null })
    const failure = new Error('connection reset')
    em.flush.mockRejectedValueOnce(failure)
    setupContainer(em)

    const res = await PUT(jsonRequest({ paymentTermsDays: 5 }), routeCtx())

    expect(res.status).toBe(500)
    expect(reportErrorMock).toHaveBeenCalledWith(
      failure,
      expect.objectContaining({ module: 'customer_groups', code: 'customer_groups.terms_put_failed' }),
    )
  })

  it('still answers 400 for invalid input without reporting it', async () => {
    setupContainer(createFakeEm({ group: existingGroup, terms: null }))

    const res = await PUT(jsonRequest({ paymentTermsDays: -5 }), routeCtx())

    expect(res.status).toBe(400)
    expect(reportErrorMock).not.toHaveBeenCalled()
  })

  it('rejects with 409 when an org-restricted admin changes terms of a group with out-of-scope members', async () => {
    resolveOrganizationScopeMock.mockResolvedValueOnce({
      selectedId: ORG_ID,
      filterIds: [ORG_ID],
      allowedIds: [ORG_ID],
      tenantId: TENANT_ID,
    })
    const em = createFakeEm({ group: existingGroup, terms: null }) as unknown as Record<string, unknown> & { flush: jest.Mock }
    em.getConnection = () => ({
      execute: jest.fn(async (sql: string) => {
        if (sql.includes('to_regclass')) return [{ present: true }]
        if (sql.includes('for update')) return [{ deleted_at: null }]
        return [{ total: '1' }]
      }),
    })
    setupContainer(em)

    const res = await PUT(
      jsonRequest({ allowPurchaseOnAccount: true, defaultCreditLimit: '100000' }),
      routeCtx(),
    )

    expect(res.status).toBe(409)
    expect(em.flush).not.toHaveBeenCalled()
    expect(announceTermsUpdatedMock).not.toHaveBeenCalled()
  })

  it('rejects with 403 when an org-restricted admin changes terms of the default group', async () => {
    resolveOrganizationScopeMock.mockResolvedValueOnce({
      selectedId: ORG_ID,
      filterIds: [ORG_ID],
      allowedIds: [ORG_ID],
      tenantId: TENANT_ID,
    })
    const em = createFakeEm({ group: { ...existingGroup, isDefault: true }, terms: null }) as unknown as Record<string, unknown> & { flush: jest.Mock }
    em.getConnection = () => ({
      execute: jest.fn(async (sql: string) => {
        if (sql.includes('to_regclass')) return [{ present: true }]
        if (sql.includes('for update')) return [{ deleted_at: null }]
        return [{ total: '0' }]
      }),
    })
    setupContainer(em)

    const res = await PUT(jsonRequest({ paymentTermsDays: 60 }), routeCtx())

    expect(res.status).toBe(403)
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('allows an unrestricted admin with a selected org to change terms even when other orgs have members', async () => {
    resolveOrganizationScopeMock.mockResolvedValueOnce({
      selectedId: ORG_ID,
      filterIds: [ORG_ID],
      allowedIds: null,
      tenantId: TENANT_ID,
    })
    const em = createFakeEm({ group: { ...existingGroup, isDefault: true }, terms: null }) as unknown as Record<string, unknown> & { flush: jest.Mock }
    em.getConnection = () => ({
      execute: jest.fn(async (sql: string) => {
        if (sql.includes('to_regclass')) return [{ present: true }]
        if (sql.includes('for update')) return [{ deleted_at: null }]
        return [{ total: '3' }]
      }),
    })
    setupContainer(em)

    const res = await PUT(jsonRequest({ paymentTermsDays: 60 }), routeCtx())

    expect(res.status).toBe(200)
    expect(em.flush).toHaveBeenCalled()
  })

  it('rejects undoing a terms edit after an out-of-scope member joined the group', async () => {
    const terms = { ...existingTerms }
    const em = createFakeEm({ group: existingGroup, terms }) as unknown as Record<string, unknown> & { flush: jest.Mock }
    let outsideCount = '0'
    em.getConnection = () => ({
      execute: jest.fn(async (sql: string) => {
        if (sql.includes('to_regclass')) return [{ present: true }]
        if (sql.includes('for update')) return [{ deleted_at: null }]
        return [{ total: outsideCount }]
      }),
    })
    const ctx = {
      container: { resolve: (name: string) => (name === 'em' ? em : undefined) },
      auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: ORG_ID },
      selectedOrganizationId: ORG_ID,
      organizationScope: { selectedId: ORG_ID, filterIds: [ORG_ID], allowedIds: [ORG_ID], tenantId: TENANT_ID },
      organizationIds: [ORG_ID],
    } as unknown as CommandRuntimeContext
    const input = { groupId: GROUP_ID, observedTermsId: TERMS_ID, payload: { paymentTermsDays: 15 } }
    const result = await upsertCustomerGroupTerms.execute(input, ctx)
    const log = await upsertCustomerGroupTerms.buildLog!({ input, ctx, result, snapshots: {} })

    outsideCount = '1'
    await expect(
      upsertCustomerGroupTerms.undo!({ input, ctx, logEntry: { commandPayload: log?.payload } }),
    ).rejects.toMatchObject({ status: 409 })
  })
})

describe('GET /api/customer-groups/[id]/terms error reporting', () => {
  it('returns 500 and reports an unexpected read failure', async () => {
    const em = createFakeEm({ group: existingGroup, terms: null })
    const failure = new Error('connection reset')
    em.findOne.mockRejectedValueOnce(failure)
    setupContainer(em)

    const res = await GET(new Request('http://localhost/api/customer-groups/x/terms'), routeCtx())

    expect(res.status).toBe(500)
    expect(reportErrorMock).toHaveBeenCalledWith(
      failure,
      expect.objectContaining({ module: 'customer_groups', code: 'customer_groups.terms_get_failed' }),
    )
  })
})
