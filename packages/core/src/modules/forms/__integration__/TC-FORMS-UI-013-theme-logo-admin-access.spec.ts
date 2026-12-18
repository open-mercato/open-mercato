import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import {
  apiRequest,
  getAuthToken,
  withCredentialIsolatedRequest,
} from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import {
  createFormFixture,
  deleteFormIfExists,
} from '@open-mercato/core/helpers/integration/formsFixtures'

// Minimal valid 1x1 PNG (67 bytes) so magic-byte and dimension validation pass.
const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

/**
 * TC-FORMS-UI-013: Uploaded form theme logo renders for non-superadmin admins (#13182).
 *
 * `POST /api/forms/:id/theme-logo` stores the logo as a global public attachment
 * (`tenantId: null`, `organizationId: null`, partition `formLogos`). Both
 * `/api/attachments/image/:id` and `/api/attachments/file/:id` must serve that
 * global public attachment to authenticated non-superadmins (as well as
 * superadmins and anonymous visitors), so the logo displays in both the studio
 * Appearance panel and the Preview tab.
 */
test.describe('TC-FORMS-UI-013: form theme logo visible for non-superadmin admin', () => {
  test('uploads a form logo as admin and verifies 200 responses plus rendered image in editor and preview', async ({
    page,
    request,
  }) => {
    test.slow()

    const stamp = `${Date.now()}-${randomUUID().slice(0, 8)}`
    let adminToken: string | null = null
    let superadminToken: string | null = null
    let formId: string | null = null
    let assetId: string | null = null

    try {
      adminToken = await getAuthToken(request, 'admin')
      superadminToken = await getAuthToken(request, 'superadmin')
      const form = await createFormFixture(request, adminToken, { name: `QA Logo ${stamp}` })
      formId = form.id

      await login(page, 'admin')
      await page.goto(`/backend/forms/${encodeURIComponent(formId)}`, { waitUntil: 'domcontentloaded' })

      const uploadButton = page.getByRole('button', { name: /upload logo/i })
      await expect(uploadButton).toBeVisible({ timeout: 30_000 })

      const uploadResponsePromise = page.waitForResponse(
        (res) =>
          res.url().includes(`/api/forms/${formId}/theme-logo`) &&
          res.request().method() === 'POST',
      )

      const fileInput = page.locator('input[type="file"][accept*="image/png"]').first()
      await fileInput.setInputFiles({
        name: 'qa-form-logo.png',
        mimeType: 'image/png',
        buffer: Buffer.from(TINY_PNG_BASE64, 'base64'),
      })

      const uploadResponse = await uploadResponsePromise
      expect(uploadResponse.status(), 'theme-logo upload succeeds with 201').toBe(201)
      const uploadBody = (await uploadResponse.json()) as { assetId?: string }
      expect(uploadBody.assetId, 'theme-logo response returns assetId').toBeTruthy()
      assetId = uploadBody.assetId!

      // API verification across non-superadmin admin, superadmin, and unauthenticated visitor.
      const imagePath = `/api/attachments/image/${encodeURIComponent(assetId)}?width=480&cropType=contain`
      const filePath = `/api/attachments/file/${encodeURIComponent(assetId)}`

      const adminImgRes = await apiRequest(request, 'GET', imagePath, { token: adminToken })
      expect(adminImgRes.status(), 'non-superadmin admin receives 200 on image route').toBe(200)
      expect(adminImgRes.headers()['content-type']).toMatch(/^image\//)

      const adminFileRes = await apiRequest(request, 'GET', filePath, { token: adminToken })
      expect(adminFileRes.status(), 'non-superadmin admin receives 200 on file route').toBe(200)

      const superImgRes = await apiRequest(request, 'GET', imagePath, { token: superadminToken })
      expect(superImgRes.status(), 'superadmin receives 200 on image route').toBe(200)

      const anonImgRes = await withCredentialIsolatedRequest((anonRequest) =>
        anonRequest.get(imagePath),
      )
      expect(anonImgRes.status(), 'unauthenticated visitor receives 200 on image route').toBe(200)

      // Editor Appearance panel renders the loaded logo image alongside Replace/Remove buttons.
      await expect(page.getByRole('button', { name: /replace/i })).toBeVisible({ timeout: 15_000 })
      const editorImg = page.locator(`img[src*="/api/attachments/image/${assetId}"]`).first()
      await expect(editorImg).toBeVisible({ timeout: 15_000 })
      await expect
        .poll(
          () =>
            editorImg.evaluate((el) => {
              const img = el as HTMLImageElement
              return img.complete && img.naturalWidth > 0
            }),
          { timeout: 15_000 },
        )
        .toBe(true)

      // Preview tab also renders the loaded logo image for the signed-in admin.
      const previewTab = page.getByRole('tab', { name: /preview/i }).first()
      await expect(previewTab).toBeVisible({ timeout: 15_000 })
      await previewTab.click()

      const previewImg = page.locator(`.om-form-theme img[src*="/api/attachments/image/${assetId}"]`).first()
      await expect(previewImg).toBeVisible({ timeout: 15_000 })
      await expect
        .poll(
          () =>
            previewImg.evaluate((el) => {
              const img = el as HTMLImageElement
              return img.complete && img.naturalWidth > 0
            }),
          { timeout: 15_000 },
        )
        .toBe(true)
    } finally {
      if (superadminToken && assetId) {
        try {
          await apiRequest(
            request,
            'DELETE',
            `/api/attachments?id=${encodeURIComponent(assetId)}`,
            { token: superadminToken },
          )
        } catch {
          // Best-effort cleanup of global logo attachment
        }
      }
      await deleteFormIfExists(request, adminToken, formId)
    }
  })
})
