import { expect, test } from '@playwright/test'
import { login } from '@open-mercato/core/modules/core/__integration__/helpers/auth'
import type { ModulesResponse } from '../api/openapi'

const apiPath = '/api/configs/modules'
const modulesPath = '/backend/config/modules'

test.describe('TC-CONF-009: Modules settings', () => {
  test('denies direct access and hides the settings entry for a default tenant admin', async ({ page }) => {
    await login(page, 'admin')
    await page.goto(modulesPath)
    await expect(page.getByText('Access Denied', { exact: true })).toBeVisible()
    await expect(page.getByRole('heading', { name: 'Modules', exact: true })).toHaveCount(0)
    await expect(page.getByRole('link', { name: 'Modules', exact: true })).toHaveCount(0)
  })

  test('loads the deployed inventory in the authenticated settings page', async ({ page }) => {
    await login(page, 'superadmin')
    const inventory = page.waitForResponse((response) => new URL(response.url()).pathname === apiPath)

    await page.goto(modulesPath)
    expect((await inventory).status()).toBe(200)
    await expect(page.getByRole('heading', { name: 'Modules', exact: true })).toBeVisible()
    await expect(page.getByRole('columnheader', { name: 'Required by' })).toBeVisible()
    await expect(
      page.getByRole('row').filter({ has: page.locator('code').filter({ hasText: /^configs$/ }) }),
    ).toBeVisible()
  })

  test('filters inactive integrations, expands their details, and copies the doctor command', async ({ page }) => {
    await login(page, 'superadmin')

    const fixture: ModulesResponse = {
      modules: [
        {
          id: 'communication_channels',
          title: 'Communication channels',
          requires: [],
          optionalRequires: ['configs', 'scheduler'],
          requiredBy: [],
          inactiveOptional: [{
            moduleId: 'scheduler',
            capabilityKey: 'communication_channels.optionalRequires.scheduler',
          }],
        },
        { id: 'configs', title: 'Configs', requires: [], optionalRequires: [], requiredBy: [], inactiveOptional: [] },
      ],
    }

    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'clipboard', {
        value: { writeText: async (value: string) => window.sessionStorage.setItem('module-doctor-command', value) },
      })
    })
    await page.route(`**${apiPath}`, (route) => route.fulfill({ json: fixture }))
    await page.goto(modulesPath)
    const configsRow = page.getByRole('row').filter({ has: page.getByText('Configs', { exact: true }) })
    const communicationRow = page.getByRole('row').filter({ has: page.getByText('Communication channels', { exact: true }) })
    await expect(configsRow).toBeVisible()

    await page.getByRole('checkbox', { name: 'Only modules with inactive integrations' }).click()
    await expect(configsRow).toHaveCount(0)
    const activeIntegration = communicationRow.getByText('configs', { exact: true })
    await expect(activeIntegration).toHaveText('configs')
    await expect(activeIntegration.getByRole('img', { name: 'Active', exact: true })).toBeVisible()
    const inactiveIntegration = communicationRow.getByText('scheduler', { exact: true })
    await expect(inactiveIntegration).toHaveText('scheduler')
    await expect(inactiveIntegration.getByRole('img', { name: 'Inactive', exact: true })).toBeVisible()
    await communicationRow.getByRole('button', { name: 'Expand row' }).click()
    await expect(page.getByText(/Automatic mailbox polling and Gmail watch renewal|This capability requires scheduler\./)).toBeVisible()
    await expect(page.getByText('yarn mercato module doctor')).toBeVisible()
    await page.getByRole('checkbox', { name: 'Only modules with inactive integrations' }).click()
    await expect(configsRow).toBeVisible()
    await expect(communicationRow.getByRole('button', { name: 'Collapse row' })).toBeVisible()
    await page.getByRole('button', { name: 'Copy module doctor command' }).click()
    await expect.poll(() => page.evaluate(() => window.sessionStorage.getItem('module-doctor-command')))
      .toBe('yarn mercato module doctor')
    await communicationRow.getByRole('button', { name: 'Collapse row' }).click()
    await expect(page.getByText('yarn mercato module doctor')).toHaveCount(0)
  })
})
