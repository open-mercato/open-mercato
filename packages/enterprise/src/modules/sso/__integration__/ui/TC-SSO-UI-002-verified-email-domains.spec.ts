import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { acknowledgeGlobalNotices, login } from '@open-mercato/core/helpers/integration/auth'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import {
  activateConfigFixture,
  addVerifiedDomainFixture,
  createSsoConfigFixture,
  getAuthToken,
  verifyDomainProofFixture,
} from '../helpers/ssoFixtures'

test.describe('TC-SSO-UI-002: Verified Email Domains UI & Login SSO Action', () => {
  test('guides admin through DNS TXT challenge, retry feedback, verification badge, and activation gating', async ({
    page,
    request,
  }) => {
    test.setTimeout(120_000)
    const token = await getAuthToken(request, 'admin')
    const stamp = `${Date.now()}-${randomUUID().slice(0, 6)}`
    const domain = `ui-domain-${stamp}.invalid`

    const { configId, cleanup } = await createSsoConfigFixture(request, token, {
      name: `UI Domain Proof ${stamp}`,
      issuer: 'https://accounts.google.com',
    })

    try {
      await acknowledgeGlobalNotices(page)
      await login(page, 'admin')
      await page.goto(`/backend/sso/config/${configId}`, { waitUntil: 'domcontentloaded' })
      await expect(page.getByRole('button', { name: 'Domains', exact: true })).toBeVisible({ timeout: 20_000 })

      // Attempting to activate without verified domains surfaces activation error
      await page.getByRole('button', { name: 'Activate', exact: true }).click()
      await expect(page.getByTestId('sso-activation-error')).toBeVisible({ timeout: 15_000 })

      // Switch to Domains tab and test invalid input focus retention
      await page.getByRole('button', { name: 'Domains', exact: true }).click()
      const domainInput = page.locator('#sso-email-domain')
      await expect(domainInput).toBeVisible()
      await domainInput.fill('not a valid domain!')
      await page.getByRole('button', { name: 'Add', exact: true }).click()
      await expect(page.locator('#sso-domain-error')).toBeVisible()
      await expect(domainInput).toBeFocused()

      // Add a valid domain and inspect DNS TXT proof panel
      await domainInput.fill(domain)
      await page.getByRole('button', { name: 'Add', exact: true }).click()

      await expect(page.getByTestId('sso-domain-proof-panel')).toBeVisible({ timeout: 15_000 })
      await expect(page.getByTestId('sso-domain-proof-record-name')).toHaveText(`_open-mercato-sso.${domain}`)
      await expect(page.getByTestId('sso-domain-proof-record-value')).toContainText('open-mercato-sso-verify=')

      // Trigger DNS check against non-existent TXT record and observe retry feedback
      await page.getByTestId('sso-domain-verify-button').click()
      await expect(page.getByTestId('sso-domain-proof-notice')).toBeVisible({ timeout: 20_000 })

      // Verify ownership proof in DB, reload, confirm Verified badge and activation
      await verifyDomainProofFixture(configId, domain)
      await page.reload({ waitUntil: 'domcontentloaded' })
      await page.getByRole('button', { name: 'Domains', exact: true }).click()
      const row = page.getByTestId(`sso-domain-row-${domain}`)
      await expect(row).toBeVisible({ timeout: 15_000 })
      await expect(row).toContainText('Verified')

      await page.getByRole('button', { name: 'Activate', exact: true }).click()
      await expect(page.getByRole('button', { name: 'Deactivate', exact: true })).toBeVisible({ timeout: 15_000 })
    } finally {
      await cleanup()
      await withClient(async (client) => {
        await client.query('delete from sso_domain_proofs where sso_config_id = $1', [configId])
      })
    }
  })

  test('renders independent Continue with SSO button on /login without hiding password controls and clears on email change', async ({
    browser,
    request,
  }) => {
    test.setTimeout(120_000)
    const token = await getAuthToken(request, 'admin')
    const stamp = `${Date.now()}-${randomUUID().slice(0, 6)}`
    const domain = `login-sso-${stamp}.example.com`

    const { configId, cleanup } = await createSsoConfigFixture(request, token, {
      name: `Login SSO ${stamp}`,
      issuer: 'https://accounts.google.com',
    })

    const context = await browser.newContext()
    const page = await context.newPage()

    try {
      await addVerifiedDomainFixture(request, token, configId, domain)
      await activateConfigFixture(request, token, configId)

      await acknowledgeGlobalNotices(page)
      await page.goto('/login', { waitUntil: 'domcontentloaded' })

      const emailInput = page.locator('input[name="email"], input#email').first()
      const passwordInput = page.locator('input[name="password"], input#password').first()
      await expect(emailInput).toBeVisible({ timeout: 20_000 })
      await expect(passwordInput).toBeVisible()

      // Enter verified SSO email -> independent SSO button appears while password controls remain visible
      await emailInput.fill(`alice@${domain}`)
      await emailInput.blur()

      const ssoButton = page.getByTestId('sso-login-continue-button')
      await expect(ssoButton).toBeVisible({ timeout: 15_000 })
      await expect(passwordInput).toBeVisible()
      await expect(page.locator('button[type="submit"]')).toBeVisible()
      await expect(page.locator('a[href*="forgot"], a[href*="reset"]').first()).toBeVisible()

      // Editing email to a non-SSO domain clears the SSO action immediately
      await emailInput.fill('alice@no-sso-domain.invalid')
      await expect(ssoButton).toHaveCount(0)
    } finally {
      await context.close()
      await cleanup()
      await withClient(async (client) => {
        await client.query('delete from sso_domain_proofs where sso_config_id = $1', [configId])
      })
    }
  })
})
