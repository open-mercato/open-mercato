import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { createDictionary, deleteDictionary, tokenOrganizationId } from './helpers/dataExit'

/**
 * TC-DATAEXIT-003: the dry run shows per-module counts before anything is written.
 */
test.describe('TC-DATAEXIT-003: dry run estimate', () => {
  test.describe.configure({ timeout: 120_000 })

  test('API returns per-module estimates and the form renders the dry run table', async ({ page, request }) => {
    const token = await getAuthToken(request, 'superadmin')
    const organizationId = tokenOrganizationId(token)
    const dictionaryId = await createDictionary(request, token, 'TC-DATAEXIT-003')
    try {
    const before = await apiRequest(request, 'GET', '/api/data_exit/runs?pageSize=1', { token })
    const runsBefore = ((await before.json()) as { total: number }).total

    const estimate = await apiRequest(request, 'POST', '/api/data_exit/estimate', {
      token,
      data: { organizationId, includeFiles: false, moduleIds: ['dictionaries'] },
    })
    expect(estimate.status()).toBe(200)
    const body = (await estimate.json()) as { modules: Array<{ moduleId: string; records: number }>; totals: { records: number }; estimatedParts: number }
    expect(body.modules.length).toBeGreaterThan(0)
    expect(body.modules.every((entry) => entry.moduleId === 'dictionaries')).toBe(true)
    expect(body.totals.records).toBeGreaterThan(0)
    expect(body.estimatedParts).toBeGreaterThanOrEqual(1)

    await login(page, 'superadmin')
    await page.goto('/backend/config/data-exit/new', { waitUntil: 'domcontentloaded' })
    await expect(page.getByRole('heading', { name: 'New data exit' })).toBeVisible()
    const optionsResponse = await apiRequest(request, 'GET', '/api/data_exit/options', { token })
    const options = (await optionsResponse.json()) as { organizations: Array<{ id: string; name: string | null }> }
    const organizationName = options.organizations.find((organization) => organization.id === organizationId)?.name ?? organizationId
    await page.getByLabel('Organization').click()
    await page.getByRole('option', { name: organizationName, exact: true }).click()
    await page.getByRole('button', { name: 'Run dry run' }).click()
    const dryRun = page.getByTestId('data-exit-dry-run')
    await expect(dryRun.getByRole('table')).toBeVisible({ timeout: 60_000 })
    await expect(page.getByTestId('data-exit-dry-run-records')).not.toHaveText('0')

    const after = await apiRequest(request, 'GET', '/api/data_exit/runs?pageSize=1', { token })
    expect(((await after.json()) as { total: number }).total).toBe(runsBefore)
    } finally {
      await deleteDictionary(request, token, dictionaryId)
    }
  })
})
