import { expect, test } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth'

/**
 * TC-SEC-12085: Enterprise Security create pages render Polish labels without English leaks
 * Refs #12085
 */
test.describe('TC-SEC-12085: Security create pages Polish localization', () => {
  test('renders Polish labels on /backend/security/sudo/create without English fallbacks', async ({ page, request, baseURL }) => {
    if (!baseURL) throw new Error('[internal] Browser integration tests require a base URL')
    const token = await getAuthToken(request, 'superadmin')
    await setAuthSessionCookies(page, token, { baseUrl: baseURL, locale: 'pl' })

    await page.goto('/backend/security/sudo/create', { waitUntil: 'domcontentloaded' })
    await expect(page.getByRole('heading', { level: 1, name: 'Utwórz regułę sudo' })).toBeVisible({ timeout: 20_000 })

    const breadcrumb = page.locator('header nav[aria-label], header').first()
    await expect(breadcrumb).toContainText('Bezpieczeństwo')
    await expect(breadcrumb).toContainText('Ochrona sudo')
    await expect(breadcrumb).toContainText('Utwórz')
    await expect(breadcrumb).not.toContainText('nav.primary.security')
    await expect(breadcrumb).not.toContainText(/\bCreate\b/)

    const main = page.getByRole('main')
    await expect(main.getByText('Cel', { exact: true })).toBeVisible()
    await expect(main.getByText('Szczegóły', { exact: true })).toBeVisible()
    await expect(main.getByRole('button', { name: 'Utwórz', exact: true }).first()).toBeVisible()

    const tenantSelect = main.locator('#sudo-config-tenant-id')
    await expect(tenantSelect).toBeVisible()
    await expect(tenantSelect.locator('option').first()).toHaveText('Dowolny tenant (cała platforma)')

    const organizationSelect = main.locator('#sudo-config-organization-id')
    await expect(organizationSelect).toBeVisible()
    await expect(organizationSelect.locator('option').first()).toHaveText('Dowolna organizacja')

    await expect(main.getByText('Any tenant (platform-wide)')).toHaveCount(0)
    await expect(main.getByText('Any organization')).toHaveCount(0)
    await expect(main.getByText('Target', { exact: true })).toHaveCount(0)
    await expect(main.getByText('Details', { exact: true })).toHaveCount(0)
    await expect(main.getByRole('button', { name: 'Create', exact: true })).toHaveCount(0)
  })

  test('renders Polish labels on /backend/security/enforcement/create without English fallbacks', async ({ page, request, baseURL }) => {
    if (!baseURL) throw new Error('[internal] Browser integration tests require a base URL')
    const token = await getAuthToken(request, 'superadmin')
    await setAuthSessionCookies(page, token, { baseUrl: baseURL, locale: 'pl' })

    await page.goto('/backend/security/enforcement/create', { waitUntil: 'domcontentloaded' })
    await expect(page.getByRole('heading', { level: 1, name: 'Utwórz politykę egzekwowania' })).toBeVisible({ timeout: 20_000 })

    const breadcrumb = page.locator('header nav[aria-label], header').first()
    await expect(breadcrumb).toContainText('Bezpieczeństwo')
    await expect(breadcrumb).toContainText('Egzekwowanie MFA')
    await expect(breadcrumb).toContainText('Utwórz')
    await expect(breadcrumb).not.toContainText(/\bCreate\b/)

    const main = page.getByRole('main')
    const allowAllButton = main.getByRole('button', { name: 'Zezwól na wszystkie metody', exact: true })
    const restrictButton = main.getByRole('button', { name: 'Ogranicz do wybranych metod', exact: true })
    await expect(allowAllButton).toBeVisible()
    await expect(restrictButton).toBeVisible()
    await expect(main.getByRole('button', { name: 'Allow all methods', exact: true })).toHaveCount(0)
    await expect(main.getByRole('button', { name: 'Restrict to selected methods', exact: true })).toHaveCount(0)

    // Verify restricted method descriptions render in Polish
    await expect(restrictButton).toBeEnabled({ timeout: 15_000 })
    await restrictButton.click()
    await expect(main.getByText('Kod z aplikacji uwierzytelniającej (TOTP).')).toBeVisible()
    await expect(main.getByText('Authenticator app code (TOTP).')).toHaveCount(0)

    // Switch scope to organisation and verify tenant/organization labels and placeholders
    const scopeSelect = main.locator('select').filter({ has: page.locator('option[value="organisation"]') }).first()
    await expect(scopeSelect).toBeVisible()
    await scopeSelect.selectOption('organisation')
    await expect(main.locator('#enforcement-tenant-id option').first()).toHaveText('Wybierz tenant')
    await expect(main.locator('#enforcement-organization-id option').first()).toHaveText('Wybierz organizację')
    await expect(main.getByText('Select tenant')).toHaveCount(0)
    await expect(main.getByText('Select organization')).toHaveCount(0)
  })
})
