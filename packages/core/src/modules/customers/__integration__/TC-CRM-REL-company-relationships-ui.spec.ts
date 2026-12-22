import { randomUUID } from 'node:crypto'
import { expect, test, type Page } from '@playwright/test'
import { login } from '@open-mercato/core/modules/core/__integration__/helpers/auth'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { createUserFixture, deleteUserIfExists } from '@open-mercato/core/helpers/integration/authFixtures'
import { customerTestPassword } from '@open-mercato/core/helpers/integration/customerAccountsFixtures'
import { deleteUserAclInDb, setUserAclInDb } from '@open-mercato/core/helpers/integration/dbFixtures'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  COMPANIES_PATH,
  LINK_TYPES_PATH,
  cleanupRelationshipFixtures,
  createCompany,
  createLink,
  createLinkType,
  deleteCompanies,
  readLinks,
} from './helpers/companyLinksFixtures'

/**
 * TC-CRM-REL-002, 007, 008, 009, 012 and 013 (UI): relationship types in settings and the
 * Relationships tab on the v2 company page.
 * Spec: .ai/specs/2026-10-26-crm-company-relationships.md
 *
 * Every fixture is created here and removed in `finally`.
 */

async function openRelationships(page: Page, companyId: string) {
  await page.goto(`/backend/customers/companies-v2/${companyId}?tab=relationships`)
  const section = page.getByTestId('company-links-section')
  await expect(section).toBeVisible({ timeout: 20_000 })
  return section
}

async function chooseRelationship(page: Page, options: { typeName: string; companyIs?: 'parent' | 'child'; relatedName: string }) {
  const dialog = page.getByTestId('company-link-dialog')
  await expect(dialog).toBeVisible({ timeout: 15_000 })
  await dialog.getByTestId('company-link-type').click()
  await page.getByRole('option', { name: options.typeName, exact: true }).click()
  if (options.companyIs) {
    const direction = dialog.getByTestId(`company-link-company-is-${options.companyIs}`)
    await expect(direction, 'no direction is preselected').toHaveAttribute('data-state', 'unchecked')
    await direction.click()
  }
  await dialog.getByRole('button', { name: /^Company(?:$|:)/ }).click()
  await page.getByRole('combobox', { name: 'Company' }).fill(options.relatedName)
  await page.getByRole('option', { name: options.relatedName, exact: true }).click()
  return dialog
}

async function openRowAction(page: Page, row: ReturnType<Page['getByRole']>, action: string) {
  await row.getByRole('button', { name: /Open actions/i }).click()
  await page.getByRole('menuitem', { name: action }).click()
}

async function readParent(page: Page, token: string, id: string): Promise<string | null> {
  const response = await apiRequest(page.request, 'GET', `${COMPANIES_PATH}/${id}`, { token })
  expect(response.status(), `read company ${id}`).toBe(200)
  const body = await readJsonSafe<{ parentCompanyId?: string | null }>(response)
  return body?.parentCompanyId ?? null
}

test.describe('TC-CRM-REL: company relationships UI', () => {
  test('TC-CRM-REL-002: create, edit and delete a relationship type in settings', async ({ page }) => {
    test.slow()
    const token = await getAuthToken(page.request, 'admin')
    const stamp = Date.now()
    const name = `QA Rel UI Franchise ${stamp}`
    const renamed = `QA Rel UI Network ${stamp}`
    try {
      await login(page, 'admin')
      await page.goto(`/backend/config/customers?linkTypesOrganizationId=${getTokenContext(token).organizationId}`)
      const settings = page.getByTestId('company-link-type-settings')
      await expect(settings).toBeVisible({ timeout: 20_000 })

      await settings.getByRole('button', { name: 'Add relationship type' }).click()
      const dialog = page.getByRole('dialog', { name: 'Add relationship type' })
      await dialog.getByLabel('Name').fill(name)
      await dialog.getByRole('radio', { name: 'Parent → child' }).click()
      await expect(dialog.getByRole('button', { name: 'Save' })).toBeDisabled()
      await dialog.getByLabel('Parent label').fill('Franchisor')
      await dialog.getByLabel('Child label').fill('Franchisee')
      await dialog.getByLabel('Name').press('ControlOrMeta+Enter')
      await expect(dialog).toBeHidden({ timeout: 15_000 })

      const row = settings.getByRole('row', { name: new RegExp(name) })
      await expect(row).toBeVisible({ timeout: 15_000 })
      await expect(row).toContainText('Franchisor / Franchisee')

      await settings.getByRole('button', { name: 'Add relationship type' }).click()
      const duplicateDialog = page.getByRole('dialog', { name: 'Add relationship type' })
      await duplicateDialog.getByLabel('Name').fill(name)
      await duplicateDialog.getByRole('button', { name: 'Save' }).click()
      await expect(duplicateDialog.getByText('A relationship type with this name already exists.')).toBeVisible({ timeout: 15_000 })
      await expect(duplicateDialog.getByLabel('Name')).toHaveAttribute('aria-invalid', 'true')
      await duplicateDialog.getByRole('button', { name: 'Cancel' }).click()
      await expect(duplicateDialog).toBeHidden({ timeout: 15_000 })

      await openRowAction(page, row, 'Edit')
      const editDialog = page.getByRole('dialog', { name: 'Edit relationship type' })
      await editDialog.getByLabel('Name').fill(renamed)
      await editDialog.getByRole('button', { name: 'Save' }).click()
      await expect(editDialog).toBeHidden({ timeout: 15_000 })
      const renamedRow = settings.getByRole('row', { name: new RegExp(renamed) })
      await expect(renamedRow).toBeVisible({ timeout: 15_000 })

      await openRowAction(page, renamedRow, 'Delete')
      await page.getByRole('alertdialog').getByRole('button', { name: 'Delete' }).click()
      await expect(renamedRow).toBeHidden({ timeout: 15_000 })
    } finally {
      const response = await apiRequest(page.request, 'GET', `${LINK_TYPES_PATH}?search=${stamp}&pageSize=100`, { token })
      const ids = ((await readJsonSafe<{ items?: Array<{ id: string }> }>(response))?.items ?? []).map((item) => item.id)
      await cleanupRelationshipFixtures(page.request, token, { companyIds: [], typeIds: ids })
    }
  })

  test('TC-CRM-REL-007/008/012: add, flip and remove a relationship without touching the corporate parent', async ({ page }) => {
    test.slow()
    const token = await getAuthToken(page.request, 'admin')
    const stamp = Date.now()
    const holdingName = `QA Rel UI Holding ${stamp}`
    const outletName = `QA Rel UI Outlet ${stamp}`
    const companyIds: Array<string | null> = []
    const typeIds: Array<string | null> = []
    try {
      const holding = await createCompany(page.request, token, holdingName)
      const outlet = await createCompany(page.request, token, outletName)
      companyIds.push(holding, outlet)
      const franchise = await createLinkType(page.request, token, {
        name: `QA Rel UI Franchise ${stamp}`,
        dependencyType: 'parent_child',
        parentLabel: 'Franchisor',
        childLabel: 'Franchisee',
      })
      typeIds.push(franchise)

      await login(page, 'admin')
      const section = await openRelationships(page, holding)
      await expect(section.getByText('No relationships yet')).toBeVisible({ timeout: 20_000 })

      await page.getByRole('button', { name: 'Add relationship' }).first().click()
      await expect(page.getByTestId('company-link-submit'), 'nothing can be saved before the choices are made').toBeDisabled()
      const dialog = await chooseRelationship(page, {
        typeName: `QA Rel UI Franchise ${stamp}`,
        companyIs: 'parent',
        relatedName: outletName,
      })
      await expect(dialog.getByTestId('company-link-summary')).toHaveText(`${holdingName} is the Franchisor of ${outletName}.`)
      await dialog.getByTestId('company-link-submit').click()
      await expect(dialog).toBeHidden({ timeout: 15_000 })

      const outletRow = section.getByRole('row', { name: new RegExp(outletName) })
      await expect(outletRow).toContainText('Franchisee', { timeout: 15_000 })
      expect((await readLinks(page.request, token, outlet)).items[0]).toMatchObject({ role: 'parent', label: 'Franchisor' })
      expect(await readParent(page, token, outlet), 'a descriptive relationship never writes the corporate parent').toBeNull()
      const hierarchy = await apiRequest(page.request, 'GET', `${COMPANIES_PATH}/${holding}/hierarchy`, { token })
      expect(await readJsonSafe<{ total?: number }>(hierarchy)).toMatchObject({ total: 0 })

      const desktopViewport = page.viewportSize()
      await page.setViewportSize({ width: 390, height: 844 })
      const narrowActions = outletRow.getByTestId('company-link-row-actions-inline').getByRole('button', { name: /Open actions/i })
      await expect(narrowActions).toBeVisible()
      const narrowActionsBox = await narrowActions.boundingBox()
      expect(narrowActionsBox, 'row actions are rendered at 390 px').not.toBeNull()
      expect(narrowActionsBox!.x, 'row actions start on screen at 390 px').toBeGreaterThanOrEqual(0)
      expect(narrowActionsBox!.x + narrowActionsBox!.width, 'row actions end on screen at 390 px').toBeLessThanOrEqual(390)
      await narrowActions.click()
      await expect(page.getByRole('menuitem', { name: 'Remove' })).toBeVisible()
      await expect(page.getByTestId('company-link-dialog'), 'opening the menu does not start an edit').toHaveCount(0)
      await page.keyboard.press('Escape')
      await expect(page.getByRole('menuitem', { name: 'Remove' })).toHaveCount(0)
      if (desktopViewport) await page.setViewportSize(desktopViewport)

      await openRowAction(page, outletRow, 'Edit')
      const editDialog = page.getByTestId('company-link-dialog')
      await expect(editDialog.getByTestId('company-link-related-company')).toHaveText(outletName)
      await editDialog.getByTestId('company-link-company-is-child').click()
      await expect(editDialog.getByTestId('company-link-summary')).toHaveText(`${holdingName} is the Franchisee of ${outletName}.`)
      await editDialog.getByRole('button', { name: 'Save' }).click()
      await expect(editDialog).toBeHidden({ timeout: 15_000 })
      await expect(section.getByRole('row', { name: new RegExp(outletName) })).toContainText('Franchisor', { timeout: 15_000 })
      expect((await readLinks(page.request, token, outlet)).items[0]).toMatchObject({ role: 'child', label: 'Franchisee' })

      await openRowAction(page, section.getByRole('row', { name: new RegExp(outletName) }), 'Remove')
      await page.getByRole('alertdialog').getByRole('button', { name: 'Remove' }).click()
      await expect(section.getByText('No relationships yet')).toBeVisible({ timeout: 15_000 })
      expect((await readLinks(page.request, token, holding)).total).toBe(0)
    } finally {
      await cleanupRelationshipFixtures(page.request, token, { companyIds, typeIds })
    }
  })

  test('TC-CRM-REL-012: the Relationships tab starts with its own list and leaves the corporate hierarchy to its tab', async ({ page }) => {
    test.slow()
    const token = await getAuthToken(page.request, 'admin')
    const stamp = Date.now()
    const parentName = `QA Rel UI Group ${stamp}`
    const childName = `QA Rel UI Subsidiary ${stamp}`
    const companyIds: Array<string | null> = []
    try {
      const parent = await createCompany(page.request, token, parentName)
      const created = await apiRequest(page.request, 'POST', COMPANIES_PATH, {
        token,
        data: { displayName: childName, parentCompanyId: parent },
      })
      expect(created.status(), `create ${childName}`).toBe(201)
      const child = (await readJsonSafe<{ id?: string }>(created))?.id ?? null
      companyIds.push(child, parent)
      expect(child).toBeTruthy()
      expect(await readParent(page, token, child as string)).toBe(parent)

      await login(page, 'admin')
      const childSection = await openRelationships(page, child as string)
      await expect(childSection.getByText('No relationships yet')).toBeVisible({ timeout: 20_000 })
      await expect(childSection.getByRole('link', { name: parentName }), 'the corporate parent is not repeated here').toHaveCount(0)
      await expect(childSection.getByText('Corporate hierarchy')).toHaveCount(0)
      expect((await readLinks(page.request, token, child as string)).total).toBe(0)
      expect(await readParent(page, token, child as string)).toBe(parent)
    } finally {
      await deleteCompanies(page.request, token, companyIds)
    }
  })

  test('TC-CRM-REL-007: a long company list in the add dialog scrolls with the mouse wheel', async ({ page }) => {
    test.slow()
    const token = await getAuthToken(page.request, 'admin')
    const stamp = Date.now()
    const companyIds: Array<string | null> = []
    try {
      const subject = await createCompany(page.request, token, `QA Rel UI Subject ${stamp}`)
      companyIds.push(subject)
      for (let index = 10; index < 25; index += 1) {
        companyIds.push(await createCompany(page.request, token, `QA Rel UI Scroll ${stamp} ${index}`))
      }

      await login(page, 'admin')
      await openRelationships(page, subject)
      await page.getByRole('button', { name: 'Add relationship' }).first().click()
      const dialog = page.getByTestId('company-link-dialog')
      await dialog.getByRole('button', { name: /^Company(?:$|:)/ }).click()
      await page.getByRole('combobox', { name: 'Company' }).fill(`QA Rel UI Scroll ${stamp}`)
      const options = page.getByRole('option', { name: new RegExp(`QA Rel UI Scroll ${stamp}`) })
      await expect(options).toHaveCount(15, { timeout: 15_000 })
      await expect(options.last()).not.toBeInViewport()
      await options.first().hover()
      await page.mouse.wheel(0, 1500)
      await expect(options.last(), 'the last company is reachable with the wheel').toBeInViewport()
    } finally {
      await deleteCompanies(page.request, token, companyIds)
    }
  })

  test('TC-CRM-REL-013: a second parent is refused in the dialog and names the company that already has one', async ({ page }) => {
    test.slow()
    const token = await getAuthToken(page.request, 'admin')
    const stamp = Date.now()
    const outletName = `QA Rel UI Shop ${stamp}`
    const firstName = `QA Rel UI Owner One ${stamp}`
    const secondName = `QA Rel UI Owner Two ${stamp}`
    const typeName = `QA Rel UI Chain ${stamp}`
    const companyIds: Array<string | null> = []
    const typeIds: Array<string | null> = []
    try {
      const outlet = await createCompany(page.request, token, outletName)
      const first = await createCompany(page.request, token, firstName)
      const second = await createCompany(page.request, token, secondName)
      companyIds.push(outlet, first, second)
      const chain = await createLinkType(page.request, token, {
        name: typeName,
        dependencyType: 'parent_child',
        parentLabel: 'Franchisor',
        childLabel: 'Franchisee',
      })
      typeIds.push(chain)
      await createLink(page.request, token, { linkTypeId: chain, sourceCompanyId: first, targetCompanyId: outlet })

      await login(page, 'admin')
      const section = await openRelationships(page, outlet)
      await expect(section.getByRole('row', { name: new RegExp(firstName) })).toBeVisible({ timeout: 20_000 })
      await page.getByRole('button', { name: 'Add relationship' }).first().click()
      const dialog = await chooseRelationship(page, { typeName, companyIs: 'child', relatedName: secondName })
      await dialog.getByTestId('company-link-submit').click()
      await expect(dialog.getByTestId('company-link-error')).toContainText(
        `${outletName} already has a parent of this relationship type.`,
        { timeout: 15_000 },
      )
      await expect(dialog, 'the dialog stays open with the reason').toBeVisible()
      expect((await readLinks(page.request, token, outlet)).total).toBe(1)
    } finally {
      await cleanupRelationshipFixtures(page.request, token, { companyIds, typeIds })
    }
  })

  test('TC-CRM-REL-009: a view-only user sees relationships without add, edit or remove', async ({ page }) => {
    test.slow()
    const token = await getAuthToken(page.request, 'admin')
    const { organizationId, tenantId } = getTokenContext(token)
    const stamp = Date.now()
    const companyIds: Array<string | null> = []
    const typeIds: Array<string | null> = []
    let userId: string | null = null
    try {
      const left = await createCompany(page.request, token, `QA Rel UI Viewer Left ${stamp}`)
      const right = await createCompany(page.request, token, `QA Rel UI Viewer Right ${stamp}`)
      companyIds.push(left, right)
      const partner = await createLinkType(page.request, token, { name: `QA Rel UI Viewer Partner ${stamp}`, dependencyType: 'equal' })
      typeIds.push(partner)
      await createLink(page.request, token, { linkTypeId: partner, sourceCompanyId: left, targetCompanyId: right })

      const email = `qa-rel-viewer-${randomUUID()}@example.com`
      const password = customerTestPassword()
      userId = await createUserFixture(page.request, token, { email, password, organizationId, roles: [] })
      await setUserAclInDb({ userId, tenantId, features: ['customers.companies.view'], organizations: [organizationId] })
      const viewerToken = await getAuthToken(page.request, email, password)
      const baseURL = process.env.BASE_URL || 'http://localhost:3000'
      await page.context().addCookies([{ name: 'auth_token', value: viewerToken, url: baseURL, sameSite: 'Lax' }])

      const section = await openRelationships(page, left)
      await expect(section.getByRole('row', { name: new RegExp(`QA Rel UI Viewer Right ${stamp}`) })).toBeVisible({ timeout: 20_000 })
      await expect(page.getByRole('button', { name: 'Add relationship' })).toHaveCount(0)
      await expect(section.getByRole('button', { name: /Open actions/i })).toHaveCount(0)

      const forbidden = await apiRequest(page.request, 'POST', '/api/customers/company-links', {
        token: viewerToken,
        data: { linkTypeId: partner, sourceCompanyId: right, targetCompanyId: left },
      })
      expect(forbidden.status()).toBe(403)
    } finally {
      if (userId) await deleteUserAclInDb(userId)
      await deleteUserIfExists(page.request, token, userId)
      await cleanupRelationshipFixtures(page.request, token, { companyIds, typeIds })
    }
  })
})
