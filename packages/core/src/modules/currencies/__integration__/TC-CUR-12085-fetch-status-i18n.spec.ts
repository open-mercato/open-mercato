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
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

const configPath = '/api/currencies/fetch-configs'
const settingsPath = '/backend/config/currency-fetching'

type FetchConfigRecord = {
  id: string
  provider: string
  organizationId: string
}

/**
 * TC-CUR-12085: Currency Rate Fetching sync status badges are localized in Polish (and English).
 * Refs #12085: `/backend/config/currency-fetching` previously rendered raw `config.lastSyncStatus`
 * (e.g., `'success'`) instead of translated status badge labels.
 */
test('TC-CUR-12085: currency fetching sync status badges are localized in Polish without raw English values', async ({ request, page }) => {
  test.slow()
  const admin = await getAuthToken(request, 'superadmin')
  const { tenantId } = getTokenContext(await withCredentialIsolatedRequest((login) => getAuthToken(login, 'admin')))
  const stamp = randomUUID().slice(0, 8)
  const cleanups: Array<() => Promise<void>> = []

  try {
    const orgId = await createOrganizationFixture(request, admin, {
      tenantId,
      name: `Currency Status i18n ${stamp}`,
    })
    cleanups.push(() => deleteOrganizationIfExists(request, admin, orgId))

    const roleName = `qa-cur-status-i18n-${stamp}`
    const roleId = await createRoleFixture(request, admin, { tenantId, name: roleName })
    cleanups.push(() => deleteRoleIfExists(request, admin, roleId))
    await setRoleAclFeatures(request, admin, {
      roleId,
      features: ['directory.organizations.view', 'currencies.view', 'currencies.fetch.view', 'currencies.fetch.manage'],
      organizations: [orgId],
    })

    const email = `${roleName}@example.com`
    const password = `Qa1!${randomUUID()}`
    const userId = await createUserFixture(request, admin, {
      email,
      password,
      organizationId: orgId,
      roles: [roleId],
    })
    cleanups.push(() => deleteUserIfExists(request, admin, userId))

    const actorToken = await withCredentialIsolatedRequest((login) => getAuthToken(login, email, password))
    const orgHeaders = { Cookie: `om_selected_org=${orgId}` }

    const providers: Array<{ provider: string; status: 'success' | 'partial' | 'error'; count: number }> = [
      { provider: 'NBP', status: 'success', count: 12 },
      { provider: 'nbp_average', status: 'partial', count: 0 },
      { provider: 'Raiffeisen Bank Polska', status: 'error', count: 0 },
    ]

    const createdIds: string[] = []
    cleanups.push(async () => {
      await Promise.all(
        createdIds.map((id) =>
          deleteCurrenciesEntityIfExists(request, actorToken, configPath, id, { headers: orgHeaders }),
        ),
      )
    })

    for (const entry of providers) {
      const createResponse = await apiRequest(request, 'POST', configPath, {
        token: actorToken,
        headers: orgHeaders,
        data: { provider: entry.provider, isEnabled: true, syncTime: '09:00' },
      })
      expect(createResponse.status(), `Failed to create ${entry.provider} fetch config`).toBe(201)
      const body = await readJsonSafe<{ config?: FetchConfigRecord }>(createResponse)
      const configId = body?.config?.id
      expect(configId).toBeTruthy()
      createdIds.push(configId as string)

      await withClient(async (client) => {
        await client.query(
          `update currency_fetch_configs
           set last_sync_at = now(),
               last_sync_status = $2,
               last_sync_count = $3,
               updated_at = now()
           where id = $1`,
          [configId, entry.status, entry.count],
        )
      })
    }

    // Polish locale: badges must render Polish translations and never raw English keys.
    await setAuthSessionCookies(page, actorToken, { locale: 'pl' })
    await page.goto(settingsPath)

    const nbpCard = page.locator('.bg-card').filter({
      has: page.getByRole('heading', { name: 'NBP (Narodowy Bank Polski)' }),
    })
    const nbpAverageCard = page.locator('.bg-card').filter({
      has: page.getByRole('heading', { name: 'Średnie kursy NBP' }),
    })
    const raiffeisenCard = page.locator('.bg-card').filter({
      has: page.getByRole('heading', { name: 'Raiffeisen Bank Polska' }),
    })

    await expect(nbpCard).toHaveCount(1, { timeout: 15_000 })
    await expect(nbpCard.getByText('Sukces', { exact: true })).toBeVisible()
    await expect(nbpCard.getByText('success', { exact: true })).toHaveCount(0)

    await expect(nbpAverageCard).toHaveCount(1)
    await expect(nbpAverageCard.getByText('Częściowo', { exact: true })).toBeVisible()
    await expect(nbpAverageCard.getByText('partial', { exact: true })).toHaveCount(0)

    await expect(raiffeisenCard).toHaveCount(1)
    await expect(raiffeisenCard.getByText('Niepowodzenie', { exact: true })).toBeVisible()
    await expect(raiffeisenCard.getByText('error', { exact: true })).toHaveCount(0)

    // English locale: badges render Title Case labels instead of raw lowercase DB values.
    await setAuthSessionCookies(page, actorToken, { locale: 'en' })
    await page.goto(settingsPath)

    const enNbpCard = page.locator('.bg-card').filter({
      has: page.getByRole('heading', { name: 'NBP (National Bank of Poland)' }),
    })
    await expect(enNbpCard).toHaveCount(1, { timeout: 15_000 })
    await expect(enNbpCard.getByText('Success', { exact: true })).toBeVisible()
    await expect(enNbpCard.getByText('success', { exact: true })).toHaveCount(0)
  } finally {
    for (const cleanup of cleanups.reverse()) await cleanup()
  }
})
