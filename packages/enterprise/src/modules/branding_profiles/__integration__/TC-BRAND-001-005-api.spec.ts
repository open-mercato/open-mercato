import { createHash } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import {
  OPTIMISTIC_LOCK_CONFLICT_CODE,
  OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION,
} from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import {
  SPOOFED_HTML_AS_PNG_DATA_URL,
  SVG_DATA_URL,
  TINY_PNG_ALT_BYTES,
  TINY_PNG_ALT_DATA_URL,
  TINY_PNG_BYTES,
  TINY_PNG_DATA_URL,
  TINY_WEBP_BYTES,
  TINY_WEBP_DATA_URL,
  createBrandingTenantFixture,
  getBrandingProfile,
  isBrandingProfilesEnabled,
  makeOversizedPngDataUrl,
  runCleanups,
  saveBrandingProfile,
  type CleanupList,
} from './helpers/branding'

export const integrationMeta = {
  dependsOnModules: ['branding_profiles', 'directory', 'auth'],
}

test.describe('TC-BRAND-001..005: Branding profile API, optimistic lock, contrast, and logos', () => {
  test.describe.configure({ timeout: 90_000 })

  test('TC-BRAND-001..005: save/read, optimistic lock, contrast validation, logo upload & rejection', async ({
    request,
  }) => {
    const superadminToken = await getAuthToken(request, 'superadmin')
    test.skip(
      !(await isBrandingProfilesEnabled(request, superadminToken)),
      'Enterprise branding_profiles module is disabled',
    )

    const cleanups: CleanupList = []
    try {
      const fx = await createBrandingTenantFixture(request, superadminToken, cleanups, 'api')

      // TC-BRAND-001: initial GET is null + defaults, PUT saves, GET returns derived style & updatedAt
      const initial = await getBrandingProfile(request, fx.adminToken)
      expect(initial.status).toBe(200)
      expect(initial.body?.profile).toBeNull()
      expect((initial.body?.defaults as { productName?: string })?.productName).toBeTruthy()

      const saved = await saveBrandingProfile(request, fx.adminToken, {
        productName: 'Acme Commerce',
        primaryColor: '#0C71C6',
        accentColor: '#7C3AED',
        applyToLogin: true,
        applyToPortal: true,
      })
      expect(saved.status).toBe(200)
      const savedProfile = saved.body?.profile as Record<string, unknown>
      expect(savedProfile.productName).toBe('Acme Commerce')
      expect(savedProfile.primaryColor).toBe('#0C71C6')
      expect(savedProfile.accentColor).toBe('#7C3AED')
      expect(typeof savedProfile.updatedAt).toBe('string')
      expect((savedProfile.style as Record<string, unknown>)?.version).toBe(1)

      const fetched = await getBrandingProfile(request, fx.adminToken)
      expect(fetched.status).toBe(200)
      expect((fetched.body?.profile as Record<string, unknown>)?.productName).toBe('Acme Commerce')
      expect((fetched.body?.profile as Record<string, unknown>)?.updatedAt).toBe(savedProfile.updatedAt)

      // TC-BRAND-002: PUT with stale updatedAt → 409 conflict
      const staleRes = await saveBrandingProfile(
        request,
        fx.adminToken,
        {
          productName: 'Stale Overwrite',
          primaryColor: '#0C71C6',
          accentColor: '#7C3AED',
          applyToLogin: true,
          applyToPortal: true,
        },
        '2020-01-01T00:00:00.000Z',
      )
      expect(staleRes.status).toBe(409)
      expect(staleRes.body?.code).toBe('optimistic_lock_conflict')

      // TC-BRAND-003: failing contrast → 422 with fieldErrors.primaryColor and contrast[]
      const contrastFail = await saveBrandingProfile(
        request,
        fx.adminToken,
        {
          productName: 'Acme Commerce',
          primaryColor: '#FFE600',
          primaryForeground: '#FFFFFF',
          accentColor: null,
          applyToLogin: true,
          applyToPortal: true,
        },
        String(savedProfile.updatedAt),
      )
      expect(contrastFail.status).toBe(422)
      expect((contrastFail.body?.fieldErrors as Record<string, string>)?.primaryColor).toBeTruthy()
      expect(Array.isArray(contrastFail.body?.contrast)).toBe(true)

      // TC-BRAND-004: PNG + WebP logo upload and public same-origin route (no cookie)
      const withLogos = await saveBrandingProfile(
        request,
        fx.adminToken,
        {
          productName: 'Acme Commerce',
          primaryColor: '#0C71C6',
          accentColor: '#7C3AED',
          logoLight: TINY_PNG_DATA_URL,
          logoDark: TINY_WEBP_DATA_URL,
          applyToLogin: true,
          applyToPortal: true,
        },
        String(savedProfile.updatedAt),
      )
      expect(withLogos.status).toBe(200)
      const logoProfile = withLogos.body?.profile as {
        logoLight?: { url: string; mimeType: string; bytes: number }
        logoDark?: { url: string; mimeType: string; bytes: number }
        updatedAt: string
      }
      expect(logoProfile.logoLight?.url).toMatch(
        new RegExp(`^/api/branding_profiles/logo/${fx.tenantId}/light\\?v=[a-f0-9]{16}$`),
      )
      expect(logoProfile.logoDark?.url).toMatch(
        new RegExp(`^/api/branding_profiles/logo/${fx.tenantId}/dark\\?v=[a-f0-9]{16}$`),
      )

      await withCredentialIsolatedRequest(async (anon) => {
        const lightRes = await anon.get(logoProfile.logoLight!.url)
        expect(lightRes.status()).toBe(200)
        expect(lightRes.headers()['content-type']).toBe('image/png')
        expect(lightRes.headers()['x-content-type-options']).toBe('nosniff')
        expect(lightRes.headers()['content-security-policy']).toBe("default-src 'none'; sandbox")
        expect(lightRes.headers()['cache-control']).toBe('public, max-age=31536000, immutable')
        expect(Buffer.from(await lightRes.body()).equals(TINY_PNG_BYTES)).toBe(true)

        const etag = lightRes.headers().etag
        expect(etag).toBeTruthy()
        const notMod = await anon.get(logoProfile.logoLight!.url, {
          headers: { 'If-None-Match': etag },
        })
        expect(notMod.status()).toBe(304)

        const darkRes = await anon.get(logoProfile.logoDark!.url)
        expect(darkRes.status()).toBe(200)
        expect(darkRes.headers()['content-type']).toBe('image/webp')
        expect(Buffer.from(await darkRes.body()).equals(TINY_WEBP_BYTES)).toBe(true)
      })

      // TC-BRAND-005: reject oversized (> 256 KB), SVG, and HTML-as-PNG spoofed logos
      const oversized = await saveBrandingProfile(
        request,
        fx.adminToken,
        {
          productName: 'Acme Commerce',
          primaryColor: '#0C71C6',
          accentColor: null,
          logoLight: makeOversizedPngDataUrl(),
          applyToLogin: true,
          applyToPortal: true,
        },
        logoProfile.updatedAt,
      )
      expect(oversized.status).toBe(422)

      const svgRes = await saveBrandingProfile(
        request,
        fx.adminToken,
        {
          productName: 'Acme Commerce',
          primaryColor: '#0C71C6',
          accentColor: null,
          logoLight: SVG_DATA_URL,
          applyToLogin: true,
          applyToPortal: true,
        },
        logoProfile.updatedAt,
      )
      expect(svgRes.status).toBe(422)

      const spoofRes = await saveBrandingProfile(
        request,
        fx.adminToken,
        {
          productName: 'Acme Commerce',
          primaryColor: '#0C71C6',
          accentColor: null,
          logoLight: SPOOFED_HTML_AS_PNG_DATA_URL,
          applyToLogin: true,
          applyToPortal: true,
        },
        logoProfile.updatedAt,
      )
      expect(spoofRes.status).toBe(422)

      const incompleteLogo = await saveBrandingProfile(
        request,
        fx.adminToken,
        {
          productName: 'Acme Commerce',
          primaryColor: '#0C71C6',
          accentColor: null,
          logoLight: `data:image/png;base64,${TINY_PNG_BYTES.subarray(0, -4).toString('base64')}`,
          applyToLogin: true,
          applyToPortal: true,
        },
        logoProfile.updatedAt,
      )
      expect(incompleteLogo.status).toBe(422)
      const afterRejectedSave = await getBrandingProfile(request, fx.adminToken)
      expect(afterRejectedSave.status).toBe(200)
      expect(afterRejectedSave.body?.profile).toMatchObject({
        logoLight: logoProfile.logoLight,
        logoDark: logoProfile.logoDark,
        updatedAt: logoProfile.updatedAt,
      })
    } finally {
      await runCleanups(request, cleanups)
    }
  })

  test('TC-BRAND-002: concurrent first saves commit one profile and only its logo', async ({ request }) => {
    const superadminToken = await getAuthToken(request, 'superadmin')
    test.skip(
      !(await isBrandingProfilesEnabled(request, superadminToken)),
      'Enterprise branding_profiles module is disabled',
    )

    const cleanups: CleanupList = []
    try {
      const fixture = await createBrandingTenantFixture(request, superadminToken, cleanups, 'first-save')
      expect((await getBrandingProfile(request, fixture.adminToken)).body?.profile).toBeNull()
      const contenders = [
        { productName: 'First Contender', logoLight: TINY_PNG_DATA_URL, bytes: TINY_PNG_BYTES },
        { productName: 'Second Contender', logoLight: TINY_PNG_ALT_DATA_URL, bytes: TINY_PNG_ALT_BYTES },
      ]
      const saves = await Promise.all(contenders.map(async ({ productName, logoLight, bytes }) => ({
        productName,
        bytes,
        response: await saveBrandingProfile(
          request,
          fixture.adminToken,
          {
            productName,
            primaryColor: null,
            accentColor: null,
            logoLight,
            applyToLogin: true,
            applyToPortal: true,
          },
          OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION,
        ),
      })))

      expect(saves.map(({ response }) => response.status).sort()).toEqual([200, 409])
      const winner = saves.find(({ response }) => response.status === 200)!
      const loser = saves.find(({ response }) => response.status === 409)!
      const saved = winner.response.body?.profile as { updatedAt: string }
      expect(winner.response.body?.profile).toMatchObject({ productName: winner.productName, updatedAt: expect.any(String) })
      expect(loser.response.body).toMatchObject({
        code: OPTIMISTIC_LOCK_CONFLICT_CODE,
        expectedUpdatedAt: OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION,
        currentUpdatedAt: saved.updatedAt,
      })
      const fetched = await getBrandingProfile(request, fixture.adminToken)
      expect(fetched.status).toBe(200)
      expect(fetched.body?.profile).toEqual(winner.response.body?.profile)

      await withClient(async (client) => {
        const profiles = await client.query<{ is_active: boolean; logo_light_asset_id: string; deleted_at: Date | null }>(
          'select is_active, logo_light_asset_id, deleted_at from branding_profiles where tenant_id = $1',
          [fixture.tenantId],
        )
        expect(profiles.rows).toHaveLength(1)
        const [profile] = profiles.rows
        expect(profile).toMatchObject({ is_active: true, deleted_at: null })
        const assets = await client.query<{ id: string; sha256: string }>(
          'select id, sha256 from branding_logo_assets where tenant_id = $1',
          [fixture.tenantId],
        )
        expect(assets.rows).toEqual([{
          id: profile.logo_light_asset_id,
          sha256: createHash('sha256').update(winner.bytes).digest('hex'),
        }])
      })
    } finally {
      await runCleanups(request, cleanups)
    }
  })
})
