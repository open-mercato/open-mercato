/** @jest-environment node */

import type { AwilixContainer } from 'awilix'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import type { CrudCtx } from '@open-mercato/shared/lib/crud/factory'
import { CrudHttpError, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE } from '@open-mercato/shared/lib/auth/organizationScope'
import type { OrganizationScope } from '@open-mercato/core/modules/directory/utils/organizationScope'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const OTHER_TENANT_ID = '22222222-2222-4222-8222-222222222222'
const ORG_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const ORG_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const ORG_C = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const PROMO_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const CODE_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
const CART_ID = 'ffffffff-ffff-4fff-8fff-ffffffffffff'

const mockGetAuthFromRequest = jest.fn()
const mockResolveOrganizationScopeForRequest = jest.fn()
const mockIsSelectionRejectedByFeatureScope = jest.fn(() => false)
const mockResolveFeatureScopedOrganizationIds = jest.fn()
const mockRunRouteMutationGuards = jest.fn()
const mockCommandExecute = jest.fn()
const mockTriggerGeneration = jest.fn()
const mockGetActivePromotions = jest.fn()
const mockResolveBuyerAssortmentScopeOrEmpty = jest.fn()
const mockFilterProductIdsByScope = jest.fn()
const mockResolveProductBySkuOrExternalId = jest.fn()
const mockFindWithDecryption = jest.fn()
const mockRegister = jest.fn()

const mockEm = {
  findOne: jest.fn(),
  find: jest.fn(),
  count: jest.fn(),
  fork: jest.fn(),
  getKysely: jest.fn(),
}

const mockPromotionsService = {
  evaluate: jest.fn(),
  evaluateForProduct: jest.fn(),
  reserveCode: jest.fn(),
  validateCode: jest.fn(),
  useCode: jest.fn(),
  releaseCode: jest.fn(),
  registerUsage: jest.fn(),
  revertUsage: jest.fn(),
}

const mockContainer = {
  resolve: jest.fn((token: string) => {
    if (token === 'em') return mockEm
    if (token === 'commandBus') return { execute: mockCommandExecute }
    if (token === 'promotionCodeGenerationService') return { triggerGeneration: mockTriggerGeneration }
    if (token === 'promotionCacheService') return { getActivePromotions: mockGetActivePromotions }
    if (token === 'promotionsService') return mockPromotionsService
    if (token === 'rbacService') return {}
    if (token === 'crudMutationGuardService') return null
    throw new Error(`Unexpected DI resolve in test: ${token}`)
  }),
  register: mockRegister,
}

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => mockContainer),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn((req: Request) => mockGetAuthFromRequest(req)),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn((args: unknown) => mockResolveOrganizationScopeForRequest(args)),
  isSelectionRejectedByFeatureScope: jest.fn((scope: OrganizationScope | null | undefined) =>
    mockIsSelectionRejectedByFeatureScope(scope),
  ),
  resolveFeatureScopedOrganizationIds: jest.fn((args: unknown) => mockResolveFeatureScopedOrganizationIds(args)),
}))

jest.mock('@open-mercato/shared/lib/crud/route-mutation-guard', () => ({
  runRouteMutationGuards: jest.fn((args: unknown) => mockRunRouteMutationGuards(args)),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  })),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn((...args: unknown[]) => mockFindWithDecryption(...args)),
}))

jest.mock('@open-mercato/core/modules/catalog/lib/productResolution', () => ({
  resolveProductBySkuOrExternalId: jest.fn((...args: unknown[]) => mockResolveProductBySkuOrExternalId(...args)),
}))

jest.mock('../lib/buyer-visibility', () => ({
  resolveBuyerAssortmentScopeOrEmpty: jest.fn((...args: unknown[]) => mockResolveBuyerAssortmentScopeOrEmpty(...args)),
  filterProductIdsByScope: jest.fn((...args: unknown[]) => mockFilterProductIdsByScope(...args)),
  isPromotionVisibleInScope: jest.fn(() => true),
}))

const translate = (_key: string, fallback?: string) => fallback ?? _key

function makeAuth(overrides: Partial<NonNullable<AuthContext>> = {}): NonNullable<AuthContext> {
  return {
    sub: 'user-1',
    tenantId: TENANT_ID,
    orgId: ORG_A,
    isSuperAdmin: false,
    ...overrides,
  }
}

function makeScope(overrides: Partial<OrganizationScope> = {}): OrganizationScope {
  return {
    selectedId: ORG_B,
    filterIds: [ORG_B],
    allowedIds: [ORG_B],
    tenantId: TENANT_ID,
    ...overrides,
  }
}

function makeRequest(url: string, init: RequestInit = {}): Request {
  return new Request(url, init)
}

function makeJsonRequest(url: string, method: string, body: unknown, cookie?: string): Request {
  return new Request(url, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(cookie ? { cookie } : {}),
    },
    body: JSON.stringify(body),
  })
}

async function expectCrudError(fn: () => unknown | Promise<unknown>, status: number, code?: string) {
  try {
    await fn()
    throw new Error(`Expected CrudHttpError(${status}) but call resolved`)
  } catch (err) {
    expect(isCrudHttpError(err)).toBe(true)
    if (isCrudHttpError(err)) {
      expect(err.status).toBe(status)
      if (code) {
        expect(err.body).toMatchObject({ code })
      }
      return err
    }
    throw err
  }
}

import {
  assertCrudRecordMutationScope,
  buildCrudErrorResponse,
  hasSelectedOrganizationCookie,
  isOrganizationAllowedByScope,
  resolveAuthorizedDetailReadScope,
  resolveAuthorizedMultiOrgReadScope,
  resolveAuthorizedSingleOrgScope,
  resolveCrudReadOrganizationScope,
  resolveCrudWriteOrganizationScope,
  throwIfSelectionRejected,
} from '../lib/authorizedOrgScope'
import { assertPromotionScopeOrNotFound, resolveCommandActorScope } from '../commands/shared'
import { PUT as putTree } from '../api/[id]/tree/route'
import { POST as postCodeGenerate } from '../api/codes/[id]/generate/route'
import { PATCH as patchOrder } from '../api/order/route'
import { GET as getPromotionDetail } from '../api/[id]/route'
import { GET as getCodeGenerated } from '../api/codes/[id]/generated/route'
import { GET as getSummaries } from '../api/summaries/route'
import { POST as postEvaluate } from '../api/evaluate/route'
import { POST as postProductPage } from '../api/product-page/route'
import { GET as getDynamicLabels } from '../api/dynamic-labels/route'
import { POST as postFreeProducts } from '../api/free-products/route'
import { POST as postCodeReserve } from '../api/codes/reserve/route'
import { POST as postCodeValidate } from '../api/codes/validate/route'
import { POST as postCodeUse } from '../api/codes/use/route'
import { POST as postCodeRelease } from '../api/codes/release/route'
import { POST as postUsageRegister } from '../api/usage/register/route'
import { POST as postUsageRevert } from '../api/usage/revert/route'
import { buildCodeListFilters } from '../api/codes/route'

const VALID_TREE_BODY = {
  updatedAt: '2026-06-01T00:00:00.000Z',
  root: {
    operator: 'and',
    sortOrder: 0,
    rules: [],
    benefits: [],
    children: [],
  },
}

const VALID_ORDER_BODY = {
  items: [{ id: PROMO_ID, order: 1, updatedAt: '2026-06-01T00:00:00.000Z' }],
}

const VALID_EVALUATE_BODY = {
  items: [],
  currency: 'USD',
  evaluatedAt: '2026-06-01T00:00:00.000Z',
  buyer: { customerId: null, customerIds: [], customerGroupIds: [] },
  customerOrderCount: null,
  cartWeight: null,
  codes: [],
}

const VALID_CODE_RESERVE_BODY = {
  codeString: 'SAVE10',
  cartId: CART_ID,
  customerId: null,
}

const VALID_CODE_USE_BODY = {
  codeId: CODE_ID,
  codeString: 'SAVE10',
  cartId: CART_ID,
  customerId: null,
  type: 'static',
}

const VALID_USAGE_REGISTER_BODY = {
  orderId: 'order-1',
  orderType: 'order',
  customerId: null,
  currency: 'USD',
  appliedPromotions: [],
}

describe('promotions authorized organization scope', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockEm.fork.mockReturnValue(mockEm)
    mockEm.findOne.mockResolvedValue(null)
    mockEm.find.mockResolvedValue([])
    mockEm.count.mockResolvedValue(0)
    mockIsSelectionRejectedByFeatureScope.mockReturnValue(false)
    mockResolveFeatureScopedOrganizationIds.mockResolvedValue(null)
    mockFindWithDecryption.mockResolvedValue([])
    mockGetActivePromotions.mockResolvedValue([])
    mockResolveBuyerAssortmentScopeOrEmpty.mockResolvedValue({ resolved: true, scope: {} })
    mockFilterProductIdsByScope.mockResolvedValue(new Set())
    mockResolveProductBySkuOrExternalId.mockResolvedValue(null)
    mockRunRouteMutationGuards.mockResolvedValue({
      ok: true,
      modifiedPayload: undefined,
      runAfterSuccess: jest.fn(async () => undefined),
    })
    mockCommandExecute.mockResolvedValue({ result: { promotionId: PROMO_ID, updated: [], conflicts: [], updatedAtById: {} } })
    mockTriggerGeneration.mockResolvedValue({ jobId: 'job-1' })
    mockPromotionsService.evaluate.mockResolvedValue({ appliedPromotions: [] })
    mockPromotionsService.reserveCode.mockResolvedValue({ ok: true, codeId: CODE_ID, type: 'static' })
    mockPromotionsService.validateCode.mockResolvedValue({ valid: true })
    mockPromotionsService.useCode.mockResolvedValue({ ok: true })
    mockPromotionsService.releaseCode.mockResolvedValue(undefined)
    mockPromotionsService.registerUsage.mockResolvedValue({ ok: true, budgetExceeded: [] })
    mockPromotionsService.revertUsage.mockResolvedValue({ ok: true, revertedCount: 0 })
    mockGetAuthFromRequest.mockResolvedValue(makeAuth())
    mockResolveOrganizationScopeForRequest.mockResolvedValue(makeScope())
  })

  describe('lib/authorizedOrgScope helpers', () => {
    it('fails closed on selectionRejected (422 + cookie clear on GET only, 403 on feature rejection)', async () => {
      const staleScope = makeScope({ selectedId: null, selectionRejected: true })

      const getErr = await expectCrudError(
        () => throwIfSelectionRejected(staleScope, makeRequest('http://localhost/api/promotions', { method: 'GET' }), translate),
        422,
        'organization_selection_invalid',
      )
      expect(getErr.headers?.['set-cookie']).toContain('om_selected_org=;')

      const postErr = await expectCrudError(
        () => throwIfSelectionRejected(staleScope, makeRequest('http://localhost/api/promotions', { method: 'POST' }), translate),
        422,
        'organization_selection_invalid',
      )
      expect(postErr.headers).toBeUndefined()

      mockIsSelectionRejectedByFeatureScope.mockReturnValue(true)
      await expectCrudError(
        () => throwIfSelectionRejected(staleScope, makeRequest('http://localhost/api/promotions', { method: 'GET' }), translate),
        403,
      )
    })

    it('rejects __all__ (selectedId: null), empty scope, unresolved sentinel, and cross-tenant mismatch without falling back to auth.orgId', async () => {
      const auth = makeAuth({ orgId: ORG_A })

      // Under __all__, even though auth.orgId === ORG_A is in allowedIds, single-org resolver MUST reject with 400.
      await expectCrudError(
        () =>
          resolveAuthorizedSingleOrgScope({
            container: mockContainer as unknown as AwilixContainer,
            scope: makeScope({ selectedId: null, filterIds: [ORG_A, ORG_B], allowedIds: [ORG_A, ORG_B] }),
            auth,
            request: makeRequest('http://localhost/api/promotions', {
              method: 'POST',
              headers: { cookie: 'om_selected_org=__all__' },
            }),
            translate,
          }),
        400,
        ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE,
      )

      // Empty scope -> 403
      await expectCrudError(
        () =>
          resolveAuthorizedSingleOrgScope({
            container: mockContainer as unknown as AwilixContainer,
            scope: makeScope({ selectedId: null, filterIds: [], allowedIds: [] }),
            auth,
            translate,
          }),
        403,
      )

      // Unresolved sentinel -> 400
      await expectCrudError(
        () =>
          resolveAuthorizedSingleOrgScope({
            container: mockContainer as unknown as AwilixContainer,
            scope: { selectedId: null, filterIds: null, allowedIds: null, tenantId: null },
            auth,
            translate,
          }),
        400,
        ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE,
      )

      // Non-superadmin cross-tenant scope mismatch -> 403
      await expectCrudError(
        () =>
          resolveAuthorizedSingleOrgScope({
            container: mockContainer as unknown as AwilixContainer,
            scope: makeScope({ tenantId: OTHER_TENANT_ID }),
            auth,
            translate,
          }),
        403,
      )

      // Authorized selectedId === ORG_B overrides home org ORG_A cleanly
      const resolved = await resolveAuthorizedSingleOrgScope({
        container: mockContainer as unknown as AwilixContainer,
        scope: makeScope({ selectedId: ORG_B, filterIds: [ORG_B], allowedIds: [ORG_B] }),
        auth,
        translate,
      })
      expect(resolved.organizationId).toBe(ORG_B)
      expect(resolved.organizationIds).toEqual([ORG_B])
      expect(resolved.scopedAuth.orgId).toBe(ORG_B)
    })

    it('rejects explicit __all__ for superadmin while preserving verified no-cookie home org default', async () => {
      const superadminAuth = makeAuth({ isSuperAdmin: true, orgId: ORG_A })
      const allScope: OrganizationScope = { selectedId: null, filterIds: null, allowedIds: null, tenantId: TENANT_ID }

      await expectCrudError(
        () =>
          resolveAuthorizedSingleOrgScope({
            container: mockContainer as unknown as AwilixContainer,
            scope: allScope,
            auth: superadminAuth,
            request: makeRequest('http://localhost/api/promotions', {
              method: 'POST',
              headers: { cookie: 'om_selected_org=__all__' },
            }),
            translate,
          }),
        400,
        ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE,
      )

      mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
        selectedId: ORG_A,
        filterIds: [ORG_A],
        allowedIds: null,
        tenantId: TENANT_ID,
      })
      const resolved = await resolveAuthorizedSingleOrgScope({
        container: mockContainer as unknown as AwilixContainer,
        scope: allScope,
        auth: superadminAuth,
        request: makeRequest('http://localhost/api/promotions', { method: 'POST' }),
        translate,
      })
      expect(resolved.organizationId).toBe(ORG_A)
      expect(resolved.organizationIds).toEqual([ORG_A])
    })

    it('enforces filterIds even when allowedIds is null in isOrganizationAllowedByScope', () => {
      const selectedOrgAScope: OrganizationScope = {
        selectedId: ORG_A,
        filterIds: [ORG_A],
        allowedIds: null,
        tenantId: TENANT_ID,
      }
      expect(isOrganizationAllowedByScope(selectedOrgAScope, ORG_A)).toBe(true)
      expect(isOrganizationAllowedByScope(selectedOrgAScope, ORG_B)).toBe(false)
      expect(isOrganizationAllowedByScope({ selectedId: null, filterIds: null, allowedIds: null, tenantId: null }, ORG_A)).toBe(false)
    })

    it('enforces CRUD write and record mutation scope checks including forged body organizationId', async () => {
      const baseCtx = (overrides: Partial<CrudCtx> = {}): CrudCtx =>
        ({
          container: mockContainer as unknown as CrudCtx['container'],
          auth: makeAuth({ orgId: ORG_A }),
          organizationScope: makeScope({ selectedId: ORG_B, filterIds: [ORG_B], allowedIds: [ORG_B] }),
          selectedOrganizationId: ORG_B,
          organizationIds: [ORG_B],
          request: makeRequest('http://localhost/api/promotions', { method: 'POST' }),
          ...overrides,
        }) as CrudCtx

      expect(resolveCrudWriteOrganizationScope(baseCtx(), { name: 'Valid' })).toEqual({
        organizationId: ORG_B,
        tenantId: TENANT_ID,
      })

      await expectCrudError(
        () => resolveCrudWriteOrganizationScope(baseCtx(), { name: 'Forged', organizationId: ORG_A }),
        403,
      )

      await expectCrudError(
        () =>
          resolveCrudWriteOrganizationScope(
            baseCtx({
              organizationScope: makeScope({ selectedId: null, filterIds: [ORG_B], allowedIds: [ORG_B] }),
              selectedOrganizationId: null,
            }),
          ),
        400,
        ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE,
      )

      await expectCrudError(
        () =>
          assertCrudRecordMutationScope(
            baseCtx({
              organizationScope: makeScope({ selectedId: null, filterIds: [ORG_B], allowedIds: [ORG_B] }),
              selectedOrganizationId: null,
              request: makeRequest('http://localhost/api/promotions', {
                method: 'PUT',
                headers: { cookie: 'om_selected_org=__all__' },
              }),
            }),
          ),
        400,
        ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE,
      )

      // Superadmin with NO cookie keeps unrestricted PUT/DELETE working
      expect(
        assertCrudRecordMutationScope(
          baseCtx({
            auth: makeAuth({ isSuperAdmin: true, orgId: null }),
            organizationScope: { selectedId: null, filterIds: null, allowedIds: null, tenantId: TENANT_ID },
            selectedOrganizationId: null,
            organizationIds: null,
            request: makeRequest('http://localhost/api/promotions', { method: 'DELETE' }),
          }),
        ),
      ).toEqual({ organizationId: null, tenantId: TENANT_ID })

      // Superadmin with EXPLICIT __all__ cookie is rejected with 400
      await expectCrudError(
        () =>
          assertCrudRecordMutationScope(
            baseCtx({
              auth: makeAuth({ isSuperAdmin: true, orgId: null }),
              organizationScope: { selectedId: null, filterIds: null, allowedIds: null, tenantId: TENANT_ID },
              selectedOrganizationId: null,
              organizationIds: null,
              request: makeRequest('http://localhost/api/promotions', {
                method: 'DELETE',
                headers: { cookie: 'om_selected_org=__all__' },
              }),
            }),
          ),
        400,
        ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE,
      )
    })

    it('enforces multi-org and detail read scope helpers', async () => {
      await expectCrudError(
        () =>
          resolveAuthorizedDetailReadScope({
            scope: makeScope({ selectedId: null, filterIds: [], allowedIds: [] }),
            auth: makeAuth(),
            translate,
            notFoundMessage: 'Not found',
          }),
        404,
      )

      const readAll = resolveAuthorizedMultiOrgReadScope({
        scope: makeScope({ selectedId: null, filterIds: [ORG_B], allowedIds: [ORG_B] }),
        auth: makeAuth({ orgId: ORG_A }),
        translate,
      })
      expect(readAll).toEqual({
        tenantId: TENANT_ID,
        selectedOrganizationId: null,
        organizationIds: [ORG_B],
        isEmpty: false,
      })

      const crudReadRejected = resolveCrudReadOrganizationScope({
        container: mockContainer as unknown as CrudCtx['container'],
        auth: makeAuth({ orgId: ORG_A }),
        organizationScope: makeScope({ selectionRejected: true }),
        selectedOrganizationId: null,
        organizationIds: [ORG_B],
      } as CrudCtx)
      expect(crudReadRejected).toBeNull()
    })

    it('buildCrudErrorResponse preserves Headers instances and tuple headers, and hasSelectedOrganizationCookie ignores whitespace-only cookies', async () => {
      const headersErr = new CrudHttpError(
        422,
        { error: 'invalid', code: 'organization_selection_invalid' },
        { headers: new Headers({ 'set-cookie': 'om_selected_org=; Path=/; Max-Age=0' }) },
      )
      const resFromHeaders = buildCrudErrorResponse(headersErr, translate, { 'Cache-Control': 'private, no-store' })
      expect(resFromHeaders.status).toBe(422)
      expect(resFromHeaders.headers.get('set-cookie')).toContain('om_selected_org=;')
      expect(resFromHeaders.headers.get('cache-control')).toBe('private, no-store')

      const tupleErr = new CrudHttpError(
        429,
        { error: 'rate_limited' },
        { headers: [['retry-after', '60']] },
      )
      const resFromTuples = buildCrudErrorResponse(tupleErr, translate)
      expect(resFromTuples.headers.get('retry-after')).toBe('60')

      expect(
        hasSelectedOrganizationCookie(
          makeRequest('http://localhost/api/promotions', { headers: { cookie: 'om_selected_org=%20%20' } }),
        ),
      ).toBe(false)
    })
  })

  describe('commands/shared scope enforcement', () => {
    it('resolveCommandActorScope never falls back to auth.orgId when organizationScope is present', async () => {
      const ctx = {
        container: mockContainer,
        auth: makeAuth({ orgId: ORG_A }),
        organizationScope: makeScope({ selectedId: null, filterIds: [ORG_B], allowedIds: [ORG_B] }),
        selectedOrganizationId: null,
        organizationIds: [ORG_B],
      } as unknown as CommandRuntimeContext

      await expectCrudError(() => resolveCommandActorScope(ctx, 'org required'), 400, ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE)
    })

    it('resolveCommandActorScope rejects selectionRejected and empty scope and preserves in-process null organizationScope', async () => {
      await expectCrudError(
        () =>
          resolveCommandActorScope(
            {
              container: mockContainer,
              auth: makeAuth({ orgId: ORG_A }),
              organizationScope: makeScope({ selectionRejected: true }),
              selectedOrganizationId: null,
              organizationIds: [],
            } as unknown as CommandRuntimeContext,
            'org required',
          ),
        422,
        'organization_selection_invalid',
      )

      await expectCrudError(
        () =>
          resolveCommandActorScope(
            {
              container: mockContainer,
              auth: makeAuth({ orgId: ORG_A }),
              organizationScope: makeScope({ selectedId: null, filterIds: [], allowedIds: [] }),
              selectedOrganizationId: null,
              organizationIds: [],
            } as unknown as CommandRuntimeContext,
            'org required',
          ),
        403,
      )

      expect(
        resolveCommandActorScope(
          {
            container: mockContainer,
            auth: makeAuth({ orgId: ORG_A }),
            organizationScope: null,
            selectedOrganizationId: null,
            organizationIds: null,
          } as unknown as CommandRuntimeContext,
          'org required',
        ),
      ).toEqual({ tenantId: TENANT_ID, organizationId: ORG_A })
    })

    it('assertPromotionScopeOrNotFound rejects records outside active filterIds even if allowedIds includes them', async () => {
      const ctx = {
        container: mockContainer,
        auth: makeAuth({ orgId: ORG_A }),
        organizationScope: makeScope({ selectedId: ORG_B, filterIds: [ORG_B], allowedIds: [ORG_A, ORG_B] }),
        selectedOrganizationId: ORG_B,
        organizationIds: [ORG_B],
      } as unknown as CommandRuntimeContext

      await expectCrudError(
        () => assertPromotionScopeOrNotFound(ctx, { tenantId: TENANT_ID, organizationId: ORG_A }),
        404,
      )
      expect(() => assertPromotionScopeOrNotFound(ctx, { tenantId: TENANT_ID, organizationId: ORG_B })).not.toThrow()

      // Even when organizationScope is null, narrowed ctx.organizationIds must be enforced
      await expectCrudError(
        () =>
          assertPromotionScopeOrNotFound(
            {
              container: mockContainer,
              auth: makeAuth({ orgId: ORG_A }),
              organizationScope: null,
              selectedOrganizationId: null,
              organizationIds: [ORG_B],
            } as unknown as CommandRuntimeContext,
            { tenantId: TENANT_ID, organizationId: ORG_A },
          ),
        404,
      )
    })
  })

  describe('PUT /api/promotions/[id]/tree, POST /api/promotions/codes/[id]/generate, PATCH /api/promotions/order', () => {
    it('PUT /api/promotions/[id]/tree enforces selectionRejected (422), feature-rejected (403), empty scope (403), __all__ (400), and never passes raw auth.orgId', async () => {
      // selectionRejected -> 422
      mockResolveOrganizationScopeForRequest.mockResolvedValueOnce(makeScope({ selectedId: null, selectionRejected: true }))
      const rejectedRes = await putTree(makeJsonRequest(`http://localhost/api/promotions/${PROMO_ID}/tree`, 'PUT', VALID_TREE_BODY), {
        params: Promise.resolve({ id: PROMO_ID }),
      })
      expect(rejectedRes.status).toBe(422)
      expect(await rejectedRes.json()).toMatchObject({ code: 'organization_selection_invalid' })

      // feature-rejected -> 403
      mockIsSelectionRejectedByFeatureScope.mockReturnValueOnce(true)
      mockResolveOrganizationScopeForRequest.mockResolvedValueOnce(makeScope({ selectedId: null, selectionRejected: true }))
      const featureRejectedRes = await putTree(
        makeJsonRequest(`http://localhost/api/promotions/${PROMO_ID}/tree`, 'PUT', VALID_TREE_BODY),
        { params: Promise.resolve({ id: PROMO_ID }) },
      )
      expect(featureRejectedRes.status).toBe(403)

      // empty scope -> 403
      mockResolveOrganizationScopeForRequest.mockResolvedValueOnce(makeScope({ selectedId: null, filterIds: [], allowedIds: [] }))
      const emptyRes = await putTree(makeJsonRequest(`http://localhost/api/promotions/${PROMO_ID}/tree`, 'PUT', VALID_TREE_BODY), {
        params: Promise.resolve({ id: PROMO_ID }),
      })
      expect(emptyRes.status).toBe(403)

      // __all__ -> 400 organization_scope_required (no auth.orgId fallback!)
      mockResolveOrganizationScopeForRequest.mockResolvedValueOnce(
        makeScope({ selectedId: null, filterIds: [ORG_B], allowedIds: [ORG_B] }),
      )
      const allRes = await putTree(
        makeJsonRequest(`http://localhost/api/promotions/${PROMO_ID}/tree`, 'PUT', VALID_TREE_BODY, 'om_selected_org=__all__'),
        { params: Promise.resolve({ id: PROMO_ID }) },
      )
      expect(allRes.status).toBe(400)
      expect(await allRes.json()).toMatchObject({ code: ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE })

      // authorized org B -> 200 with scopedAuth.orgId === ORG_B and organizationIds === [ORG_B] (even if filterIds === null)
      mockResolveOrganizationScopeForRequest.mockResolvedValueOnce(
        makeScope({ selectedId: ORG_B, filterIds: null, allowedIds: [ORG_B] }),
      )
      const okRes = await putTree(makeJsonRequest(`http://localhost/api/promotions/${PROMO_ID}/tree`, 'PUT', VALID_TREE_BODY), {
        params: Promise.resolve({ id: PROMO_ID }),
      })
      expect(okRes.status).toBe(200)
      expect(mockCommandExecute).toHaveBeenCalledTimes(1)
      const commandCtx = mockCommandExecute.mock.calls[0][1].ctx as CommandRuntimeContext
      expect(commandCtx.selectedOrganizationId).toBe(ORG_B)
      expect(commandCtx.organizationIds).toEqual([ORG_B])
      expect(commandCtx.auth?.orgId).toBe(ORG_B)
    })

    it('POST /api/promotions/codes/[id]/generate enforces 422/403/400 and scopes lookup to authorized org', async () => {
      mockResolveOrganizationScopeForRequest.mockResolvedValueOnce(makeScope({ selectedId: null, selectionRejected: true }))
      const rejectedRes = await postCodeGenerate(
        makeRequest(`http://localhost/api/promotions/codes/${CODE_ID}/generate`, { method: 'POST' }),
        { params: Promise.resolve({ id: CODE_ID }) },
      )
      expect(rejectedRes.status).toBe(422)
      expect(await rejectedRes.json()).toMatchObject({ code: 'organization_selection_invalid' })

      mockResolveOrganizationScopeForRequest.mockResolvedValueOnce(makeScope({ selectedId: null, filterIds: [], allowedIds: [] }))
      const emptyRes = await postCodeGenerate(
        makeRequest(`http://localhost/api/promotions/codes/${CODE_ID}/generate`, { method: 'POST' }),
        { params: Promise.resolve({ id: CODE_ID }) },
      )
      expect(emptyRes.status).toBe(403)

      mockResolveOrganizationScopeForRequest.mockResolvedValueOnce(
        makeScope({ selectedId: null, filterIds: [ORG_B], allowedIds: [ORG_B] }),
      )
      const allRes = await postCodeGenerate(
        makeRequest(`http://localhost/api/promotions/codes/${CODE_ID}/generate`, {
          method: 'POST',
          headers: { cookie: 'om_selected_org=__all__' },
        }),
        { params: Promise.resolve({ id: CODE_ID }) },
      )
      expect(allRes.status).toBe(400)
      expect(await allRes.json()).toMatchObject({ code: ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE })

      mockResolveOrganizationScopeForRequest.mockResolvedValueOnce(
        makeScope({ selectedId: ORG_B, filterIds: [ORG_B], allowedIds: [ORG_B] }),
      )
      mockEm.findOne.mockResolvedValueOnce({ id: CODE_ID, type: 'dynamic', tenantId: TENANT_ID, organizationId: ORG_A })
      const crossOrgRes = await postCodeGenerate(
        makeRequest(`http://localhost/api/promotions/codes/${CODE_ID}/generate`, { method: 'POST' }),
        { params: Promise.resolve({ id: CODE_ID }) },
      )
      expect(crossOrgRes.status).toBe(404)

      mockResolveOrganizationScopeForRequest.mockResolvedValueOnce(
        makeScope({ selectedId: ORG_B, filterIds: [ORG_B, ORG_C], allowedIds: [ORG_B, ORG_C] }),
      )
      mockEm.findOne.mockResolvedValueOnce({ id: CODE_ID, type: 'dynamic', tenantId: TENANT_ID, organizationId: ORG_C })
      const okRes = await postCodeGenerate(
        makeRequest(`http://localhost/api/promotions/codes/${CODE_ID}/generate`, { method: 'POST' }),
        { params: Promise.resolve({ id: CODE_ID }) },
      )
      expect(okRes.status).toBe(200)
      expect(mockTriggerGeneration).toHaveBeenCalledWith(CODE_ID, { tenantId: TENANT_ID, organizationId: ORG_C })
    })

    it('PATCH /api/promotions/order enforces 422/403/400 and never passes raw auth.orgId', async () => {
      mockResolveOrganizationScopeForRequest.mockResolvedValueOnce(makeScope({ selectedId: null, selectionRejected: true }))
      const rejectedRes = await patchOrder(makeJsonRequest('http://localhost/api/promotions/order', 'PATCH', VALID_ORDER_BODY))
      expect(rejectedRes.status).toBe(422)
      expect(await rejectedRes.json()).toMatchObject({ code: 'organization_selection_invalid' })

      mockResolveOrganizationScopeForRequest.mockResolvedValueOnce(makeScope({ selectedId: null, filterIds: [], allowedIds: [] }))
      const emptyRes = await patchOrder(makeJsonRequest('http://localhost/api/promotions/order', 'PATCH', VALID_ORDER_BODY))
      expect(emptyRes.status).toBe(403)

      mockResolveOrganizationScopeForRequest.mockResolvedValueOnce(
        makeScope({ selectedId: null, filterIds: [ORG_B], allowedIds: [ORG_B] }),
      )
      const allRes = await patchOrder(
        makeJsonRequest('http://localhost/api/promotions/order', 'PATCH', VALID_ORDER_BODY, 'om_selected_org=__all__'),
      )
      expect(allRes.status).toBe(400)
      expect(await allRes.json()).toMatchObject({ code: ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE })

      mockResolveOrganizationScopeForRequest.mockResolvedValueOnce(
        makeScope({ selectedId: ORG_B, filterIds: null, allowedIds: [ORG_B] }),
      )
      const okRes = await patchOrder(makeJsonRequest('http://localhost/api/promotions/order', 'PATCH', VALID_ORDER_BODY))
      expect(okRes.status).toBe(200)
      const commandCtx = mockCommandExecute.mock.calls[0][1].ctx as CommandRuntimeContext
      expect(commandCtx.selectedOrganizationId).toBe(ORG_B)
      expect(commandCtx.organizationIds).toEqual([ORG_B])
      expect(commandCtx.auth?.orgId).toBe(ORG_B)
    })
  })

  describe('detail and multi-org read routes', () => {
    it('GET /api/promotions/[id] rejects selectionRejected (422 + clear cookie / 403 feature-rejected) and enforces filterIds even when allowedIds is null', async () => {
      mockResolveOrganizationScopeForRequest.mockResolvedValueOnce(makeScope({ selectedId: null, selectionRejected: true }))
      const rejectedRes = await getPromotionDetail(makeRequest(`http://localhost/api/promotions/${PROMO_ID}`), {
        params: Promise.resolve({ id: PROMO_ID }),
      })
      expect(rejectedRes.status).toBe(422)
      expect(rejectedRes.headers.get('set-cookie')).toContain('om_selected_org=;')

      mockIsSelectionRejectedByFeatureScope.mockReturnValueOnce(true)
      mockResolveOrganizationScopeForRequest.mockResolvedValueOnce(makeScope({ selectedId: null, selectionRejected: true }))
      const featureRejectedRes = await getPromotionDetail(makeRequest(`http://localhost/api/promotions/${PROMO_ID}`), {
        params: Promise.resolve({ id: PROMO_ID }),
      })
      expect(featureRejectedRes.status).toBe(403)

      // Unrestricted user who selected ORG_B must NOT see a promotion in ORG_A
      mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
        selectedId: ORG_B,
        filterIds: [ORG_B],
        allowedIds: null,
        tenantId: TENANT_ID,
      })
      mockEm.findOne.mockResolvedValueOnce({
        id: PROMO_ID,
        tenantId: TENANT_ID,
        organizationId: ORG_A,
      })
      const crossOrgRes = await getPromotionDetail(makeRequest(`http://localhost/api/promotions/${PROMO_ID}`), {
        params: Promise.resolve({ id: PROMO_ID }),
      })
      expect(crossOrgRes.status).toBe(404)
    })

    it('GET /api/promotions/codes/[id]/generated rejects selectionRejected (422 + clear cookie) and enforces filterIds', async () => {
      mockResolveOrganizationScopeForRequest.mockResolvedValueOnce(makeScope({ selectedId: null, selectionRejected: true }))
      const rejectedRes = await getCodeGenerated(makeRequest(`http://localhost/api/promotions/codes/${CODE_ID}/generated`), {
        params: Promise.resolve({ id: CODE_ID }),
      })
      expect(rejectedRes.status).toBe(422)
      expect(rejectedRes.headers.get('set-cookie')).toContain('om_selected_org=;')

      mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
        selectedId: ORG_B,
        filterIds: [ORG_B],
        allowedIds: null,
        tenantId: TENANT_ID,
      })
      mockEm.findOne.mockResolvedValueOnce({
        id: CODE_ID,
        tenantId: TENANT_ID,
        organizationId: ORG_A,
      })
      const crossOrgRes = await getCodeGenerated(makeRequest(`http://localhost/api/promotions/codes/${CODE_ID}/generated`), {
        params: Promise.resolve({ id: CODE_ID }),
      })
      expect(crossOrgRes.status).toBe(404)
    })

    it('GET /api/promotions/summaries rejects selectionRejected (422 + cookie clear + no-store), fails closed on empty scope, and never widens via auth.orgId', async () => {
      mockResolveOrganizationScopeForRequest.mockResolvedValueOnce(makeScope({ selectedId: null, selectionRejected: true }))
      const rejectedRes = await getSummaries(makeRequest(`http://localhost/api/promotions/summaries?ids=${PROMO_ID}`))
      expect(rejectedRes.status).toBe(422)
      expect(rejectedRes.headers.get('set-cookie')).toContain('om_selected_org=;')
      expect(rejectedRes.headers.get('cache-control')).toBe('private, no-store')

      mockResolveOrganizationScopeForRequest.mockResolvedValueOnce(makeScope({ selectedId: null, filterIds: [], allowedIds: [] }))
      const emptyRes = await getSummaries(makeRequest(`http://localhost/api/promotions/summaries?ids=${PROMO_ID}`))
      expect(emptyRes.status).toBe(200)
      expect(await emptyRes.json()).toEqual({ items: [] })
      expect(mockFindWithDecryption).not.toHaveBeenCalled()

      // Feature-scoped viewOrgIds returned [ORG_A, ORG_B], caller selected ORG_B -> must stay intersected to [ORG_B]
      mockResolveOrganizationScopeForRequest.mockResolvedValueOnce(
        makeScope({ selectedId: ORG_B, filterIds: [ORG_B], allowedIds: [ORG_A, ORG_B] }),
      )
      mockResolveFeatureScopedOrganizationIds.mockResolvedValueOnce([ORG_A, ORG_B])
      mockFindWithDecryption.mockResolvedValueOnce([])
      const scopedRes = await getSummaries(makeRequest(`http://localhost/api/promotions/summaries?ids=${PROMO_ID}`))
      expect(scopedRes.status).toBe(200)
      expect(mockFindWithDecryption).toHaveBeenCalledWith(
        mockEm,
        expect.anything(),
        expect.objectContaining({ organizationId: { $in: [ORG_B] } }),
        expect.anything(),
        expect.anything(),
      )
    })

    it('GET /api/promotions/codes buildCodeListFilters fails closed when organizationScope is rejected or empty', async () => {
      const rejectedFilters = await buildCodeListFilters(
        { page: 1, pageSize: 50, search: 'SAVE10' },
        {
          container: mockContainer as unknown as CrudCtx['container'],
          auth: makeAuth({ orgId: ORG_A }),
          organizationScope: makeScope({ selectionRejected: true }),
          selectedOrganizationId: ORG_B,
          organizationIds: [ORG_B],
        } as CrudCtx,
      )
      expect(rejectedFilters).toEqual({
        $or: [{ name: { $ilike: '%SAVE10%' } }, { code: { $ilike: '%SAVE10%' } }],
      })
      expect(mockEm.findOne).not.toHaveBeenCalled()
      expect(mockEm.find).not.toHaveBeenCalled()

      // Parent org with descendant org in filterIds searches across both orgs
      mockEm.find.mockResolvedValueOnce([])
      await buildCodeListFilters(
        { page: 1, pageSize: 50, search: 'SAVE10' },
        {
          container: mockContainer as unknown as CrudCtx['container'],
          auth: makeAuth({ orgId: ORG_A }),
          organizationScope: makeScope({ selectedId: ORG_B, filterIds: [ORG_B, ORG_C], allowedIds: [ORG_B, ORG_C] }),
          selectedOrganizationId: ORG_B,
          organizationIds: [ORG_B, ORG_C],
        } as CrudCtx,
      )
      expect(mockEm.find).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ tenantId: TENANT_ID, organizationId: { $in: [ORG_B, ORG_C] } }),
      )
    })
  })

  describe('all 10 cart-facing routes enforce authorized single-org scope', () => {
    const cases: Array<{
      name: string
      method: 'GET' | 'POST'
      invoke: (cookie?: string) => Promise<Response>
    }> = [
      {
        name: 'POST /api/promotions/evaluate',
        method: 'POST',
        invoke: (cookie) => postEvaluate(makeJsonRequest('http://localhost/api/promotions/evaluate', 'POST', VALID_EVALUATE_BODY, cookie)),
      },
      {
        name: 'POST /api/promotions/product-page',
        method: 'POST',
        invoke: (cookie) => postProductPage(makeJsonRequest('http://localhost/api/promotions/product-page', 'POST', { skus: ['SKU-1'] }, cookie)),
      },
      {
        name: 'GET /api/promotions/dynamic-labels',
        method: 'GET',
        invoke: (cookie) =>
          getDynamicLabels(
            makeRequest('http://localhost/api/promotions/dynamic-labels', {
              method: 'GET',
              headers: cookie ? { cookie } : undefined,
            }),
          ),
      },
      {
        name: 'POST /api/promotions/free-products',
        method: 'POST',
        invoke: (cookie) =>
          postFreeProducts(makeJsonRequest('http://localhost/api/promotions/free-products', 'POST', VALID_EVALUATE_BODY, cookie)),
      },
      {
        name: 'POST /api/promotions/codes/reserve',
        method: 'POST',
        invoke: (cookie) =>
          postCodeReserve(makeJsonRequest('http://localhost/api/promotions/codes/reserve', 'POST', VALID_CODE_RESERVE_BODY, cookie)),
      },
      {
        name: 'POST /api/promotions/codes/validate',
        method: 'POST',
        invoke: (cookie) =>
          postCodeValidate(makeJsonRequest('http://localhost/api/promotions/codes/validate', 'POST', VALID_CODE_RESERVE_BODY, cookie)),
      },
      {
        name: 'POST /api/promotions/codes/use',
        method: 'POST',
        invoke: (cookie) =>
          postCodeUse(makeJsonRequest('http://localhost/api/promotions/codes/use', 'POST', VALID_CODE_USE_BODY, cookie)),
      },
      {
        name: 'POST /api/promotions/codes/release',
        method: 'POST',
        invoke: (cookie) =>
          postCodeRelease(makeJsonRequest('http://localhost/api/promotions/codes/release', 'POST', VALID_CODE_RESERVE_BODY, cookie)),
      },
      {
        name: 'POST /api/promotions/usage/register',
        method: 'POST',
        invoke: (cookie) =>
          postUsageRegister(makeJsonRequest('http://localhost/api/promotions/usage/register', 'POST', VALID_USAGE_REGISTER_BODY, cookie)),
      },
      {
        name: 'POST /api/promotions/usage/revert',
        method: 'POST',
        invoke: (cookie) =>
          postUsageRevert(makeJsonRequest('http://localhost/api/promotions/usage/revert', 'POST', { orderId: 'order-1' }, cookie)),
      },
    ]

    it.each(cases)('$name rejects 422 selectionRejected, 403 empty scope, 400 __all__, and uses authorized orgB on 200', async ({ method, invoke }) => {
      // 1. Rejected selection -> 422 (and clears cookie on GET only)
      mockResolveOrganizationScopeForRequest.mockResolvedValueOnce(makeScope({ selectedId: null, selectionRejected: true }))
      const rejectedRes = await invoke(`om_selected_org=${ORG_C}`)
      expect(rejectedRes.status).toBe(422)
      expect(await rejectedRes.json()).toMatchObject({ code: 'organization_selection_invalid' })
      if (method === 'GET') {
        expect(rejectedRes.headers.get('set-cookie')).toContain('om_selected_org=;')
      } else {
        expect(rejectedRes.headers.get('set-cookie')).toBeNull()
      }

      // 2. Empty scope -> 403
      mockResolveOrganizationScopeForRequest.mockResolvedValueOnce(makeScope({ selectedId: null, filterIds: [], allowedIds: [] }))
      const emptyRes = await invoke()
      expect(emptyRes.status).toBe(403)

      // 3. __all__ -> 400 organization_scope_required (no raw auth.orgId fallback!)
      mockResolveOrganizationScopeForRequest.mockResolvedValueOnce(
        makeScope({ selectedId: null, filterIds: [ORG_A, ORG_B], allowedIds: [ORG_A, ORG_B] }),
      )
      const allRes = await invoke('om_selected_org=__all__')
      expect(allRes.status).toBe(400)
      expect(await allRes.json()).toMatchObject({ code: ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE })

      // 4. Authorized ORG_B -> 200 and never uses home ORG_A
      mockRegister.mockClear()
      mockGetActivePromotions.mockClear()
      mockResolveOrganizationScopeForRequest.mockResolvedValueOnce(
        makeScope({ selectedId: ORG_B, filterIds: [ORG_B], allowedIds: [ORG_B] }),
      )
      const okRes = await invoke(`om_selected_org=${ORG_B}`)
      expect(okRes.status).toBe(200)
      if (mockRegister.mock.calls.length > 0) {
        const registeredAuth = (mockRegister.mock.calls[0][0] as { auth: { resolve: () => AuthContext } }).auth.resolve()
        expect(registeredAuth).toMatchObject({ tenantId: TENANT_ID, orgId: ORG_B })
      } else {
        expect(mockGetActivePromotions).toHaveBeenCalledWith(TENANT_ID, ORG_B)
      }
    })
  })
})
