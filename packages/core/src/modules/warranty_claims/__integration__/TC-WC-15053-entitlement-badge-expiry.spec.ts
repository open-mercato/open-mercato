import { expect, test, type Locator, type Page } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import {
  cancelThenDeleteClaimIfPossible,
  createClaimFixture,
  listClaimLines,
  readClaim,
  submitClaim,
  uniqueLabel,
  updateClaimLine,
} from './helpers'

export const integrationMeta = { dependsOnModules: ['warranty_claims'] }

const DAY_MS = 24 * 60 * 60 * 1000
const LINES_API_PATH = '/api/warranty_claims/lines'

type SuggestResponse = {
  lines?: Array<{
    eligibility?: {
      status?: string
      warrantyExpiresAt?: string | null
    }
  }>
}

function isoDateOffset(offsetDays: number): string {
  return `${new Date(Date.now() + offsetDays * DAY_MS).toISOString().slice(0, 10)}T00:00:00.000Z`
}

async function openEditLineDialog(page: Page, productName: string): Promise<Locator> {
  const row = page.getByRole('row').filter({ hasText: productName }).first()
  await expect(row).toBeVisible({ timeout: 15_000 })
  await row.getByRole('button', { name: 'Open actions' }).click()
  await page.getByRole('menuitem', { name: 'Edit line', exact: true }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toBeVisible({ timeout: 10_000 })
  return dialog
}

async function runSuggestTriage(page: Page): Promise<SuggestResponse> {
  await page.getByRole('tab', { name: /^AI assist/i }).click()
  const suggestResponsePromise = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === '/api/warranty_claims/ai/suggest'
      && response.request().method() === 'GET',
  )
  await page.getByRole('button', { name: 'Suggest triage', exact: true }).click()
  const response = await suggestResponsePromise
  expect(response.status(), 'GET /api/warranty_claims/ai/suggest should return 200').toBe(200)
  return ((await response.json().catch(() => null)) as SuggestResponse | null) ?? {}
}

test.describe('TC-WC-15053: line Entitlement badge honors explicit warranty expiry and matches Suggest triage', () => {
  test('matches Suggest triage in both override directions and allows viewing/editing/clearing warrantyExpiresAt in the line forms', async ({
    page,
    request,
  }) => {
    test.slow()
    const adminToken = await getAuthToken(request, 'admin')
    const stamp = uniqueLabel('tc-wc-15053')
    const createdClaimIds: string[] = []
    const trackClaim = (id: string) => {
      createdClaimIds.push(id)
    }

    const recentPurchase = isoDateOffset(-30)
    const oldPurchase = isoDateOffset(-800)
    const expiredExplicit = isoDateOffset(-2)
    const futureExplicit = isoDateOffset(60)
    const expiredDayRegex = new RegExp(`\\b0?${Number(expiredExplicit.slice(8, 10))}\\b`)
    const futureDayRegex = new RegExp(`\\b0?${Number(futureExplicit.slice(8, 10))}\\b`)

    const expiredOverrideProduct = `QA Shortened Expiry ${stamp}`
    const extendedOverrideProduct = `QA Extended Expiry ${stamp}`

    try {
      // Direction 1: recent purchase + 12 months (future derived) overridden by an expired explicit warrantyExpiresAt
      const expiredOverrideClaim = await createClaimFixture(request, adminToken, {
        claimType: 'warranty',
        customerName: `QA WC 15053 Expired Override ${stamp}`,
        reasonCode: 'defective',
        lines: [
          {
            lineNo: 1,
            productName: expiredOverrideProduct,
            sku: `SKU-EXP-${stamp}`,
            purchaseDate: recentPurchase,
            warrantyMonths: 12,
            qtyClaimed: 1,
          },
        ],
      }, trackClaim)

      const expiredClaimLines = await listClaimLines(request, adminToken, expiredOverrideClaim.id!)
      const expiredLine = expiredClaimLines[0]!
      const setExpiredRes = await updateClaimLine(
        request,
        adminToken,
        {
          id: expiredLine.id,
          claimId: expiredOverrideClaim.id,
          warrantyExpiresAt: expiredExplicit,
        },
        expiredLine.updatedAt,
      )
      expect(setExpiredRes.status(), 'setting explicit expired warrantyExpiresAt should return 200').toBe(200)
      const expiredClaimAfterLine = await readClaim(request, adminToken, expiredOverrideClaim.id!)
      const submitExpiredRes = await submitClaim(request, adminToken, expiredOverrideClaim.id!, expiredClaimAfterLine.updatedAt)
      expect(submitExpiredRes.status(), 'submitting expired-override claim should return 200').toBe(200)

      // Direction 2: old purchase + 12 months (expired derived) overridden by a future explicit warrantyExpiresAt
      const extendedOverrideClaim = await createClaimFixture(request, adminToken, {
        claimType: 'warranty',
        customerName: `QA WC 15053 Extended Override ${stamp}`,
        reasonCode: 'defective',
        lines: [
          {
            lineNo: 1,
            productName: extendedOverrideProduct,
            sku: `SKU-EXT-${stamp}`,
            purchaseDate: oldPurchase,
            warrantyMonths: 12,
            warrantyExpiresAt: futureExplicit,
            qtyClaimed: 1,
          },
        ],
      }, trackClaim)
      const submitExtendedRes = await submitClaim(request, adminToken, extendedOverrideClaim.id!, extendedOverrideClaim.updatedAt)
      expect(submitExtendedRes.status(), 'submitting extended-override claim should return 200').toBe(200)

      await login(page, 'admin')
      await page.context().addCookies([{ name: 'locale', value: 'en', url: new URL(page.url()).origin }])

      // --- Verify Direction 1: expired explicit expiry -> Out of warranty on Lines tab, Edit dialog, and Suggest triage ---
      await page.goto(`/backend/warranty_claims/${expiredOverrideClaim.id}`, { waitUntil: 'domcontentloaded' })
      const expiredRow = page.getByRole('row').filter({ hasText: expiredOverrideProduct }).first()
      await expect(expiredRow).toBeVisible({ timeout: 30_000 })
      await expect(expiredRow.getByText('Out of warranty', { exact: true })).toBeVisible({ timeout: 15_000 })
      await expect(expiredRow.getByText('In warranty', { exact: true })).toHaveCount(0)

      const suggest1 = await runSuggestTriage(page)
      expect(suggest1.lines?.[0]?.eligibility?.status).toBe('out_of_warranty')
      expect(suggest1.lines?.[0]?.eligibility?.warrantyExpiresAt).toBe(expiredExplicit.slice(0, 10))
      await expect(page.getByRole('tabpanel').getByText('Out of warranty', { exact: true })).toBeVisible({ timeout: 15_000 })

      // Switch back to Lines tab, inspect Edit line form, clear warrantyExpiresAt -> falls back to In warranty
      await page.getByRole('tab', { name: /^Lines/i }).click()
      const editDialog1 = await openEditLineDialog(page, expiredOverrideProduct)
      const expiryTrigger1 = editDialog1.locator('[data-crud-field-id="warrantyExpiresAt"] [data-slot="date-picker-trigger"]')
      await expect(expiryTrigger1).toBeVisible({ timeout: 10_000 })
      await expect(expiryTrigger1).toContainText(expiredExplicit.slice(0, 4))
      await expect(expiryTrigger1).toContainText(expiredDayRegex)
      const previewField1 = editDialog1.locator('[data-crud-field-id="entitlementPreview"]')
      await expect(previewField1.getByText('Out of warranty', { exact: true })).toBeVisible()

      await expiryTrigger1.click()
      await page.getByRole('button', { name: 'Clear', exact: true }).click()
      await expect(previewField1.getByText('In warranty', { exact: true })).toBeVisible()

      const clearPutPromise = page.waitForResponse(
        (response) => new URL(response.url()).pathname === LINES_API_PATH && response.request().method() === 'PUT',
      )
      await editDialog1.getByRole('button', { name: /^Save/i }).first().click()
      const clearPutResponse = await clearPutPromise
      expect(clearPutResponse.status(), 'clearing warrantyExpiresAt should return 200').toBe(200)
      const clearPutPayload = clearPutResponse.request().postDataJSON() as { warrantyExpiresAt?: unknown }
      expect(clearPutPayload.warrantyExpiresAt).toBeNull()
      await expect(editDialog1).toBeHidden({ timeout: 10_000 })

      const reloadedLines1 = await listClaimLines(request, adminToken, expiredOverrideClaim.id!)
      expect(reloadedLines1[0]?.warrantyExpiresAt).toBeNull()

      // After clearing explicit expiry, Lines tab badge and Suggest triage both agree on In warranty
      await expect(expiredRow.getByText('In warranty', { exact: true })).toBeVisible({ timeout: 15_000 })
      const suggest1AfterClear = await runSuggestTriage(page)
      expect(suggest1AfterClear.lines?.[0]?.eligibility?.status).toBe('in_warranty')
      await expect(page.getByRole('tabpanel').getByText('In warranty', { exact: true })).toBeVisible({ timeout: 15_000 })

      // --- Verify Direction 2: future explicit expiry -> In warranty on Lines tab, Edit dialog, and Suggest triage ---
      await page.goto(`/backend/warranty_claims/${extendedOverrideClaim.id}`, { waitUntil: 'domcontentloaded' })
      const extendedRow = page.getByRole('row').filter({ hasText: extendedOverrideProduct }).first()
      await expect(extendedRow).toBeVisible({ timeout: 30_000 })
      await expect(extendedRow.getByText('In warranty', { exact: true })).toBeVisible({ timeout: 15_000 })
      await expect(extendedRow.getByText('Out of warranty', { exact: true })).toHaveCount(0)

      const suggest2 = await runSuggestTriage(page)
      expect(suggest2.lines?.[0]?.eligibility?.status).toBe('in_warranty')
      expect(suggest2.lines?.[0]?.eligibility?.warrantyExpiresAt).toBe(futureExplicit.slice(0, 10))
      await expect(page.getByRole('tabpanel').getByText('In warranty', { exact: true })).toBeVisible({ timeout: 15_000 })

      // Switch back to Lines tab, inspect Edit line form, clear warrantyExpiresAt -> falls back to Out of warranty
      await page.getByRole('tab', { name: /^Lines/i }).click()
      const editDialog2 = await openEditLineDialog(page, extendedOverrideProduct)
      const expiryTrigger2 = editDialog2.locator('[data-crud-field-id="warrantyExpiresAt"] [data-slot="date-picker-trigger"]')
      await expect(expiryTrigger2).toBeVisible({ timeout: 10_000 })
      await expect(expiryTrigger2).toContainText(futureExplicit.slice(0, 4))
      await expect(expiryTrigger2).toContainText(futureDayRegex)
      const previewField2 = editDialog2.locator('[data-crud-field-id="entitlementPreview"]')
      await expect(previewField2.getByText('In warranty', { exact: true })).toBeVisible()

      await expiryTrigger2.click()
      await page.getByRole('button', { name: 'Clear', exact: true }).click()
      await expect(previewField2.getByText('Out of warranty', { exact: true })).toBeVisible()

      const clearPut2Promise = page.waitForResponse(
        (response) => new URL(response.url()).pathname === LINES_API_PATH && response.request().method() === 'PUT',
      )
      await editDialog2.getByRole('button', { name: /^Save/i }).first().click()
      const clearPut2Response = await clearPut2Promise
      expect(clearPut2Response.status(), 'clearing extended warrantyExpiresAt should return 200').toBe(200)
      const clearPut2Payload = clearPut2Response.request().postDataJSON() as { warrantyExpiresAt?: unknown }
      expect(clearPut2Payload.warrantyExpiresAt).toBeNull()
      await expect(editDialog2).toBeHidden({ timeout: 10_000 })

      await expect(extendedRow.getByText('Out of warranty', { exact: true })).toBeVisible({ timeout: 15_000 })
      const suggest2AfterClear = await runSuggestTriage(page)
      expect(suggest2AfterClear.lines?.[0]?.eligibility?.status).toBe('out_of_warranty')
      await expect(page.getByRole('tabpanel').getByText('Out of warranty', { exact: true })).toBeVisible({ timeout: 15_000 })

      // Set a future explicit warrantyExpiresAt directly in the Edit line form -> flips back to In warranty everywhere
      await page.getByRole('tab', { name: /^Lines/i }).click()
      const editDialog3 = await openEditLineDialog(page, extendedOverrideProduct)
      const expiryTrigger3 = editDialog3.locator('[data-crud-field-id="warrantyExpiresAt"] [data-slot="date-picker-trigger"]')
      const previewField3 = editDialog3.locator('[data-crud-field-id="entitlementPreview"]')
      await expect(previewField3.getByText('Out of warranty', { exact: true })).toBeVisible()

      await expiryTrigger3.click()
      await page.getByRole('button', { name: /Go to next month/i }).click()
      await page.locator('[role="gridcell"] button', { hasText: /^15$/ }).first().click()
      await expect(previewField3.getByText('In warranty', { exact: true })).toBeVisible()

      const setFuturePutPromise = page.waitForResponse(
        (response) => new URL(response.url()).pathname === LINES_API_PATH && response.request().method() === 'PUT',
      )
      await editDialog3.getByRole('button', { name: /^Save/i }).first().click()
      const setFuturePutResponse = await setFuturePutPromise
      expect(setFuturePutResponse.status(), 'setting future warrantyExpiresAt via edit dialog should return 200').toBe(200)
      const setFuturePutPayload = setFuturePutResponse.request().postDataJSON() as { warrantyExpiresAt?: unknown }
      expect(setFuturePutPayload.warrantyExpiresAt).toMatch(/^\d{4}-\d{2}-15$/)
      await expect(editDialog3).toBeHidden({ timeout: 10_000 })

      const persistedDate = String(setFuturePutPayload.warrantyExpiresAt)
      const reloadedLines2 = await listClaimLines(request, adminToken, extendedOverrideClaim.id!)
      expect(reloadedLines2[0]?.warrantyExpiresAt?.slice(0, 10)).toBe(persistedDate)

      await expect(extendedRow.getByText('In warranty', { exact: true })).toBeVisible({ timeout: 15_000 })
      const suggest2AfterSet = await runSuggestTriage(page)
      expect(suggest2AfterSet.lines?.[0]?.eligibility?.status).toBe('in_warranty')
      expect(suggest2AfterSet.lines?.[0]?.eligibility?.warrantyExpiresAt).toBe(persistedDate)
      await expect(page.getByRole('tabpanel').getByText('In warranty', { exact: true })).toBeVisible({ timeout: 15_000 })
    } finally {
      for (const claimId of createdClaimIds.reverse()) {
        await cancelThenDeleteClaimIfPossible(request, adminToken, claimId)
      }
    }
  })
})
