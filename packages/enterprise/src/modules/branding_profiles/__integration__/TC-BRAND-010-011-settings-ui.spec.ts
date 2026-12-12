import { expect, test } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  TINY_PNG_BYTES,
  TINY_WEBP_BYTES,
  createBrandingTenantFixture,
  getBrandingProfile,
  isBrandingProfilesEnabled,
  runCleanups,
  type CleanupList,
} from './helpers/branding'

export const integrationMeta = {
  dependsOnModules: ['branding_profiles', 'directory', 'auth'],
}

test.describe('TC-BRAND-010..011: Settings UI live preview, save, reset dialog & undo', () => {
  test.describe.configure({ timeout: 120_000 })

  test('TC-BRAND-010 & TC-BRAND-011: live preview, contrast gating, logo upload, save, reset dialog & undo', async ({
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
      const fx = await createBrandingTenantFixture(request, superadminToken, cleanups, 'ui')
      const baseURL = process.env.BASE_URL || 'http://localhost:3000'
      const context = await browser.newContext({ baseURL })
      const pageErrors: string[] = []

      try {
        await context.addCookies([
          { name: 'auth_token', value: fx.adminToken, url: baseURL },
        ])
        const page = await context.newPage()
        page.on('pageerror', (err) => pageErrors.push(err.message))

        await page.goto('/backend/branding', { waitUntil: 'domcontentloaded' })
        await expect(page.getByText('Not customised yet')).toBeVisible({ timeout: 20_000 })

        // TC-BRAND-010: Primary color updates live preview frame before save
        const primaryInput = page.locator('#branding-primary-color')
        await primaryInput.fill('#FFE600')
        const previewFrame = page.getByTestId('branding-preview-frame')
        await expect(previewFrame).toHaveCSS('--primary', /#FFE600|rgb\(255,\s*230,\s*0\)/i)

        // Explicit failing foreground disables Save and shows Fail status
        const fgInput = page.locator('#branding-primary-color-fg')
        await fgInput.fill('#FFFFFF')
        await expect(page.getByText('Fail').first()).toBeVisible()
        await expect(page.getByRole('button', { name: 'Save branding' })).toBeDisabled()

        // Switch back to Auto foreground + valid accessible primary
        await page.getByRole('button', { name: 'Auto' }).first().click()
        await primaryInput.fill('#0C71C6')
        await expect(page.getByRole('button', { name: 'Save branding' })).toBeEnabled()

        // TC-BRAND-011: Upload light + dark logos via in-memory buffers
        await page.locator('#branding-logo-light').setInputFiles({
          name: 'logo-light.png',
          mimeType: 'image/png',
          buffer: TINY_PNG_BYTES,
        })
        await page.locator('#branding-logo-dark').setInputFiles({
          name: 'logo-dark.webp',
          mimeType: 'image/webp',
          buffer: TINY_WEBP_BYTES,
        })

        // Toggle Dark mode in preview and verify dark logo data URL is displayed
        await page.getByRole('radio', { name: 'Dark' }).click()
        await expect(previewFrame).toHaveAttribute('data-preview-mode', 'dark')
        await expect(previewFrame.locator('img[src^="data:image/webp;base64,"]')).toBeVisible()

        // Fill product name & save
        await page.getByLabel('Product name').fill('Nimbus UI Brand')
        const saveResponsePromise = page.waitForResponse(
          (res) => res.url().includes('/api/branding_profiles/profile') && res.request().method() === 'PUT',
        )
        await page.getByRole('button', { name: 'Save branding' }).click()
        const saveRes = await saveResponsePromise
        expect(saveRes.status()).toBe(200)
        await expect(page.getByText('Tenant branding saved.')).toBeVisible()

        await page.locator('#branding-accent-color').fill('#7C3AED')
        await primaryInput.clear()
        const accentOnlySave = page.waitForResponse(
          (res) => res.url().includes('/api/branding_profiles/profile') && res.request().method() === 'PUT',
        )
        await page.getByRole('button', { name: 'Save branding' }).click()
        expect((await accentOnlySave).status()).toBe(200)
        const accentOnlyProfile = await getBrandingProfile(request, fx.adminToken)
        expect(accentOnlyProfile.body?.profile).toMatchObject({
          primaryColor: null,
          accentColor: '#7C3AED',
          style: {
            light: { '--brand-violet': '#7C3AED' },
            dark: { '--brand-violet': expect.any(String) },
          },
        })
        await page.reload({ waitUntil: 'domcontentloaded' })
        const tenantCss = await page.locator('#om-tenant-brand').textContent()
        expect(tenantCss).toContain('--brand-violet:#7C3AED')
        expect(tenantCss).not.toContain('--primary')

        // Open Reset confirm dialog, test Escape closes it without resetting
        await page.getByRole('button', { name: 'Reset to defaults' }).click()
        const dialog = page.getByRole('alertdialog')
        await expect(dialog).toBeVisible()
        await page.keyboard.press('Escape')
        await expect(dialog).toBeHidden()

        // Re-open Reset dialog and confirm
        await page.getByRole('button', { name: 'Reset to defaults' }).click()
        const deleteResponsePromise = page.waitForResponse(
          (res) => res.url().includes('/api/branding_profiles/profile') && res.request().method() === 'DELETE',
        )
        await page.getByRole('alertdialog').getByRole('button', { name: 'Reset to defaults' }).click()
        const deleteRes = await deleteResponsePromise
        expect(deleteRes.status()).toBe(200)
        await expect(page.getByText('Tenant branding reset to platform defaults.')).toBeVisible()

        const afterReset = await getBrandingProfile(request, fx.adminToken)
        expect(afterReset.body?.profile).toBeNull()

        // Click Undo in LastOperationBanner and verify undo restores the saved profile
        const undoButton = page.getByRole('button', { name: /Undo/i }).first()
        await expect(undoButton).toBeVisible({ timeout: 10_000 })
        const undoPromise = page.waitForResponse(
          (res) => res.url().includes('/audit-logs/actions/undo') && res.request().method() === 'POST',
        )
        await undoButton.click()
        const undoRes = await undoPromise
        expect(undoRes.status()).toBe(200)
        const restored = await getBrandingProfile(request, fx.adminToken)
        expect((restored.body?.profile as { productName?: string } | null)?.productName).toBe(
          'Nimbus UI Brand',
        )

        expect(pageErrors).toEqual([])
      } finally {
        await context.close()
      }
    } finally {
      await runCleanups(request, cleanups)
    }
  })
})
