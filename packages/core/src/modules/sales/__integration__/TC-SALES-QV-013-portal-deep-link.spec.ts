import { expect, test, type Browser, type Page } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { getTokenContext } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  cleanupPortalFixtures,
  createPerson,
  createPortalActor,
  createPortalFixtureRegistry,
  createPortalRole,
  PORTAL_QUOTE_UI,
  PORTAL_QUOTES_FULL_ACCESS,
  portalQuotePagePath,
  resolveOrganizationSlug,
  type PortalActor,
} from './helpers/portalQuotes'
import { appOrigin, createQuoteWithLines, markQuoteSent, QUOTE_VIEW_UI } from './helpers/quoteViews'

export const integrationMeta = { dependsOnModules: ['sales', 'customer_accounts', 'portal'] }

/**
 * TC-SALES-QV-013: portal deep link through the password login (Phase 4 › Portal `returnTo`).
 * Spec: .ai/specs/2026-12-02-sales-quote-view-tracking-and-pdf.md (Phase 4, Q5, Risk › Open redirect)
 *
 * Covers: an anonymous visit to `/{orgSlug}/portal/quotes/{id}` redirects to the portal login with
 * `returnTo=/quotes/{id}`; the password login then lands on the quote; a malicious `returnTo`
 * (protocol-relative, backslash, scheme, `..` segment, `/login`) lands on the dashboard.
 */
const MALICIOUS_RETURN_TO = ['//evil.example/quotes', '/\\evil.example', 'https://evil.example/quotes', '/../backend', '/login']

async function fillPasswordLogin(page: Page, actor: PortalActor): Promise<void> {
  const submit = page.getByRole('button', { name: PORTAL_QUOTE_UI.loginSubmit, exact: true })
  await expect(submit).toBeVisible({ timeout: 30_000 })
  await expect
    .poll(
      () => submit.evaluate((element) => Object.keys(element).some((key) => key.startsWith('__reactFiber'))),
      { timeout: 30_000, message: 'the portal login form hydrates before it is filled' },
    )
    .toBe(true)
  await page.locator(PORTAL_QUOTE_UI.loginEmailSelector).fill(actor.email)
  await page.locator(PORTAL_QUOTE_UI.loginPasswordSelector).fill(actor.password)
  await expect(page.locator(PORTAL_QUOTE_UI.loginEmailSelector)).toHaveValue(actor.email)
}

async function passwordLogin(
  browser: Browser,
  loginUrl: string,
  actor: PortalActor,
): Promise<{ finalPath: string; close: () => Promise<void> }> {
  const context = await browser.newContext({ baseURL: appOrigin() })
  const page = await context.newPage()
  await page.goto(loginUrl, { waitUntil: 'domcontentloaded' })
  await fillPasswordLogin(page, actor)
  const loginResponse = page.waitForResponse(
    (response) => response.url().includes('/api/customer_accounts/login') && response.request().method() === 'POST',
    { timeout: 30_000 },
  )
  await page.getByRole('button', { name: PORTAL_QUOTE_UI.loginSubmit, exact: true }).click()
  expect((await loginResponse).status(), 'the password login succeeds').toBe(200)
  await page.waitForURL((url) => !url.pathname.endsWith('/portal/login'), { timeout: 20_000 })
  return { finalPath: new URL(page.url()).pathname, close: () => context.close() }
}

test.describe('TC-SALES-QV-013: portal deep link', () => {
  test('login redirect carries returnTo, lands on the quote and rejects malicious targets', async ({ browser, request }) => {
    test.setTimeout(240_000)
    const adminToken = await getAuthToken(request, 'admin')
    const { tenantId, organizationId } = getTokenContext(adminToken)
    const orgSlug = await resolveOrganizationSlug(request, adminToken, tenantId, organizationId)
    const registry = createPortalFixtureRegistry()
    try {
      const roleId = await createPortalRole(request, adminToken, registry, PORTAL_QUOTES_FULL_ACCESS)
      const person = await createPerson(request, adminToken, registry, { label: 'Deep link' })
      const actor = await createPortalActor(request, adminToken, registry, { tenantId, roleId, personEntityId: person, label: 'Deep link' })
      const quoteId = await createQuoteWithLines(request, adminToken, { data: { customerEntityId: person } })
      registry.quoteIds.push(quoteId)
      await markQuoteSent(quoteId)
      const quotePath = portalQuotePagePath(orgSlug, quoteId)
      const expectedReturnTo = `/quotes/${quoteId}`

      const anonymousRequest = await request.get(quotePath, { headers: { Cookie: '' }, maxRedirects: 0 })
      expect([302, 303, 307, 308], 'the catch-all redirects an anonymous visitor').toContain(anonymousRequest.status())
      const location = new URL(anonymousRequest.headers().location ?? '', appOrigin())
      expect(location.pathname).toBe(`/${orgSlug}/portal/login`)
      expect(location.searchParams.get('returnTo'), 'the redirect carries the portal-relative path').toBe(expectedReturnTo)

      const anonymousContext = await browser.newContext({ baseURL: appOrigin() })
      try {
        const page = await anonymousContext.newPage()
        await page.goto(quotePath, { waitUntil: 'domcontentloaded' })
        await page.waitForURL(new RegExp(`/${orgSlug}/portal/login\\?`), { timeout: 20_000 })
        const loginUrl = new URL(page.url())
        expect(loginUrl.searchParams.get('returnTo')).toBe(expectedReturnTo)

        await fillPasswordLogin(page, actor)
        await page.getByRole('button', { name: PORTAL_QUOTE_UI.loginSubmit, exact: true }).click()
        await page.waitForURL(new RegExp(`${quotePath}$`), { timeout: 20_000 })
        await expect(page.locator(QUOTE_VIEW_UI.documentSelector), 'the login lands on the quote').toBeVisible()
      } finally {
        await anonymousContext.close()
      }

      for (const returnTo of MALICIOUS_RETURN_TO) {
        const loginUrl = `/${orgSlug}/portal/login?returnTo=${encodeURIComponent(returnTo)}`
        const attempt = await passwordLogin(browser, loginUrl, actor)
        try {
          expect(attempt.finalPath, `returnTo ${returnTo} falls back to the dashboard`).toBe(`/${orgSlug}/portal/dashboard`)
        } finally {
          await attempt.close()
        }
      }
    } finally {
      await cleanupPortalFixtures(request, adminToken, registry)
    }
  })
})
