import { expect, test } from '@playwright/test'
import { getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import { acknowledgeGlobalNotices, setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth'
import { createUserFixture, deleteUserIfExists, setUserAclVisibility } from '@open-mercato/core/helpers/integration/authFixtures'
import { createCompanyFixture, createPersonFixture, deleteEntityIfExists } from '@open-mercato/core/helpers/integration/crmFixtures'
import { expectId, getTokenContext } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = {
  dependsOnModules: ['auth', 'customers', 'dashboards', 'directory'],
}

for (const [kind, taskGrant] of [
  ['people', 'customers.interactions.view'],
  ['companies', 'customers.interactions.view'],
  ['companies', 'customers.view'],
] as const) {
  const legacy = taskGrant === 'customers.view'
  test(`legacy ${kind} details respect record permissions with ${taskGrant}`, async ({ page, request }, testInfo) => {
    test.setTimeout(120_000)
    const [setupToken, adminToken] = await Promise.all([
      withCredentialIsolatedRequest((login) => getAuthToken(login, 'superadmin')),
      withCredentialIsolatedRequest((login) => getAuthToken(login, 'admin')),
    ])
    const organizationId = expectId(getTokenContext(adminToken).organizationId, 'Tenant admin organization')
    const stamp = `${kind}-${Date.now()}-${testInfo.retry}`
    const email = `viewer-${stamp}@example.org`
    const password = 'Integration-CRM-Viewer-12690!'
    const displayName = `QA ${stamp}`
    let userId: string | null = null
    let recordId: string | null = null
    try {
      userId = await createUserFixture(request, setupToken, { email, password, organizationId, roles: [] })
      await setUserAclVisibility(request, setupToken, {
        userId,
        organizations: [organizationId],
        features: [`customers.${kind}.view`, taskGrant, 'customers.roles.view', ...(legacy ? ['customers.activities.view'] : [])],
      })
      recordId = kind === 'people'
        ? await createPersonFixture(request, adminToken, { firstName: 'QA', lastName: stamp, displayName })
        : await createCompanyFixture(request, adminToken, displayName)
      const path = `/backend/customers/${kind}/${recordId}`
      await acknowledgeGlobalNotices(page)
      const login = await page.request.post('/api/auth/login', { form: { email, password } })
      expect(login.ok()).toBeTruthy()
      if (legacy) {
        await page.route(`**/api/customers/companies/${recordId}?*`, async (route) => {
          const response = await route.fetch()
          expect(response.ok()).toBeTruthy()
          const original = await response.json()
          await route.fulfill({
            response,
            json: {
              ...original,
              interactionMode: 'legacy',
              company: { ...original.company, relationshipHealth: null },
              customFields: { ...original.customFields, relationship_health: 'monitor' },
            },
          })
        })
      }
      const taskResponse = page.waitForResponse((response) => {
        const url = new URL(response.url())
        return url.pathname === (legacy ? '/api/customers/todos' : '/api/customers/interactions/tasks')
          && url.searchParams.get('entityId') === recordId
      })
      await page.goto(legacy ? `${path}?tab=tasks` : path)
      expect((await taskResponse).status()).toBe(200)
      const warning = page.getByRole('alert').filter({ hasText: 'Not reconciled' })
      if (legacy) {
        await expect(warning).toBeVisible()
        await expect(warning.getByRole('button')).toHaveCount(0)
      }
      const name = page.getByText(displayName, { exact: true }).first()
      const remove = page.getByRole('button', { name: kind === 'people' ? 'Delete' : 'Delete company', exact: true })
      await expect(page.getByRole('tab', { name: 'Tasks' })).toHaveAttribute('aria-selected', 'true')
      await expect(page.getByRole('tab', { name: 'Deals' })).toHaveCount(0)
      if (!legacy) {
        await expect(page.getByRole('tab', { name: /^(Notes|Activities|Addresses)$/ })).toHaveCount(0)
      }
      await expect(remove).toHaveCount(0)
      await expect(page.getByRole('button', { name: /^(Edit|Send message|Compose message|Add task)$/ })).toHaveCount(0)
      if (kind === 'companies') {
        await page.getByText('Primary email', { exact: true }).first().click()
        await expect(page.getByRole('button', { name: 'Save', exact: true })).toHaveCount(0)
        await page.getByText('Annual revenue', { exact: true }).click()
        await expect(page.getByPlaceholder('Enter amount')).toHaveCount(0)
      }
      await name.click()
      await expect(page.locator(`input[value="${displayName}"]`)).toHaveCount(0)
      await expect(page.getByRole('button', { name: 'Save', exact: true })).toHaveCount(0)
      await testInfo.attach(legacy ? 'viewer-legacy-health' : `viewer-${kind}`, {
        body: legacy ? await warning.screenshot() : await name.locator('xpath=ancestor::div[contains(@class,"space-y-6")][1]').screenshot(),
        contentType: 'image/png',
      })

      if (legacy) {
        const interactionReads: string[] = []
        page.on('request', (request) => {
          if (new URL(request.url()).pathname.startsWith('/api/customers/interactions')) interactionReads.push(request.url())
        })
        const history = page.waitForResponse((response) => {
          const url = new URL(response.url())
          return url.pathname === '/api/customers/activities' && url.searchParams.get('entityId') === recordId
        })
        await page.getByRole('tab', { name: 'Activities', exact: true }).click()
        expect((await history).status()).toBe(200)
        expect(interactionReads).toEqual([])
      }
      await setAuthSessionCookies(page, adminToken, { locale: 'en' })
      await page.goto(path)
      await expect(remove).toBeVisible()
      if (legacy) {
        await expect(warning.getByRole('button', { name: 'Use this value' })).toBeEnabled()
        await expect(warning.getByRole('button', { name: 'Clear legacy value' })).toBeEnabled()
      }
      await expect(page.getByRole('tab', { name: 'Notes' })).toBeVisible()
      await name.click()
      await expect(page.locator(`input[value="${displayName}"]`)).toBeVisible()
    } finally {
      if (recordId) await deleteEntityIfExists(request, adminToken, `/api/customers/${kind}`, recordId)
      await deleteUserIfExists(request, setupToken, userId)
    }
  })
}
