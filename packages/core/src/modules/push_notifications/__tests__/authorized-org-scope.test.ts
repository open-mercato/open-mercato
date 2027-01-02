/** @jest-environment node */

import { asValue, createContainer, InjectionMode } from 'awilix'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest, type AuthContext } from '@open-mercato/shared/lib/auth/server'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import type { OrganizationScope } from '@open-mercato/core/modules/directory/utils/organizationScope'

const resolveOrganizationScopeForRequestMock = jest.fn()
const resolveAuthorizedOrganizationIdForRequestMock = jest.fn()
const isSelectionRejectedByFeatureScopeMock = jest.fn()

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    locale: 'en',
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  })),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: (...args: unknown[]) => resolveOrganizationScopeForRequestMock(...args),
  resolveAuthorizedOrganizationIdForRequest: (...args: unknown[]) => resolveAuthorizedOrganizationIdForRequestMock(...args),
  isSelectionRejectedByFeatureScope: (...args: unknown[]) => isSelectionRejectedByFeatureScopeMock(...args),
}))

import {
  CLEAR_SELECTED_ORG_COOKIE,
  buildCrudErrorResponse,
  isOrganizationRecordReadable,
  resolveAuthorizedMultiOrgScope,
  resolveAuthorizedSingleOrgScope,
  throwIfSelectionRejected,
} from '../lib/authorizedOrgScope'
import { GET as getDeliveryById } from '../api/deliveries/[id]/route'

const TENANT_A = '11111111-1111-4111-8111-111111111111'
const TENANT_B = '11111111-1111-4111-8111-111111111112'
const ORG_A = '22222222-2222-4222-8222-222222222221'
const ORG_B = '22222222-2222-4222-8222-222222222222'
const USER_ID = '33333333-3333-4333-8333-333333333333'
const DELIVERY_ID = '44444444-4444-4444-8444-444444444444'

const translate = (_key: string, fallback?: string) => fallback ?? _key

function makeRequest(method: 'GET' | 'POST', cookie?: string): Request {
  return new Request(`http://localhost/api/push_notifications/deliveries/${DELIVERY_ID}`, {
    method,
    headers: cookie ? { cookie } : {},
  })
}

function makeAuth(overrides?: Partial<NonNullable<AuthContext>>): NonNullable<AuthContext> {
  return {
    sub: USER_ID,
    tenantId: TENANT_A,
    orgId: ORG_A,
    isSuperAdmin: false,
    ...overrides,
  } as NonNullable<AuthContext>
}

describe('push_notifications authorizedOrgScope helpers', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    isSelectionRejectedByFeatureScopeMock.mockReturnValue(false)
    resolveAuthorizedOrganizationIdForRequestMock.mockResolvedValue(ORG_A)
  })

  describe('throwIfSelectionRejected', () => {
    it('throws 422 with Set-Cookie clear header on GET', () => {
      const scope: OrganizationScope = {
        tenantId: TENANT_A,
        selectedId: null,
        filterIds: [ORG_A],
        allowedIds: [ORG_A],
        selectionRejected: true,
      }
      let caught: unknown
      try {
        throwIfSelectionRejected(scope, makeRequest('GET', 'om_selected_org=stale'), translate)
      } catch (err) {
        caught = err
      }
      expect(caught).toBeInstanceOf(CrudHttpError)
      const httpErr = caught as CrudHttpError
      expect(httpErr.status).toBe(422)
      expect(httpErr.body).toMatchObject({ code: 'organization_selection_invalid' })
      expect(new Headers(httpErr.headers).get('set-cookie')).toBe(CLEAR_SELECTED_ORG_COOKIE)
    })

    it('throws 422 without Set-Cookie clear header on POST', () => {
      const scope: OrganizationScope = {
        tenantId: TENANT_A,
        selectedId: null,
        filterIds: [ORG_A],
        allowedIds: [ORG_A],
        selectionRejected: true,
      }
      let caught: unknown
      try {
        throwIfSelectionRejected(scope, makeRequest('POST', 'om_selected_org=stale'), translate)
      } catch (err) {
        caught = err
      }
      expect(caught).toBeInstanceOf(CrudHttpError)
      const httpErr = caught as CrudHttpError
      expect(httpErr.status).toBe(422)
      expect(httpErr.body).toMatchObject({ code: 'organization_selection_invalid' })
      expect(httpErr.headers).toBeUndefined()
    })

    it('throws 403 when selection was rejected by feature scope or empty allowedIds', () => {
      isSelectionRejectedByFeatureScopeMock.mockReturnValue(true)
      const scope: OrganizationScope = {
        tenantId: TENANT_A,
        selectedId: null,
        filterIds: [],
        allowedIds: [ORG_B],
        selectionRejected: true,
      }
      expect(() => throwIfSelectionRejected(scope, makeRequest('GET'), translate)).toThrow(CrudHttpError)
      try {
        throwIfSelectionRejected(scope, makeRequest('GET'), translate)
      } catch (err) {
        expect((err as CrudHttpError).status).toBe(403)
      }
    })
  })

  describe('resolveAuthorizedSingleOrgScope', () => {
    it('resolves authorized selected org B instead of falling back to home auth.orgId (org A)', async () => {
      const resolved = await resolveAuthorizedSingleOrgScope({
        scope: { tenantId: TENANT_A, selectedId: ORG_B, filterIds: [ORG_B], allowedIds: [ORG_B] },
        auth: makeAuth({ orgId: ORG_A }),
        request: makeRequest('POST', `om_selected_org=${ORG_B}`),
        translate,
      })
      expect(resolved.tenantId).toBe(TENANT_A)
      expect(resolved.organizationId).toBe(ORG_B)
      expect(resolved.scopedAuth.orgId).toBe(ORG_B)
      expect(resolved.organizationIds).toEqual([ORG_B])
    })

    it('fails closed with 400 organization_scope_required when __all__ is selected', async () => {
      await expect(
        resolveAuthorizedSingleOrgScope({
          scope: { tenantId: TENANT_A, selectedId: null, filterIds: null, allowedIds: null },
          auth: makeAuth({ orgId: ORG_A, isSuperAdmin: true }),
          request: makeRequest('POST', 'om_selected_org=__all__'),
          translate,
        }),
      ).rejects.toMatchObject({ status: 400, body: { code: 'organization_scope_required' } })
    })

    it('fails closed with 400 when scope is unresolved (null or missing tenantId)', async () => {
      await expect(
        resolveAuthorizedSingleOrgScope({
          scope: null,
          auth: makeAuth({ orgId: ORG_A }),
          request: makeRequest('POST'),
          translate,
        }),
      ).rejects.toMatchObject({ status: 400, body: { code: 'organization_scope_required' } })
    })

    it('fails closed with 403 when scope is explicitly empty', async () => {
      await expect(
        resolveAuthorizedSingleOrgScope({
          scope: { tenantId: TENANT_A, selectedId: null, filterIds: [], allowedIds: [] },
          auth: makeAuth({ orgId: ORG_A }),
          request: makeRequest('POST'),
          translate,
        }),
      ).rejects.toMatchObject({ status: 403 })
    })

    it('fails closed with 403 when non-superadmin scope tenant mismatches auth.tenantId', async () => {
      await expect(
        resolveAuthorizedSingleOrgScope({
          scope: { tenantId: TENANT_B, selectedId: ORG_B, filterIds: [ORG_B], allowedIds: [ORG_B] },
          auth: makeAuth({ tenantId: TENANT_A }),
          request: makeRequest('POST'),
          translate,
        }),
      ).rejects.toMatchObject({ status: 403 })
    })

    it('resolves superadmin default home org when no org cookie is set and actorTenant matches', async () => {
      const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
      resolveAuthorizedOrganizationIdForRequestMock.mockResolvedValue(ORG_A)
      resolveOrganizationScopeForRequestMock.mockResolvedValue({
        tenantId: TENANT_A,
        selectedId: ORG_A,
        filterIds: [ORG_A],
        allowedIds: null,
      })

      const resolved = await resolveAuthorizedSingleOrgScope({
        container,
        scope: { tenantId: TENANT_A, selectedId: null, filterIds: null, allowedIds: null },
        auth: makeAuth({ isSuperAdmin: true, tenantId: TENANT_A, orgId: ORG_A }),
        request: makeRequest('POST'),
        translate,
      })

      expect(resolved.organizationId).toBe(ORG_A)
      expect(resolved.tenantId).toBe(TENANT_A)
    })
  })

  describe('resolveAuthorizedMultiOrgScope and isOrganizationRecordReadable', () => {
    it('narrows restricted multi-org scope to allowed orgs and denies null-org rows', () => {
      const request = makeRequest('GET', 'om_selected_org=__all__')
      const resolved = resolveAuthorizedMultiOrgScope({
        scope: { tenantId: TENANT_A, selectedId: null, filterIds: [ORG_B], allowedIds: [ORG_B] },
        auth: makeAuth({ orgId: ORG_A }),
        request,
        translate,
        emptyScopeBehavior: 'forbid',
      })
      expect(resolved.organizationIds).toEqual([ORG_B])
      expect(isOrganizationRecordReadable(resolved, ORG_B, request)).toBe(true)
      expect(isOrganizationRecordReadable(resolved, ORG_A, request)).toBe(false)
      expect(isOrganizationRecordReadable(resolved, null, request)).toBe(false)
    })

    it('allows unrestricted admin without org cookie to read null-org rows, but denies when org cookie narrows scope', () => {
      const noCookieReq = makeRequest('GET')
      const scope: OrganizationScope = { tenantId: TENANT_A, selectedId: ORG_A, filterIds: [ORG_A], allowedIds: null }
      const resolvedNoCookie = resolveAuthorizedMultiOrgScope({
        scope,
        auth: makeAuth({ orgId: ORG_A }),
        request: noCookieReq,
        translate,
        emptyScopeBehavior: 'forbid',
      })
      expect(isOrganizationRecordReadable(resolvedNoCookie, ORG_A, noCookieReq)).toBe(true)
      expect(isOrganizationRecordReadable(resolvedNoCookie, null, noCookieReq)).toBe(true)
      expect(isOrganizationRecordReadable(resolvedNoCookie, ORG_B, noCookieReq)).toBe(false)

      const selectedCookieReq = makeRequest('GET', `om_selected_org=${ORG_B}`)
      const selectedScope: OrganizationScope = { tenantId: TENANT_A, selectedId: ORG_B, filterIds: [ORG_B], allowedIds: null }
      const resolvedSelected = resolveAuthorizedMultiOrgScope({
        scope: selectedScope,
        auth: makeAuth({ orgId: ORG_A }),
        request: selectedCookieReq,
        translate,
        emptyScopeBehavior: 'forbid',
      })
      expect(isOrganizationRecordReadable(resolvedSelected, ORG_B, selectedCookieReq)).toBe(true)
      expect(isOrganizationRecordReadable(resolvedSelected, ORG_A, selectedCookieReq)).toBe(false)
      expect(isOrganizationRecordReadable(resolvedSelected, null, selectedCookieReq)).toBe(false)
    })

    it('preserves headers in buildCrudErrorResponse', async () => {
      const err = new CrudHttpError(
        422,
        { error: 'Invalid selection', code: 'organization_selection_invalid' },
        { headers: { 'set-cookie': CLEAR_SELECTED_ORG_COOKIE } },
      )
      const res = buildCrudErrorResponse(err, undefined, translate)
      expect(res.status).toBe(422)
      expect(res.headers.get('set-cookie')).toBe(CLEAR_SELECTED_ORG_COOKIE)
      await expect(res.json()).resolves.toEqual({ error: 'Invalid selection', code: 'organization_selection_invalid' })
    })
  })
})

describe('GET /api/push_notifications/deliveries/[id] authorized org scope', () => {
  let findOneMock: jest.Mock
  let logManyMock: jest.Mock

  function setupRoute(opts: {
    auth: AuthContext | null
    scope: OrganizationScope | null
    delivery?: Record<string, unknown> | null
  }) {
    findOneMock = jest.fn(async () => opts.delivery ?? null)
    logManyMock = jest.fn(async () => {})
    const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
    container.register({
      em: asValue({ findOne: findOneMock }),
      accessLogService: asValue({ log: jest.fn(async () => {}), logMany: logManyMock }),
    })
    jest.mocked(createRequestContainer).mockResolvedValue(container as never)
    jest.mocked(getAuthFromRequest).mockResolvedValue(opts.auth as never)
    resolveOrganizationScopeForRequestMock.mockResolvedValue(opts.scope)
  }

  beforeEach(() => {
    jest.clearAllMocks()
    isSelectionRejectedByFeatureScopeMock.mockReturnValue(false)
  })

  it('returns 422 + Set-Cookie clear on rejected selection BEFORE querying DB', async () => {
    setupRoute({
      auth: makeAuth({ orgId: ORG_A }),
      scope: {
        tenantId: TENANT_A,
        selectedId: null,
        filterIds: [ORG_A],
        allowedIds: [ORG_A],
        selectionRejected: true,
      },
      delivery: { id: DELIVERY_ID, tenantId: TENANT_A, organizationId: ORG_A, status: 'sent', attempts: 1 },
    })

    const res = await getDeliveryById(makeRequest('GET', 'om_selected_org=stale-org'), { params: { id: DELIVERY_ID } })

    expect(res.status).toBe(422)
    expect(await res.json()).toMatchObject({ code: 'organization_selection_invalid' })
    expect(res.headers.get('set-cookie')).toBe(CLEAR_SELECTED_ORG_COOKIE)
    expect(findOneMock).not.toHaveBeenCalled()
  })

  it('returns 403 on empty scope BEFORE querying DB (no existence oracle)', async () => {
    setupRoute({
      auth: makeAuth({ orgId: ORG_A }),
      scope: { tenantId: TENANT_A, selectedId: null, filterIds: [], allowedIds: [] },
      delivery: { id: DELIVERY_ID, tenantId: TENANT_A, organizationId: ORG_A, status: 'sent', attempts: 1 },
    })

    const res = await getDeliveryById(makeRequest('GET'), { params: { id: DELIVERY_ID } })

    expect(res.status).toBe(403)
    expect(findOneMock).not.toHaveBeenCalled()
  })

  it('returns 400 organization_scope_required when scope is unresolved', async () => {
    setupRoute({
      auth: makeAuth({ orgId: ORG_A }),
      scope: null,
      delivery: { id: DELIVERY_ID, tenantId: TENANT_A, organizationId: ORG_A, status: 'sent', attempts: 1 },
    })

    const res = await getDeliveryById(makeRequest('GET'), { params: { id: DELIVERY_ID } })

    expect(res.status).toBe(400)
    expect(await res.json()).toMatchObject({ code: 'organization_scope_required' })
    expect(findOneMock).not.toHaveBeenCalled()
  })

  it('allows authorized org B user to read org B delivery and denies org A and null-org deliveries', async () => {
    const scopeB: OrganizationScope = { tenantId: TENANT_A, selectedId: ORG_B, filterIds: [ORG_B], allowedIds: [ORG_B] }
    const reqB = makeRequest('GET', `om_selected_org=${ORG_B}`)

    setupRoute({
      auth: makeAuth({ orgId: ORG_A }),
      scope: scopeB,
      delivery: { id: DELIVERY_ID, tenantId: TENANT_A, organizationId: ORG_B, status: 'sent', attempts: 1 },
    })
    expect((await getDeliveryById(reqB, { params: { id: DELIVERY_ID } })).status).toBe(200)

    setupRoute({
      auth: makeAuth({ orgId: ORG_A }),
      scope: scopeB,
      delivery: { id: DELIVERY_ID, tenantId: TENANT_A, organizationId: ORG_A, status: 'sent', attempts: 1 },
    })
    expect((await getDeliveryById(reqB, { params: { id: DELIVERY_ID } })).status).toBe(403)

    setupRoute({
      auth: makeAuth({ orgId: ORG_A }),
      scope: scopeB,
      delivery: { id: DELIVERY_ID, tenantId: TENANT_A, organizationId: null, status: 'sent', attempts: 1 },
    })
    expect((await getDeliveryById(reqB, { params: { id: DELIVERY_ID } })).status).toBe(403)
  })

  it('denies cross-tenant scope mismatch for non-superadmin BEFORE querying DB', async () => {
    setupRoute({
      auth: makeAuth({ tenantId: TENANT_A, orgId: ORG_A }),
      scope: { tenantId: TENANT_B, selectedId: ORG_B, filterIds: [ORG_B], allowedIds: [ORG_B] },
      delivery: { id: DELIVERY_ID, tenantId: TENANT_B, organizationId: ORG_B, status: 'sent', attempts: 1 },
    })

    const res = await getDeliveryById(makeRequest('GET'), { params: { id: DELIVERY_ID } })

    expect(res.status).toBe(403)
    expect(findOneMock).not.toHaveBeenCalled()
  })
})
