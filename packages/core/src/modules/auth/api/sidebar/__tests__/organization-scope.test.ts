/** @jest-environment node */

import { CrudHttpError, forbidden } from '@open-mercato/shared/lib/crud/errors'

const getAuthFromRequestMock = jest.fn()
const resolveAuthorizedOrganizationIdForRequestMock = jest.fn()
const userHasAllFeaturesMock = jest.fn()
const deleteByTagsMock = jest.fn()
const findOneWithDecryptionMock = jest.fn()
const findWithDecryptionMock = jest.fn()
const nativeDeleteMock = jest.fn()

const findSidebarPreferenceMock = jest.fn()
const loadSidebarPreferenceUpdatedAtMock = jest.fn()
const loadRoleSidebarPreferenceUpdatedAtMock = jest.fn()
const loadRoleSidebarPreferencesMock = jest.fn()
const saveSidebarPreferenceMock = jest.fn()
const saveRoleSidebarPreferenceMock = jest.fn()
const listSidebarVariantsMock = jest.fn()
const createSidebarVariantMock = jest.fn()
const loadSidebarVariantMock = jest.fn()
const updateSidebarVariantMock = jest.fn()
const deleteSidebarVariantMock = jest.fn()

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => getAuthFromRequestMock(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ locale: 'en', translate: (_k: string, fb: string) => fb }),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveAuthorizedOrganizationIdForRequest: (...args: unknown[]) =>
    resolveAuthorizedOrganizationIdForRequestMock(...args),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({
    resolve: (key: string) => {
      if (key === 'em') {
        return {
          nativeDelete: (...args: unknown[]) => nativeDeleteMock(...args),
          flush: jest.fn(async () => undefined),
          transactional: async (fn: (em: unknown) => Promise<unknown>) =>
            fn({ nativeDelete: (...args: unknown[]) => nativeDeleteMock(...args), flush: jest.fn(async () => undefined) }),
        }
      }
      if (key === 'rbacService') {
        return {
          userHasAllFeatures: (...args: unknown[]) => userHasAllFeaturesMock(...args),
        }
      }
      if (key === 'cache') {
        return {
          deleteByTags: (...args: unknown[]) => deleteByTagsMock(...args),
        }
      }
      return null
    },
  }),
}))

jest.mock('@open-mercato/cache/tenantContext', () => ({
  runWithCacheTenant: async (_tenantId: string | null, fn: () => Promise<unknown>) => fn(),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => findOneWithDecryptionMock(...args),
  findWithDecryption: (...args: unknown[]) => findWithDecryptionMock(...args),
}))

jest.mock('@open-mercato/shared/lib/commands/flush', () => ({
  withAtomicFlush: async (_em: unknown, steps: Array<() => Promise<unknown>>) => {
    for (const step of steps) await step()
  },
}))

jest.mock('@open-mercato/core/modules/auth/services/sidebarPreferencesService', () => ({
  findSidebarPreference: (...args: unknown[]) => findSidebarPreferenceMock(...args),
  loadSidebarPreferenceUpdatedAt: (...args: unknown[]) => loadSidebarPreferenceUpdatedAtMock(...args),
  loadRoleSidebarPreferenceUpdatedAt: (...args: unknown[]) => loadRoleSidebarPreferenceUpdatedAtMock(...args),
  loadRoleSidebarPreferences: (...args: unknown[]) => loadRoleSidebarPreferencesMock(...args),
  saveSidebarPreference: (...args: unknown[]) => saveSidebarPreferenceMock(...args),
  saveRoleSidebarPreference: (...args: unknown[]) => saveRoleSidebarPreferenceMock(...args),
  listSidebarVariants: (...args: unknown[]) => listSidebarVariantsMock(...args),
  createSidebarVariant: (...args: unknown[]) => createSidebarVariantMock(...args),
  loadSidebarVariant: (...args: unknown[]) => loadSidebarVariantMock(...args),
  updateSidebarVariant: (...args: unknown[]) => updateSidebarVariantMock(...args),
  deleteSidebarVariant: (...args: unknown[]) => deleteSidebarVariantMock(...args),
}))

import * as preferencesRoute from '@open-mercato/core/modules/auth/api/sidebar/preferences/route'
import * as variantsRoute from '@open-mercato/core/modules/auth/api/sidebar/variants/route'
import * as variantByIdRoute from '@open-mercato/core/modules/auth/api/sidebar/variants/[id]/route'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const USER_ID = '22222222-2222-4222-8222-222222222222'
const ORG_A = '33333333-3333-4333-8333-333333333333'
const ORG_B = '44444444-4444-4444-8444-444444444444'
const ROLE_ID = '55555555-5555-4555-8555-555555555555'
const VARIANT_ID = '66666666-6666-4666-8666-666666666666'

const BASE_AUTH = {
  sub: USER_ID,
  tenantId: TENANT_ID,
  orgId: ORG_A,
  roles: ['limited-admin'],
}

const SAMPLE_VARIANT = {
  id: VARIANT_ID,
  name: 'Org B Layout',
  isActive: true,
  settings: {
    version: 1,
    groupOrder: [],
    groupLabels: {},
    itemLabels: {},
    hiddenItems: [],
    itemOrder: {},
  },
  createdAt: new Date('2026-01-01T00:00:00.000Z'),
  updatedAt: null,
}

describe('auth sidebar routes — authorized selected-organization scoping (issue #14629)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    getAuthFromRequestMock.mockResolvedValue(BASE_AUTH)
    resolveAuthorizedOrganizationIdForRequestMock.mockResolvedValue(ORG_B)
    userHasAllFeaturesMock.mockResolvedValue(true)
    deleteByTagsMock.mockResolvedValue(undefined)
    findWithDecryptionMock.mockResolvedValue([])
    findOneWithDecryptionMock.mockResolvedValue({ id: ROLE_ID, name: 'OrgBAdmin', tenantId: TENANT_ID })
    loadRoleSidebarPreferencesMock.mockResolvedValue(new Map())
    loadRoleSidebarPreferenceUpdatedAtMock.mockResolvedValue(null)
    findSidebarPreferenceMock.mockResolvedValue(null)
    loadSidebarPreferenceUpdatedAtMock.mockResolvedValue(null)
    saveSidebarPreferenceMock.mockImplementation(async (_em, _scope, payload) => payload)
    saveRoleSidebarPreferenceMock.mockImplementation(async (_em, _scope, payload) => payload)
    listSidebarVariantsMock.mockResolvedValue([SAMPLE_VARIANT])
    createSidebarVariantMock.mockResolvedValue(SAMPLE_VARIANT)
    loadSidebarVariantMock.mockResolvedValue(SAMPLE_VARIANT)
    updateSidebarVariantMock.mockResolvedValue(SAMPLE_VARIANT)
    deleteSidebarVariantMock.mockResolvedValue(true)
  })

  describe('/api/auth/sidebar/preferences', () => {
    it('GET scopes preference lookup, version lookup, and canApplyToRoles to resolved Org B instead of home Org A', async () => {
      const req = new Request('http://localhost/api/auth/sidebar/preferences', {
        method: 'GET',
        headers: { cookie: `om_selected_org=${ORG_B}` },
      })

      const res = await preferencesRoute.GET(req)
      expect(res.status).toBe(200)

      expect(resolveAuthorizedOrganizationIdForRequestMock).toHaveBeenCalledWith(
        expect.objectContaining({ auth: BASE_AUTH, request: req, allowAllOrganizations: true }),
      )
      expect(userHasAllFeaturesMock).toHaveBeenCalledWith(
        USER_ID,
        ['auth.sidebar.manage'],
        { tenantId: TENANT_ID, organizationId: ORG_B },
      )
      expect(findSidebarPreferenceMock).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ userId: USER_ID, tenantId: TENANT_ID, organizationId: ORG_B, locale: 'en' }),
      )
      expect(loadSidebarPreferenceUpdatedAtMock).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ userId: USER_ID, tenantId: TENANT_ID, organizationId: ORG_B, locale: 'en' }),
      )
    })

    it('GET ?roleId rejects with 403 when auth.sidebar.manage is missing in the resolved selected org', async () => {
      resolveAuthorizedOrganizationIdForRequestMock.mockResolvedValueOnce(ORG_A)
      userHasAllFeaturesMock.mockResolvedValueOnce(false)

      const req = new Request(`http://localhost/api/auth/sidebar/preferences?roleId=${ROLE_ID}`, { method: 'GET' })
      const res = await preferencesRoute.GET(req)

      expect(res.status).toBe(403)
      expect(userHasAllFeaturesMock).toHaveBeenCalledWith(
        USER_ID,
        ['auth.sidebar.manage'],
        { tenantId: TENANT_ID, organizationId: ORG_A },
      )
      expect(findOneWithDecryptionMock).not.toHaveBeenCalled()
    })

    it('GET propagates 403 for explicitly empty organization scope and 422 + set-cookie for invalid selection', async () => {
      resolveAuthorizedOrganizationIdForRequestMock.mockRejectedValueOnce(forbidden())
      const emptyRes = await preferencesRoute.GET(new Request('http://localhost/api/auth/sidebar/preferences'))
      expect(emptyRes.status).toBe(403)
      expect(findSidebarPreferenceMock).not.toHaveBeenCalled()

      resolveAuthorizedOrganizationIdForRequestMock.mockRejectedValueOnce(
        new CrudHttpError(
          422,
          { error: 'Selection invalid', code: 'organization_selection_invalid' },
          { headers: { 'set-cookie': 'om_selected_org=; Path=/; Max-Age=0; SameSite=Lax' } },
        ),
      )
      const invalidRes = await preferencesRoute.GET(new Request('http://localhost/api/auth/sidebar/preferences'))
      expect(invalidRes.status).toBe(422)
      expect(invalidRes.headers.get('set-cookie')).toContain('om_selected_org=')
      expect(await invalidRes.json()).toMatchObject({ code: 'organization_selection_invalid' })
    })

    it('PUT writes user preferences, checks canApplyToRoles, and invalidates nav cache under resolved Org B (never home Org A)', async () => {
      const req = new Request('http://localhost/api/auth/sidebar/preferences', {
        method: 'PUT',
        headers: { 'content-type': 'application/json', cookie: `om_selected_org=${ORG_B}` },
        body: JSON.stringify({ version: 1, hiddenItems: ['/backend/orders'] }),
      })

      const res = await preferencesRoute.PUT(req)
      expect(res.status).toBe(200)

      expect(userHasAllFeaturesMock).toHaveBeenCalledWith(
        USER_ID,
        ['auth.sidebar.manage'],
        { tenantId: TENANT_ID, organizationId: ORG_B },
      )
      expect(loadSidebarPreferenceUpdatedAtMock).toHaveBeenNthCalledWith(
        1,
        expect.anything(),
        expect.objectContaining({ userId: USER_ID, tenantId: TENANT_ID, organizationId: ORG_B }),
      )
      expect(saveSidebarPreferenceMock).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ userId: USER_ID, tenantId: TENANT_ID, organizationId: ORG_B }),
        expect.objectContaining({ hiddenItems: ['/backend/orders'] }),
      )
      expect(deleteByTagsMock).toHaveBeenCalledWith([
        `nav:sidebar:user:${USER_ID}`,
        `nav:sidebar:scope:${USER_ID}:${TENANT_ID}:${ORG_B}:en`,
      ])
      expect(loadSidebarPreferenceUpdatedAtMock).toHaveBeenNthCalledWith(
        2,
        expect.anything(),
        expect.objectContaining({ userId: USER_ID, tenantId: TENANT_ID, organizationId: ORG_B }),
      )
    })

    it('PUT scope=role preserves #13902 display-only exception using resolved Org B', async () => {
      userHasAllFeaturesMock.mockImplementation(
        async (_sub: string, _features: string[], scope: { organizationId: string | null }) =>
          scope.organizationId === ORG_B,
      )

      const req = new Request('http://localhost/api/auth/sidebar/preferences', {
        method: 'PUT',
        headers: { 'content-type': 'application/json', cookie: `om_selected_org=${ORG_B}` },
        body: JSON.stringify({
          version: 1,
          hiddenItems: ['/backend/customers'],
          scope: { type: 'role', roleId: ROLE_ID },
        }),
      })

      const res = await preferencesRoute.PUT(req)
      expect(res.status).toBe(200)
      expect(saveRoleSidebarPreferenceMock).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ roleId: ROLE_ID, tenantId: TENANT_ID }),
        expect.objectContaining({ hiddenItems: ['/backend/customers'] }),
      )
    })

    it('PUT and DELETE fail closed on unauthorized organization scope (403 / 422) before body parsing', async () => {
      resolveAuthorizedOrganizationIdForRequestMock.mockRejectedValueOnce(forbidden())
      const putForbidden = await preferencesRoute.PUT(
        new Request('http://localhost/api/auth/sidebar/preferences', {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: '{invalid-json',
        }),
      )
      expect(putForbidden.status).toBe(403)
      expect(saveSidebarPreferenceMock).not.toHaveBeenCalled()

      resolveAuthorizedOrganizationIdForRequestMock.mockRejectedValueOnce(
        new CrudHttpError(422, { error: 'Invalid', code: 'organization_selection_invalid' }),
      )
      const deleteInvalid = await preferencesRoute.DELETE(
        new Request(`http://localhost/api/auth/sidebar/preferences?roleId=${ROLE_ID}`, { method: 'DELETE' }),
      )
      expect(deleteInvalid.status).toBe(422)
      expect(nativeDeleteMock).not.toHaveBeenCalled()
    })

    it('PUT via API key invalidates nav cache tags for both auth.sub and effectiveUserId under resolved Org B', async () => {
      const apiKeySub = 'api_key:key-1'
      getAuthFromRequestMock.mockResolvedValueOnce({
        sub: apiKeySub,
        isApiKey: true,
        userId: USER_ID,
        tenantId: TENANT_ID,
        orgId: ORG_A,
      })

      const res = await preferencesRoute.PUT(
        new Request('http://localhost/api/auth/sidebar/preferences', {
          method: 'PUT',
          headers: { 'content-type': 'application/json', cookie: `om_selected_org=${ORG_B}` },
          body: JSON.stringify({ version: 1, hiddenItems: ['/backend/orders'] }),
        }),
      )
      expect(res.status).toBe(200)
      expect(deleteByTagsMock).toHaveBeenCalledWith([
        `nav:sidebar:user:${apiKeySub}`,
        `nav:sidebar:scope:${apiKeySub}:${TENANT_ID}:${ORG_B}:en`,
        `nav:sidebar:user:${USER_ID}`,
        `nav:sidebar:scope:${USER_ID}:${TENANT_ID}:${ORG_B}:en`,
      ])
    })

    it('DELETE checks canApplyToRoles against resolved Org B instead of home Org A', async () => {
      userHasAllFeaturesMock.mockImplementation(
        async (_sub: string, _features: string[], scope: { organizationId: string | null }) =>
          scope.organizationId === ORG_B,
      )

      const res = await preferencesRoute.DELETE(
        new Request(`http://localhost/api/auth/sidebar/preferences?roleId=${ROLE_ID}`, {
          method: 'DELETE',
          headers: { cookie: `om_selected_org=${ORG_B}` },
        }),
      )
      expect(res.status).toBe(200)
      expect(userHasAllFeaturesMock).toHaveBeenCalledWith(
        USER_ID,
        ['auth.sidebar.manage'],
        { tenantId: TENANT_ID, organizationId: ORG_B },
      )
      expect(nativeDeleteMock).toHaveBeenCalledTimes(1)
    })
  })

  describe('/api/auth/sidebar/variants', () => {
    it('GET and POST pass resolved Org B instead of home Org A', async () => {
      const getReq = new Request('http://localhost/api/auth/sidebar/variants', {
        method: 'GET',
        headers: { cookie: `om_selected_org=${ORG_B}` },
      })
      const getRes = await variantsRoute.GET(getReq)
      expect(getRes.status).toBe(200)
      expect(listSidebarVariantsMock).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ userId: USER_ID, tenantId: TENANT_ID, organizationId: ORG_B }),
      )

      const postReq = new Request('http://localhost/api/auth/sidebar/variants', {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: `om_selected_org=${ORG_B}` },
        body: JSON.stringify({ name: 'Org B Variant', isActive: true }),
      })
      const postRes = await variantsRoute.POST(postReq)
      expect(postRes.status).toBe(200)
      expect(createSidebarVariantMock).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ userId: USER_ID, tenantId: TENANT_ID, organizationId: ORG_B }),
        expect.objectContaining({ name: 'Org B Variant', isActive: true }),
      )
    })

    it('GET and POST fail closed when organization scope resolution rejects with 403 or 422', async () => {
      resolveAuthorizedOrganizationIdForRequestMock.mockRejectedValueOnce(forbidden())
      const getForbidden = await variantsRoute.GET(new Request('http://localhost/api/auth/sidebar/variants'))
      expect(getForbidden.status).toBe(403)
      expect(listSidebarVariantsMock).not.toHaveBeenCalled()

      resolveAuthorizedOrganizationIdForRequestMock.mockRejectedValueOnce(
        new CrudHttpError(422, { error: 'Invalid', code: 'organization_selection_invalid' }),
      )
      const postInvalid = await variantsRoute.POST(
        new Request('http://localhost/api/auth/sidebar/variants', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{invalid-json',
        }),
      )
      expect(postInvalid.status).toBe(422)
      expect(createSidebarVariantMock).not.toHaveBeenCalled()
    })
  })

  describe('/api/auth/sidebar/variants/[id]', () => {
    it('GET, PUT, and DELETE pass resolved Org B instead of home Org A', async () => {
      const getRes = await variantByIdRoute.GET(
        new Request(`http://localhost/api/auth/sidebar/variants/${VARIANT_ID}`, {
          method: 'GET',
          headers: { cookie: `om_selected_org=${ORG_B}` },
        }),
      )
      expect(getRes.status).toBe(200)
      expect(loadSidebarVariantMock).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ userId: USER_ID, tenantId: TENANT_ID, organizationId: ORG_B }),
        VARIANT_ID,
      )

      const putRes = await variantByIdRoute.PUT(
        new Request(`http://localhost/api/auth/sidebar/variants/${VARIANT_ID}`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json', cookie: `om_selected_org=${ORG_B}` },
          body: JSON.stringify({ name: 'Updated Org B', isActive: true }),
        }),
      )
      expect(putRes.status).toBe(200)
      expect(updateSidebarVariantMock).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ userId: USER_ID, tenantId: TENANT_ID, organizationId: ORG_B }),
        VARIANT_ID,
        expect.objectContaining({ name: 'Updated Org B', isActive: true }),
      )

      const delRes = await variantByIdRoute.DELETE(
        new Request(`http://localhost/api/auth/sidebar/variants/${VARIANT_ID}`, {
          method: 'DELETE',
          headers: { cookie: `om_selected_org=${ORG_B}` },
        }),
      )
      expect(delRes.status).toBe(200)
      expect(deleteSidebarVariantMock).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ userId: USER_ID, tenantId: TENANT_ID, organizationId: ORG_B }),
        VARIANT_ID,
      )
    })

    it('GET, PUT, and DELETE fail closed on 403 and 422 organization scope rejections', async () => {
      resolveAuthorizedOrganizationIdForRequestMock.mockRejectedValueOnce(forbidden())
      const getForbidden = await variantByIdRoute.GET(
        new Request(`http://localhost/api/auth/sidebar/variants/${VARIANT_ID}`),
      )
      expect(getForbidden.status).toBe(403)
      expect(loadSidebarVariantMock).not.toHaveBeenCalled()

      resolveAuthorizedOrganizationIdForRequestMock.mockRejectedValueOnce(
        new CrudHttpError(422, { error: 'Invalid', code: 'organization_selection_invalid' }),
      )
      const putInvalid = await variantByIdRoute.PUT(
        new Request(`http://localhost/api/auth/sidebar/variants/${VARIANT_ID}`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: '{invalid-json',
        }),
      )
      expect(putInvalid.status).toBe(422)
      expect(updateSidebarVariantMock).not.toHaveBeenCalled()

      resolveAuthorizedOrganizationIdForRequestMock.mockRejectedValueOnce(forbidden())
      const delForbidden = await variantByIdRoute.DELETE(
        new Request(`http://localhost/api/auth/sidebar/variants/${VARIANT_ID}`, { method: 'DELETE' }),
      )
      expect(delForbidden.status).toBe(403)
      expect(deleteSidebarVariantMock).not.toHaveBeenCalled()
    })

    it('PUT maps UniqueConstraintViolationException on rename collision to 409 duplicate_name', async () => {
      class UniqueConstraintViolationException extends Error {}
      updateSidebarVariantMock.mockRejectedValueOnce(new UniqueConstraintViolationException('duplicate key'))

      const res = await variantByIdRoute.PUT(
        new Request(`http://localhost/api/auth/sidebar/variants/${VARIANT_ID}`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json', cookie: `om_selected_org=${ORG_B}` },
          body: JSON.stringify({ name: 'Existing Name' }),
        }),
      )
      expect(res.status).toBe(409)
      expect(await res.json()).toMatchObject({ code: 'duplicate_name' })
    })
  })

  describe('superadmin organization scope parity (all-organizations vs selected organization)', () => {
    it('passes null organizationId when superadmin views all organizations and selected Org B when concrete org is selected', async () => {
      const superAdminAllOrgsAuth = {
        sub: USER_ID,
        tenantId: TENANT_ID,
        orgId: null,
        actorOrgId: ORG_A,
        isSuperAdmin: true,
        roles: ['superadmin'],
      }
      getAuthFromRequestMock.mockResolvedValueOnce(superAdminAllOrgsAuth)
      resolveAuthorizedOrganizationIdForRequestMock.mockResolvedValueOnce(null)

      const allOrgsRes = await preferencesRoute.GET(
        new Request('http://localhost/api/auth/sidebar/preferences', {
          method: 'GET',
          headers: { cookie: 'om_selected_org=__all__' },
        }),
      )
      expect(allOrgsRes.status).toBe(200)
      expect(resolveAuthorizedOrganizationIdForRequestMock).toHaveBeenLastCalledWith(
        expect.objectContaining({ auth: superAdminAllOrgsAuth, allowAllOrganizations: true }),
      )
      expect(findSidebarPreferenceMock).toHaveBeenLastCalledWith(
        expect.anything(),
        expect.objectContaining({ userId: USER_ID, tenantId: TENANT_ID, organizationId: null }),
      )

      const superAdminOrgBAuth = {
        sub: USER_ID,
        tenantId: TENANT_ID,
        orgId: ORG_B,
        actorOrgId: ORG_A,
        isSuperAdmin: true,
        roles: ['superadmin'],
      }
      getAuthFromRequestMock.mockResolvedValueOnce(superAdminOrgBAuth)
      resolveAuthorizedOrganizationIdForRequestMock.mockResolvedValueOnce(ORG_B)

      const orgBRes = await variantsRoute.POST(
        new Request('http://localhost/api/auth/sidebar/variants', {
          method: 'POST',
          headers: { 'content-type': 'application/json', cookie: `om_selected_org=${ORG_B}` },
          body: JSON.stringify({ name: 'Superadmin Org B Variant' }),
        }),
      )
      expect(orgBRes.status).toBe(200)
      expect(createSidebarVariantMock).toHaveBeenLastCalledWith(
        expect.anything(),
        expect.objectContaining({ userId: USER_ID, tenantId: TENANT_ID, organizationId: ORG_B }),
        expect.objectContaining({ name: 'Superadmin Org B Variant' }),
      )
    })
  })
})
