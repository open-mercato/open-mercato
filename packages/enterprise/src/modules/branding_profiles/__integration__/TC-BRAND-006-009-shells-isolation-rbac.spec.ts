import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import {
  TINY_PNG_DATA_URL,
  TINY_WEBP_DATA_URL,
  createBrandingTenantFixture,
  getBrandingProfile,
  isBrandingProfilesEnabled,
  resetBrandingProfile,
  runCleanups,
  saveBrandingProfile,
  type CleanupList,
} from './helpers/branding'

export const integrationMeta = {
  dependsOnModules: ['branding_profiles', 'directory', 'auth', 'portal'],
}

test.describe('TC-BRAND-006..009: SSR first paint, hydration, isolation, RBAC, login & portal toggles', () => {
  test.describe.configure({ timeout: 120_000 })

  test('TC-BRAND-006..009: backend/login/portal SSR + hydration, tenant isolation, RBAC, toggles & reset', async ({
    request,
    browser,
  }) => {
    const superadminToken = await getAuthToken(request, 'superadmin')
    test.skip(
      !(await isBrandingProfilesEnabled(request, superadminToken)),
      'Enterprise branding_profiles module is disabled',
    )

    const cleanups: CleanupList = []
    try {
      const tenantA = await createBrandingTenantFixture(request, superadminToken, cleanups, 'ssr-a')
      const tenantB = await createBrandingTenantFixture(request, superadminToken, cleanups, 'ssr-b')

      const saveA = await saveBrandingProfile(request, tenantA.adminToken, {
        productName: 'Alpha Brand Suite',
        primaryColor: '#0C71C6',
        accentColor: '#7C3AED',
        logoLight: TINY_PNG_DATA_URL,
        logoDark: TINY_WEBP_DATA_URL,
        applyToLogin: true,
        applyToPortal: true,
      })
      expect(saveA.status).toBe(200)
      const profileA = saveA.body?.profile as {
        logoLight: { url: string }
        logoDark: { url: string }
        updatedAt: string
      }

      // TC-BRAND-006: Backend raw HTML first paint (no JS) contains om-tenant-brand, --primary, logo URL, product name
      const backendHtmlA = await withCredentialIsolatedRequest(async (isolated) => {
        const res = await isolated.get('/backend', {
          headers: { Cookie: `auth_token=${tenantA.adminToken}` },
        })
        expect(res.status()).toBe(200)
        return res.text()
      })
      expect(backendHtmlA).toContain('id="om-tenant-brand"')
      expect(backendHtmlA.toLowerCase()).toContain('--primary:#0c71c6')
      expect(backendHtmlA).toContain(profileA.logoLight.url)
      expect(backendHtmlA).toContain('Alpha Brand Suite')

      // TC-BRAND-006 (hydrated browser): zero console/hydration errors and light/dark logo switching
      const baseURL = process.env.BASE_URL || 'http://localhost:3000'
      const pageErrors: string[] = []
      const consoleErrors: string[] = []
      const contextA = await browser.newContext({ baseURL })
      try {
        await contextA.addCookies([
          { name: 'auth_token', value: tenantA.adminToken, url: baseURL },
        ])
        const page = await contextA.newPage()
        page.on('pageerror', (err) => pageErrors.push(err.message))
        page.on('console', (msg) => {
          if (msg.type() === 'error') consoleErrors.push(msg.text())
        })
        await page.goto('/backend', { waitUntil: 'domcontentloaded' })
        await expect(page.locator(`img[src="${profileA.logoLight.url}"]`).first()).toBeVisible({ timeout: 20_000 })
        expect(pageErrors).toEqual([])
        const hydrationErrors = consoleErrors.filter((line) => /hydrat/i.test(line))
        expect(hydrationErrors).toEqual([])
        const lightLogoCount = await page.locator(`img[src="${profileA.logoLight.url}"]`).count()
        const darkLogoCount = await page.locator(`img[src="${profileA.logoDark.url}"]`).count()
        expect(lightLogoCount).toBeGreaterThan(0)
        expect(darkLogoCount).toBeGreaterThan(0)
      } finally {
        await contextA.close()
      }

      // TC-BRAND-007: Tenant B isolation (GET empty, B backend HTML has zero A branding)
      const getB = await getBrandingProfile(request, tenantB.adminToken)
      expect(getB.status).toBe(200)
      expect(getB.body?.profile).toBeNull()

      const backendHtmlB = await withCredentialIsolatedRequest(async (isolated) => {
        const res = await isolated.get('/backend', {
          headers: { Cookie: `auth_token=${tenantB.adminToken}` },
        })
        expect(res.status()).toBe(200)
        return res.text()
      })
      expect(backendHtmlB).not.toContain('id="om-tenant-brand"')
      expect(backendHtmlB).not.toContain('Alpha Brand Suite')
      expect(backendHtmlB).not.toContain(profileA.logoLight.url)

      // TC-BRAND-008: RBAC enforcement (viewer PUT/DELETE 403; noAccess GET 403 & page denied)
      const viewerGet = await getBrandingProfile(request, tenantA.viewerToken)
      expect(viewerGet.status).toBe(200)
      const viewerPut = await saveBrandingProfile(request, tenantA.viewerToken, {
        productName: 'Unauthorized Edit',
        primaryColor: '#0C71C6',
        accentColor: null,
        applyToLogin: true,
        applyToPortal: true,
      })
      expect(viewerPut.status).toBe(403)
      const viewerDelete = await resetBrandingProfile(request, tenantA.viewerToken)
      expect(viewerDelete.status).toBe(403)

      const noAccessGet = await getBrandingProfile(request, tenantA.noAccessToken)
      expect(noAccessGet.status).toBe(403)
      const noAccessPageHtml = await withCredentialIsolatedRequest(async (isolated) => {
        const res = await isolated.get('/backend/branding', {
          headers: { Cookie: `auth_token=${tenantA.noAccessToken}` },
        })
        return { status: res.status(), html: await res.text() }
      })
      expect([200, 403]).toContain(noAccessPageHtml.status)
      expect(noAccessPageHtml.html).not.toContain('branding-profile-form')

      // TC-BRAND-009: Login + portal SSR, surface toggles, unknown tenant, and reset cache invalidation
      await withCredentialIsolatedRequest(async (anon) => {
        const loginBranded = await anon.get(`/login?tenant=${tenantA.tenantId}`)
        expect(loginBranded.status()).toBe(200)
        const loginHtml = await loginBranded.text()
        expect(loginHtml).toContain('id="om-tenant-brand"')
        expect(loginHtml).toContain('Alpha Brand Suite')

        const portalBranded = await anon.get(`/${tenantA.organizationSlug}/portal/login`)
        expect(portalBranded.status()).toBe(200)
        const portalHtml = await portalBranded.text()
        expect(portalHtml).toContain('id="om-tenant-brand"')
        expect(portalHtml).toContain('Alpha Brand Suite')

        // Unknown tenant UUID falls back silently to platform defaults
        const unknownLogin = await anon.get(`/login?tenant=${randomUUID()}`)
        expect(unknownLogin.status()).toBe(200)
        const unknownHtml = await unknownLogin.text()
        expect(unknownHtml).not.toContain('id="om-tenant-brand"')
      })

      // Hydrated login page check (zero hydration errors)
      const anonContext = await browser.newContext({ baseURL })
      try {
        const anonPage = await anonContext.newPage()
        const anonErrors: string[] = []
        anonPage.on('pageerror', (err) => anonErrors.push(err.message))
        await anonPage.goto(`/login?tenant=${tenantA.tenantId}`, { waitUntil: 'domcontentloaded' })
        expect(anonErrors).toEqual([])
        await expect(anonPage.getByText('Alpha Brand Suite').first()).toBeVisible()
      } finally {
        await anonContext.close()
      }

      // Toggle applyToLogin=false and applyToPortal=false → login & portal fall back to defaults
      const toggledOff = await saveBrandingProfile(
        request,
        tenantA.adminToken,
        {
          productName: 'Alpha Brand Suite',
          primaryColor: '#0C71C6',
          accentColor: '#7C3AED',
          applyToLogin: false,
          applyToPortal: false,
        },
        profileA.updatedAt,
      )
      expect(toggledOff.status).toBe(200)
      const toggledUpdatedAt = (toggledOff.body?.profile as { updatedAt: string }).updatedAt

      await withCredentialIsolatedRequest(async (anon) => {
        const loginDefault = await anon.get(`/login?tenant=${tenantA.tenantId}`)
        expect(await loginDefault.text()).not.toContain('id="om-tenant-brand"')

        const portalDefault = await anon.get(`/${tenantA.organizationSlug}/portal/login`)
        expect(await portalDefault.text()).not.toContain('id="om-tenant-brand"')
      })

      // Reset (DELETE) → backend next render returns to platform defaults immediately (cache invalidated)
      const resetRes = await resetBrandingProfile(request, tenantA.adminToken, toggledUpdatedAt)
      expect(resetRes.status).toBe(200)

      const backendAfterReset = await withCredentialIsolatedRequest(async (isolated) => {
        const res = await isolated.get('/backend', {
          headers: { Cookie: `auth_token=${tenantA.adminToken}` },
        })
        expect(res.status()).toBe(200)
        return res.text()
      })
      expect(backendAfterReset).not.toContain('id="om-tenant-brand"')
      expect(backendAfterReset).not.toContain('Alpha Brand Suite')
    } finally {
      await runCleanups(request, cleanups)
    }
  })
})
