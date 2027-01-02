import { randomUUID } from 'node:crypto'
import { expect, test, type Request } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { createOrganizationFixture } from '@open-mercato/core/helpers/integration/authFixtures'
import {
  createCompanyFixture,
  createPersonFixture,
  deleteEntityIfExists,
} from '@open-mercato/core/helpers/integration/crmFixtures'
import { getTokenContext } from '@open-mercato/core/helpers/integration/generalFixtures'
import { authenticateCrm } from './helpers/umesFixtures'

export const integrationMeta = { dependsOnModules: ['customers', 'directory', 'entities', 'query_index'] }

const tables = [
  { path: 'people', profile: 'customers:customer_person_profile' },
  { path: 'companies', profile: 'customers:customer_company_profile' },
] as const

function isDefinitionRead(url: URL, profile: string): boolean {
  const ids = url.searchParams.getAll('entityId')
  return url.pathname === '/api/entities/definitions'
    && !url.searchParams.has('fieldset')
    && ids.length === 2
    && ids.includes('customers:customer_entity')
    && ids.includes(profile)
}

test.use({ locale: 'en-US' })

test.describe('TC-CRM-11926: list custom-field definition requests', () => {
  for (const table of tables) {
    test(`${table.path} shares the same definition read on entry and sort`, async ({ page, request }) => {
      const token = await authenticateCrm(page, request)
      const marker = `CrmFields${randomUUID().replaceAll('-', '')}`
      const api = `/api/customers/${table.path}`
      const id = table.path === 'people'
        ? await createPersonFixture(request, token, { displayName: marker, firstName: marker, lastName: 'QA' })
        : await createCompanyFixture(request, token, marker)
      const sameDefinitionKey = (outgoing: Request) => outgoing.method() === 'GET'
        && isDefinitionRead(new URL(outgoing.url()), table.profile)
      const calls: string[] = []
      const capture = (outgoing: Request) => {
        if (sameDefinitionKey(outgoing)) calls.push(outgoing.url())
      }
      page.on('request', capture)

      try {
        const definitionsLoaded = page.waitForResponse((response) => sameDefinitionKey(response.request()) && response.ok())
        await page.goto(`/backend/customers/${table.path}?search=${encodeURIComponent(marker)}`)
        await (await definitionsLoaded).finished()
        const row = page.getByRole('row').filter({ hasText: marker })
        await expect(row).toBeVisible()

        const sorted = page.waitForResponse((response) => {
          const url = new URL(response.url())
          return url.pathname === api && url.searchParams.get('sortField') === 'createdAt' && response.ok()
        })
        const created = page.getByRole('button', { name: 'Created', exact: true })
        await created.scrollIntoViewIfNeeded()
        await created.click()
        await (await sorted).finished()
        await expect(row).toBeVisible()
        expect(calls).toHaveLength(1)
      } finally {
        page.off('request', capture)
        await deleteEntityIfExists(request, token, api, id)
      }
    })
  }

  test('Companies shows the matching row while custom-field definitions are pending', async ({ page, request }) => {
    const token = await authenticateCrm(page, request)
    const marker = `CrmPendingFields${randomUUID().replaceAll('-', '')}`
    const switcher = await apiRequest(request, 'GET', '/api/directory/organization-switcher', { token })
    expect(switcher.ok()).toBeTruthy()
    const { items, selectedId, tenantId } = await switcher.json() as {
      items: Array<{ id: string; selectable: boolean }>
      selectedId: string | null
      tenantId: string
    }
    const organizationId = selectedId ?? items.find((item) => item.selectable)?.id
    expect(organizationId).toBeTruthy()
    const create = await apiRequest(request, 'POST', '/api/customers/companies', {
      token,
      data: { displayName: marker, organizationId, tenantId },
    })
    expect(create.status()).toBe(201)
    const { id } = await create.json() as { id: string }
    const releaseDefinitions = Promise.withResolvers<void>()
    const matchesDefinitions = (url: URL) => isDefinitionRead(url, 'customers:customer_company_profile')

    try {
      await page.route(matchesDefinitions, async (route) => {
        await releaseDefinitions.promise
        await route.continue()
      })
      const definitionsRequested = page.waitForRequest((req) => matchesDefinitions(new URL(req.url())))
      await page.goto(`/backend/customers/companies?search=${encodeURIComponent(marker)}`, { waitUntil: 'domcontentloaded' })
      await definitionsRequested
      const row = page.getByRole('row').filter({ hasText: marker })
      await expect(row).toBeVisible()

      const definitionsLoaded = page.waitForResponse((response) => matchesDefinitions(new URL(response.url())) && response.ok())
      releaseDefinitions.resolve()
      await (await definitionsLoaded).finished()
      await expect(row).toBeVisible()
    } finally {
      releaseDefinitions.resolve()
      await deleteEntityIfExists(request, token, '/api/customers/companies', id)
    }
  })

  test('Companies displays a failed list read and recovers after refresh', async ({ page, request }) => {
    const token = await authenticateCrm(page, request)
    const marker = `CrmError${randomUUID().replaceAll('-', '')}`
    const id = await createCompanyFixture(request, token, marker)
    const message = 'Company list temporarily unavailable'
    await page.route((url) => url.pathname === '/api/customers/companies', async (route) => {
      await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: message }) })
    }, { times: 1 })

    try {
      await page.goto(`/backend/customers/companies?search=${encodeURIComponent(marker)}`)
      const errorRow = page.getByRole('row').filter({ hasText: message })
      await expect(errorRow).toBeVisible()
      await expect(page.getByRole('row').filter({ hasText: marker })).toHaveCount(0)

      const recovered = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/customers/companies'
        && response.request().method() === 'GET' && response.ok())
      await page.getByRole('button', { name: 'Refresh', exact: true }).click()
      await (await recovered).finished()
      await expect(errorRow).toHaveCount(0)
      await page.getByPlaceholder('Search by name, email, phone…').fill(marker)
      await expect(page.getByRole('row').filter({ hasText: marker })).toBeVisible()
    } finally {
      await deleteEntityIfExists(request, token, '/api/customers/companies', id)
    }
  })

  test('Companies keeps advanced filter options in the selected organization during a late refresh', async ({ page, request, baseURL }) => {
    test.setTimeout(90_000)
    if (!baseURL) throw new Error('[internal] A base URL is required for the organization selector cookies')

    const token = await getAuthToken(request, 'superadmin')
    const { tenantId } = getTokenContext(await getAuthToken(request, 'admin'))
    expect(tenantId).toBeTruthy()

    const marker = `CrmScope${randomUUID().replaceAll('-', '').slice(0, 12)}`
    const profile = 'customers:customer_company_profile'
    const definitions = '/api/entities/definitions'
    const companies = '/api/customers/companies'
    const fieldKey = marker.toLowerCase()
    const scopeFixtures: Array<{ id: string; cookie: string; companyId?: string }> = []
    const allowOldResponse = Promise.withResolvers<void>()
    const isCompanyDefinition = (url: URL) => isDefinitionRead(url, profile)

    async function createScope(label: string) {
      const name = `${marker} organization ${label}`
      const id = await createOrganizationFixture(request, token, { name, tenantId })
      const scope: (typeof scopeFixtures)[number] = { id, cookie: `om_selected_tenant=${tenantId}; om_selected_org=${id}` }
      scopeFixtures.push(scope)
      const headers = { Cookie: scope.cookie }
      const fieldLabel = `${marker} field ${label}`
      const optionLabel = `${marker} option ${label}`
      const companyName = `${marker} company ${label}`

      const definition = await apiRequest(request, 'POST', definitions, {
        token, headers,
        data: {
          entityId: profile,
          key: fieldKey,
          kind: 'select',
          configJson: { label: fieldLabel, options: [optionLabel], filterable: true },
        },
      })
      expect(definition.ok(), await definition.text()).toBeTruthy()
      const company = await apiRequest(request, 'POST', companies, { token, headers, data: { displayName: companyName } })
      expect(company.status(), await company.text()).toBe(201)
      scope.companyId = (await company.json() as { id: string }).id
      expect(scope.companyId).toBeTruthy()
      return { id, name, fieldLabel, optionLabel, companyName }
    }

    async function deleteFixture(path: string, options: { headers?: Record<string, string>; data?: unknown }) {
      try {
        const response = await apiRequest(request, 'DELETE', path, { token, ...options })
        expect.soft(response.ok() || response.status() === 404, `Cleanup DELETE ${path} returned ${response.status()}`).toBeTruthy()
      } catch (error) {
        expect.soft(error, `Cleanup DELETE ${path} failed`).toBeUndefined()
      }
    }

    try {
      const oldScope = await createScope('A')
      const newScope = await createScope('B')
      await login(page, 'superadmin')
      await page.context().addCookies([
        { name: 'om_selected_tenant', value: tenantId, url: baseURL },
        { name: 'om_selected_org', value: oldScope.id, url: baseURL },
      ])
      await page.goto(`/backend/customers/companies?search=${encodeURIComponent(marker)}`)
      const oldRow = page.getByRole('row').filter({ hasText: oldScope.companyName })
      const newRow = page.getByRole('row').filter({ hasText: newScope.companyName })
      const oldHeader = page.getByRole('columnheader', { name: new RegExp(oldScope.fieldLabel) })
      const newHeader = page.getByRole('columnheader', { name: new RegExp(newScope.fieldLabel) })
      await expect(oldRow).toBeVisible()
      await expect(oldHeader).toBeVisible()
      await expect(newRow).toHaveCount(0)

      const oldRefresh = Promise.withResolvers<{ request: Request; body: string }>()
      await page.route(isCompanyDefinition, async (route) => {
        // Fetch under the original authenticated browser scope before leaving it.
        const response = await route.fetch()
        oldRefresh.resolve({ request: route.request(), body: await response.text() })
        await allowOldResponse.promise
        await route.fulfill({ response })
      }, { times: 1 })
      await page.getByRole('button', { name: 'Refresh', exact: true }).click()
      const held = await oldRefresh.promise
      expect(held.body).toContain(oldScope.optionLabel)
      expect(held.body).not.toContain(newScope.optionLabel)

      const definitionsInNewScope = page.waitForResponse((response) => response.ok()
        && response.request().method() === 'GET' && isCompanyDefinition(new URL(response.url())))
      await page.getByRole('button', { name: `Organization: ${oldScope.name}`, exact: true }).click()
      await page.getByRole('button', { name: newScope.name, exact: true }).click()
      await expect(page.getByRole('button', { name: `Organization: ${newScope.name}`, exact: true })).toBeVisible()
      const newPayload = await (await definitionsInNewScope).text()
      expect(newPayload).toContain(newScope.optionLabel)
      expect(newPayload).not.toContain(oldScope.optionLabel)
      await expect(newHeader).toBeVisible()
      await expect(newRow).toBeVisible()
      await expect(oldHeader).toHaveCount(0)
      await expect(oldRow).toHaveCount(0)

      await page.getByTestId('advanced-filter-trigger').click()
      await page.getByTestId('advanced-filter-panel').getByRole('button', { name: 'Add condition', exact: true }).click()
      await page.getByPlaceholder('Search field…').fill(marker)
      await expect(page.getByRole('option', { name: oldScope.fieldLabel, exact: true })).toHaveCount(0)
      await page.getByRole('option', { name: newScope.fieldLabel, exact: true }).click()
      await page.getByRole('combobox', { name: 'Select value', exact: true }).click()
      const oldOption = page.getByRole('option', { name: oldScope.optionLabel, exact: true })
      const newOption = page.getByRole('option', { name: newScope.optionLabel, exact: true })
      await expect(newOption).toBeVisible()
      await expect(oldOption).toHaveCount(0)

      const lateResponse = page.waitForResponse((response) => response.request() === held.request)
      allowOldResponse.resolve()
      await (await lateResponse).finished()
      await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))

      await expect(newOption).toBeVisible()
      await expect(oldOption).toHaveCount(0)
      await page.keyboard.press('Escape')
      await expect(newHeader).toBeVisible()
      await expect(oldHeader).toHaveCount(0)
      await expect(newRow).toBeVisible()
      await expect(oldRow).toHaveCount(0)
    } finally {
      allowOldResponse.resolve()
      for (const scope of scopeFixtures) {
        const headers = { Cookie: scope.cookie }
        if (scope.companyId) {
          await deleteFixture(`${companies}?id=${scope.companyId}`, { headers })
        }
        await deleteFixture(definitions, { headers, data: { entityId: profile, key: fieldKey } })
        await deleteFixture('/api/directory/organizations', { data: { id: scope.id } })
      }
    }
  })
})
