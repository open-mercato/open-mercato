import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { createOrganizationFixture, deleteOrganizationIfExists } from '@open-mercato/core/helpers/integration/authFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { deleteGeneralEntityIfExists, expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { attachRequestCost, createDictionary, deleteDictionary, createExportOrganization, removeFixtures } from './helpers/dataExit'

export const integrationMeta = { dependsOnModules: ['dictionaries'] }

test('TC-DATAEXIT-003: estimates an export and reloads organization choices when the tenant changes', async ({ page, request }, testInfo) => {
  expect(process.env.DATABASE_URL?.trim(), 'The integration runner must provide its database').toBeTruthy()
  const token = await getAuthToken(request, 'superadmin')
  const organization = await createExportOrganization(request, token)
  const cleanup: Array<() => Promise<unknown>> = [organization.remove]
  try {
    const dictionaryId = await createDictionary(request, token, organization.id)
    cleanup.unshift(() => deleteDictionary(request, token, organization.id, dictionaryId))
    const tenantName = `QA Data Exit Tenant ${randomUUID()}`
    const tenantResponse = await apiRequest(request, 'POST', '/api/directory/tenants', { token, data: { name: tenantName } })
    expect(tenantResponse.status()).toBe(201)
    const tenantId = expectId((await readJsonSafe<{ id?: string }>(tenantResponse))?.id, 'Tenant creation must return an ID')
    cleanup.unshift(() => deleteGeneralEntityIfExists(request, token, '/api/directory/tenants', tenantId))
    const foreignName = `QA Data Exit Organization ${randomUUID()}`
    const foreignOrgId = await createOrganizationFixture(request, token, { tenantId, name: foreignName })
    cleanup.unshift(() => deleteOrganizationIfExists(request, token, foreignOrgId))

    const requestEstimate = () => apiRequest(request, 'POST', '/api/data_exit/estimate', {
      token,
      data: { organizationId: organization.id, includeFiles: false, moduleIds: ['dictionaries'] },
    })
    expect((await requestEstimate()).status()).toBe(200)
    const estimate = await requestEstimate()
    expect(estimate.status()).toBe(200)
    const estimateCost = await attachRequestCost(testInfo, estimate, 'estimate')
    if (estimateCost) expect(estimateCost.schemaProbes).toBe(0)
    const body = await readJsonSafe<{ modules: Array<{ moduleId: string }>; totals: { records: number }; estimatedParts: number }>(estimate)
    expect(body?.modules.length).toBeGreaterThan(0)
    expect(body?.modules.every((entry) => entry.moduleId === 'dictionaries')).toBe(true)
    expect(body?.totals.records).toBeGreaterThan(0)
    expect(body?.estimatedParts).toBeGreaterThanOrEqual(1)

    await login(page, 'superadmin')
    await page.goto('/backend/config/data-exit/new', { waitUntil: 'domcontentloaded' })
    await expect(page.getByRole('heading', { name: 'New data exit' })).toBeVisible()
    const dryRun = page.getByTestId('data-exit-dry-run')
    const selectOrganization = async (name: string) => {
      await page.getByLabel('Organization', { exact: true }).click()
      await page.getByRole('option', { name, exact: true }).click()
    }

    await selectOrganization(organization.name)
    await page.getByRole('button', { name: 'Run dry run' }).click()
    await expect(dryRun.getByRole('table')).toBeVisible()
    await expect(page.getByTestId('data-exit-dry-run-records')).not.toHaveText('0')

    await page.getByRole('combobox', { name: 'Tenant', exact: true }).click()
    await page.getByRole('option', { name: tenantName, exact: true }).click()
    await expect(dryRun.getByRole('table')).toHaveCount(0)
    await selectOrganization(foreignName)
    const estimateResponse = page.waitForResponse((response) =>
      response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/data_exit/estimate',
    )
    await page.getByRole('button', { name: 'Run dry run' }).click()
    const foreignEstimate = await estimateResponse
    expect(foreignEstimate.status()).toBe(200)
    expect(foreignEstimate.request().postDataJSON()).toMatchObject({ tenantId, organizationId: foreignOrgId })
    await expect(dryRun.getByRole('table')).toBeVisible()

    const runs = await withClient((client) => client.query(
      'select id from data_exit_runs where organization_id in ($1, $2)',
      [organization.id, foreignOrgId],
    ))
    expect(runs.rows).toHaveLength(0)
  } finally {
    await removeFixtures(cleanup)
  }
})
