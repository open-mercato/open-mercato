import { expect, test } from '@playwright/test'
import {
  apiRequest,
  getAuthToken,
  withCredentialIsolatedRequest,
} from '@open-mercato/core/helpers/integration/api'
import { setRoleAclFeatures } from '@open-mercato/core/helpers/integration/authFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  BRANDING_ADMIN_FEATURES,
  TINY_PNG_ALT_BYTES,
  TINY_PNG_ALT_DATA_URL,
  TINY_PNG_BYTES,
  TINY_PNG_DATA_URL,
  createBrandingTenantFixture,
  getBrandingProfile,
  isBrandingProfilesEnabled,
  redoBrandingOperation,
  resetBrandingProfile,
  runCleanups,
  saveBrandingProfile,
  undoBrandingOperation,
  type CleanupList,
} from './helpers/branding'

export const integrationMeta = {
  dependsOnModules: ['branding_profiles', 'directory', 'auth', 'audit_logs'],
}

test.describe('TC-BRAND-013..014: Asset retention on undo/redo and resolver/nav cache freshness', () => {
  test.describe.configure({ timeout: 120_000 })

  test('TC-BRAND-013: branding replay requires manage permission and retains aged logo assets', async ({
    request,
  }) => {
    const superadminToken = await getAuthToken(request, 'superadmin')
    test.skip(
      !(await isBrandingProfilesEnabled(request, superadminToken)),
      'Enterprise branding_profiles module is disabled',
    )

    const cleanups: CleanupList = []
    try {
      const fx = await createBrandingTenantFixture(request, superadminToken, cleanups, 'retention')
      const setManagePermission = (allowed: boolean) => setRoleAclFeatures(request, superadminToken, {
        roleId: fx.adminRoleId,
        features: BRANDING_ADMIN_FEATURES.filter((feature) => allowed || feature !== 'branding_profiles.manage'),
        organizations: [fx.organizationId],
      })
      const readBrandingState = async () => {
        const profile = await getBrandingProfile(request, fx.adminToken)
        expect(profile.status).toBe(200)
        const assets = await withClient((client) => client.query<{ id: string; sha256: string }>(
          'select id, sha256 from branding_logo_assets where tenant_id = $1 order by id',
          [fx.tenantId],
        ))
        return { profile: profile.body?.profile, assets: assets.rows }
      }

      // Save Logo 1
      const save1 = await saveBrandingProfile(request, fx.adminToken, {
        productName: 'Retention Co',
        primaryColor: '#0C71C6',
        accentColor: null,
        logoLight: TINY_PNG_DATA_URL,
        applyToLogin: true,
        applyToPortal: true,
      })
      expect(save1.status).toBe(200)
      const p1 = save1.body?.profile as { logoLight: { url: string }; updatedAt: string }

      // Age Logo 1 asset > 30 days in DB and insert an aged unreferenced orphan asset
      let orphanAssetId = ''
      await withClient(async (client) => {
        await client.query(
          "update branding_logo_assets set created_at = now() - interval '45 days' where tenant_id = $1",
          [fx.tenantId],
        )
        const inserted = await client.query<{ id: string }>(
          `insert into branding_logo_assets (id, tenant_id, mime_type, content_base64, sha256, byte_size, width, height, created_at)
           values (gen_random_uuid(), $1, 'image/png', $2, $3, 1, 1, 1, now() - interval '45 days')
           returning id`,
          [fx.tenantId, TINY_PNG_BYTES.toString('base64'), 'e'.repeat(64)],
        )
        orphanAssetId = inserted.rows[0].id
      })

      // Replace with Logo 2 (creates a fresh undoable snapshot referencing Logo 1 and runs post-commit orphan cleanup)
      const save2 = await saveBrandingProfile(
        request,
        fx.adminToken,
        {
          productName: 'Retention Co',
          primaryColor: '#0C71C6',
          accentColor: null,
          logoLight: TINY_PNG_ALT_DATA_URL,
          applyToLogin: true,
          applyToPortal: true,
        },
        p1.updatedAt,
      )
      expect(save2.status).toBe(200)
      expect(save2.operation?.undoToken).toBeTruthy()
      const p2 = save2.body?.profile as { logoLight: { url: string }; updatedAt: string }

      // Post-commit cleanup deleted the aged unreferenced orphan while retaining Logo 1 (protected by undo history)
      await withClient(async (client) => {
        const orphanRows = await client.query(
          'select id from branding_logo_assets where id = $1',
          [orphanAssetId],
        )
        expect(orphanRows.rowCount).toBe(0)
      })

      const beforeDeniedUndo = await readBrandingState()
      await setManagePermission(false)
      const deniedUndo = await undoBrandingOperation(request, fx.adminToken, save2.operation!.undoToken)
      expect(deniedUndo.status()).toBe(403)
      expect(await readBrandingState()).toEqual(beforeDeniedUndo)
      await setManagePermission(true)

      // Undo Logo 2 → Logo 1 must still exist and serve exact TINY_PNG_BYTES
      const undoRes = await undoBrandingOperation(request, fx.adminToken, save2.operation!.undoToken)
      expect(undoRes.status()).toBe(200)

      await withCredentialIsolatedRequest(async (anon) => {
        const res1 = await anon.get(p1.logoLight.url)
        expect(res1.status()).toBe(200)
        expect(Buffer.from(await res1.body()).equals(TINY_PNG_BYTES)).toBe(true)
      })

      const beforeDeniedRedo = await readBrandingState()
      await setManagePermission(false)
      const deniedRedo = await redoBrandingOperation(request, fx.adminToken, save2.operation!.id)
      expect(deniedRedo.status()).toBe(403)
      expect(await readBrandingState()).toEqual(beforeDeniedRedo)
      await setManagePermission(true)

      // Redo Logo 2 → Logo 2 must still exist and serve exact TINY_PNG_ALT_BYTES
      const redoRes = await redoBrandingOperation(request, fx.adminToken, save2.operation!.id)
      expect(redoRes.status()).toBe(200)

      await withCredentialIsolatedRequest(async (anon) => {
        const res2 = await anon.get(p2.logoLight.url)
        expect(res2.status()).toBe(200)
        expect(Buffer.from(await res2.body()).equals(TINY_PNG_ALT_BYTES)).toBe(true)
      })

      // Reset then undo reset → Logo 2 survives and is served again
      const afterRedo = await getBrandingProfile(request, fx.adminToken)
      const resetRes = await resetBrandingProfile(
        request,
        fx.adminToken,
        String((afterRedo.body?.profile as { updatedAt: string }).updatedAt),
      )
      expect(resetRes.status).toBe(200)
      expect(resetRes.operation?.undoToken).toBeTruthy()

      const undoReset = await undoBrandingOperation(
        request,
        fx.adminToken,
        resetRes.operation!.undoToken,
      )
      expect(undoReset.status()).toBe(200)

      await withCredentialIsolatedRequest(async (anon) => {
        const resRestored = await anon.get(p2.logoLight.url)
        expect(resRestored.status()).toBe(200)
        expect(Buffer.from(await resRestored.body()).equals(TINY_PNG_ALT_BYTES)).toBe(true)
      })
    } finally {
      await runCleanups(request, cleanups)
    }
  })

  test('TC-BRAND-014: resolver/nav cache freshness across save, reset, undo, redo & stale nav response', async ({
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
      const tenantA = await createBrandingTenantFixture(request, superadminToken, cleanups, 'cache-a')
      const tenantB = await createBrandingTenantFixture(request, superadminToken, cleanups, 'cache-b')

      // Warm /api/auth/admin/nav for both tenants
      const navWarmA = await apiRequest(request, 'GET', '/api/auth/admin/nav', {
        token: tenantA.adminToken,
      })
      expect(navWarmA.status()).toBe(200)
      const navWarmB = await apiRequest(request, 'GET', '/api/auth/admin/nav', {
        token: tenantB.adminToken,
      })
      expect(navWarmB.status()).toBe(200)
      const warmBodyA = await readJsonSafe<Record<string, unknown>>(navWarmA)
      expect(warmBodyA?.tenantBranding ?? null).toBeNull()
      // Legacy `brand` stays null when organization has no logoUrl
      expect(warmBodyA?.brand ?? null).toBeNull()

      // Save branding for Tenant A → next nav response for A reflects it immediately; B remains unchanged
      const saveA = await saveBrandingProfile(request, tenantA.adminToken, {
        productName: 'Fresh Nav Tenant A',
        primaryColor: '#0C71C6',
        accentColor: null,
        logoLight: TINY_PNG_DATA_URL,
        applyToLogin: true,
        applyToPortal: true,
      })
      expect(saveA.status).toBe(200)
      const savedProfile = saveA.body?.profile as { updatedAt: string }

      const navAfterSaveA = await apiRequest(request, 'GET', '/api/auth/admin/nav', {
        token: tenantA.adminToken,
      })
      const afterSaveBodyA = await readJsonSafe<{
        brand?: unknown
        tenantBranding?: { productName?: string } | null
      }>(navAfterSaveA)
      expect(afterSaveBodyA?.tenantBranding?.productName).toBe('Fresh Nav Tenant A')
      expect(afterSaveBodyA?.brand ?? null).toBeNull()

      const navAfterSaveB = await apiRequest(request, 'GET', '/api/auth/admin/nav', {
        token: tenantB.adminToken,
      })
      const afterSaveBodyB = await readJsonSafe<{ tenantBranding?: unknown }>(navAfterSaveB)
      expect(afterSaveBodyB?.tenantBranding ?? null).toBeNull()

      // Reset A → next nav clears tenantBranding immediately
      const resetA = await resetBrandingProfile(request, tenantA.adminToken, savedProfile.updatedAt)
      expect(resetA.status).toBe(200)
      const navAfterResetA = await apiRequest(request, 'GET', '/api/auth/admin/nav', {
        token: tenantA.adminToken,
      })
      const afterResetBodyA = await readJsonSafe<{ tenantBranding?: unknown }>(navAfterResetA)
      expect(afterResetBodyA?.tenantBranding ?? null).toBeNull()

      // Undo reset → next nav restores tenantBranding immediately
      const undoReset = await undoBrandingOperation(
        request,
        tenantA.adminToken,
        resetA.operation!.undoToken,
      )
      expect(undoReset.status()).toBe(200)
      const navAfterUndoA = await apiRequest(request, 'GET', '/api/auth/admin/nav', {
        token: tenantA.adminToken,
      })
      const afterUndoBodyA = await readJsonSafe<{
        tenantBranding?: { productName?: string } | null
      }>(navAfterUndoA)
      expect(afterUndoBodyA?.tenantBranding?.productName).toBe('Fresh Nav Tenant A')

      // Redo reset → next nav clears tenantBranding again
      const redoReset = await redoBrandingOperation(
        request,
        tenantA.adminToken,
        resetA.operation!.id,
      )
      expect(redoReset.status()).toBe(200)
      const navAfterRedoA = await apiRequest(request, 'GET', '/api/auth/admin/nav', {
        token: tenantA.adminToken,
      })
      const afterRedoBodyA = await readJsonSafe<{ tenantBranding?: unknown }>(navAfterRedoA)
      expect(afterRedoBodyA?.tenantBranding ?? null).toBeNull()

      // Delayed stale nav response must NEVER overwrite fresh SSR identity (including explicit null after reset)
      const baseURL = process.env.BASE_URL || 'http://localhost:3000'
      const context = await browser.newContext({ baseURL })
      try {
        await context.addCookies([
          { name: 'auth_token', value: tenantA.adminToken, url: baseURL },
        ])
        const page = await context.newPage()
        await page.route('**/api/auth/admin/nav*', async (route) => {
          const response = await route.fetch()
          const payload = (await response.json()) as Record<string, unknown>
          await new Promise((resolve) => setTimeout(resolve, 400))
          await route.fulfill({
            response,
            json: {
              ...payload,
              tenantBranding: {
                productName: 'Stale Nav Should Not Win',
              },
            },
          })
        })
        const navCompleted = page.waitForResponse((res) => res.url().includes('/api/auth/admin/nav'))
        await page.goto('/backend', { waitUntil: 'domcontentloaded' })
        await navCompleted
        await expect(page.getByText('Stale Nav Should Not Win')).toHaveCount(0)
      } finally {
        await context.close()
      }
    } finally {
      await runCleanups(request, cleanups)
    }
  })
})
