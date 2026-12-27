import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import { setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth'
import {
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { deleteCurrenciesEntityIfExists } from '@open-mercato/core/helpers/integration/currenciesFixtures'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

const configPath = '/api/currencies/fetch-configs'
const settingsPath = '/backend/config/currency-fetching'
type Config = { id: string; organizationId: string; provider: string; isEnabled: boolean }

test('TC-CUR-023: fetching follows the selected organization and disables writes for All and viewers', async ({ request, page }) => {
  test.slow()
  const admin = await getAuthToken(request, 'superadmin')
  const { tenantId } = getTokenContext(await withCredentialIsolatedRequest((login) => getAuthToken(login, 'admin')))
  const stamp = randomUUID().slice(0, 8)
  const cleanups: Array<() => Promise<void>> = []
  const headers = (id: string) => ({ Cookie: `om_selected_org=${id}` })
  const createOrg = async (name: string) => {
    const id = await createOrganizationFixture(request, admin, { tenantId, name })
    cleanups.push(() => deleteOrganizationIfExists(request, admin, id))
    return id
  }
  const actor = async (home: string, role: 'manager' | 'viewer') => {
    const name = `qa-fetch-${role}-${stamp}`
    const roleId = await createRoleFixture(request, admin, { tenantId, name })
    cleanups.push(() => deleteRoleIfExists(request, admin, roleId))
    const features = ['directory.organizations.view', 'currencies.view', 'currencies.fetch.view']
    if (role === 'manager') features.push('currencies.fetch.manage')
    await setRoleAclFeatures(request, admin, { roleId, features, organizations: role === 'manager' ? null : [home] })
    const email = `${name}@example.com`
    const password = `Qa1!${randomUUID()}`
    const userId = await createUserFixture(request, admin, { email, password, organizationId: home, roles: [roleId] })
    cleanups.push(() => deleteUserIfExists(request, admin, userId))
    return withCredentialIsolatedRequest((login) => getAuthToken(login, email, password))
  }

  try {
    const home = await createOrg(`Home ${stamp}`)
    const selected = await createOrg(`Selected ${stamp}`)
    const manager = await actor(home, 'manager')
    const configs = async (id: string) => {
      const response = await apiRequest(request, 'GET', configPath, { token: manager, headers: headers(id) })
      expect.soft(response.status()).toBe(200)
      return (await readJsonSafe<{ configs: Config[] }>(response))?.configs ?? []
    }
    for (const id of [home, selected]) {
      cleanups.push(async () => {
        const owned = (await configs(id)).filter((config) => config.organizationId === id)
        await Promise.all(owned.map((config) =>
          deleteCurrenciesEntityIfExists(request, manager, configPath, config.id, { headers: headers(id) }),
        ))
      })
    }

    await setAuthSessionCookies(page, manager, { locale: 'en' })
    await page.goto(settingsPath)
    const provider = page.getByRole('switch', { name: 'NBP (National Bank of Poland)' })
    await expect(provider).toBeEnabled()
    await page.getByRole('button', { name: `Organization: Home ${stamp}` }).click()
    const refreshed = page.waitForResponse((response) =>
      response.url().endsWith(configPath) && response.request().method() === 'GET')
    await page.getByRole('button', { name: `Selected ${stamp}`, exact: true }).click()
    await refreshed
    await expect(provider).toBeEnabled()
    await provider.click()
    await expect(provider).toBeChecked()
    await page.reload()
    await expect(provider).toBeChecked()
    const saved = (await configs(selected)).find((config) => config.provider === 'NBP')
    expect(saved).toMatchObject({ organizationId: selected, isEnabled: true })
    expect((await configs(home)).find((config) => config.provider === 'NBP')).toMatchObject({ organizationId: home, isEnabled: false })

    await page.getByRole('button', { name: `Organization: Selected ${stamp}` }).click()
    await page.getByRole('button', { name: 'All organizations', exact: true }).click()
    await expect(page.getByText('Select one organization to configure exchange rate fetching.')).toBeVisible()
    await expect(page.getByRole('switch')).toHaveCount(0)
    const data = { id: saved?.id, isEnabled: false }
    const allWrite = await apiRequest(request, 'PUT', configPath, { token: manager, headers: headers('__all__'), data })
    expect(allWrite.status()).toBe(400)
    expect(await readJsonSafe(allWrite)).toMatchObject({ code: 'organization_scope_required' })

    const viewer = await actor(selected, 'viewer')
    await page.goto('about:blank')
    await setAuthSessionCookies(page, viewer, { locale: 'en' })
    await page.goto(settingsPath)
    await expect(provider).toBeChecked()
    await expect(provider).toBeDisabled()
    await expect(page.getByRole('button', { name: 'Fetch Now' })).toBeDisabled()
    const viewerWrite = await apiRequest(request, 'PUT', configPath, { token: viewer, headers: headers(selected), data })
    expect(viewerWrite.status()).toBe(403)
    expect((await configs(selected)).find((config) => config.id === saved?.id)?.isEnabled).toBe(true)
  } finally {
    for (const cleanup of cleanups.reverse()) await cleanup()
  }
})
