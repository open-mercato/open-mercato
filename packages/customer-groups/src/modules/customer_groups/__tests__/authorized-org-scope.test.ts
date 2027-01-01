/** @jest-environment node */

const getAuthFromRequestMock = jest.fn()
const createRequestContainerMock = jest.fn()
const resolveOrganizationScopeForRequestMock = jest.fn()
const isSelectionRejectedByFeatureScopeMock = jest.fn(() => false)
const runRouteMutationGuardsMock = jest.fn()
const findOneWithDecryptionMock = jest.fn()
const findAndCountWithDecryptionMock = jest.fn()
const findWithDecryptionMock = jest.fn()
const findCustomerInScopeMock = jest.fn()
const scanOrphansMock = jest.fn()
const adoptOrphansMock = jest.fn()
const invalidateCrudCacheMock = jest.fn(async () => {})
const enforceLockMock = jest.fn(async () => {})

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => getAuthFromRequestMock(...args),
}))
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: (...args: unknown[]) => createRequestContainerMock(...args),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: (...args: unknown[]) => resolveOrganizationScopeForRequestMock(...args),
  isSelectionRejectedByFeatureScope: (...args: unknown[]) => isSelectionRejectedByFeatureScopeMock(...args),
}))
jest.mock('@open-mercato/shared/lib/crud/route-mutation-guard', () => ({
  runRouteMutationGuards: (...args: unknown[]) => runRouteMutationGuardsMock(...args),
}))
jest.mock('@open-mercato/shared/lib/crud/optimistic-lock-command', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/crud/optimistic-lock-command'),
  enforceCommandOptimisticLockWithGuards: (...args: unknown[]) => enforceLockMock(...args),
}))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => findOneWithDecryptionMock(...args),
  findAndCountWithDecryption: (...args: unknown[]) => findAndCountWithDecryptionMock(...args),
  findWithDecryption: (...args: unknown[]) => findWithDecryptionMock(...args),
}))
jest.mock('@open-mercato/shared/lib/crud/cache', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/crud/cache'),
  invalidateCrudCache: (...args: unknown[]) => invalidateCrudCacheMock(...args),
}))
jest.mock('../lib/customerScope', () => {
  const actual = jest.requireActual('../lib/customerScope')
  return {
    ...actual,
    findCustomerInScope: (...args: unknown[]) => findCustomerInScopeMock(...args),
  }
})
jest.mock('../lib/reconcile', () => ({
  scanOrphanedCustomerGroupReferences: (...args: unknown[]) => scanOrphansMock(...args),
  adoptOrphanedCustomerGroups: (...args: unknown[]) => adoptOrphansMock(...args),
}))

import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { MoneyColumns } from '@open-mercato/shared/lib/db/moneyColumns'
import type { CrudCtx } from '@open-mercato/shared/lib/crud/factory'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { CustomerCreditAccount, CustomerGroup, CustomerGroupTerms } from '../data/entities'
import {
  assertExplicitBodyScopeMatches,
  resolveAuthorizedMultiOrgScope,
  resolveAuthorizedSingleOrgScope,
  resolveCommandOrganizationId,
  resolveCrudWriteOrganizationScope,
} from '../lib/authorizedOrgScope'
import { creditAccountScopeFromContext } from '../lib/creditAccountScope'
import { approvalOrganizationIdsFromScope, resolveStaffApprovalContext } from '../lib/approvalStaffContext'
import { GET as getTerms, PUT as putTerms } from '../api/customer-groups/[id]/terms/route'
import { POST as postAdjust } from '../api/customer-groups/credit-accounts/[id]/adjust/route'
import { GET as getLedger } from '../api/customer-groups/credit-accounts/[id]/ledger/route'
import { GET as getExplainTerms } from '../api/customer-groups/explain-terms/route'
import { POST as postAdopt } from '../api/customer-groups/reconcile/adopt/route'
import { POST as postReorder } from '../api/customer-groups/reorder/route'
import { GET as getApprovals } from '../api/customer-groups/approvals/route'
import { GET as getApprovalDetail } from '../api/customer-groups/approvals/[id]/route'
import { POST as postApprovalDecide } from '../api/customer-groups/approvals/[id]/decide/route'
import { assertCustomerGroupReplayFeature } from '../commands/writeSupport'

const TENANT_A = '11111111-1111-4111-8111-111111111111'
const TENANT_B = '11111111-1111-4111-8111-222222222222'
const ORG_A = '22222222-2222-4222-8222-111111111111'
const ORG_B = '22222222-2222-4222-8222-222222222222'
const STALE_ORG = '22222222-2222-4222-8222-999999999999'
const USER_ID = '33333333-3333-4333-8333-333333333333'
const GROUP_ID = '44444444-4444-4444-8444-444444444444'
const ACCOUNT_ID = '55555555-5555-4555-8555-555555555555'
const CUSTOMER_ID = '66666666-6666-4666-8666-666666666666'
const APPROVAL_ID = '77777777-7777-4777-8777-777777777777'

const CLEAR_COOKIE_VALUE = 'om_selected_org=; Path=/; Max-Age=0; SameSite=Lax'
const translate = (_key: string, fallback?: string) => fallback ?? _key

const defaultAuth = { sub: USER_ID, tenantId: TENANT_A, orgId: ORG_A, isSuperAdmin: false }

function scopeOrgB(overrides: Record<string, unknown> = {}) {
  return {
    selectedId: ORG_B,
    filterIds: [ORG_B],
    allowedIds: [ORG_B],
    tenantId: TENANT_A,
    ...overrides,
  }
}

function makeCreditAccount(orgId: string = ORG_B): CustomerCreditAccount {
  return Object.assign(new CustomerCreditAccount(), {
    id: ACCOUNT_ID,
    tenantId: TENANT_A,
    organizationId: orgId,
    customerId: CUSTOMER_ID,
    currencyCode: 'EUR',
    creditLimit: Object.assign(new MoneyColumns(), { amount: '1000', currencyCode: 'EUR', currencyDecimalPlaces: 2 }),
    isOnHold: false,
    holdReason: null,
    updatedAt: new Date('2026-12-01T10:00:00.000Z'),
  })
}

async function expectCrudError(promise: Promise<unknown>, status: number, code?: string) {
  try {
    await promise
  } catch (err) {
    expect(isCrudHttpError(err)).toBe(true)
    const httpErr = err as { status: number; body: Record<string, unknown>; headers?: HeadersInit }
    expect(httpErr.status).toBe(status)
    if (code) expect(httpErr.body.code).toBe(code)
    return httpErr
  }
  throw new Error('Expected CrudHttpError')
}

let commandExecuteMock: jest.Mock
let resolveTermsMock: jest.Mock
let resolveGroupsMock: jest.Mock
let decideApprovalMock: jest.Mock
let emFindOneMock: jest.Mock

beforeEach(() => {
  jest.clearAllMocks()
  isSelectionRejectedByFeatureScopeMock.mockReturnValue(false)
  getAuthFromRequestMock.mockResolvedValue(defaultAuth)
  resolveOrganizationScopeForRequestMock.mockResolvedValue(scopeOrgB())
  runRouteMutationGuardsMock.mockResolvedValue({
    ok: true,
    modifiedPayload: undefined,
    runAfterSuccess: jest.fn(async () => {}),
  })
  commandExecuteMock = jest.fn(async () => ({
    result: {
      terms: {
        id: GROUP_ID,
        groupId: GROUP_ID,
        organizationId: ORG_B,
        tenantId: TENANT_A,
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
        updatedAt: new Date('2026-01-01T00:00:00.000Z'),
      },
      entry: {
        entryId: APPROVAL_ID,
        creditAccountId: ACCOUNT_ID,
        entryType: 'adjust',
        amount: { amount: '10', currencyCode: 'EUR' },
        balanceAfter: { amount: '10', currencyCode: 'EUR' },
        idempotencyKey: 'adjust:auto:1',
        relatedEntryId: null,
        linkedOrderId: null,
      },
    },
    logEntry: null,
  }))
  resolveTermsMock = jest.fn(async () => ({
    priceKindId: null,
    paymentTermsDays: 30,
    allowPurchaseOnAccount: true,
    approvalRequiredAbove: null,
    minOrderValue: null,
    termsCurrencyCode: 'EUR',
    approvalPolicy: 'buyer',
    allowQuoteRequests: false,
    requiresPoNumber: false,
    sources: {
      priceKindId: null,
      paymentTermsDays: null,
      allowPurchaseOnAccount: null,
      approvalRequiredAbove: null,
      minOrderValue: null,
      termsCurrencyCode: null,
      approvalPolicy: null,
      allowQuoteRequests: null,
      requiresPoNumber: null,
    },
  }))
  resolveGroupsMock = jest.fn(async () => ({ groupIds: [], groups: [] }))
  decideApprovalMock = jest.fn()
  emFindOneMock = jest.fn(async (entity: unknown) => {
    if (entity === CustomerGroup) {
      return { id: GROUP_ID, tenantId: TENANT_A, organizationId: null, code: 'vip', name: 'VIP', parentId: null, deletedAt: null }
    }
    if (entity === CustomerGroupTerms) return null
    return null
  })
  const em: Record<string, unknown> = {
    findOne: emFindOneMock,
    find: jest.fn(async () => []),
    count: jest.fn(async () => 0),
    getConnection: () => ({ execute: jest.fn(async () => [{ now: new Date('2026-12-01T00:00:00.000Z') }]) }),
    getTransactionContext: () => undefined,
  }
  em.fork = () => em
  createRequestContainerMock.mockResolvedValue({
    resolve: (name: string) => {
      if (name === 'em') return em
      if (name === 'commandBus') return { execute: commandExecuteMock }
      if (name === 'customerGroupsService') return { resolveTerms: resolveTermsMock, resolveGroups: resolveGroupsMock }
      if (name === 'customerPurchaseApprovalService') return { decideApproval: decideApprovalMock }
      return undefined
    },
  })
  findOneWithDecryptionMock.mockResolvedValue(makeCreditAccount(ORG_B))
  findAndCountWithDecryptionMock.mockResolvedValue([[], 0])
  findWithDecryptionMock.mockResolvedValue([])
  findCustomerInScopeMock.mockResolvedValue({ organizationId: ORG_B })
  scanOrphansMock.mockResolvedValue([])
  adoptOrphansMock.mockResolvedValue([])
})

describe('authorizedOrgScope helpers', () => {
  it('enforces 401/400/403/422 and never falls back to raw auth.orgId in resolveAuthorizedSingleOrgScope', async () => {
    await expectCrudError(
      resolveAuthorizedSingleOrgScope({ scope: scopeOrgB(), auth: null, translate }),
      401,
    )
    await expectCrudError(
      resolveAuthorizedSingleOrgScope({ scope: null, auth: defaultAuth, translate }),
      400,
      'organization_scope_required',
    )
    await expectCrudError(
      resolveAuthorizedSingleOrgScope({
        scope: { selectedId: null, filterIds: null, allowedIds: null, tenantId: null },
        auth: defaultAuth,
        translate,
      }),
      400,
      'organization_scope_required',
    )
    await expectCrudError(
      resolveAuthorizedSingleOrgScope({
        scope: { selectedId: null, filterIds: [ORG_B], allowedIds: [ORG_B], tenantId: TENANT_A },
        auth: defaultAuth,
        request: new Request('http://localhost/test', { method: 'POST', headers: { cookie: 'om_selected_org=__all__' } }),
        translate,
      }),
      400,
      'organization_scope_required',
    )
    await expectCrudError(
      resolveAuthorizedSingleOrgScope({
        scope: { selectedId: null, filterIds: [], allowedIds: [], tenantId: TENANT_A },
        auth: defaultAuth,
        translate,
      }),
      403,
    )
    await expectCrudError(
      resolveAuthorizedSingleOrgScope({
        scope: { selectedId: ORG_A, filterIds: [ORG_B], allowedIds: [ORG_B], tenantId: TENANT_A },
        auth: defaultAuth,
        translate,
      }),
      403,
    )
    await expectCrudError(
      resolveAuthorizedSingleOrgScope({
        scope: scopeOrgB({ tenantId: TENANT_B }),
        auth: defaultAuth,
        translate,
      }),
      403,
    )

    const staleScope = { selectedId: null, filterIds: [], allowedIds: [ORG_B], tenantId: TENANT_A, selectionRejected: true }
    const getStaleErr = await expectCrudError(
      resolveAuthorizedSingleOrgScope({
        scope: staleScope,
        auth: defaultAuth,
        request: new Request('http://localhost/test', { method: 'GET' }),
        translate,
      }),
      422,
      'organization_selection_invalid',
    )
    expect(new Headers(getStaleErr.headers).get('set-cookie')).toBe(CLEAR_COOKIE_VALUE)

    const postStaleErr = await expectCrudError(
      resolveAuthorizedSingleOrgScope({
        scope: staleScope,
        auth: defaultAuth,
        request: new Request('http://localhost/test', { method: 'POST' }),
        translate,
      }),
      422,
      'organization_selection_invalid',
    )
    expect(postStaleErr.headers).toBeUndefined()

    isSelectionRejectedByFeatureScopeMock.mockReturnValueOnce(true)
    await expectCrudError(
      resolveAuthorizedSingleOrgScope({
        scope: staleScope,
        auth: defaultAuth,
        request: new Request('http://localhost/test', { method: 'GET' }),
        translate,
      }),
      403,
    )
  })

  it('rejects explicit body organizationId/organization_id/tenantId/tenant_id mismatch with 403', () => {
    const resolved = { tenantId: TENANT_A, organizationId: ORG_B, scope: scopeOrgB() }
    expect(() => assertExplicitBodyScopeMatches({ organizationId: ORG_A }, resolved)).toThrow(
      expect.objectContaining({ status: 403 }),
    )
    expect(() => assertExplicitBodyScopeMatches({ organization_id: ORG_A }, resolved)).toThrow(
      expect.objectContaining({ status: 403 }),
    )
    expect(() => assertExplicitBodyScopeMatches({ tenantId: TENANT_B }, resolved)).toThrow(
      expect.objectContaining({ status: 403 }),
    )
    expect(() => assertExplicitBodyScopeMatches({ tenant_id: TENANT_B }, resolved)).toThrow(
      expect.objectContaining({ status: 403 }),
    )
    expect(() => assertExplicitBodyScopeMatches({ organizationId: ORG_B, tenantId: TENANT_A }, resolved)).not.toThrow()
  })

  it('never falls back to auth.orgId in creditAccountScopeFromContext, approvalOrganizationIdsFromScope, resolveCrudWriteOrganizationScope, or command helpers', async () => {
    expect(
      creditAccountScopeFromContext({
        auth: defaultAuth,
        organizationScope: null,
        selectedOrganizationId: null,
      }),
    ).toEqual({ tenantId: TENANT_A, organizationIds: [] })

    expect(
      creditAccountScopeFromContext({
        auth: defaultAuth,
        organizationScope: { selectedId: null, filterIds: null, allowedIds: null, tenantId: null },
        selectedOrganizationId: null,
      }),
    ).toEqual({ tenantId: TENANT_A, organizationIds: [] })

    expect(
      creditAccountScopeFromContext({
        auth: defaultAuth,
        organizationScope: scopeOrgB({ tenantId: TENANT_B }),
        selectedOrganizationId: ORG_B,
      }),
    ).toEqual({ tenantId: TENANT_A, organizationIds: [] })

    expect(
      creditAccountScopeFromContext({
        auth: defaultAuth,
        organizationScope: { selectedId: ORG_A, filterIds: [ORG_B], allowedIds: [ORG_B], tenantId: TENANT_A },
        selectedOrganizationId: ORG_A,
      }),
    ).toEqual({ tenantId: TENANT_A, organizationIds: [] })

    expect(approvalOrganizationIdsFromScope(null, null)).toEqual([])

    expect(
      resolveCommandOrganizationId({
        selectedOrganizationId: null,
        organizationScope: null,
      }),
    ).toBeNull()

    const rbac = { userHasAllFeaturesWithEntityManager: jest.fn(async () => false) }
    const replayCtx = {
      container: { resolve: (name: string) => (name === 'rbacService' ? rbac : { fork: () => ({}) }) },
      auth: defaultAuth,
      organizationScope: null,
      selectedOrganizationId: null,
      organizationIds: null,
    } as unknown as CommandRuntimeContext
    await expect(assertCustomerGroupReplayFeature(replayCtx, 'customer_groups.groups.manage')).rejects.toMatchObject({
      status: 403,
    })
    expect(rbac.userHasAllFeaturesWithEntityManager).toHaveBeenCalledWith(
      expect.anything(),
      USER_ID,
      ['customer_groups.groups.manage'],
      { tenantId: TENANT_A, organizationId: null },
    )

    const crudCtx = {
      auth: defaultAuth,
      organizationScope: scopeOrgB({ selectedId: null }),
      selectedOrganizationId: null,
      organizationIds: [ORG_B],
      request: new Request('http://localhost/test', { method: 'POST', headers: { cookie: 'om_selected_org=__all__' } }),
    } as unknown as CrudCtx
    expect(() => resolveCrudWriteOrganizationScope(crudCtx, translate)).toThrow(
      expect.objectContaining({ status: 400, body: expect.objectContaining({ code: 'organization_scope_required' }) }),
    )
  })

  it('rejects null/unresolved scope on resolveAuthorizedMultiOrgScope and resolves cookieless superadmin default org', async () => {
    const superAdminAuth = { sub: USER_ID, tenantId: TENANT_A, orgId: ORG_A, isSuperAdmin: true }
    const unrestricted = { selectedId: null, filterIds: null, allowedIds: null, tenantId: TENANT_A }
    const homeScope = { selectedId: ORG_A, filterIds: [ORG_A], allowedIds: null, tenantId: TENANT_A }
    resolveOrganizationScopeForRequestMock.mockResolvedValueOnce(homeScope)

    const resolved = await resolveAuthorizedMultiOrgScope({
      container: {} as never,
      scope: unrestricted,
      auth: superAdminAuth,
      request: new Request('http://localhost/test', { method: 'GET' }),
      translate,
      resolveSuperAdminDefaultOrgId: true,
    })
    expect(resolved.selectedOrganizationId).toBe(ORG_A)
    expect(resolved.tenantId).toBe(TENANT_A)
  })
})

describe('GET & PUT /api/customer-groups/[id]/terms authorized org scope', () => {
  const ctx = { params: Promise.resolve({ id: GROUP_ID }) }
  const getReq = (headers: Record<string, string> = {}) =>
    new Request(`http://localhost/api/customer_groups/customer-groups/${GROUP_ID}/terms`, { method: 'GET', headers })
  const putReq = (body: unknown = { paymentTermsDays: 15 }, headers: Record<string, string> = {}) =>
    new Request(`http://localhost/api/customer_groups/customer-groups/${GROUP_ID}/terms`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    })

  it('returns 401 when auth is missing', async () => {
    getAuthFromRequestMock.mockResolvedValue(null)
    expect((await getTerms(getReq(), ctx)).status).toBe(401)
    expect((await putTerms(putReq(), ctx)).status).toBe(401)
  })

  it('returns 400 organization_scope_required when scope is null or unresolved without falling back to auth.orgId', async () => {
    resolveOrganizationScopeForRequestMock.mockResolvedValue(null)
    const getRes = await getTerms(getReq(), ctx)
    expect(getRes.status).toBe(400)
    await expect(getRes.json()).resolves.toMatchObject({ code: 'organization_scope_required' })

    const putRes = await putTerms(putReq(), ctx)
    expect(putRes.status).toBe(400)
    await expect(putRes.json()).resolves.toMatchObject({ code: 'organization_scope_required' })
    expect(resolveTermsMock).not.toHaveBeenCalled()
    expect(commandExecuteMock).not.toHaveBeenCalled()
  })

  it('returns 400 organization_scope_required on PUT when a restricted user sends om_selected_org=__all__', async () => {
    resolveOrganizationScopeForRequestMock.mockResolvedValue({
      selectedId: null,
      filterIds: [ORG_B],
      allowedIds: [ORG_B],
      tenantId: TENANT_A,
    })
    const res = await putTerms(putReq({ paymentTermsDays: 20 }, { cookie: 'om_selected_org=__all__' }), ctx)
    expect(res.status).toBe(400)
    await expect(res.json()).resolves.toMatchObject({ code: 'organization_scope_required' })
    expect(commandExecuteMock).not.toHaveBeenCalled()
  })

  it('returns 403 on empty, feature-rejected, or cross-tenant scope', async () => {
    resolveOrganizationScopeForRequestMock.mockResolvedValueOnce({ selectedId: null, filterIds: [], allowedIds: [], tenantId: TENANT_A })
    expect((await getTerms(getReq(), ctx)).status).toBe(403)

    resolveOrganizationScopeForRequestMock.mockResolvedValueOnce({ selectedId: null, filterIds: [], allowedIds: [], tenantId: TENANT_A })
    expect((await putTerms(putReq(), ctx)).status).toBe(403)

    isSelectionRejectedByFeatureScopeMock.mockReturnValueOnce(true)
    resolveOrganizationScopeForRequestMock.mockResolvedValueOnce({
      selectedId: null,
      filterIds: [],
      allowedIds: [ORG_B],
      tenantId: TENANT_A,
      selectionRejected: true,
    })
    expect((await getTerms(getReq(), ctx)).status).toBe(403)

    resolveOrganizationScopeForRequestMock.mockResolvedValueOnce(scopeOrgB({ tenantId: TENANT_B }))
    expect((await putTerms(putReq(), ctx)).status).toBe(403)
  })

  it('returns 422 organization_selection_invalid on stale selection and clears cookie on GET only, never PUT', async () => {
    const staleScope = { selectedId: null, filterIds: [], allowedIds: [ORG_B], tenantId: TENANT_A, selectionRejected: true }
    resolveOrganizationScopeForRequestMock.mockResolvedValueOnce(staleScope)
    const getRes = await getTerms(getReq({ cookie: `om_selected_org=${STALE_ORG}` }), ctx)
    expect(getRes.status).toBe(422)
    await expect(getRes.json()).resolves.toMatchObject({ code: 'organization_selection_invalid' })
    expect(getRes.headers.get('set-cookie')).toBe(CLEAR_COOKIE_VALUE)

    resolveOrganizationScopeForRequestMock.mockResolvedValueOnce(staleScope)
    const putRes = await putTerms(putReq({ paymentTermsDays: 10 }, { cookie: `om_selected_org=${STALE_ORG}` }), ctx)
    expect(putRes.status).toBe(422)
    await expect(putRes.json()).resolves.toMatchObject({ code: 'organization_selection_invalid' })
    expect(putRes.headers.get('set-cookie')).toBeNull()
  })

  it('rejects explicit body organizationId/tenantId mismatch on PUT with 403', async () => {
    const orgMismatch = await putTerms(putReq({ paymentTermsDays: 15, organizationId: ORG_A }), ctx)
    expect(orgMismatch.status).toBe(403)

    const tenantMismatch = await putTerms(putReq({ paymentTermsDays: 15, tenantId: TENANT_B }), ctx)
    expect(tenantMismatch.status).toBe(403)
    expect(commandExecuteMock).not.toHaveBeenCalled()
  })

  it('uses authorized ORG_B and never raw home auth.orgId ORG_A on GET and PUT', async () => {
    const getRes = await getTerms(getReq(), ctx)
    expect(getRes.status).toBe(200)
    expect(resolveTermsMock).toHaveBeenCalledWith(expect.objectContaining({ organizationId: ORG_B }))

    const putRes = await putTerms(putReq({ paymentTermsDays: 15 }), ctx)
    expect(putRes.status).toBe(200)
    expect(runRouteMutationGuardsMock).toHaveBeenCalledWith(
      expect.objectContaining({ auth: expect.objectContaining({ organizationId: ORG_B }) }),
    )
    expect(commandExecuteMock).toHaveBeenCalledWith(
      'customer_groups.terms.upsert',
      expect.objectContaining({
        ctx: expect.objectContaining({
          selectedOrganizationId: ORG_B,
          organizationIds: [ORG_B],
        }),
      }),
    )
  })
})

describe('POST /api/customer-groups/credit-accounts/[id]/adjust authorized org scope', () => {
  const ctx = { params: Promise.resolve({ id: ACCOUNT_ID }) }
  const validBody = { amount: { amount: '10.00', currencyCode: 'EUR' }, note: 'Manual adjustment' }
  const postReq = (body: unknown = validBody, headers: Record<string, string> = {}) =>
    new Request(`http://localhost/api/customer_groups/customer-groups/credit-accounts/${ACCOUNT_ID}/adjust`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    })

  it('returns 401 on missing auth, 400 organization_scope_required on null scope or __all__ cookie', async () => {
    getAuthFromRequestMock.mockResolvedValueOnce(null)
    expect((await postAdjust(postReq(), ctx)).status).toBe(401)

    resolveOrganizationScopeForRequestMock.mockResolvedValueOnce(null)
    const nullScopeRes = await postAdjust(postReq(), ctx)
    expect(nullScopeRes.status).toBe(400)
    await expect(nullScopeRes.json()).resolves.toMatchObject({ code: 'organization_scope_required' })

    resolveOrganizationScopeForRequestMock.mockResolvedValueOnce({
      selectedId: null,
      filterIds: [ORG_B],
      allowedIds: [ORG_B],
      tenantId: TENANT_A,
    })
    const allOrgsRes = await postAdjust(postReq(validBody, { cookie: 'om_selected_org=__all__' }), ctx)
    expect(allOrgsRes.status).toBe(400)
    await expect(allOrgsRes.json()).resolves.toMatchObject({ code: 'organization_scope_required' })
    expect(findOneWithDecryptionMock).not.toHaveBeenCalled()
  })

  it('returns 403 on empty/feature-rejected/cross-tenant scope and 422 without clearing cookie on stale selection', async () => {
    resolveOrganizationScopeForRequestMock.mockResolvedValueOnce({ selectedId: null, filterIds: [], allowedIds: [], tenantId: TENANT_A })
    expect((await postAdjust(postReq(), ctx)).status).toBe(403)

    isSelectionRejectedByFeatureScopeMock.mockReturnValueOnce(true)
    resolveOrganizationScopeForRequestMock.mockResolvedValueOnce({
      selectedId: null,
      filterIds: [],
      allowedIds: [ORG_B],
      tenantId: TENANT_A,
      selectionRejected: true,
    })
    expect((await postAdjust(postReq(), ctx)).status).toBe(403)

    resolveOrganizationScopeForRequestMock.mockResolvedValueOnce(scopeOrgB({ tenantId: TENANT_B }))
    expect((await postAdjust(postReq(), ctx)).status).toBe(403)

    resolveOrganizationScopeForRequestMock.mockResolvedValueOnce({
      selectedId: null,
      filterIds: [],
      allowedIds: [ORG_B],
      tenantId: TENANT_A,
      selectionRejected: true,
    })
    const staleRes = await postAdjust(postReq(validBody, { cookie: `om_selected_org=${STALE_ORG}` }), ctx)
    expect(staleRes.status).toBe(422)
    await expect(staleRes.json()).resolves.toMatchObject({ code: 'organization_selection_invalid' })
    expect(staleRes.headers.get('set-cookie')).toBeNull()
  })

  it('rejects mismatched body organizationId/tenantId with 403 before touching DB', async () => {
    const orgMismatch = await postAdjust(postReq({ ...validBody, organizationId: ORG_A }), ctx)
    expect(orgMismatch.status).toBe(403)

    const tenantMismatch = await postAdjust(postReq({ ...validBody, tenantId: TENANT_B }), ctx)
    expect(tenantMismatch.status).toBe(403)
    expect(findOneWithDecryptionMock).not.toHaveBeenCalled()
  })
})

describe('GET /api/customer-groups/explain-terms authorized org scope', () => {
  const req = (headers: Record<string, string> = {}) =>
    new Request(`http://localhost/api/customer_groups/customer-groups/explain-terms?customerId=${CUSTOMER_ID}`, {
      method: 'GET',
      headers,
    })

  it('fails closed on null scope (400), empty/feature-rejected/cross-tenant (403), and stale selection (422 + clears cookie)', async () => {
    resolveOrganizationScopeForRequestMock.mockResolvedValueOnce(null)
    const nullRes = await getExplainTerms(req())
    expect(nullRes.status).toBe(400)
    await expect(nullRes.json()).resolves.toMatchObject({ code: 'organization_scope_required' })

    resolveOrganizationScopeForRequestMock.mockResolvedValueOnce({ selectedId: null, filterIds: [], allowedIds: [], tenantId: TENANT_A })
    expect((await getExplainTerms(req())).status).toBe(403)

    isSelectionRejectedByFeatureScopeMock.mockReturnValueOnce(true)
    resolveOrganizationScopeForRequestMock.mockResolvedValueOnce({
      selectedId: null,
      filterIds: [],
      allowedIds: [ORG_B],
      tenantId: TENANT_A,
      selectionRejected: true,
    })
    expect((await getExplainTerms(req())).status).toBe(403)

    resolveOrganizationScopeForRequestMock.mockResolvedValueOnce(scopeOrgB({ tenantId: TENANT_B }))
    expect((await getExplainTerms(req())).status).toBe(403)

    resolveOrganizationScopeForRequestMock.mockResolvedValueOnce({
      selectedId: null,
      filterIds: [],
      allowedIds: [ORG_B],
      tenantId: TENANT_A,
      selectionRejected: true,
    })
    const staleRes = await getExplainTerms(req({ cookie: `om_selected_org=${STALE_ORG}` }))
    expect(staleRes.status).toBe(422)
    await expect(staleRes.json()).resolves.toMatchObject({ code: 'organization_selection_invalid' })
    expect(staleRes.headers.get('set-cookie')).toBe(CLEAR_COOKIE_VALUE)
    expect(findCustomerInScopeMock).not.toHaveBeenCalled()
  })
})

describe('POST /api/customer-groups/reconcile/adopt & /reorder authorized org scope', () => {
  const adoptReq = (body?: unknown, headers: Record<string, string> = {}) =>
    new Request('http://localhost/api/customer_groups/customer-groups/reconcile/adopt', {
      method: 'POST',
      headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
  const reorderReq = (body: unknown = { ids: [GROUP_ID] }, headers: Record<string, string> = {}) =>
    new Request('http://localhost/api/customer_groups/customer-groups/reorder', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    })

  it('returns 401/400/403/422 (no cookie clear on POST) and rejects body scope mismatch on adopt & reorder', async () => {
    getAuthFromRequestMock.mockResolvedValueOnce(null)
    expect((await postAdopt(adoptReq())).status).toBe(401)
    getAuthFromRequestMock.mockResolvedValueOnce(null)
    expect((await postReorder(reorderReq())).status).toBe(401)

    resolveOrganizationScopeForRequestMock.mockResolvedValueOnce(null)
    const adoptNull = await postAdopt(adoptReq())
    expect(adoptNull.status).toBe(400)
    await expect(adoptNull.json()).resolves.toMatchObject({ code: 'organization_scope_required' })

    resolveOrganizationScopeForRequestMock.mockResolvedValueOnce(null)
    const reorderNull = await postReorder(reorderReq())
    expect(reorderNull.status).toBe(400)
    await expect(reorderNull.json()).resolves.toMatchObject({ code: 'organization_scope_required' })

    const staleScope = { selectedId: null, filterIds: [], allowedIds: [ORG_B], tenantId: TENANT_A, selectionRejected: true }
    resolveOrganizationScopeForRequestMock.mockResolvedValueOnce(staleScope)
    const adoptStale = await postAdopt(adoptReq({}, { cookie: `om_selected_org=${STALE_ORG}` }))
    expect(adoptStale.status).toBe(422)
    expect(adoptStale.headers.get('set-cookie')).toBeNull()

    resolveOrganizationScopeForRequestMock.mockResolvedValueOnce(staleScope)
    const reorderStale = await postReorder(reorderReq({ ids: [GROUP_ID] }, { cookie: `om_selected_org=${STALE_ORG}` }))
    expect(reorderStale.status).toBe(422)
    expect(reorderStale.headers.get('set-cookie')).toBeNull()

    resolveOrganizationScopeForRequestMock.mockResolvedValueOnce(scopeOrgB({ allowedIds: null }))
    expect((await postAdopt(adoptReq({ organizationId: ORG_A }))).status).toBe(403)

    resolveOrganizationScopeForRequestMock.mockResolvedValueOnce(scopeOrgB({ allowedIds: null }))
    expect((await postReorder(reorderReq({ ids: [GROUP_ID], tenantId: TENANT_B }))).status).toBe(403)

    resolveOrganizationScopeForRequestMock.mockResolvedValueOnce(scopeOrgB({ allowedIds: null }))
    expect((await postReorder(reorderReq({ ids: [GROUP_ID], organizationId: ORG_A }))).status).toBe(403)
    expect(commandExecuteMock).not.toHaveBeenCalled()
    expect(adoptOrphansMock).not.toHaveBeenCalled()
  })
})

describe('GET ledger and staff approvals authorized org scope', () => {
  it('enforces 422+clear-cookie on GET ledger/approvals, 422 without clear-cookie on POST decide, and 400 on null scope', async () => {
    const staleScope = { selectedId: null, filterIds: [], allowedIds: [ORG_B], tenantId: TENANT_A, selectionRejected: true }

    resolveOrganizationScopeForRequestMock.mockResolvedValueOnce(staleScope)
    const ledgerStale = await getLedger(
      new Request(`http://localhost/api/customer_groups/customer-groups/credit-accounts/${ACCOUNT_ID}/ledger`, {
        method: 'GET',
        headers: { cookie: `om_selected_org=${STALE_ORG}` },
      }),
      { params: Promise.resolve({ id: ACCOUNT_ID }) },
    )
    expect(ledgerStale.status).toBe(422)
    expect(ledgerStale.headers.get('set-cookie')).toBe(CLEAR_COOKIE_VALUE)

    resolveOrganizationScopeForRequestMock.mockResolvedValueOnce(null)
    const ledgerNull = await getLedger(
      new Request(`http://localhost/api/customer_groups/customer-groups/credit-accounts/${ACCOUNT_ID}/ledger`, { method: 'GET' }),
      { params: Promise.resolve({ id: ACCOUNT_ID }) },
    )
    expect(ledgerNull.status).toBe(400)
    await expect(ledgerNull.json()).resolves.toMatchObject({ code: 'organization_scope_required' })

    resolveOrganizationScopeForRequestMock.mockResolvedValueOnce(staleScope)
    const approvalsStale = await getApprovals(
      new Request('http://localhost/api/customer_groups/customer-groups/approvals', {
        method: 'GET',
        headers: { cookie: `om_selected_org=${STALE_ORG}` },
      }),
    )
    expect(approvalsStale.status).toBe(422)
    expect(approvalsStale.headers.get('set-cookie')).toBe(CLEAR_COOKIE_VALUE)

    resolveOrganizationScopeForRequestMock.mockResolvedValueOnce(staleScope)
    const detailStale = await getApprovalDetail(
      new Request(`http://localhost/api/customer_groups/customer-groups/approvals/${APPROVAL_ID}`, {
        method: 'GET',
        headers: { cookie: `om_selected_org=${STALE_ORG}` },
      }),
      { params: Promise.resolve({ id: APPROVAL_ID }) },
    )
    expect(detailStale.status).toBe(422)
    expect(detailStale.headers.get('set-cookie')).toBe(CLEAR_COOKIE_VALUE)

    resolveOrganizationScopeForRequestMock.mockResolvedValueOnce(staleScope)
    const decideStale = await postApprovalDecide(
      new Request(`http://localhost/api/customer_groups/customer-groups/approvals/${APPROVAL_ID}/decide`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: `om_selected_org=${STALE_ORG}` },
        body: JSON.stringify({ decision: 'approved' }),
      }),
      { params: Promise.resolve({ id: APPROVAL_ID }) },
    )
    expect(decideStale.status).toBe(422)
    expect(decideStale.headers.get('set-cookie')).toBeNull()

    resolveOrganizationScopeForRequestMock.mockResolvedValueOnce(scopeOrgB())
    const decideMismatch = await postApprovalDecide(
      new Request(`http://localhost/api/customer_groups/customer-groups/approvals/${APPROVAL_ID}/decide`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ decision: 'approved', organizationId: ORG_A }),
      }),
      { params: Promise.resolve({ id: APPROVAL_ID }) },
    )
    expect(decideMismatch.status).toBe(403)

    resolveOrganizationScopeForRequestMock.mockResolvedValueOnce(null)
    await expectCrudError(
      resolveStaffApprovalContext(
        new Request('http://localhost/api/customer_groups/customer-groups/approvals', { method: 'GET' }),
        translate,
        { resolve: () => ({}) } as never,
      ),
      400,
      'organization_scope_required',
    )
  })

  it('returns 401 before validating malformed :id params on unauthenticated requests', async () => {
    getAuthFromRequestMock.mockResolvedValue(null)
    const badCtx = { params: Promise.resolve({ id: 'not-a-uuid' }) }
    expect((await getTerms(new Request('http://localhost/api/customer_groups/customer-groups/bad/terms'), badCtx)).status).toBe(401)
    expect((await putTerms(new Request('http://localhost/api/customer_groups/customer-groups/bad/terms', { method: 'PUT', body: '{}' }), badCtx)).status).toBe(401)
    expect((await postAdjust(new Request('http://localhost/api/customer_groups/customer-groups/credit-accounts/bad/adjust', { method: 'POST', body: '{}' }), badCtx)).status).toBe(401)
    expect((await getLedger(new Request('http://localhost/api/customer_groups/customer-groups/credit-accounts/bad/ledger'), badCtx)).status).toBe(401)
    expect((await getApprovalDetail(new Request('http://localhost/api/customer_groups/customer-groups/approvals/bad'), badCtx)).status).toBe(401)
    expect((await postApprovalDecide(new Request('http://localhost/api/customer_groups/customer-groups/approvals/bad/decide', { method: 'POST', body: '{}' }), badCtx)).status).toBe(401)
  })
})
