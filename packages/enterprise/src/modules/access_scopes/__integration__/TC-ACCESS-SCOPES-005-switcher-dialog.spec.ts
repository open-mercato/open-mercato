import { expect, test, type Page } from '@playwright/test'
import { acknowledgeGlobalNotices } from '@open-mercato/core/helpers/integration/auth'
import { AccessScopeFixtures } from './helpers/accessScopes'

/**
 * TC-ACCESS-SCOPES-005: the organization switcher explains an adjusted page once.
 *
 * Spec: .ai/specs/enterprise/2026-11-20-enterprise-access-scopes.md § 10 and Phase 3 integration tests.
 * The user prefers company C, where deals are viewable but people are not. Opening People adjusts the
 * page to the home company and shows the acknowledgment dialog. After acknowledging it, moving to Deals
 * (company C is valid) loads deals without the People page's effective-organization header, and going
 * back to People shows the adjusted-page hint but no dialog again. The sidebar hides People while
 * company C is selected, so the spec returns with browser history (client-side navigation).
 *
 * Requires OM_ENABLE_ENTERPRISE_MODULES=true and OM_ENABLE_ENTERPRISE_MODULES_ACCESS_SCOPES=true.
 */
async function clickSidebarLink(page: Page, href: string): Promise<void> {
  await page.locator(`a[href="${href}"]`).first().click()
  await page.waitForURL((url) => url.pathname === href)
}

const EFFECTIVE_ORGANIZATION_HEADER = 'x-om-effective-organization'

test.describe('TC-ACCESS-SCOPES-005: switcher dialog', () => {
  test('appears once per adjusted page', async ({ page, request, baseURL }) => {
    test.setTimeout(120_000)
    const fixtures = await AccessScopeFixtures.create(request)
    try {
      const home = fixtures.homeOrganizationId
      const companyC = await fixtures.organization('C')
      const roleId = await fixtures.role('switcher', ['customers.deals.view', 'customers.people.view'], [home])
      const user = await fixtures.user('switcher', [roleId])
      await fixtures.grant({
        subjectKind: 'user',
        subjectId: user.id,
        featurePatterns: ['customers.deals.view'],
        organizationIds: [companyC],
      })

      const url = baseURL ?? process.env.BASE_URL ?? 'http://localhost:3000'
      await acknowledgeGlobalNotices(page)
      await page.context().addCookies([
        { name: 'auth_token', value: user.token, url, httpOnly: true, sameSite: 'Lax' },
        { name: 'om_selected_tenant', value: fixtures.tenantId, url, sameSite: 'Lax' },
        { name: 'om_selected_org', value: companyC, url, sameSite: 'Lax' },
      ])

      const dialog = page.getByRole('dialog').filter({ hasText: 'Organization adjusted for this page' })

      await page.goto('/backend/customers/people')
      await expect(dialog).toBeVisible()
      await expect(page.getByTestId('access-scopes-effective-organization')).toBeVisible()
      await dialog.getByRole('button', { name: 'OK' }).click()
      await expect(dialog).toBeHidden()

      const dealRequestHeaders: Array<string | undefined> = []
      page.on('request', (sent) => {
        if (new URL(sent.url()).pathname.startsWith('/api/customers/deals')) {
          dealRequestHeaders.push(sent.headers()[EFFECTIVE_ORGANIZATION_HEADER])
        }
      })
      await clickSidebarLink(page, '/backend/customers/deals')
      await expect(page.getByTestId('access-scopes-effective-organization')).toBeHidden()
      await expect(dialog).toBeHidden()
      await expect.poll(() => dealRequestHeaders.length, { message: 'the Deals page loads deals' }).toBeGreaterThan(0)
      expect(dealRequestHeaders.filter((header) => header === home), 'no deal request reuses the People page organization').toEqual([])

      await page.goBack()
      await page.waitForURL((current) => current.pathname === '/backend/customers/people')
      await expect(page.getByTestId('access-scopes-effective-organization')).toBeVisible()
      await expect(dialog).toBeHidden()
    } finally {
      await fixtures.cleanup()
    }
  })
})
