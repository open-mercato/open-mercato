import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext, type BrowserContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { createCompanyFixture, deleteEntityIfExists } from '@open-mercato/core/helpers/integration/crmFixtures'
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createMinimalRoleUser, createMultiOrgAdmin } from '@open-mercato/core/helpers/integration/scopedActorFixtures'
import { EUDR_RISK_CRITERIA_KEYS } from '../lib/reference-data'
import { setRoleAclFeatures } from '@open-mercato/core/helpers/integration/authFixtures'
import { ALL_ORGANIZATIONS_COOKIE_VALUE } from '@open-mercato/core/modules/directory/constants'

export const integrationMeta = { dependsOnModules: ['eudr', 'customers'] }

async function createMitigationRowFixture(request: APIRequestContext) {
  const token = await getAuthToken(request, 'admin')
  const stamp = randomUUID()
  const created: Array<{ path: string; id: string }> = []

  async function create(resource: string, data: Record<string, unknown>) {
    const path = '/api/eudr/' + resource
    const response = await apiRequest(request, 'POST', path, { token, data })
    expect(response.status(), path).toBe(201)
    const id = expectId((await readJsonSafe<{ id?: string }>(response))?.id, path)
    created.unshift({ path, id })
    return id
  }

  async function readAction(id: string) {
    const response = await apiRequest(request, 'GET', '/api/eudr/mitigation-actions?id=' + id, { token })
    expect(response.status()).toBe(200)
    const body = await readJsonSafe<{ items: Array<Record<string, unknown>> }>(response)
    expect(body?.items).toHaveLength(1)
    return body!.items[0]
  }

  try {
    const statementId = await create('statements', { title: `TC-EUDR-025 ${stamp}`, commodity: 'cocoa', quantityKg: 1 })
    const riskId = await create('risk-assessments', { statementId, criteria: {}, conclusion: 'non_negligible' })
    const title = `  Mitigation ${stamp}  `
    const actionId = await create('mitigation-actions', {
      riskAssessmentId: riskId, title, description: '  Preserve the original description  ',
      actionType: 'request_documents', notes: 'Original notes', dueDate: '2026-12-22',
    })
    return { token, stamp, riskId, title, actionId, readAction, cleanup }
  } catch (error) {
    await cleanup()
    throw error
  }

  async function cleanup() {
    for (const { path, id } of created) await deleteEntityIfExists(request, token, path, id)
  }
}

test('TC-EUDR-025 mitigation row edits preserve untouched values and clear optional fields', async ({ page, request }) => {
  const fixture = await createMitigationRowFixture(request)
  const { actionId, riskId, stamp, title, readAction } = fixture
  try {
    const before = await readAction(actionId)
    await login(page, 'admin')
    await page.goto('/backend/eudr/risk-assessments/' + riskId)
    const row = page.getByRole('row').filter({ hasText: stamp }).last()
    await row.click()
    const dialog = page.getByRole('dialog', { name: 'Edit mitigation action', exact: true })
    await expect(dialog.getByRole('textbox', { name: 'Title *', exact: true })).toHaveValue(title)
    await expect(dialog.getByRole('textbox', { name: 'Notes', exact: true })).toHaveValue('Original notes')
    await dialog.getByRole('textbox', { name: 'Notes', exact: true }).fill('Edited notes')
    await dialog.getByRole('textbox', { name: 'Notes', exact: true }).press('Control+Enter')
    await expect(dialog).toBeHidden()
    const edited = await readAction(actionId)
    expect(edited).toEqual({ ...before, notes: 'Edited notes', updatedAt: expect.any(String) })

    await page.reload()
    await row.click()
    await dialog.getByRole('textbox', { name: 'Description', exact: true }).fill('')
    await dialog.getByRole('textbox', { name: 'Description', exact: true }).press('Control+Enter')
    await expect(dialog).toBeHidden()
    const cleared = await readAction(actionId)
    expect(cleared).toEqual({ ...edited, description: null, updatedAt: expect.any(String) })

    await page.reload()
    await row.click()
    await expect(dialog.getByRole('textbox', { name: 'Notes', exact: true })).toHaveValue('Edited notes')
    await dialog.getByRole('textbox', { name: 'Notes', exact: true }).fill('')
    await dialog.getByRole('textbox', { name: 'Notes', exact: true }).press('Control+Enter')
    await expect(dialog).toBeHidden()
    const emptied = await readAction(actionId)
    expect(emptied).toEqual({ ...cleared, notes: null, updatedAt: expect.any(String) })
  } finally {
    await fixture.cleanup()
  }
})

test('TC-EUDR-025 mitigation row edits refuse stale saves from another actor', async ({ browser, page, request }) => {
  const fixture = await createMitigationRowFixture(request)
  const { actionId, riskId, stamp, readAction } = fixture
  let secondActor: Awaited<ReturnType<typeof createMinimalRoleUser>> | null = null
  let secondContext: BrowserContext | null = null
  try {
    secondActor = await createMinimalRoleUser(request, { label: 'eudr-mitigation-editor', features: ['eudr.*'] })
    const before = await readAction(actionId)
    await login(page, 'admin')
    await page.goto('/backend/eudr/risk-assessments/' + riskId)
    await page.getByRole('row').filter({ hasText: stamp }).last().click()
    const dialog = page.getByRole('dialog', { name: 'Edit mitigation action', exact: true })
    await dialog.getByRole('textbox', { name: 'Notes', exact: true }).fill('Stale draft notes')
    secondContext = await browser.newContext({ baseURL: process.env.BASE_URL })
    const secondPage = await secondContext.newPage()
    await secondActor.openSession(secondPage)
    await secondPage.goto('/backend/eudr/risk-assessments/' + riskId)
    await secondPage.getByRole('row').filter({ hasText: stamp }).last().click()
    const secondDialog = secondPage.getByRole('dialog', { name: 'Edit mitigation action', exact: true })
    await secondDialog.getByRole('textbox', { name: 'Notes', exact: true }).fill('Other actor notes')
    await secondDialog.getByRole('textbox', { name: 'Notes', exact: true }).press('Control+Enter')
    await expect(secondDialog).toBeHidden()
    const concurrent = await readAction(actionId)
    expect(concurrent).toEqual({ ...before, notes: 'Other actor notes', updatedAt: expect.any(String) })
    const refused = page.waitForResponse((response) =>
      new URL(response.url()).pathname === '/api/eudr/mitigation-actions' && response.request().method() === 'PUT',
    )
    await dialog.getByRole('textbox', { name: 'Notes', exact: true }).press('Control+Enter')
    expect((await refused).status()).toBe(409)
    await expect(dialog.getByRole('textbox', { name: 'Notes', exact: true })).toHaveValue('Stale draft notes')
    expect(await readAction(actionId)).toEqual(concurrent)
  } finally {
    try {
      await secondContext?.close()
      await secondActor?.cleanup()
    } finally {
      await fixture.cleanup()
    }
  }
})

test('TC-EUDR-025 searches displayed names across selected and aggregate organization scopes', async ({ request }) => {
  const features = [
    'eudr.statements.view', 'eudr.statements.manage', 'eudr.plots.view', 'eudr.plots.manage',
    'eudr.submissions.view', 'eudr.submissions.manage', 'eudr.risk.view', 'eudr.risk.manage',
  ]
  const actor = await createMultiOrgAdmin(request, { label: 'eudr-list-search', features })
  const selectedOrgId = expectId(actor.otherOrgId, 'Scoped actor second organization')
  const stamp = randomUUID()
  const supplierName = `Supplier ${stamp}`
  const title = `TC-EUDR-025 ${stamp}`
  const created: Array<{ path: string; headers: Record<string, string>; token: string }> = []
  const scopeCleanup: Array<() => Promise<unknown>> = []

  async function seed(headers: Record<string, string>, token = actor.token) {
    async function create(resource: string, data: Record<string, unknown>) {
      const path = '/api/eudr/' + resource
      const response = await apiRequest(request, 'POST', path, { token, headers, data })
      expect(response.status(), path).toBe(201)
      const id = expectId((await readJsonSafe<{ id?: string }>(response))?.id, path)
      created.unshift({ path: path + '?id=' + id, headers, token })
      return id
    }

    const supplier = { supplierEntityId: randomUUID(), supplierSnapshot: { displayName: supplierName } }
    const statementId = await create('statements', { title, commodity: 'cocoa', quantityKg: 25 })
    const plot = {
      ...supplier, originCountry: 'GH', areaHa: 2,
      geometry: { type: 'Point', coordinates: [-1.611222, 6.711223] },
    }
    const firstPlotId = await create('plots', { ...plot, name: 'Ghana plot A' })
    const secondPlotId = await create('plots', { ...plot, name: 'Ghana plot B' })
    const evidenceId = await create('evidence-submissions', {
      ...supplier, statementId, commodity: 'cocoa', batchNumber: 'COCOA-BATCH',
    })
    const criteria = Object.fromEntries(EUDR_RISK_CRITERIA_KEYS.map(key => [key, { answer: 'no_concern' }]))
    const riskId = await create('risk-assessments', { statementId, criteria, conclusion: 'negligible' })
    return { firstPlotId, secondPlotId, evidenceId, riskId }
  }

  try {
    const home = await seed({ Cookie: `om_selected_org=${actor.homeOrgId}` })
    const selected = await seed(actor.selectedOrgHeaders)
    for (const [resource, search, page, id, total] of [
      ['plots', supplierName, 1, selected.firstPlotId, 2],
      ['plots', supplierName, 2, selected.secondPlotId, 2],
      ['evidence-submissions', supplierName, 1, selected.evidenceId, 1],
      ['risk-assessments', title, 1, selected.riskId, 1],
    ] as const) {
      const params = new URLSearchParams({ search, page: String(page), pageSize: '1' })
      if (resource === 'plots') {
        params.set('sortField', 'name')
        params.set('sortDir', 'asc')
      }
      const response = await apiRequest(request, 'GET', `/api/eudr/${resource}?${params}`, {
        token: actor.token, headers: actor.selectedOrgHeaders,
      })
      expect(response.status(), resource).toBe(200)
      const body = await readJsonSafe<{ items: Array<{ id: string }>; total: number }>(response)
      expect(body?.total, resource).toBe(total)
      expect(body?.items.map(item => item.id), resource).toEqual([id])
    }

    const superadminToken = await getAuthToken(request, 'superadmin')
    const tenantResponse = await apiRequest(request, 'POST', '/api/directory/tenants', {
      token: superadminToken, data: { name: `TC-EUDR-025 foreign ${stamp}` },
    })
    expect(tenantResponse.status()).toBe(201)
    const foreignTenantId = expectId((await readJsonSafe<{ id?: string }>(tenantResponse))?.id, 'Foreign tenant')
    scopeCleanup.unshift(() => apiRequest(request, 'DELETE', '/api/directory/tenants?id=' + foreignTenantId, { token: superadminToken }))
    const foreignTenantHeaders = { Cookie: `om_selected_tenant=${foreignTenantId}` }
    const organizationResponse = await apiRequest(request, 'POST', '/api/directory/organizations', {
      token: superadminToken, headers: foreignTenantHeaders, data: { tenantId: foreignTenantId, name: `Foreign ${stamp}` },
    })
    expect(organizationResponse.status()).toBe(201)
    const foreignOrgId = expectId((await readJsonSafe<{ id?: string }>(organizationResponse))?.id, 'Foreign organization')
    scopeCleanup.unshift(() => apiRequest(request, 'DELETE', '/api/directory/organizations', {
      token: superadminToken, headers: foreignTenantHeaders, data: { id: foreignOrgId },
    }))
    const foreignHeaders = { Cookie: `om_selected_tenant=${foreignTenantId}; om_selected_org=${foreignOrgId}` }
    const foreign = await seed(foreignHeaders, superadminToken)
    await setRoleAclFeatures(request, superadminToken, { roleId: actor.roleId, features, organizations: null })
    const allHeaders = { Cookie: `om_selected_org=${ALL_ORGANIZATIONS_COOKIE_VALUE}` }
    const switcher = await apiRequest(request, 'GET', '/api/directory/organization-switcher', { token: actor.token, headers: allHeaders })
    expect(switcher.status()).toBe(200)
    expect(await readJsonSafe(switcher)).toMatchObject({ isSuperAdmin: false, canViewAllOrganizations: true })

    for (const [resource, search, homeIds, selectedIds, foreignIds] of [
      ['plots', supplierName, [home.firstPlotId, home.secondPlotId], [selected.firstPlotId, selected.secondPlotId], [foreign.firstPlotId, foreign.secondPlotId]],
      ['evidence-submissions', supplierName, [home.evidenceId], [selected.evidenceId], [foreign.evidenceId]],
      ['risk-assessments', title, [home.riskId], [selected.riskId], [foreign.riskId]],
    ] as const) {
      const expectedIds = [...homeIds, ...selectedIds]
      const seen: string[] = []
      for (let page = 1; page <= expectedIds.length; page++) {
        const params = new URLSearchParams({ search, page: String(page), pageSize: '1' })
        const response = await apiRequest(request, 'GET', `/api/eudr/${resource}?${params}`, { token: actor.token, headers: allHeaders })
        expect(response.status(), resource).toBe(200)
        const body = await readJsonSafe<{ items: Array<{ id: string }>; total: number }>(response)
        expect(body?.total, resource).toBe(expectedIds.length)
        expect(body?.items, resource).toHaveLength(1)
        seen.push(body!.items[0].id)
      }
      expect([...new Set(seen)].sort(), resource).toEqual(expectedIds.sort())
      for (const [ids, headers] of [
        [homeIds, { Cookie: `om_selected_org=${actor.homeOrgId}` }],
        [selectedIds, actor.selectedOrgHeaders],
      ] as const) {
        for (const id of ids) {
          const detailPath = `/api/eudr/${resource}?id=${id}`
          const scoped = await apiRequest(request, 'GET', detailPath, { token: actor.token, headers })
          const aggregate = await apiRequest(request, 'GET', detailPath, { token: actor.token, headers: allHeaders })
          expect(scoped.status()).toBe(200)
          expect(aggregate.status()).toBe(200)
          const scopedBody = await readJsonSafe<{ items: Array<Record<string, unknown>> }>(scoped)
          const aggregateBody = await readJsonSafe<{ items: Array<Record<string, unknown>> }>(aggregate)
          expect(scopedBody?.items).toHaveLength(1)
          expect(aggregateBody?.items).toEqual(scopedBody?.items)
          if (resource === 'plots') expect(aggregateBody?.items[0].geometry).toEqual({ type: 'Point', coordinates: [-1.611222, 6.711223] })
          if (resource === 'risk-assessments') expect(aggregateBody?.items[0].statementTitle).toBe(title)
        }
      }
      const foreignPositive = await apiRequest(request, 'GET', `/api/eudr/${resource}?search=${encodeURIComponent(search)}`, { token: superadminToken, headers: foreignHeaders })
      expect(foreignPositive.status()).toBe(200)
      expect((await readJsonSafe<{ items: Array<{ id: string }> }>(foreignPositive))?.items.map(item => item.id).sort()).toEqual([...foreignIds].sort())
      for (const id of foreignIds) {
        const denied = await apiRequest(request, 'GET', `/api/eudr/${resource}?id=${id}`, { token: actor.token, headers: allHeaders })
        expect(denied.status()).toBe(200)
        expect(await readJsonSafe(denied)).toMatchObject({ items: [], total: 0 })
      }
    }
    await setRoleAclFeatures(request, superadminToken, { roleId: actor.roleId, features, organizations: [] })
    for (const resource of ['plots', 'evidence-submissions', 'risk-assessments']) {
      const denied = await apiRequest(request, 'GET', `/api/eudr/${resource}?search=${encodeURIComponent(resource === 'risk-assessments' ? title : supplierName)}`, { token: actor.token, headers: allHeaders })
      expect([200, 403], resource).toContain(denied.status())
      if (denied.status() === 200) expect(await readJsonSafe(denied)).toMatchObject({ items: [], total: 0 })
    }
  } finally {
    try {
      const cleanupToken = await getAuthToken(request, 'superadmin')
      await setRoleAclFeatures(request, cleanupToken, { roleId: actor.roleId, features, organizations: [actor.homeOrgId, selectedOrgId] })
      for (const { path, headers, token } of created) {
        await apiRequest(request, 'DELETE', path, { token, headers })
      }
    } finally {
      try {
        for (const remove of scopeCleanup) await remove()
      } finally {
        await actor.cleanup()
      }
    }
  }
})

test('TC-EUDR-025 guards unsaved draft edits', async ({ page, request }) => {
  const token = await getAuthToken(request, 'admin')
  const path = '/api/eudr/statements'
  const response = await apiRequest(request, 'POST', path, {
    token, data: { title: `TC-EUDR-025 ${randomUUID()}`, commodity: 'cocoa', quantityKg: 25 },
  })
  expect(response.status()).toBe(201)
  const statementId = expectId((await readJsonSafe<{ id?: string }>(response))?.id, path)
  try {
    await login(page, 'admin')
    await page.goto('/backend/eudr/statements/' + statementId)
    const archive = page.getByRole('button', { name: 'Archive', exact: true })
    await expect(archive).toBeEnabled()
    await page.locator('[data-crud-field-id="quantityKg"] input').first().fill('42')
    await expect(archive).toBeDisabled()
    await expect(page.getByRole('button', { name: 'Submit', exact: true })).toBeDisabled()
    await expect(page.getByText('Save or undo your edits before changing the statement status.')).toBeVisible()
    await page.getByRole('button', { name: 'Add referenced statement' }).click()
    const verification = page.locator('[data-crud-field-id="referencedStatements"] input').nth(1)
    await verification.fill('QA-REVIEW-42')
    await page.getByRole('button', { name: 'Save statement', exact: true }).first().click()
    await expect(verification).toHaveValue('QA-REVIEW-42')
    await expect(page.getByText('Rows without a reference number will be rejected when saving.')).toHaveCount(2)
    const saved = await apiRequest(request, 'GET', '/api/eudr/statements?id=' + statementId, { token })
    const draft = await readJsonSafe<{ items: Array<{ quantityKg: string | number }> }>(saved)
    expect(Number(draft?.items[0]?.quantityKg)).toBe(25)
  } finally {
    await deleteEntityIfExists(request, token, path, statementId)
  }
})

test('TC-EUDR-025 keeps the evidence form intact when creating a plot', async ({ page, request }) => {
  const token = await getAuthToken(request, 'admin')
  const stamp = randomUUID()
  const supplierName = `TC-EUDR-025 Supplier ${stamp}`
  const supplierId = await createCompanyFixture(request, token, supplierName)
  const name = `TC-EUDR-025 Plot ${stamp}`
  const plotsPath = '/api/eudr/plots'
  try {
    await login(page, 'admin')
    await page.goto('/backend/eudr/evidence-submissions/create')
    await page.getByRole('combobox', { name: /Supplier/ }).fill(supplierName)
    await page.getByRole('option').filter({ hasText: supplierName }).click()
    const batch = page.getByRole('textbox', { name: 'Batch number' })
    await batch.fill(stamp)
    await page.getByRole('combobox', { name: /Origin country/ }).fill('Ghana')
    await page.getByRole('option', { name: 'Ghana (GH)', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: 'Create plot' })
    const open = page.locator('main').getByRole('button', { name: 'Create plot', exact: true })
    await open.press('Enter')
    await expect(dialog.getByRole('group', { name: /Supplier/ })).toContainText(supplierName)
    await expect(dialog.getByRole('combobox', { name: /Origin country/ })).toHaveValue('Ghana (GH)')
    await page.keyboard.press('Escape')
    await expect(dialog).toBeHidden()
    await expect(open).toBeFocused()
    await open.press('Enter')
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).first().click()
    await expect(open).toBeFocused()
    await expect(batch).toHaveValue(stamp)
    await open.press('Enter')
    await dialog.getByRole('textbox', { name: /^Name/ }).fill(name)
    await dialog.getByRole('button', { name: 'Paste JSON' }).click()
    await dialog.getByPlaceholder('Paste GeoJSON geometry').fill(JSON.stringify({
      type: 'Point', coordinates: [-1.611222, 6.711223],
    }))
    const area = dialog.getByRole('textbox', { name: /Area/ })
    await area.pressSequentially('0,3')
    await expect(area).toHaveValue('0,3')
    await area.press('Control+Enter')
    await expect(dialog).toBeHidden()
    await expect(open).toBeFocused()
    await expect(page).toHaveURL(/evidence-submissions\/create$/)
    await expect(batch).toHaveValue(stamp)
    await expect(page.locator('[data-crud-field-id="plotIds"]').getByText(name, { exact: true }).first()).toBeVisible()
    const saved = await apiRequest(request, 'GET', plotsPath + '?supplierEntityId=' + supplierId, { token })
    const plots = await readJsonSafe<{ items: Array<{ name: string; areaHa: string | number }> }>(saved)
    expect(plots?.items).toHaveLength(1)
    expect(plots?.items[0]?.name).toBe(name)
    expect(Number(plots?.items[0]?.areaHa)).toBe(0.3)
  } finally {
    const response = await apiRequest(request, 'GET', plotsPath + '?supplierEntityId=' + supplierId, { token })
    const plots = await readJsonSafe<{ items: Array<{ id: string; name: string }> }>(response)
    for (const plot of plots?.items ?? []) {
      if (plot.name === name) await apiRequest(request, 'DELETE', plotsPath + '?id=' + plot.id, { token })
    }
    await deleteEntityIfExists(request, token, '/api/customers/companies', supplierId)
  }
})

test('TC-EUDR-025 keeps the searched supplier name on the active filter even without matching plots', async ({ page, request }) => {
  const token = await getAuthToken(request, 'admin')
  const supplierName = `Zulu TC-EUDR-025 ${randomUUID()}`
  const supplierId = await createCompanyFixture(request, token, supplierName)
  try {
    await login(page, 'admin')
    await page.goto('/backend/eudr/plots')
    const chip = page.getByRole('button', { name: `Supplier: ${supplierName}` })
    for (const attempt of [1, 2]) {
      await test.step(`Apply supplier filter ${attempt}`, async () => {
        await page.getByRole('button', { name: 'Filters', exact: true }).click()
        const searched = page.waitForResponse((response) => {
          const url = new URL(response.url())
          return url.pathname === '/api/customers/companies' && url.searchParams.get('search') === supplierName
        })
        await page.getByPlaceholder('Search suppliers').fill(supplierName)
        expect((await searched).ok()).toBe(true)
        await page.getByRole('option').filter({ hasText: supplierName }).click()
        const filtered = page.waitForResponse((response) => {
          const url = new URL(response.url())
          return url.pathname === '/api/eudr/plots' && url.searchParams.get('supplierEntityId') === supplierId
        })
        await page.getByRole('button', { name: 'Apply', exact: true }).first().click()
        expect((await filtered).ok()).toBe(true)
        await expect(chip).toBeVisible()
        await chip.click()
        await expect(chip).toBeHidden()
      })
    }
  } finally {
    await deleteEntityIfExists(request, token, '/api/customers/companies', supplierId)
  }
})
