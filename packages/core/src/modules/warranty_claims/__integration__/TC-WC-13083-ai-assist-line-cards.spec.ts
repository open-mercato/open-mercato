import { expect, test } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import {
  deleteAttachmentIfExists,
  uploadAttachmentFixture,
} from '@open-mercato/core/helpers/integration/attachmentsFixtures'
import {
  cancelThenDeleteClaimIfPossible,
  createClaimFixture,
  uniqueLabel,
} from './helpers'

export const integrationMeta = { dependsOnModules: ['warranty_claims', 'attachments'] }

const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

test.describe('TC-WC-13083: warranty claim AI assist tab line cards and claim attachment assessment (#13083)', () => {
  test('shows headed line AI section, consistent productless name, pre-upload hint, and assessment actions after claim attachment upload', async ({
    page,
    request,
  }) => {
    test.slow()
    const adminToken = await getAuthToken(request, 'admin')
    const stamp = uniqueLabel('tc-wc-13083')

    let claimId: string | null = null
    let attachmentId: string | null = null

    try {
      const claim = await createClaimFixture(request, adminToken, {
        claimType: 'warranty',
        customerName: `QA WC 13083 ${stamp}`,
        reasonCode: 'defective',
        lines: [
          {
            lineNo: 1,
            qtyClaimed: 1,
          },
        ],
      })
      claimId = claim.id

      await login(page, 'admin')
      await page.context().addCookies([{ name: 'locale', value: 'pl', url: new URL(page.url()).origin }])
      await page.goto(`/backend/warranty_claims/${claimId}`, { waitUntil: 'domcontentloaded' })

      // Confirm Lines tab shows "Nie ustawiono" for the productless line
      await expect(page.getByRole('tab', { name: /Pozycje/i })).toBeVisible({ timeout: 30_000 })
      await expect(page.getByText('Nie ustawiono').first()).toBeVisible({ timeout: 15_000 })

      // Switch to "Asysta AI" before any attachment is uploaded
      await page.getByRole('tab', { name: /Asysta AI/i }).click()

      await expect(page.getByRole('heading', { name: 'Oceny AI pozycji' })).toBeVisible({ timeout: 15_000 })
      await expect(
        page.getByText('Analizuj zdjęcia uszkodzeń i wyodrębniaj dowód zakupu z załączników zgłoszenia dla każdej pozycji.'),
      ).toBeVisible()
      await expect(
        page.getByText('Prześlij zdjęcie lub dowód zakupu w zakładce Załączniki, aby uruchomić ocenę AI.'),
      ).toBeVisible()
      // Productless line matches "Pozycje" tab ("Nie ustawiono") rather than "Pozycja bez nazwy"
      await expect(page.getByText('Pozycja bez nazwy')).toHaveCount(0)

      // Upload a claim-level image attachment (same entityId as the "Załączniki" tab)
      const fileName = `damage-photo-${stamp}.png`
      const uploaded = await uploadAttachmentFixture(request, adminToken, {
        entityId: 'warranty_claims:warranty_claim',
        recordId: claimId!,
        fileName,
        mimeType: 'image/png',
        buffer: Buffer.from(TINY_PNG_BASE64, 'base64'),
      })
      attachmentId = uploaded.id

      // Switch tabs so the AI tab refreshes claim attachments (matching the user flow from "Załączniki" → "Asysta AI")
      await page.getByRole('tab', { name: /Załączniki/i }).click()
      await page.getByRole('tab', { name: /Asysta AI/i }).click()

      const assessDamageButton = page.getByRole('button', { name: 'AI: oceń uszkodzenie' })
      const extractProofButton = page.getByRole('button', { name: 'AI: wyodrębnij dowód zakupu' })
      await expect(assessDamageButton).toBeVisible({ timeout: 15_000 })
      await expect(assessDamageButton).toBeEnabled()
      await expect(extractProofButton).toBeVisible()
      await expect(extractProofButton).toBeEnabled()
      await expect(
        page.getByText('Prześlij zdjęcie lub dowód zakupu w zakładce Załączniki, aby uruchomić ocenę AI.'),
      ).toHaveCount(0)

      // Clicking the button actually starts per-line AI assessment using the uploaded claim attachment
      const assessResponsePromise = page.waitForResponse(
        (response) =>
          new URL(response.url()).pathname === '/api/warranty_claims/ai/assess' &&
          response.request().method() === 'POST',
      )
      await assessDamageButton.click()
      const assessResponse = await assessResponsePromise
      expect(assessResponse.status(), 'AI assess endpoint should accept the claim-level attachment').toBe(200)
      const sentBody = assessResponse.request().postDataJSON() as { attachmentId?: string; kind?: string }
      expect(sentBody.attachmentId).toBe(attachmentId)
      expect(sentBody.kind).toBe('damage')
    } finally {
      await deleteAttachmentIfExists(request, adminToken, attachmentId)
      await cancelThenDeleteClaimIfPossible(request, adminToken, claimId)
    }
  })
})
