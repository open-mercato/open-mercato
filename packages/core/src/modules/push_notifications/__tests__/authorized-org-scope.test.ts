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
  buildAuthorizedOrganizationReadWhere,
  buildCrudErrorResponse,
  isOrganizationRecordReadable,
  isUnresolvedScopeSentinel,
  resolveAuthorizedMultiOrgScope,
  resolveAuthorizedSingleOrgScope,
  throwIfSelectionRejected,
} from '../lib/authorizedOrgScope'
import { GET as getDeliveryById } from '../api/deliveries/[id]/route'

const TENANT_A = '11111111-1111-4111-8111-111111111111'
const TENANT_B = '11111111-1111-4111-8111-111111111112'
const ORG_A = '22222222-2222-4222-8222-222222222221'
const ORG_B = '22222222-2222-4222-8222-222222222222'
const ORG_C = '22222222-2222-4222-8222-222222222223'
const USER_ID = '33333333-3333-4333-8333-333333333333'
const DELIVERY_ID = '44444444-4444-4444-8444-444444444444'

const translate = (key: string, fallback?: string) => `t:${key}:${fallback ?? key}`

function makeRequest(method: 'GET' | 'POST', headers?: Record<string, string>): Request {
  return new Request(`http://localhost/api/push_notifications/deliveries/${DELIVERY_ID}`, {
    method,
    headers: headers ?? {},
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

  describe('isUnresolvedScopeSentinel', () => {
    it('treats null, undefined, tenantId: null, and blank tenantId as unresolved sentinels', () => {
      expect(isUnresolvedScopeSentinel(null)).toBe(true)
      expect(isUnresolvedScopeSentinel(undefined)).toBe(true)
      expect(isUnresolvedScopeSentinel({ selectedId: ORG_A, filterIds: [ORG_A], allowedIds: [ORG_A], tenantId: null })).toBe(true)
      expect(isUnresolvedScopeSentinel({ selectedId: ORG_A, filterIds: [ORG_A], allowedIds: [ORG_A], tenantId: '   ' })).toBe(true)
      expect(isUnresolvedScopeSentinel({ selectedId: ORG_A, filterIds: [ORG_A], allowedIds: [ORG_A], tenantId: TENANT_A })).toBe(false)
    })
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
        throwIfSelectionRejected(scope, makeRequest('GET', { cookie: 'om_selected_org=stale' }), translate)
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
        throwIfSelectionRejected(scope, makeRequest('POST', { cookie: 'om_selected_org=stale' }), translate)
      } catch (err) {
        caught = err
      }
      expect(caught).toBeInstanceOf(CrudHttpError)
      const httpErr = caught as CrudHttpError
      expect(httpErr.status).toBe(422)
      expect(httpErr.body).toMatchObject({ code: 'organization_selection_invalid' })
      expect(httpErr.headers).toBeUndefined()
    })

    it('throws translated 403 when selection was rejected by feature scope or empty allowedIds', () => {
      isSelectionRejectedByFeatureScopeMock.mockReturnValue(true)
      const scope: OrganizationScope = {
        tenantId: TENANT_A,
        selectedId: null,
        filterIds: [],
        allowedIds: [ORG_B],
        selectionRejected: true,
      }
      let caught: unknown
      try {
        throwIfSelectionRejected(scope, makeRequest('GET'), translate)
      } catch (err) {
        caught = err
      }
      expect(caught).toBeInstanceOf(CrudHttpError)
      expect((caught as CrudHttpError).status).toBe(403)
      expect((caught as CrudHttpError).body).toEqual({ error: 't:api.errors.forbidden:Forbidden' })
    })
  })

  describe('resolveAuthorizedSingleOrgScope', () => {
    it('resolves authorized selected org B instead of falling back to home auth.orgId (org A)', async () => {
      const resolved = await resolveAuthorizedSingleOrgScope({
        scope: { tenantId: TENANT_A, selectedId: ORG_B, filterIds: [ORG_B], allowedIds: [ORG_B] },
        auth: makeAuth({ orgId: ORG_A }),
        request: makeRequest('POST', { cookie: `om_selected_org=${ORG_B}` }),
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
          request: makeRequest('POST', { cookie: 'om_selected_org=__all__' }),
          translate,
        }),
      ).rejects.toMatchObject({ status: 400, body: { code: 'organization_scope_required' } })
    })

    it('fails closed with 400 when scope is unresolved (null or tenantId: null)', async () => {
      await expect(
        resolveAuthorizedSingleOrgScope({
          scope: null,
          auth: makeAuth({ orgId: ORG_A }),
          request: makeRequest('POST'),
          translate,
        }),
      ).rejects.toMatchObject({ status: 400, body: { code: 'organization_scope_required' } })

      await expect(
        resolveAuthorizedSingleOrgScope({
          scope: { selectedId: ORG_A, filterIds: [ORG_A], allowedIds: [ORG_A], tenantId: null },
          auth: makeAuth({ orgId: ORG_A }),
          request: makeRequest('POST'),
          translate,
        }),
      ).rejects.toMatchObject({ status: 400, body: { code: 'organization_scope_required' } })
    })

    it('fails closed with translated 403 when scope is explicitly empty', async () => {
      await expect(
        resolveAuthorizedSingleOrgScope({
          scope: { tenantId: TENANT_A, selectedId: null, filterIds: [], allowedIds: [] },
          auth: makeAuth({ orgId: ORG_A }),
          request: makeRequest('POST'),
          translate,
        }),
      ).rejects.toMatchObject({ status: 403, body: { error: 't:api.errors.forbidden:Forbidden' } })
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
      expect(resolveOrganizationScopeForRequestMock).toHaveBeenCalledWith(expect.objectContaining({
        selectedId: ORG_A,
        tenantId: TENANT_A,
      }))
    })

    it('fails closed with 400 when superadmin switched to a foreign tenant without selecting an org', async () => {
      const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
      await expect(
        resolveAuthorizedSingleOrgScope({
          container,
          scope: { tenantId: TENANT_B, selectedId: null, filterIds: null, allowedIds: null },
          auth: makeAuth({ isSuperAdmin: true, tenantId: TENANT_B, actorTenantId: TENANT_A, orgId: ORG_A }),
          request: makeRequest('POST'),
          translate,
        }),
      ).rejects.toMatchObject({ status: 400, body: { code: 'organization_scope_required' } })
    })
  })

  describe('resolveAuthorizedMultiOrgScope and isOrganizationRecordReadable', () => {
    it('narrows restricted multi-org scope to allowed orgs and denies null-org rows', () => {
      const request = makeRequest('GET', { cookie: 'om_selected_org=__all__' })
      const resolved = resolveAuthorizedMultiOrgScope({
        scope: { tenantId: TENANT_A, selectedId: null, filterIds: [ORG_B], allowedIds: [ORG_B] },
        auth: makeAuth({ orgId: ORG_A }),
        request,
        translate,
      })
      expect(resolved.organizationIds).toEqual([ORG_B])
      expect(isOrganizationRecordReadable(resolved, ORG_B, request)).toBe(true)
      expect(isOrganizationRecordReadable(resolved, ORG_A, request)).toBe(false)
      expect(isOrganizationRecordReadable(resolved, null, request)).toBe(false)
    })

    it('allows unrestricted admin without org selection to read null-org rows, but denies when cookie or header narrows scope', () => {
      const noSelectionReq = makeRequest('GET')
      const scope: OrganizationScope = { tenantId: TENANT_A, selectedId: ORG_A, filterIds: [ORG_A], allowedIds: null }
      const resolvedNoSelection = resolveAuthorizedMultiOrgScope({
        scope,
        auth: makeAuth({ orgId: ORG_A }),
        request: noSelectionReq,
        translate,
      })
      expect(isOrganizationRecordReadable(resolvedNoSelection, ORG_A, noSelectionReq)).toBe(true)
      expect(isOrganizationRecordReadable(resolvedNoSelection, null, noSelectionReq)).toBe(true)
      expect(isOrganizationRecordReadable(resolvedNoSelection, ORG_B, noSelectionReq)).toBe(false)

      const selectedCookieReq = makeRequest('GET', { cookie: `om_selected_org=${ORG_B}` })
      const selectedScope: OrganizationScope = { tenantId: TENANT_A, selectedId: ORG_B, filterIds: [ORG_B], allowedIds: null }
      const resolvedSelected = resolveAuthorizedMultiOrgScope({
        scope: selectedScope,
        auth: makeAuth({ orgId: ORG_A }),
        request: selectedCookieReq,
        translate,
      })
      expect(isOrganizationRecordReadable(resolvedSelected, ORG_B, selectedCookieReq)).toBe(true)
      expect(isOrganizationRecordReadable(resolvedSelected, ORG_A, selectedCookieReq)).toBe(false)
      expect(isOrganizationRecordReadable(resolvedSelected, null, selectedCookieReq)).toBe(false)

      const headerNarrowedReq = makeRequest('GET', { 'x-om-effective-organization': ORG_B })
      expect(isOrganizationRecordReadable(resolvedSelected, ORG_B, headerNarrowedReq)).toBe(true)
      expect(isOrganizationRecordReadable(resolvedSelected, null, headerNarrowedReq)).toBe(false)
    })

    it('builds exact MikroORM query predicates preserving unrestricted, null-org, and restricted org rules', () => {
      const allOrgsScope = resolveAuthorizedMultiOrgScope({
        scope: { tenantId: TENANT_A, selectedId: null, filterIds: null, allowedIds: null },
        auth: makeAuth({ isSuperAdmin: true, orgId: null }),
        request: makeRequest('GET', { cookie: 'om_selected_org=__all__' }),
        translate,
      })
      expect(buildAuthorizedOrganizationReadWhere(DELIVERY_ID, allOrgsScope, makeRequest('GET', { cookie: 'om_selected_org=__all__' }))).toEqual({
        id: DELIVERY_ID,
        tenantId: TENANT_A,
      })

      const noSelectionReq = makeRequest('GET')
      const unrestrictedDefault = resolveAuthorizedMultiOrgScope({
        scope: { tenantId: TENANT_A, selectedId: ORG_A, filterIds: [ORG_A], allowedIds: null },
        auth: makeAuth({ orgId: ORG_A }),
        request: noSelectionReq,
        translate,
      })
      expect(buildAuthorizedOrganizationReadWhere(DELIVERY_ID, unrestrictedDefault, noSelectionReq)).toEqual({
        id: DELIVERY_ID,
        tenantId: TENANT_A,
        $or: [{ organizationId: ORG_A }, { organizationId: null }],
      })

      const explicitCookieReq = makeRequest('GET', { cookie: `om_selected_org=${ORG_B}` })
      const unrestrictedExplicit = resolveAuthorizedMultiOrgScope({
        scope: { tenantId: TENANT_A, selectedId: ORG_B, filterIds: [ORG_B], allowedIds: null },
        auth: makeAuth({ orgId: ORG_A }),
        request: explicitCookieReq,
        translate,
      })
      expect(buildAuthorizedOrganizationReadWhere(DELIVERY_ID, unrestrictedExplicit, explicitCookieReq)).toEqual({
        id: DELIVERY_ID,
        tenantId: TENANT_A,
        organizationId: ORG_B,
      })

      const restrictedMultiReq = makeRequest('GET', { cookie: 'om_selected_org=__all__' })
      const restrictedMulti = resolveAuthorizedMultiOrgScope({
        scope: { tenantId: TENANT_A, selectedId: null, filterIds: [ORG_B, ORG_C], allowedIds: [ORG_B, ORG_C] },
        auth: makeAuth({ orgId: ORG_A }),
        request: restrictedMultiReq,
        translate,
      })
      expect(buildAuthorizedOrganizationReadWhere(DELIVERY_ID, restrictedMulti, restrictedMultiReq)).toEqual({
        id: DELIVERY_ID,
        tenantId: TENANT_A,
        organizationId: { $in: [ORG_B, ORG_C] },
      })

      expect(
        buildAuthorizedOrganizationReadWhere(
          DELIVERY_ID,
          { ...restrictedMulti, organizationIds: [] },
          restrictedMultiReq,
        ),
      ).toEqual({ id: { $in: [] } })
    })

    it('preserves headers and translates body in buildCrudErrorResponse', async () => {
      const err = new CrudHttpError(
        422,
        { error: 'api.errors.organizationSelectionInvalid', code: 'organization_selection_invalid' },
        { headers: { 'set-cookie': CLEAR_SELECTED_ORG_COOKIE } },
      )
      const res = buildCrudErrorResponse(err, translate)
      expect(res.status).toBe(422)
      expect(res.headers.get('set-cookie')).toBe(CLEAR_SELECTED_ORG_COOKIE)
      await expect(res.json()).resolves.toEqual({
        error: 't:api.errors.organizationSelectionInvalid:api.errors.organizationSelectionInvalid',
        code: 'organization_selection_invalid',
      })
    })
  })
})

describe('GET /api/push_notifications/deliveries/[id] authorized org scope', () => {
  let findOneMock: jest.Mock
  let logManyMock: jest.Mock

  function matchesDeliveryWhere(
    delivery: Record<string, unknown>,
    where: Record<string, unknown>,
  ): boolean {
    if (where.id && typeof where.id === 'object' && '$in' in (where.id as Record<string, unknown>)) {
      const ids = (where.id as { $in: unknown[] }).$in
      if (!ids.includes(delivery.id)) return false
    } else if (where.id !== undefined && delivery.id !== where.id) {
      return false
    }
    if (where.tenantId !== undefined && delivery.tenantId !== where.tenantId) {
      return false
    }
    const matchesOrg = (cond: unknown, value: unknown): boolean => {
      if (cond === null) return value === null || value === undefined
      if (typeof cond === 'string') return value === cond
      if (cond && typeof cond === 'object' && '$in' in (cond as Record<string, unknown>)) {
        return ((cond as { $in: unknown[] }).$in).includes(value)
      }
      return false
    }
    if (Array.isArray(where.$or)) {
      const anyMatched = where.$or.some((branch) =>
        matchesOrg((branch as Record<string, unknown>).organizationId, delivery.organizationId ?? null),
      )
      if (!anyMatched) return false
    }
    if ('organizationId' in where && !matchesOrg(where.organizationId, delivery.organizationId ?? null)) {
      return false
    }
    return true
  }

  function setupRoute(opts: {
    auth: AuthContext | null
    scope: OrganizationScope | null
    delivery?: Record<string, unknown> | null
  }) {
    findOneMock = jest.fn(async (_entity: unknown, where: Record<string, unknown>) => {
      if (!opts.delivery) return null
      return matchesDeliveryWhere(opts.delivery, where) ? opts.delivery : null
    })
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

    const res = await getDeliveryById(makeRequest('GET', { cookie: 'om_selected_org=stale-org' }), { params: { id: DELIVERY_ID } })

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

  it('returns early 403 when feature scope rejects selected org BEFORE querying DB', async () => {
    isSelectionRejectedByFeatureScopeMock.mockReturnValue(true)
    setupRoute({
      auth: makeAuth({ orgId: ORG_A }),
      scope: {
        tenantId: TENANT_A,
        selectedId: null,
        filterIds: [],
        allowedIds: [ORG_B],
        selectionRejected: true,
      },
      delivery: { id: DELIVERY_ID, tenantId: TENANT_A, organizationId: ORG_A, status: 'sent', attempts: 1 },
    })

    const res = await getDeliveryById(makeRequest('GET', { cookie: `om_selected_org=${ORG_A}` }), { params: { id: DELIVERY_ID } })

    expect(res.status).toBe(403)
    expect(findOneMock).not.toHaveBeenCalled()
    expect(logManyMock).not.toHaveBeenCalled()
  })

  it('scopes delivery query to authorized org B, audits read, and returns identical 404 for out-of-scope, null-org, and missing rows', async () => {
    const scopeB: OrganizationScope = { tenantId: TENANT_A, selectedId: ORG_B, filterIds: [ORG_B], allowedIds: [ORG_B] }
    const reqB = makeRequest('GET', { cookie: `om_selected_org=${ORG_B}` })

    setupRoute({
      auth: makeAuth({ orgId: ORG_A }),
      scope: scopeB,
      delivery: { id: DELIVERY_ID, tenantId: TENANT_A, organizationId: ORG_B, status: 'sent', attempts: 1 },
    })
    const okRes = await getDeliveryById(reqB, { params: { id: DELIVERY_ID } })
    expect(okRes.status).toBe(200)
    expect(findOneMock).toHaveBeenCalledWith(
      expect.anything(),
      { id: DELIVERY_ID, tenantId: TENANT_A, organizationId: ORG_B },
      undefined,
    )
    expect(logManyMock).toHaveBeenCalledWith(expect.arrayContaining([
      expect.objectContaining({
        tenantId: TENANT_A,
        organizationId: ORG_B,
        resourceId: DELIVERY_ID,
      }),
    ]))

    setupRoute({
      auth: makeAuth({ orgId: ORG_A }),
      scope: scopeB,
      delivery: null,
    })
    const missingRes = await getDeliveryById(reqB, { params: { id: DELIVERY_ID } })
    const missingBody = await missingRes.json()
    expect(missingRes.status).toBe(404)
    expect(logManyMock).not.toHaveBeenCalled()

    setupRoute({
      auth: makeAuth({ orgId: ORG_A }),
      scope: scopeB,
      delivery: { id: DELIVERY_ID, tenantId: TENANT_A, organizationId: ORG_A, status: 'sent', attempts: 1 },
    })
    const outOfScopeRes = await getDeliveryById(reqB, { params: { id: DELIVERY_ID } })
    expect(outOfScopeRes.status).toBe(404)
    expect(await outOfScopeRes.json()).toEqual(missingBody)
    expect(findOneMock).toHaveBeenCalledWith(
      expect.anything(),
      { id: DELIVERY_ID, tenantId: TENANT_A, organizationId: ORG_B },
      undefined,
    )
    expect(logManyMock).not.toHaveBeenCalled()

    setupRoute({
      auth: makeAuth({ orgId: ORG_A }),
      scope: scopeB,
      delivery: { id: DELIVERY_ID, tenantId: TENANT_A, organizationId: null, status: 'sent', attempts: 1 },
    })
    const nullOrgRes = await getDeliveryById(reqB, { params: { id: DELIVERY_ID } })
    expect(nullOrgRes.status).toBe(404)
    expect(await nullOrgRes.json()).toEqual(missingBody)
    expect(logManyMock).not.toHaveBeenCalled()
  })

  it('allows unrestricted admin without org selection to query org-or-null rows, and narrows to exact org on explicit selection', async () => {
    const defaultScope: OrganizationScope = { tenantId: TENANT_A, selectedId: ORG_A, filterIds: [ORG_A], allowedIds: null }
    setupRoute({
      auth: makeAuth({ orgId: ORG_A }),
      scope: defaultScope,
      delivery: { id: DELIVERY_ID, tenantId: TENANT_A, organizationId: null, status: 'sent', attempts: 1 },
    })
    const defaultNullRes = await getDeliveryById(makeRequest('GET'), { params: { id: DELIVERY_ID } })
    expect(defaultNullRes.status).toBe(200)
    expect(findOneMock).toHaveBeenCalledWith(
      expect.anything(),
      {
        id: DELIVERY_ID,
        tenantId: TENANT_A,
        $or: [{ organizationId: ORG_A }, { organizationId: null }],
      },
      undefined,
    )

    const narrowedScope: OrganizationScope = { tenantId: TENANT_A, selectedId: ORG_B, filterIds: [ORG_B], allowedIds: null }
    setupRoute({
      auth: makeAuth({ orgId: ORG_A }),
      scope: narrowedScope,
      delivery: { id: DELIVERY_ID, tenantId: TENANT_A, organizationId: null, status: 'sent', attempts: 1 },
    })
    const narrowedNullRes = await getDeliveryById(
      makeRequest('GET', { cookie: `om_selected_org=${ORG_B}` }),
      { params: { id: DELIVERY_ID } },
    )
    expect(narrowedNullRes.status).toBe(404)
    expect(findOneMock).toHaveBeenCalledWith(
      expect.anything(),
      { id: DELIVERY_ID, tenantId: TENANT_A, organizationId: ORG_B },
      undefined,
    )
  })

  it('allows superadmin with auth.tenantId=null to read a delivery in the switched scope tenant', async () => {
    setupRoute({
      auth: makeAuth({ isSuperAdmin: true, tenantId: null, orgId: null }),
      scope: { tenantId: TENANT_B, selectedId: ORG_B, filterIds: [ORG_B], allowedIds: null },
      delivery: { id: DELIVERY_ID, tenantId: TENANT_B, organizationId: ORG_B, status: 'sent', attempts: 1 },
    })

    const res = await getDeliveryById(makeRequest('GET', { cookie: `om_selected_org=${ORG_B}` }), { params: { id: DELIVERY_ID } })

    expect(res.status).toBe(200)
    expect(findOneMock).toHaveBeenCalledWith(
      expect.anything(),
      { id: DELIVERY_ID, tenantId: TENANT_B, organizationId: ORG_B },
      undefined,
    )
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
