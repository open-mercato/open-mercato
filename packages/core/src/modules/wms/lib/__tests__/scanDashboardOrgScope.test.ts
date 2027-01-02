/** @jest-environment node */

import type { AwilixContainer } from 'awilix'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { EFFECTIVE_ORGANIZATION_HEADER } from '@open-mercato/shared/lib/access/effectiveOrganization'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import type { OrganizationScope } from '@open-mercato/core/modules/directory/utils/organizationScope'

const resolveOrganizationScopeForRequestMock = jest.fn()
const isSelectionRejectedByFeatureScopeMock = jest.fn()

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: (...args: unknown[]) => resolveOrganizationScopeForRequestMock(...args),
  isSelectionRejectedByFeatureScope: (...args: unknown[]) => isSelectionRejectedByFeatureScopeMock(...args),
}))

import {
  CLEAR_SELECTED_ORG_COOKIE,
  assertScanBodyTenantId,
  buildScanDashboardCrudErrorResponse,
  buildScopedWmsCommandContext,
  isUnresolvedScopeSentinel,
  resolveAuthorizedScanDashboardSingleOrgScope,
  throwIfSelectionRejected,
} from '../scanDashboardOrgScope'

const TENANT_A = '11111111-1111-4111-8111-111111111111'
const TENANT_B = '11111111-1111-4111-8111-111111111112'
const ORG_A = '22222222-2222-4222-8222-222222222221'
const ORG_B = '22222222-2222-4222-8222-222222222222'
const ORG_C = '22222222-2222-4222-8222-222222222223'
const USER_ID = '33333333-3333-4333-8333-333333333333'

const translate = (key: string, fallback?: string) => `t:${key}:${fallback ?? key}`
const dummyContainer = {} as AwilixContainer

function makeRequest(method: 'GET' | 'POST', headers?: Record<string, string>): Request {
  return new Request('http://localhost/api/wms/dashboard/operational', {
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

describe('scanDashboardOrgScope helpers', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    isSelectionRejectedByFeatureScopeMock.mockReturnValue(false)
  })

  describe('isUnresolvedScopeSentinel', () => {
    it('treats null, undefined, tenantId null, and blank tenantId as unresolved sentinels', () => {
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
        filterIds: [ORG_B],
        allowedIds: [ORG_B],
        selectionRejected: true,
      }
      let caught: unknown
      try {
        throwIfSelectionRejected(scope, makeRequest('GET', { cookie: `om_selected_org=${ORG_C}` }), translate)
      } catch (error) {
        caught = error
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
        filterIds: [ORG_B],
        allowedIds: [ORG_B],
        selectionRejected: true,
      }
      let caught: unknown
      try {
        throwIfSelectionRejected(scope, makeRequest('POST', { cookie: `om_selected_org=${ORG_C}` }), translate)
      } catch (error) {
        caught = error
      }
      expect(caught).toBeInstanceOf(CrudHttpError)
      const httpErr = caught as CrudHttpError
      expect(httpErr.status).toBe(422)
      expect(httpErr.body).toMatchObject({ code: 'organization_selection_invalid' })
      expect(httpErr.headers).toBeUndefined()
    })

    it('throws 403 without clearing cookie when rejected by feature scope or empty allowedIds', () => {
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
      } catch (error) {
        caught = error
      }
      expect(caught).toBeInstanceOf(CrudHttpError)
      expect((caught as CrudHttpError).status).toBe(403)
      expect((caught as CrudHttpError).headers).toBeUndefined()
    })
  })

  describe('resolveAuthorizedScanDashboardSingleOrgScope', () => {
    it('throws 401 when auth is missing or has blank sub or non-superadmin missing tenantId', async () => {
      await expect(
        resolveAuthorizedScanDashboardSingleOrgScope({
          auth: null,
          scope: { tenantId: TENANT_A, selectedId: ORG_A, filterIds: [ORG_A], allowedIds: [ORG_A] },
          request: makeRequest('GET'),
          translate,
        }),
      ).rejects.toMatchObject({ status: 401 })

      await expect(
        resolveAuthorizedScanDashboardSingleOrgScope({
          auth: makeAuth({ sub: '   ' }),
          scope: { tenantId: TENANT_A, selectedId: ORG_A, filterIds: [ORG_A], allowedIds: [ORG_A] },
          request: makeRequest('GET'),
          translate,
        }),
      ).rejects.toMatchObject({ status: 401 })

      await expect(
        resolveAuthorizedScanDashboardSingleOrgScope({
          auth: makeAuth({ tenantId: null }),
          scope: { tenantId: TENANT_A, selectedId: ORG_A, filterIds: [ORG_A], allowedIds: [ORG_A] },
          request: makeRequest('GET'),
          translate,
        }),
      ).rejects.toMatchObject({ status: 401 })
    })

    it('fails closed with 400 organization_scope_required on unresolved scope sentinels', async () => {
      for (const sentinel of [
        null,
        { tenantId: null, selectedId: ORG_A, filterIds: [ORG_A], allowedIds: [ORG_A] },
        { tenantId: '   ', selectedId: ORG_A, filterIds: [ORG_A], allowedIds: [ORG_A] },
      ]) {
        await expect(
          resolveAuthorizedScanDashboardSingleOrgScope({
            auth: makeAuth(),
            scope: sentinel,
            request: makeRequest('GET'),
            translate,
          }),
        ).rejects.toMatchObject({ status: 400, body: { code: 'organization_scope_required' } })
      }
    })

    it('fails closed with 403 on cross-tenant scope mismatch for non-superadmin', async () => {
      await expect(
        resolveAuthorizedScanDashboardSingleOrgScope({
          auth: makeAuth({ tenantId: TENANT_A }),
          scope: { tenantId: TENANT_B, selectedId: ORG_A, filterIds: [ORG_A], allowedIds: [ORG_A] },
          request: makeRequest('GET'),
          translate,
        }),
      ).rejects.toMatchObject({ status: 403 })
    })

    it('fails closed with 400 on om_selected_org=__all__ without falling back to home auth.orgId', async () => {
      await expect(
        resolveAuthorizedScanDashboardSingleOrgScope({
          container: dummyContainer,
          auth: makeAuth({ orgId: ORG_A, isSuperAdmin: true }),
          scope: { tenantId: TENANT_A, selectedId: null, filterIds: null, allowedIds: null },
          request: makeRequest('GET', { cookie: 'om_selected_org=__all__' }),
          translate,
        }),
      ).rejects.toMatchObject({ status: 400, body: { code: 'organization_scope_required' } })
    })

    it('honors x-om-effective-organization when it matches selectedId even if cookie is __all__', async () => {
      const resolved = await resolveAuthorizedScanDashboardSingleOrgScope({
        container: dummyContainer,
        auth: makeAuth({ orgId: ORG_A }),
        scope: { tenantId: TENANT_A, selectedId: ORG_B, filterIds: [ORG_B], allowedIds: [ORG_B] },
        request: makeRequest('POST', {
          cookie: 'om_selected_org=__all__',
          [EFFECTIVE_ORGANIZATION_HEADER]: ORG_B,
        }),
        translate,
      })
      expect(resolved.organizationId).toBe(ORG_B)
      expect(resolved.scopedAuth.orgId).toBe(ORG_B)
    })

    it('resolves authorized selected org B and emits scopedAuth with orgId=orgB', async () => {
      const resolved = await resolveAuthorizedScanDashboardSingleOrgScope({
        container: dummyContainer,
        auth: makeAuth({ orgId: ORG_A }),
        scope: { tenantId: TENANT_A, selectedId: ORG_B, filterIds: [ORG_B, ORG_C], allowedIds: [ORG_B] },
        request: makeRequest('POST', { cookie: `om_selected_org=${ORG_B}` }),
        translate,
      })
      expect(resolved.tenantId).toBe(TENANT_A)
      expect(resolved.organizationId).toBe(ORG_B)
      expect(resolved.scopedAuth.orgId).toBe(ORG_B)
      expect(resolved.scopedAuth.tenantId).toBe(TENANT_A)
      expect(resolved.organizationIds).toEqual([ORG_B])
    })

    it('rejects selectedId outside allowedIds with 403', async () => {
      await expect(
        resolveAuthorizedScanDashboardSingleOrgScope({
          auth: makeAuth({ orgId: ORG_A }),
          scope: { tenantId: TENANT_A, selectedId: ORG_A, filterIds: [ORG_A], allowedIds: [ORG_B] },
          request: makeRequest('GET'),
          translate,
        }),
      ).rejects.toMatchObject({ status: 403 })
    })

    it('denies home org A with 403 when role is restricted to org B and selectedId is null', async () => {
      await expect(
        resolveAuthorizedScanDashboardSingleOrgScope({
          auth: makeAuth({ orgId: ORG_A }),
          scope: { tenantId: TENANT_A, selectedId: null, filterIds: [ORG_B], allowedIds: [ORG_B] },
          request: makeRequest('GET'),
          translate,
        }),
      ).rejects.toMatchObject({ status: 403 })
    })

    it('never falls back to raw home auth.orgId for non-superadmin when selectedId is null', async () => {
      await expect(
        resolveAuthorizedScanDashboardSingleOrgScope({
          container: dummyContainer,
          auth: makeAuth({ orgId: ORG_A, isSuperAdmin: false }),
          scope: { tenantId: TENANT_A, selectedId: null, filterIds: null, allowedIds: null },
          request: makeRequest('POST'),
          translate,
        }),
      ).rejects.toMatchObject({ status: 400, body: { code: 'organization_scope_required' } })
    })

    it('re-validates superadmin default home org when unrestricted and no explicit org cookie is set', async () => {
      resolveOrganizationScopeForRequestMock.mockResolvedValueOnce({
        tenantId: TENANT_A,
        selectedId: ORG_A,
        filterIds: [ORG_A],
        allowedIds: null,
      })

      const resolved = await resolveAuthorizedScanDashboardSingleOrgScope({
        container: dummyContainer,
        auth: makeAuth({ orgId: ORG_A, isSuperAdmin: true }),
        scope: { tenantId: TENANT_A, selectedId: null, filterIds: null, allowedIds: null },
        request: makeRequest('GET'),
        translate,
      })
      expect(resolved.organizationId).toBe(ORG_A)
      expect(resolved.scopedAuth.orgId).toBe(ORG_A)
      expect(resolveOrganizationScopeForRequestMock).toHaveBeenCalledWith(
        expect.objectContaining({ selectedId: ORG_A, tenantId: TENANT_A }),
      )
    })

    it('fails closed 400 for superadmin when default home org re-validation is rejected or tenant differs', async () => {
      resolveOrganizationScopeForRequestMock.mockResolvedValueOnce({
        tenantId: TENANT_A,
        selectedId: null,
        filterIds: [],
        allowedIds: null,
        selectionRejected: true,
      })

      await expect(
        resolveAuthorizedScanDashboardSingleOrgScope({
          container: dummyContainer,
          auth: makeAuth({ orgId: ORG_A, isSuperAdmin: true }),
          scope: { tenantId: TENANT_A, selectedId: null, filterIds: null, allowedIds: null },
          request: makeRequest('GET'),
          translate,
        }),
      ).rejects.toMatchObject({ status: 400, body: { code: 'organization_scope_required' } })

      await expect(
        resolveAuthorizedScanDashboardSingleOrgScope({
          container: dummyContainer,
          auth: makeAuth({ orgId: null, actorOrgId: ORG_A, tenantId: TENANT_B, actorTenantId: TENANT_A, isSuperAdmin: true }),
          scope: { tenantId: TENANT_B, selectedId: null, filterIds: null, allowedIds: null },
          request: makeRequest('GET'),
          translate,
        }),
      ).rejects.toMatchObject({ status: 400, body: { code: 'organization_scope_required' } })
    })
  })

  describe('assertScanBodyTenantId', () => {
    it('rejects mismatched tenantId/tenant_id with 403 and blank/non-string with 400', () => {
      expect(() => assertScanBodyTenantId({ tenantId: TENANT_A }, TENANT_A, translate)).not.toThrow()
      expect(() => assertScanBodyTenantId({ tenantId: TENANT_B }, TENANT_A, translate)).toThrow(CrudHttpError)
      try {
        assertScanBodyTenantId({ tenant_id: TENANT_B }, TENANT_A, translate)
      } catch (err) {
        expect((err as CrudHttpError).status).toBe(403)
      }
      try {
        assertScanBodyTenantId({ tenantId: '   ' }, TENANT_A, translate)
      } catch (err) {
        expect((err as CrudHttpError).status).toBe(400)
      }
      try {
        assertScanBodyTenantId({ tenantId: 123 }, TENANT_A, translate)
      } catch (err) {
        expect((err as CrudHttpError).status).toBe(400)
      }
    })
  })

  describe('buildScopedWmsCommandContext & buildScanDashboardCrudErrorResponse', () => {
    it('narrows command context to resolved authorized scope and preserves CrudHttpError headers', async () => {
      const resolved = await resolveAuthorizedScanDashboardSingleOrgScope({
        auth: makeAuth({ orgId: ORG_A }),
        scope: { tenantId: TENANT_A, selectedId: ORG_B, filterIds: [ORG_B], allowedIds: [ORG_B] },
        request: makeRequest('POST'),
        translate,
      })
      const ctx = buildScopedWmsCommandContext({
        container: dummyContainer,
        resolved,
        request: makeRequest('POST'),
      })
      expect(ctx.auth?.orgId).toBe(ORG_B)
      expect(ctx.selectedOrganizationId).toBe(ORG_B)
      expect(ctx.organizationIds).toEqual([ORG_B])
      expect(ctx.organizationScope?.selectedId).toBe(ORG_B)
      expect(ctx.organizationScope?.allowedIds).toEqual([ORG_B])

      const err = new CrudHttpError(
        422,
        { error: 'directory.errors.organizationSelectionInvalid', code: 'organization_selection_invalid' },
        { headers: { 'set-cookie': CLEAR_SELECTED_ORG_COOKIE, 'x-custom': '1' } },
      )
      const response = buildScanDashboardCrudErrorResponse(err, translate)
      expect(response.status).toBe(422)
      expect(response.headers.get('set-cookie')).toBe(CLEAR_SELECTED_ORG_COOKIE)
      expect(response.headers.get('x-custom')).toBe('1')
      await expect(response.json()).resolves.toMatchObject({
        code: 'organization_selection_invalid',
      })
    })
  })
})
