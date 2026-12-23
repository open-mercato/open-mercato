import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { createCompanyFixture, deleteEntityIfExists } from '@open-mercato/core/helpers/integration/crmFixtures'
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createMultiOrgAdmin } from '@open-mercato/core/helpers/integration/scopedActorFixtures'
import { EUDR_RISK_CRITERIA_KEYS } from '../lib/reference-data'

export const integrationMeta = { dependsOnModules: ['eudr', 'customers'] }

test('TC-EUDR-025 searches displayed names within the selected organization', async ({ request }) => {
  const actor = await createMultiOrgAdmin(request, {
    label: 'eudr-list-search',
    features: [
      'eudr.statements.view', 'eudr.statements.manage', 'eudr.plots.view', 'eudr.plots.manage',
      'eudr.submissions.view', 'eudr.submissions.manage', 'eudr.risk.view', 'eudr.risk.manage',
    ],
  })
  const stamp = randomUUID()
  const supplierName = `Supplier ${stamp}`
  const title = `TC-EUDR-025 ${stamp}`
  const created: Array<{ path: string; headers: Record<string, string> }> = []

  async function seed(headers: Record<string, string>) {
    async function create(resource: string, data: Record<string, unknown>) {
      const path = '/api/eudr/' + resource
      const response = await apiRequest(request, 'POST', path, { token: actor.token, headers, data })
      expect(response.status(), path).toBe(201)
      const id = expectId((await readJsonSafe<{ id?: string }>(response))?.id, path)
      created.unshift({ path: path + '?id=' + id, headers })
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
    await seed({ Cookie: `om_selected_org=${actor.homeOrgId}` })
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
  } finally {
    try {
      for (const { path, headers } of created) {
        await apiRequest(request, 'DELETE', path, { token: actor.token, headers })
      }
    } finally {
      await actor.cleanup()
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
    await open.click()
    await expect(dialog.getByRole('group', { name: /Supplier/ })).toContainText(supplierName)
    await expect(dialog.getByRole('combobox', { name: /Origin country/ })).toHaveValue('Ghana (GH)')
    await page.keyboard.press('Escape')
    await expect(dialog).toBeHidden()
    await expect(batch).toHaveValue(stamp)
    await open.click()
    await dialog.getByRole('textbox', { name: /^Name/ }).fill(name)
    await dialog.getByRole('button', { name: 'Paste JSON' }).click()
    await dialog.getByPlaceholder('Paste GeoJSON geometry').fill(JSON.stringify({
      type: 'Point', coordinates: [-1.611222, 6.711223],
    }))
    await dialog.getByRole('spinbutton', { name: /Area/ }).fill('2')
    await dialog.getByRole('button', { name: 'Create plot', exact: true }).click()
    await expect(dialog).toBeHidden()
    await expect(page).toHaveURL(/evidence-submissions\/create$/)
    await expect(batch).toHaveValue(stamp)
    await expect(page.locator('[data-crud-field-id="plotIds"]').getByText(name, { exact: true }).first()).toBeVisible()
  } finally {
    const response = await apiRequest(request, 'GET', plotsPath + '?supplierEntityId=' + supplierId, { token })
    const plots = await readJsonSafe<{ items: Array<{ id: string; name: string }> }>(response)
    for (const plot of plots?.items ?? []) {
      if (plot.name === name) await apiRequest(request, 'DELETE', plotsPath + '?id=' + plot.id, { token })
    }
    await deleteEntityIfExists(request, token, '/api/customers/companies', supplierId)
  }
})
