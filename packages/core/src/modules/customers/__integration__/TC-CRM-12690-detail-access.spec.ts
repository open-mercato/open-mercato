import { expect, test } from '@playwright/test'
import { getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import { acknowledgeGlobalNotices, setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth'
import { createUserFixture, deleteUserIfExists, setUserAclVisibility } from '@open-mercato/core/helpers/integration/authFixtures'
import { createCompanyFixture, createPersonFixture, deleteEntityIfExists } from '@open-mercato/core/helpers/integration/crmFixtures'
import { expectId, getTokenContext } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = {
  dependsOnModules: ['auth', 'customers', 'dashboards', 'directory'],
}

for (const kind of ['people', 'companies'] as const) {
  test(`legacy ${kind} details respect record and related permissions`, async ({ page, request }, testInfo) => {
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
        features: [`customers.${kind}.view`, 'customers.interactions.view', 'customers.roles.view'],
      })
      recordId = kind === 'people'
        ? await createPersonFixture(request, adminToken, { firstName: 'QA', lastName: stamp, displayName })
        : await createCompanyFixture(request, adminToken, displayName)
      const path = `/backend/customers/${kind}/${recordId}`
      await acknowledgeGlobalNotices(page)
      const login = await page.request.post('/api/auth/login', { form: { email, password } })
      expect(login.ok()).toBeTruthy()
      await page.goto(path)
      const name = page.getByText(displayName, { exact: true }).first()
      const remove = page.getByRole('button', { name: kind === 'people' ? 'Delete' : 'Delete company', exact: true })
      await expect(page.getByRole('tab', { name: 'Tasks' })).toHaveAttribute('aria-selected', 'true')
      await expect(page.getByRole('tab', { name: /^(Notes|Activities|Deals|Addresses)$/ })).toHaveCount(0)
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
      await testInfo.attach(`viewer-${kind}`, {
        body: await name.locator('xpath=ancestor::div[contains(@class,"space-y-6")][1]').screenshot(),
        contentType: 'image/png',
      })

      await setAuthSessionCookies(page, adminToken, { locale: 'en' })
      await page.goto(path)
      await expect(remove).toBeVisible()
      await expect(page.getByRole('tab', { name: 'Notes' })).toBeVisible()
      await name.click()
      await expect(page.locator(`input[value="${displayName}"]`)).toBeVisible()
    } finally {
      if (recordId) await deleteEntityIfExists(request, adminToken, `/api/customers/${kind}`, recordId)
      await deleteUserIfExists(request, setupToken, userId)
    }
  })
}
