import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createCustomerUserFixture,
  deleteCustomerUserFixture,
  portalLogin,
} from '@open-mercato/core/helpers/integration/customerAccountsFixtures'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  AUTOSAVE_MIN_INTERVAL_MS,
  createPublishedFormFixture,
  deleteFormIfExists,
} from '@open-mercato/core/helpers/integration/formsFixtures'
import { fillControlledInput } from '@open-mercato/core/helpers/integration/ui'

/**
 * TC-FORMS-7564: Portal completion screen "Download PDF copy" hits the public
 * participant-scoped PDF endpoint rather than the staff-only endpoint (#7564).
 *
 * Covers both:
 * 1. Portal-only session (no backend staff cookie) -> 200 application/pdf (not 401).
 * 2. Dual staff + portal session -> still hits `/api/forms/public/submissions/:id/pdf`.
 */
test.describe('TC-FORMS-7564: portal completion PDF download', () => {
  test('uses public participant PDF route for portal-only and dual-session users', async ({ page, request, baseURL }) => {
    test.setTimeout(180_000)

    const stamp = `${Date.now()}-${randomUUID().slice(0, 8)}`
    const origin = baseURL || process.env.BASE_URL || 'http://localhost:3000'
    let adminToken: string | null = null
    let formId: string | null = null
    let customerId: string | null = null

    try {
      adminToken = await getAuthToken(request, 'admin')
      const { tenantId, organizationId } = getTokenContext(adminToken)

      const orgRes = await apiRequest(
        request,
        'GET',
        `/api/directory/organizations?view=manage&ids=${encodeURIComponent(organizationId)}&tenantId=${encodeURIComponent(tenantId)}`,
        { token: adminToken },
      )
      const orgBody = await readJsonSafe<{ items?: Array<{ slug?: string | null }> }>(orgRes)
      const orgSlug = orgBody?.items?.[0]?.slug ?? null
      expect(orgSlug, 'the organization should expose a portal slug').toBeTruthy()

      const published = await createPublishedFormFixture(request, adminToken, { name: `QA PDF7564 ${stamp}` })
      formId = published.formId

      const customer = await createCustomerUserFixture(request, adminToken, {
        email: `qa-forms-pdf7564-${stamp}@test.local`,
        displayName: `QA PDF7564 ${stamp}`,
      })
      customerId = customer.id

      const session = await portalLogin(request, {
        email: customer.email,
        password: customer.password,
        tenantId,
      })

      await page.context().clearCookies()
      await page.context().addCookies([
        { name: 'customer_auth_token', value: session.authToken, url: origin, sameSite: 'Lax' },
        { name: 'customer_session_token', value: session.sessionToken, url: origin, sameSite: 'Lax' },
      ])

      const requestedPdfPaths: string[] = []
      page.on('request', (req) => {
        const pathname = new URL(req.url()).pathname
        if (/\/api\/forms\/(public\/)?submissions\/[^/]+\/pdf$/.test(pathname)) {
          requestedPdfPaths.push(pathname)
        }
      })

      await page.goto(`/${orgSlug}/portal/forms/${published.formKey}`, { waitUntil: 'domcontentloaded' })
      const nameField = page.getByRole('textbox', { name: 'Full name', exact: true })
      await expect(nameField).toBeVisible({ timeout: 60_000 })
      await fillControlledInput(nameField, `QA PDF7564 ${stamp}`)
      await page.waitForTimeout(AUTOSAVE_MIN_INTERVAL_MS + 800)

      await page.getByRole('button', { name: 'Review answers' }).click()
      await page.getByRole('button', { name: 'Submit' }).click()
      const downloadButton = page.getByRole('button', { name: 'Download PDF copy' })
      await expect(downloadButton).toBeVisible({ timeout: 30_000 })

      // 1. Portal-only session downloads from public participant route (never 401 staff route).
      const portalPdfResPromise = page.waitForResponse((res) => (
        /\/api\/forms\/public\/submissions\/[^/]+\/pdf$/.test(new URL(res.url()).pathname)
      ))
      await downloadButton.click()
      const portalPdfRes = await portalPdfResPromise
      expect(portalPdfRes.status()).toBe(200)
      expect(portalPdfRes.headers()['content-type'] ?? '').toContain('application/pdf')
      expect(requestedPdfPaths.some((p) => p.startsWith('/api/forms/submissions/'))).toBe(false)

      // 2. Dual staff + portal session still uses public participant route.
      await page.context().addCookies([
        { name: 'auth_token', value: adminToken, url: origin, sameSite: 'Lax' },
      ])
      const dualPdfResPromise = page.waitForResponse((res) => (
        /\/api\/forms\/public\/submissions\/[^/]+\/pdf$/.test(new URL(res.url()).pathname)
      ))
      await downloadButton.click()
      const dualPdfRes = await dualPdfResPromise
      expect(dualPdfRes.status()).toBe(200)
      expect(dualPdfRes.headers()['content-type'] ?? '').toContain('application/pdf')
      expect(requestedPdfPaths.every((p) => p.startsWith('/api/forms/public/submissions/'))).toBe(true)
    } finally {
      await deleteCustomerUserFixture(request, adminToken, customerId)
      await deleteFormIfExists(request, adminToken, formId)
    }
  })
})
