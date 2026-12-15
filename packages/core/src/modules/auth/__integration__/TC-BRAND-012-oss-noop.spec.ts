import { expect, test } from '@playwright/test'
import {
  apiRequest,
  getAuthToken,
  withCredentialIsolatedRequest,
} from '@open-mercato/core/helpers/integration/api'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = {
  dependsOnModules: ['auth', 'directory'],
}

test.describe('TC-BRAND-012: OSS no-op branding path and legacy nav brand contract', () => {
  test.describe.configure({ timeout: 60_000 })

  test('preserves default SSR shells when branding_profiles is disabled and keeps legacy nav brand semantics intact', async ({
    request,
  }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const navRes = await apiRequest(request, 'GET', '/api/auth/admin/nav', {
      token: adminToken,
    })
    expect(navRes.status()).toBe(200)
    const navBody = await readJsonSafe<{
      enabledModuleIds?: string[]
      tenantBranding?: unknown
      brand?: { logo?: { src?: string } } | null
    }>(navRes)
    expect(navBody?.enabledModuleIds).toEqual(expect.arrayContaining(['auth']))
    const enterpriseBrandingEnabled = navBody?.enabledModuleIds?.includes('branding_profiles') === true

    if (!enterpriseBrandingEnabled) {
      // OSS no-op path: tenantBranding key is absent from nav payload, no om-tenant-brand style on login/backend
      expect(Object.prototype.hasOwnProperty.call(navBody ?? {}, 'tenantBranding')).toBe(false)

      await withCredentialIsolatedRequest(async (anon) => {
        const loginRes = await anon.get('/login')
        expect(loginRes.status()).toBe(200)
        expect(await loginRes.text()).not.toContain('id="om-tenant-brand"')
      })

      await withCredentialIsolatedRequest(async (authed) => {
        const backendRes = await authed.get('/backend', {
          headers: { Cookie: `auth_token=${adminToken}` },
        })
        expect(backendRes.status()).toBe(200)
        expect(await backendRes.text()).not.toContain('id="om-tenant-brand"')
      })
    } else {
      expect(Object.prototype.hasOwnProperty.call(navBody, 'tenantBranding')).toBe(true)
      // With Enterprise enabled, legacy `brand` remains null unless the organization itself has logoUrl
      const orgBrandingRes = await apiRequest(
        request,
        'GET',
        '/api/directory/organization-branding',
        { token: adminToken },
      )
      if (orgBrandingRes.ok()) {
        const orgBranding = await readJsonSafe<{ logoUrl?: string | null }>(orgBrandingRes)
        if (!orgBranding?.logoUrl) {
          expect(navBody?.brand ?? null).toBeNull()
        } else {
          expect(navBody?.brand?.logo?.src).toBe(orgBranding.logoUrl)
        }
      }
    }
  })
})
