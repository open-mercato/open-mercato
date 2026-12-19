import { expect, test } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api'
import { login } from '@open-mercato/core/modules/core/__integration__/helpers/auth'
import {
  createFixedTemplateInput,
  createLinkFixture,
  deleteCheckoutEntityIfExists,
  readLink,
} from './helpers/fixtures'

test('TC-CHKT-046: saving a pay link shows one success toast that dismisses itself', async ({ page, request }) => {
  test.setTimeout(75_000)
  const token = await getAuthToken(request)
  const title = `Pay link ${Date.now()}`
  const link = await createLinkFixture(request, token, createFixedTemplateInput({ title }))
  try {
    await login(page, 'admin')
    await page.goto(`/backend/checkout/pay-links/${link.id}`)
    await page.locator(`input[value="${title}"]`).fill(`${title} updated`)
    await page.getByRole('button', { name: /^(Save|Zapisz)$/ }).first().click()
    await page.waitForURL(url => url.pathname === '/backend/checkout/pay-links')
    const toast = page.getByText(/^(Saved|Zapisano)$/)
    await expect(toast).toBeVisible()
    await expect(toast).toHaveCount(0, { timeout: 6000 })
    expect(new URL(page.url()).searchParams.has('flash')).toBe(false)
    expect((await readLink(request, token, link.id)).title).toBe(`${title} updated`)
  } finally {
    await deleteCheckoutEntityIfExists(request, token, 'links', link.id)
  }
})
