import { expect, test } from '@playwright/test'
import { login } from '@open-mercato/core/helpers/integration/auth'

/**
 * TC-UX-009: the people list shows its load error instead of the empty state
 * Source: .ai/specs/implemented/2026-11-25-tenant-encryption-kms-unavailable-policy.md (UI/UX — a failed list read)
 *
 * Verifies:
 * - When `GET /api/customers/people` answers 503 `ENCRYPTION_UNAVAILABLE`, the table area shows
 *   the server's message, not the "No people yet" empty state with its create button.
 * - Once the read succeeds again, a refresh clears the error.
 */
test.describe('TC-UX-009: people list load error', () => {
  test('renders the read error in the table and clears it after recovery', async ({ page }) => {
    const outageMessage = 'Service temporarily unavailable. Please try again in a moment.'
    let failReads = true
    await page.route(/\/api\/customers\/people\?/, async (route) => {
      if (!failReads || route.request().method() !== 'GET') return route.fallback()
      return route.fulfill({
        status: 503,
        contentType: 'application/json',
        headers: { 'Retry-After': '30' },
        body: JSON.stringify({ error: outageMessage, code: 'ENCRYPTION_UNAVAILABLE' }),
      })
    })

    await login(page, 'admin')
    await page.goto('/backend/customers/people', { waitUntil: 'commit' })

    const table = page.locator('table').first()
    await expect(table.getByText(outageMessage)).toBeVisible({ timeout: 15_000 })
    await expect(page.getByText('No people yet')).toHaveCount(0)

    failReads = false
    await page.reload({ waitUntil: 'commit' })
    await expect(table.getByText(outageMessage)).toHaveCount(0, { timeout: 15_000 })
  })
})
