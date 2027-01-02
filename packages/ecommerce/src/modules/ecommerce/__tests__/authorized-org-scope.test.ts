const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const OTHER_TENANT_ID = '88888888-8888-4888-8888-888888888888'
const ORG_A = '22222222-2222-4222-8222-222222222222'
const ORG_B = '33333333-3333-4333-8333-333333333333'
const CHILD_ORG = '44444444-4444-4444-8444-444444444444'
const STORE_ID = '55555555-5555-4555-8555-555555555555'
const BINDING_ID = '66666666-6666-4666-8666-666666666666'

const resolveOrganizationScopeForRequestMock = jest.fn()
const resolveAuthorizedOrganizationIdForRequestMock = jest.fn()
const isSelectionRejectedByFeatureScopeMock = jest.fn(() => false)
const getAuthFromRequestMock = jest.fn()
const findByOrganizationMock = jest.fn()
const commandExecuteMock = jest.fn()

const emMock = {
  findOne: jest.fn(),
  find: jest.fn(),
  nativeUpdate: jest.fn(),
  transactional: jest.fn(async (fn: (tem: unknown) => Promise<unknown>) => fn(emMock)),
  fork: (): unknown => emMock,
}

const containerMock = {
  hasRegistration: () => true,
  resolve: jest.fn((name: string) => {
    if (name === 'em') return emMock
    if (name === 'domainMappingService') return { findByOrganization: findByOrganizationMock }
    if (name === 'commandBus') return { execute: commandExecuteMock }
    if (name === 'rbacService') return { getGrantedFeatures: jest.fn(async () => ['ecommerce.branding.manage']) }
    throw new Error(`[internal] ${name} is not registered`)
  }),
}

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => containerMock),
}))
jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => getAuthFromRequestMock(...args),
}))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: (...args: unknown[]) => resolveOrganizationScopeForRequestMock(...args),
  resolveAuthorizedOrganizationIdForRequest: (...args: unknown[]) =>
    resolveAuthorizedOrganizationIdForRequestMock(...args),
  isSelectionRejectedByFeatureScope: (...args: unknown[]) => isSelectionRejectedByFeatureScopeMock(...args),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (
    manager: { findOne: (entity: unknown, where: unknown) => Promise<unknown> },
    entity: unknown,
    where: unknown,
  ) => manager.findOne(entity, where),
  findWithDecryption: (
    manager: { find: (entity: unknown, where: unknown) => Promise<unknown> },
    entity: unknown,
    where: unknown,
  ) => manager.find(entity, where),
}))
jest.mock('@open-mercato/shared/lib/crud/mutation-guard-store', () => ({
  getAllMutationGuardInstances: jest.fn(() => []),
}))

import type { CrudCtx } from '@open-mercato/shared/lib/crud/factory'
import { EFFECTIVE_ORGANIZATION_HEADER } from '@open-mercato/shared/lib/access/effectiveOrganization'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { EcommerceStore } from '../data/entities'
import {
  CLEAR_SELECTED_ORG_COOKIE,
  assertAuthorizedTenantId,
  buildCrudErrorResponse,
  isOrganizationAllowedByScope,
  isUnresolvedScopeSentinel,
  resolveAuthorizedMultiOrgScope,
  resolveAuthorizedSingleOrgScope,
  resolveCrudAuthorizedSingleOrgScope,
  throwIfSelectionRejected,
} from '../lib/authorizedOrgScope'
import {
  assertRecordInWriteScope,
  resolveScopeOrganizationFilter,
  resolveScopeOrganizationId,
  resolveWriteScope,
  resolveWriteScopeAsync,
} from '../lib/crudSupport'
import { cascadeStoreBindingDelete } from '../lib/storeBindingCascade'
import { resolveBrandingRouteContext } from '../lib/storeBrandingRoute'
import { GET as getDomainMappings } from '../api/domain-mappings/route'
import { GET as getAssortmentCount } from '../api/store-channel-bindings/[id]/assortment-count/route'
import { PUT as putStoreBranding } from '../api/stores/[id]/branding/route'
import { GET as getPreviewBranding } from '../api/stores/[id]/preview-branding/route'

const translate = (_key: string, fallback?: string) => fallback ?? _key

function makeRequest(method: string, path: string, headers: Record<string, string> = {}): Request {
  return new Request(`http://localhost${path}`, {
    method,
    headers,
    ...(method === 'PUT' ? { body: JSON.stringify({ primaryColor: '#112233' }) } : {}),
  })
}

describe('ecommerce authorized organization scope', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    isSelectionRejectedByFeatureScopeMock.mockReturnValue(false)
    getAuthFromRequestMock.mockResolvedValue({ sub: 'user-1', tenantId: TENANT_ID, orgId: ORG_A })
    resolveOrganizationScopeForRequestMock.mockResolvedValue({
      selectedId: ORG_A,
      filterIds: [ORG_A],
      allowedIds: [ORG_A],
      tenantId: TENANT_ID,
    })
    resolveAuthorizedOrganizationIdForRequestMock.mockResolvedValue(ORG_A)
    findByOrganizationMock.mockResolvedValue([])
    emMock.findOne.mockResolvedValue(null)
    emMock.find.mockResolvedValue([])
  })

  describe('authorizedOrgScope core helpers', () => {
    it('detects unresolved scope sentinels (null scope, null tenantId, blank tenantId)', () => {
      expect(isUnresolvedScopeSentinel(null)).toBe(true)
      expect(isUnresolvedScopeSentinel(undefined)).toBe(true)
      expect(isUnresolvedScopeSentinel({ selectedId: ORG_A, filterIds: [ORG_A], allowedIds: [ORG_A], tenantId: null })).toBe(true)
      expect(isUnresolvedScopeSentinel({ selectedId: ORG_A, filterIds: [ORG_A], allowedIds: [ORG_A], tenantId: '   ' })).toBe(true)
      expect(isUnresolvedScopeSentinel({ selectedId: ORG_A, filterIds: [ORG_A], allowedIds: [ORG_A], tenantId: TENANT_ID })).toBe(false)
    })

    it('rejects cross-tenant scope mismatches for non-superadmins with 403', () => {
      expect(() =>
        assertAuthorizedTenantId(
          { selectedId: ORG_A, filterIds: [ORG_A], allowedIds: null, tenantId: OTHER_TENANT_ID },
          { sub: 'user-1', tenantId: TENANT_ID, orgId: ORG_A },
          translate,
        ),
      ).toThrow(expect.objectContaining({ status: 403 }))

      expect(() =>
        assertAuthorizedTenantId(
          { selectedId: ORG_A, filterIds: [ORG_A], allowedIds: null, tenantId: OTHER_TENANT_ID },
          { sub: 'user-1', tenantId: null, orgId: null },
          translate,
        ),
      ).toThrow(expect.objectContaining({ status: 403 }))

      expect(
        assertAuthorizedTenantId(
          { selectedId: ORG_A, filterIds: [ORG_A], allowedIds: null, tenantId: OTHER_TENANT_ID },
          { sub: 'super-1', tenantId: TENANT_ID, orgId: ORG_A, isSuperAdmin: true },
          translate,
        ),
      ).toBe(OTHER_TENANT_ID)
    })

    it('throws 422 with Set-Cookie clear on GET selectionRejected and without Set-Cookie on PUT', () => {
      const rejectedScope = {
        selectedId: null,
        filterIds: [ORG_B],
        allowedIds: [ORG_B],
        tenantId: TENANT_ID,
        selectionRejected: true,
      }

      try {
        throwIfSelectionRejected(rejectedScope, makeRequest('GET', '/api/ecommerce/domain-mappings'), translate)
        throw new Error('Expected 422')
      } catch (err) {
        expect(err).toBeInstanceOf(CrudHttpError)
        const httpErr = err as CrudHttpError
        expect(httpErr.status).toBe(422)
        expect(httpErr.body).toMatchObject({ code: 'organization_selection_invalid' })
        expect(httpErr.headers).toEqual({ 'set-cookie': CLEAR_SELECTED_ORG_COOKIE })
      }

      try {
        throwIfSelectionRejected(rejectedScope, makeRequest('PUT', `/api/ecommerce/stores/${STORE_ID}/branding`), translate)
        throw new Error('Expected 422')
      } catch (err) {
        expect(err).toBeInstanceOf(CrudHttpError)
        const httpErr = err as CrudHttpError
        expect(httpErr.status).toBe(422)
        expect(httpErr.headers).toBeUndefined()
      }
    })

    it('throws 403 without clearing cookie when selectionRejected is caused by feature scope or empty allowedIds', () => {
      isSelectionRejectedByFeatureScopeMock.mockReturnValueOnce(true)
      try {
        throwIfSelectionRejected(
          { selectedId: null, filterIds: [], allowedIds: [ORG_B], tenantId: TENANT_ID, selectionRejected: true },
          makeRequest('GET', '/api/ecommerce/domain-mappings'),
          translate,
        )
        throw new Error('Expected 403')
      } catch (err) {
        expect(err).toBeInstanceOf(CrudHttpError)
        expect((err as CrudHttpError).status).toBe(403)
        expect((err as CrudHttpError).headers).toBeUndefined()
      }

      try {
        throwIfSelectionRejected(
          { selectedId: null, filterIds: [], allowedIds: [], tenantId: TENANT_ID, selectionRejected: true },
          makeRequest('GET', '/api/ecommerce/domain-mappings'),
          translate,
        )
        throw new Error('Expected 403')
      } catch (err) {
        expect(err).toBeInstanceOf(CrudHttpError)
        expect((err as CrudHttpError).status).toBe(403)
        expect((err as CrudHttpError).headers).toBeUndefined()
      }
    })

    it('fails closed on om_selected_org=__all__ unless an effective organization header matches selectedId', async () => {
      const auth = { sub: 'super-1', tenantId: TENANT_ID, orgId: ORG_A, isSuperAdmin: true }
      const allCookieReq = makeRequest('GET', '/api/ecommerce/domain-mappings', { cookie: 'om_selected_org=__all__' })
      await expect(
        resolveAuthorizedSingleOrgScope({
          container: containerMock as never,
          scope: { selectedId: null, filterIds: null, allowedIds: null, tenantId: TENANT_ID },
          auth,
          request: allCookieReq,
          translate,
        }),
      ).rejects.toMatchObject({ status: 400, body: { code: 'organization_scope_required' } })

      const headerReq = makeRequest('GET', '/api/ecommerce/domain-mappings', {
        cookie: 'om_selected_org=__all__',
        [EFFECTIVE_ORGANIZATION_HEADER]: ORG_B,
      })
      const resolved = await resolveAuthorizedSingleOrgScope({
        container: containerMock as never,
        scope: { selectedId: ORG_B, filterIds: [ORG_B], allowedIds: [ORG_B], tenantId: TENANT_ID },
        auth,
        request: headerReq,
        translate,
      })
      expect(resolved.organizationId).toBe(ORG_B)
      expect(resolved.scopedAuth.orgId).toBe(ORG_B)

      // Spoofed effective-org header that does not match scope.selectedId must fail closed
      await expect(
        resolveAuthorizedSingleOrgScope({
          container: containerMock as never,
          scope: { selectedId: ORG_A, filterIds: [ORG_A], allowedIds: [ORG_A], tenantId: TENANT_ID },
          auth,
          request: headerReq,
          translate,
        }),
      ).rejects.toMatchObject({ status: 400, body: { code: 'organization_scope_required' } })

      // Superadmin with no cookie + spoofed effective-org header must not resolve default home org
      await expect(
        resolveAuthorizedSingleOrgScope({
          container: containerMock as never,
          scope: { selectedId: null, filterIds: null, allowedIds: null, tenantId: TENANT_ID },
          auth,
          request: makeRequest('GET', '/api/ecommerce/domain-mappings', { [EFFECTIVE_ORGANIZATION_HEADER]: ORG_B }),
          translate,
        }),
      ).rejects.toMatchObject({ status: 400, body: { code: 'organization_scope_required' } })
    })

    it('resolves verified superadmin default home org only in own tenant with no explicit cookie/header', async () => {
      const superAuth = { sub: 'super-1', tenantId: TENANT_ID, orgId: ORG_A, isSuperAdmin: true }
      resolveAuthorizedOrganizationIdForRequestMock.mockResolvedValueOnce(ORG_A)
      resolveOrganizationScopeForRequestMock.mockResolvedValueOnce({
        selectedId: ORG_A,
        filterIds: [ORG_A, CHILD_ORG],
        allowedIds: null,
        tenantId: TENANT_ID,
      })

      const resolved = await resolveAuthorizedSingleOrgScope({
        container: containerMock as never,
        scope: { selectedId: null, filterIds: null, allowedIds: null, tenantId: TENANT_ID },
        auth: superAuth,
        request: makeRequest('GET', '/api/ecommerce/domain-mappings'),
        translate,
      })
      expect(resolved.tenantId).toBe(TENANT_ID)
      expect(resolved.organizationId).toBe(ORG_A)
      expect(resolved.scopedAuth).toMatchObject({ tenantId: TENANT_ID, orgId: ORG_A })
      expect(resolved.organizationIds).toEqual([ORG_A, CHILD_ORG])

      // Foreign tenant superadmin without selected org MUST fail closed (400)
      await expect(
        resolveAuthorizedSingleOrgScope({
          container: containerMock as never,
          scope: { selectedId: null, filterIds: null, allowedIds: null, tenantId: OTHER_TENANT_ID },
          auth: { ...superAuth, actorTenantId: TENANT_ID },
          request: makeRequest('GET', '/api/ecommerce/domain-mappings'),
          translate,
        }),
      ).rejects.toMatchObject({ status: 400, body: { code: 'organization_scope_required' } })
    })

    it('never falls back to home auth.orgId for non-superadmin when selectedId is null', async () => {
      const auth = { sub: 'user-1', tenantId: TENANT_ID, orgId: ORG_A }
      await expect(
        resolveAuthorizedSingleOrgScope({
          container: containerMock as never,
          scope: { selectedId: null, filterIds: null, allowedIds: null, tenantId: TENANT_ID },
          auth,
          request: makeRequest('GET', '/api/ecommerce/domain-mappings'),
          translate,
        }),
      ).rejects.toMatchObject({ status: 400, body: { code: 'organization_scope_required' } })

      expect(() =>
        resolveCrudAuthorizedSingleOrgScope({
          scope: { selectedId: null, filterIds: null, allowedIds: null, tenantId: TENANT_ID },
          auth,
        }),
      ).toThrow(expect.objectContaining({ status: 400, body: expect.objectContaining({ code: 'organization_scope_required' }) }))

      // Non-superadmin restricted to [ORG_B] with home org ORG_A and no cookie fails closed with 403
      await expect(
        resolveAuthorizedSingleOrgScope({
          container: containerMock as never,
          scope: { selectedId: null, filterIds: [ORG_B], allowedIds: [ORG_B], tenantId: TENANT_ID },
          auth,
          request: makeRequest('GET', '/api/ecommerce/domain-mappings'),
          translate,
        }),
      ).rejects.toMatchObject({ status: 403 })
    })

    it('rejects selectedId outside allowedIds or filterIds with 403', () => {
      const auth = { sub: 'user-1', tenantId: TENANT_ID, orgId: ORG_A }
      expect(
        isOrganizationAllowedByScope(
          { selectedId: ORG_A, filterIds: [ORG_A], allowedIds: [ORG_B], tenantId: TENANT_ID },
          ORG_A,
        ),
      ).toBe(false)

      expect(() =>
        resolveCrudAuthorizedSingleOrgScope({
          scope: { selectedId: ORG_A, filterIds: [ORG_A], allowedIds: [ORG_B], tenantId: TENANT_ID },
          auth,
        }),
      ).toThrow(expect.objectContaining({ status: 403 }))

      expect(() =>
        resolveAuthorizedMultiOrgScope({
          scope: { selectedId: ORG_A, filterIds: [ORG_B], allowedIds: [ORG_A, ORG_B], tenantId: TENANT_ID },
          auth,
        }),
      ).toThrow(expect.objectContaining({ status: 403 }))
    })

    it('preserves Set-Cookie and other headers on buildCrudErrorResponse', async () => {
      const err = new CrudHttpError(
        422,
        { error: 'Invalid selection', code: 'organization_selection_invalid' },
        {
          headers: {
            'set-cookie': CLEAR_SELECTED_ORG_COOKIE,
            'retry-after': '10',
          },
        },
      )
      const response = buildCrudErrorResponse(err)
      expect(response.status).toBe(422)
      expect(response.headers.get('set-cookie')).toBe(CLEAR_SELECTED_ORG_COOKIE)
      expect(response.headers.get('retry-after')).toBe('10')
      expect(await response.json()).toEqual({ error: 'Invalid selection', code: 'organization_selection_invalid' })
    })
  })

  describe('crudSupport fail-closed guarantees', () => {
    it('fails closed in resolveWriteScope, resolveWriteScopeAsync, resolveScopeOrganizationId, and assertRecordInWriteScope', async () => {
      const rejectedCtx = {
        container: containerMock,
        auth: { sub: 'user-1', tenantId: TENANT_ID, orgId: ORG_A },
        organizationScope: {
          selectedId: null,
          filterIds: [ORG_B],
          allowedIds: [ORG_B],
          tenantId: TENANT_ID,
          selectionRejected: true,
        },
        selectedOrganizationId: ORG_A,
        organizationIds: [ORG_B],
        request: makeRequest('GET', '/api/ecommerce/stores'),
      } as unknown as CrudCtx

      expect(() => resolveScopeOrganizationId(rejectedCtx)).toThrow(
        expect.objectContaining({
          status: 422,
          headers: { 'set-cookie': CLEAR_SELECTED_ORG_COOKIE },
        }),
      )
      expect(() => resolveWriteScope(rejectedCtx)).toThrow(expect.objectContaining({ status: 422 }))
      await expect(resolveWriteScopeAsync(rejectedCtx)).rejects.toMatchObject({ status: 422 })
      await expect(
        assertRecordInWriteScope(rejectedCtx, EcommerceStore, STORE_ID, {
          key: 'ecommerce.errors.storeNotFound',
          fallback: 'Not found',
        }),
      ).rejects.toMatchObject({ status: 422 })
      expect(emMock.findOne).not.toHaveBeenCalled()

      // __all__ write scope MUST fail closed in assertRecordInWriteScope instead of silently returning
      const allOrgsCtx = {
        container: containerMock,
        auth: { sub: 'super-1', tenantId: TENANT_ID, orgId: ORG_A, isSuperAdmin: true },
        organizationScope: { selectedId: null, filterIds: null, allowedIds: null, tenantId: TENANT_ID },
        selectedOrganizationId: null,
        organizationIds: null,
        request: makeRequest('DELETE', `/api/ecommerce/stores?id=${STORE_ID}`, { cookie: 'om_selected_org=__all__' }),
      } as unknown as CrudCtx

      await expect(
        assertRecordInWriteScope(allOrgsCtx, EcommerceStore, STORE_ID, {
          key: 'ecommerce.errors.storeNotFound',
          fallback: 'Not found',
        }),
      ).rejects.toMatchObject({ status: 400, body: { code: 'organization_scope_required' } })
    })

    it('enforces multi-org filterIds/allowedIds intersection in resolveScopeOrganizationFilter', () => {
      const restrictedMultiCtx = {
        container: containerMock,
        auth: { sub: 'user-1', tenantId: TENANT_ID, orgId: ORG_A },
        organizationScope: { selectedId: null, filterIds: null, allowedIds: [ORG_B], tenantId: TENANT_ID },
        selectedOrganizationId: null,
        organizationIds: null,
      } as unknown as CrudCtx
      expect(resolveScopeOrganizationFilter(restrictedMultiCtx)).toEqual({ $in: [ORG_B] })

      const singleSelectedCtx = {
        container: containerMock,
        auth: { sub: 'user-1', tenantId: TENANT_ID, orgId: ORG_A },
        organizationScope: { selectedId: ORG_A, filterIds: [ORG_A, CHILD_ORG], allowedIds: null, tenantId: TENANT_ID },
        selectedOrganizationId: ORG_A,
        organizationIds: [ORG_A, CHILD_ORG],
      } as unknown as CrudCtx
      expect(resolveScopeOrganizationFilter(singleSelectedCtx)).toEqual({ $eq: ORG_A })
    })

    it('fails closed in cascadeStoreBindingDelete on rejected/__all__ scope and scopes rollback to organizationId', async () => {
      const allOrgsCtx = {
        container: containerMock,
        auth: { sub: 'super-1', tenantId: TENANT_ID, orgId: ORG_A, isSuperAdmin: true },
        organizationScope: { selectedId: null, filterIds: null, allowedIds: null, tenantId: TENANT_ID },
        selectedOrganizationId: null,
        organizationIds: null,
        request: makeRequest('DELETE', `/api/ecommerce/stores?id=${STORE_ID}`, { cookie: 'om_selected_org=__all__' }),
      } as unknown as CrudCtx
      await expect(cascadeStoreBindingDelete(emMock as never, STORE_ID, allOrgsCtx)).rejects.toMatchObject({
        status: 400,
        body: { code: 'organization_scope_required' },
      })

      const validCtx = {
        container: containerMock,
        auth: { sub: 'user-1', tenantId: TENANT_ID, orgId: ORG_A },
        organizationScope: { selectedId: ORG_A, filterIds: [ORG_A], allowedIds: [ORG_A], tenantId: TENANT_ID },
        selectedOrganizationId: ORG_A,
        organizationIds: [ORG_A],
      } as unknown as CrudCtx
      emMock.transactional.mockRejectedValueOnce(new Error('cascade boom'))
      await expect(cascadeStoreBindingDelete(emMock as never, STORE_ID, validCtx)).rejects.toThrow('cascade boom')
      expect(emMock.nativeUpdate).toHaveBeenCalledWith(
        EcommerceStore,
        { id: STORE_ID, tenantId: TENANT_ID, organizationId: ORG_A, deletedAt: { $ne: null } },
        { deletedAt: null },
      )
    })
  })

  describe('admin routes preserve Set-Cookie and enforce fail-closed org scope', () => {
    it('returns 422 + Set-Cookie clear on GET admin routes and 422 without Set-Cookie on PUT branding when selectionRejected', async () => {
      const rejectedScope = {
        selectedId: null,
        filterIds: [ORG_B],
        allowedIds: [ORG_B],
        tenantId: TENANT_ID,
        selectionRejected: true,
      }
      resolveOrganizationScopeForRequestMock.mockResolvedValue(rejectedScope)

      const domainRes = await getDomainMappings(
        makeRequest('GET', '/api/ecommerce/domain-mappings', { cookie: `om_selected_org=${ORG_A}` }),
      )
      expect(domainRes.status).toBe(422)
      expect(domainRes.headers.get('set-cookie')).toBe(CLEAR_SELECTED_ORG_COOKIE)
      expect(await domainRes.json()).toMatchObject({ code: 'organization_selection_invalid' })
      expect(findByOrganizationMock).not.toHaveBeenCalled()

      const previewRes = await getPreviewBranding(
        makeRequest('GET', `/api/ecommerce/stores/${STORE_ID}/preview-branding`, { cookie: `om_selected_org=${ORG_A}` }),
        { params: Promise.resolve({ id: STORE_ID }) },
      )
      expect(previewRes.status).toBe(422)
      expect(previewRes.headers.get('set-cookie')).toBe(CLEAR_SELECTED_ORG_COOKIE)
      expect(await previewRes.json()).toMatchObject({ code: 'organization_selection_invalid' })

      const assortmentRes = await getAssortmentCount(
        makeRequest('GET', `/api/ecommerce/store-channel-bindings/${BINDING_ID}/assortment-count`, {
          cookie: `om_selected_org=${ORG_A}`,
        }),
        { params: Promise.resolve({ id: BINDING_ID }) },
      )
      expect(assortmentRes.status).toBe(422)
      expect(assortmentRes.headers.get('set-cookie')).toBe(CLEAR_SELECTED_ORG_COOKIE)
      expect(await assortmentRes.json()).toMatchObject({ code: 'organization_selection_invalid' })

      const brandingRes = await putStoreBranding(
        makeRequest('PUT', `/api/ecommerce/stores/${STORE_ID}/branding`, {
          'content-type': 'application/json',
          cookie: `om_selected_org=${ORG_A}`,
        }),
        { params: Promise.resolve({ id: STORE_ID }) },
      )
      expect(brandingRes.status).toBe(422)
      expect(brandingRes.headers.get('set-cookie')).toBeNull()
      expect(await brandingRes.json()).toMatchObject({ code: 'organization_selection_invalid' })
      expect(commandExecuteMock).not.toHaveBeenCalled()
    })

    it('returns 403 on all admin routes when selection is rejected by feature scope', async () => {
      resolveOrganizationScopeForRequestMock.mockResolvedValue({
        selectedId: null,
        filterIds: [],
        allowedIds: [ORG_B],
        tenantId: TENANT_ID,
        selectionRejected: true,
      })
      isSelectionRejectedByFeatureScopeMock.mockReturnValue(true)

      const domainRes = await getDomainMappings(makeRequest('GET', '/api/ecommerce/domain-mappings'))
      expect(domainRes.status).toBe(403)
      expect(domainRes.headers.get('set-cookie')).toBeNull()

      const previewRes = await getPreviewBranding(
        makeRequest('GET', `/api/ecommerce/stores/${STORE_ID}/preview-branding`),
        { params: Promise.resolve({ id: STORE_ID }) },
      )
      expect(previewRes.status).toBe(403)

      const assortmentRes = await getAssortmentCount(
        makeRequest('GET', `/api/ecommerce/store-channel-bindings/${BINDING_ID}/assortment-count`),
        { params: Promise.resolve({ id: BINDING_ID }) },
      )
      expect(assortmentRes.status).toBe(403)

      const brandingRes = await putStoreBranding(
        makeRequest('PUT', `/api/ecommerce/stores/${STORE_ID}/branding`, { 'content-type': 'application/json' }),
        { params: Promise.resolve({ id: STORE_ID }) },
      )
      expect(brandingRes.status).toBe(403)
      expect(commandExecuteMock).not.toHaveBeenCalled()
    })

    it('passes scopedAuth with resolved orgId and intersected organizationIds in commandCtx', async () => {
      resolveOrganizationScopeForRequestMock.mockResolvedValueOnce({
        selectedId: ORG_B,
        filterIds: [ORG_B, CHILD_ORG],
        allowedIds: [ORG_B],
        tenantId: TENANT_ID,
      })
      const context = await resolveBrandingRouteContext(
        makeRequest('PUT', `/api/ecommerce/stores/${STORE_ID}/branding`, { cookie: `om_selected_org=${ORG_B}` }),
      )
      expect(context.tenantId).toBe(TENANT_ID)
      expect(context.organizationId).toBe(ORG_B)
      expect(context.auth.orgId).toBe(ORG_B)
      expect(context.commandCtx.auth?.orgId).toBe(ORG_B)
      expect(context.commandCtx.selectedOrganizationId).toBe(ORG_B)
      expect(context.commandCtx.organizationIds).toEqual([ORG_B])
    })
  })
})
