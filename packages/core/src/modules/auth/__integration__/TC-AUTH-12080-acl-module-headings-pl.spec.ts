import { expect, test } from '@playwright/test'
import { randomInt } from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createRoleFixture,
  createUserFixture,
  deleteRoleIfExists,
  deleteUserIfExists,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { getTokenContext } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = {
  description: 'Verify Availability and Customer Groups ACL permission headings render in Polish (#12080)',
  dependsOnModules: ['availability', 'customer_groups'],
}

const integrationDirectory = path.dirname(fileURLToPath(import.meta.url))
const polishAuth = JSON.parse(
  readFileSync(path.join(integrationDirectory, '../i18n/pl.json'), 'utf8'),
) as Record<string, string>

test.describe('TC-AUTH-12080: Polish ACL permission group headings for Availability and Customer Groups', () => {
  test('renders localized Polish headings on role edit and user permission override screens', async ({ page, request }) => {
    test.setTimeout(90_000)

    const token = await getAuthToken(request, 'admin')
    const { organizationId } = getTokenContext(token)
    const stamp = `${Date.now()}-${randomInt(1_000_000)}`
    let roleId: string | null = null
    let userId: string | null = null

    try {
      roleId = await createRoleFixture(request, token, {
        name: `QA Polish ACL Headings ${stamp}`,
      })
      userId = await createUserFixture(request, token, {
        email: `qa-acl-headings-pl-${stamp}@example.com`,
        password: `Password!${stamp}`,
        organizationId,
        name: `QA ACL Headings User ${stamp}`,
        roles: [roleId],
      })

      await login(page, 'admin')

      const setLocaleResponse = await page.request.post('/api/auth/locale', {
        data: { locale: 'pl' },
      })
      expect(setLocaleResponse.status(), 'switching locale to Polish should return 200').toBe(200)

      const availabilityHeading = polishAuth['auth.acl.modules.availability']
      const customerGroupsHeading = polishAuth['auth.acl.modules.customer_groups']
      expect(availabilityHeading).toBeTruthy()
      expect(customerGroupsHeading).toBeTruthy()

      const assertModuleHeadingsInPolish = async () => {
        const availabilityCheckbox = page.locator('#module-availability')
        const customerGroupsCheckbox = page.locator('#module-customer_groups')
        await expect(availabilityCheckbox).toBeVisible({ timeout: 20_000 })
        await expect(customerGroupsCheckbox).toBeVisible({ timeout: 20_000 })

        const availabilityHeader = availabilityCheckbox.locator('xpath=ancestor::div[contains(@class, "border-b")][1]')
        const customerGroupsHeader = customerGroupsCheckbox.locator('xpath=ancestor::div[contains(@class, "border-b")][1]')

        await expect(availabilityHeader).toContainText(availabilityHeading)
        await expect(availabilityHeader).not.toContainText('Availability')

        await expect(customerGroupsHeader).toContainText(customerGroupsHeading)
        await expect(customerGroupsHeader).not.toContainText('Customer Groups & B2B Terms')
      }

      // 1. Role edit screen: /backend/roles/<id>/edit
      await page.goto(`/backend/roles/${encodeURIComponent(roleId)}/edit`, { waitUntil: 'domcontentloaded' })
      await assertModuleHeadingsInPolish()

      // 2. User permission override screen: /backend/users/<id>/edit
      await page.goto(`/backend/users/${encodeURIComponent(userId)}/edit`, { waitUntil: 'domcontentloaded' })
      const overrideCheckbox = page.getByLabel(polishAuth['auth.acl.inherited.override'])
      await expect(overrideCheckbox).toBeVisible({ timeout: 20_000 })
      // Center the checkbox away from any fixed bottom demo banner and use click()
      // rather than check() because enabling the override unmounts the inherited-role banner.
      await overrideCheckbox.evaluate((el) => el.scrollIntoView({ block: 'center' }))
      await overrideCheckbox.click()
      await assertModuleHeadingsInPolish()
    } finally {
      await page.request.post('/api/auth/locale', { data: { locale: 'en' } }).catch(() => {})
      await deleteUserIfExists(request, token, userId)
      await deleteRoleIfExists(request, token, roleId)
    }
  })
})
