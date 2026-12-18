import { expect, test, type Page } from '@playwright/test'
import {
  ENTERPRISE_GDPR_NOTICE_ACK_COOKIE,
  ENTERPRISE_PRICING_URL,
} from '@open-mercato/shared/lib/enterprise/gdpr-warning'
import { isEnterprisePackageAvailable } from '@open-mercato/shared/lib/enterprise/gdpr-warning-server'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { resolveAppRoot } from '@open-mercato/core/helpers/integration/appRoot'
import {
  isolatedAppInstanceUnavailableReason,
  startIsolatedAppInstance,
  type IsolatedAppInstance,
} from '@open-mercato/core/helpers/integration/appInstance'

/**
 * TC-AUTH-GDPR-WARNING-001: Enterprise GDPR notice on staff login & admin panel
 *
 * Verifies:
 * 1. First show on staff login (/login) and admin (/backend) when Enterprise is disabled/unavailable,
 *    with exact https://www.openmercato.com/pricing CTA, non-legal-guarantee wording, localization,
 *    and unobstructed login interaction.
 * 2. Shared persistent first-party acknowledgement across login and admin (both directions) and across reloads.
 * 3. Suppression when OM_DISABLE_GDPR_WARNING=true.
 * 4. Suppression when Enterprise is available & OM_ENABLE_ENTERPRISE_MODULES=true (or continued visibility
 *    when Enterprise is unavailable in a public-only OSS build).
 * 5. Absence of Enterprise GDPR marketing/warning UI in customer portal routes.
 */
const unavailableReason = isolatedAppInstanceUnavailableReason()
const enterpriseInstalledInApp = isEnterprisePackageAvailable({ appDir: resolveAppRoot() })

async function readAckCookie(page: Page): Promise<string | null> {
  const cookies = await page.context().cookies()
  return cookies.find((cookie) => cookie.name === ENTERPRISE_GDPR_NOTICE_ACK_COOKIE)?.value ?? null
}

async function openLogin(page: Page): Promise<void> {
  await page.goto('/login', { waitUntil: 'domcontentloaded' })
  await page.waitForSelector('form[data-auth-ready="1"]', { state: 'visible', timeout: 15_000 })
}

function useIsolatedInstance(env: Record<string, string>): () => IsolatedAppInstance {
  let instance: IsolatedAppInstance | null = null

  test.beforeAll(async () => {
    test.setTimeout(240_000)
    instance = await startIsolatedAppInstance({
      env,
      readyPath: '/login',
    })
  })

  test.afterAll(async () => {
    await instance?.stop()
  })

  return () => {
    if (!instance) throw new Error('[internal] isolated app instance is not running')
    return instance
  }
}

test.describe('TC-AUTH-GDPR-WARNING-001: Enterprise GDPR warning banner on login and admin', () => {
  test.skip(unavailableReason !== null, `Dedicated app instance ${unavailableReason}`)

  test.describe('when Enterprise is disabled (default behavior)', () => {
    const disabledEnterprise = useIsolatedInstance({
      OM_ENABLE_ENTERPRISE_MODULES: 'false',
      OM_DISABLE_GDPR_WARNING: 'false',
    })

    test('shows localized notice on login with exact pricing link, preserves login interaction, and persists shared acknowledgement into admin', async ({ browser }) => {
      test.setTimeout(90_000)
      const context = await browser.newContext({
        baseURL: disabledEnterprise().baseUrl,
        locale: 'en-US',
      })
      try {
        const page = await context.newPage()
        await openLogin(page)

        const notice = page.getByTestId('enterprise-gdpr-notice')
        await expect(notice).toBeVisible()
        await expect(notice).toHaveAttribute('role', 'region')
        await expect(notice).toContainText('Open Mercato Enterprise')
        await expect(notice).toContainText(/does not by itself guarantee legal compliance/i)

        const pricingLink = notice.getByRole('link', { name: 'View Enterprise pricing' })
        await expect(pricingLink).toBeVisible()
        await expect(pricingLink).toHaveAttribute('href', ENTERPRISE_PRICING_URL)
        await expect(pricingLink).toHaveAttribute('href', 'https://www.openmercato.com/pricing')

        // Acknowledge on login sets shared first-party cookie and hides notice across reload and admin.
        await notice.getByRole('button', { name: 'Acknowledge' }).click()
        await expect(notice).toHaveCount(0)
        expect(await readAckCookie(page)).toBe('ack')

        await openLogin(page)
        await expect(page.getByTestId('enterprise-gdpr-notice')).toHaveCount(0)

        await login(page, 'admin')
        await page.waitForURL(/\/backend/, { timeout: 15_000 })
        await expect(page.getByTestId('enterprise-gdpr-notice')).toHaveCount(0)
      } finally {
        await context.close()
      }
    })

    test('shows notice in admin panel when unacknowledged on login and shares dismissal back to login', async ({ browser }) => {
      test.setTimeout(90_000)
      const context = await browser.newContext({
        baseURL: disabledEnterprise().baseUrl,
        locale: 'en-US',
      })
      try {
        const page = await context.newPage()
        await login(page, 'admin')
        await page.waitForURL(/\/backend/, { timeout: 15_000 })

        const notice = page.getByTestId('enterprise-gdpr-notice')
        await expect(notice).toBeVisible()
        await expect(notice.getByRole('link', { name: 'View Enterprise pricing' })).toHaveAttribute(
          'href',
          'https://www.openmercato.com/pricing',
        )

        await notice.getByRole('button', { name: 'Acknowledge' }).click()
        await expect(notice).toHaveCount(0)
        expect(await readAckCookie(page)).toBe('ack')

        await page.reload({ waitUntil: 'domcontentloaded' })
        await expect(page.getByTestId('enterprise-gdpr-notice')).toHaveCount(0)

        await openLogin(page)
        await expect(page.getByTestId('enterprise-gdpr-notice')).toHaveCount(0)
      } finally {
        await context.close()
      }
    })

    test('renders localized Polish copy when browser requests pl locale and omits notice on customer portal', async ({ browser }) => {
      test.setTimeout(90_000)
      const context = await browser.newContext({
        baseURL: disabledEnterprise().baseUrl,
        locale: 'pl-PL',
        extraHTTPHeaders: { 'Accept-Language': 'pl-PL,pl;q=0.9' },
      })
      try {
        const page = await context.newPage()
        await openLogin(page)

        const notice = page.getByTestId('enterprise-gdpr-notice')
        await expect(notice).toBeVisible()
        await expect(notice.getByRole('link', { name: 'Zobacz cennik Enterprise' })).toHaveAttribute(
          'href',
          'https://www.openmercato.com/pricing',
        )
        await expect(notice.getByRole('button', { name: 'Rozumiem' })).toBeVisible()

        // Customer portal routes must not render the Enterprise GDPR marketing/warning banner.
        await page.goto('/default/portal/login', { waitUntil: 'domcontentloaded' })
        await expect(page.getByTestId('enterprise-gdpr-notice')).toHaveCount(0)
      } finally {
        await context.close()
      }
    })
  })

  test.describe('when OM_DISABLE_GDPR_WARNING=true', () => {
    const suppressedInstance = useIsolatedInstance({
      OM_ENABLE_ENTERPRISE_MODULES: 'false',
      OM_DISABLE_GDPR_WARNING: 'true',
    })

    test('suppresses notice on both staff login and admin panel', async ({ browser }) => {
      test.setTimeout(90_000)
      const context = await browser.newContext({
        baseURL: suppressedInstance().baseUrl,
        locale: 'en-US',
      })
      try {
        const page = await context.newPage()
        await openLogin(page)
        await expect(page.getByTestId('enterprise-gdpr-notice')).toHaveCount(0)

        await login(page, 'admin')
        await page.waitForURL(/\/backend/, { timeout: 15_000 })
        await expect(page.getByTestId('enterprise-gdpr-notice')).toHaveCount(0)
      } finally {
        await context.close()
      }
    })
  })

  test.describe('when OM_ENABLE_ENTERPRISE_MODULES=true', () => {
    const enterpriseEnabledInstance = useIsolatedInstance({
      OM_ENABLE_ENTERPRISE_MODULES: 'true',
      OM_DISABLE_GDPR_WARNING: 'false',
    })

    test('suppresses notice when Enterprise package is installed, or keeps showing when unavailable in OSS-only build', async ({ browser }) => {
      test.setTimeout(90_000)
      const context = await browser.newContext({
        baseURL: enterpriseEnabledInstance().baseUrl,
        locale: 'en-US',
      })
      try {
        const page = await context.newPage()
        await openLogin(page)
        if (enterpriseInstalledInApp) {
          await expect(page.getByTestId('enterprise-gdpr-notice')).toHaveCount(0)
        } else {
          await expect(page.getByTestId('enterprise-gdpr-notice')).toBeVisible()
        }

        await login(page, 'admin')
        await page.waitForURL(/\/backend/, { timeout: 15_000 })
        if (enterpriseInstalledInApp) {
          await expect(page.getByTestId('enterprise-gdpr-notice')).toHaveCount(0)
        } else {
          await expect(page.getByTestId('enterprise-gdpr-notice')).toBeVisible()
        }
      } finally {
        await context.close()
      }
    })
  })
})
