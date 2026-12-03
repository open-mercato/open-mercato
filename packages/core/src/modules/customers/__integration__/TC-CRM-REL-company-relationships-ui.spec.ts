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
 * TC-CRM-REL-002, 007, 008, 009 and 012 (UI): relationship types in settings and the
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
      await page.goto('/backend/config/customers')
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

      const row = settings.locator('[data-testid^="company-link-type-row-"]', { hasText: name })
      await expect(row).toBeVisible({ timeout: 15_000 })
      await expect(row).toContainText('Franchisor / Franchisee')

      await row.getByRole('button', { name: 'Edit' }).click()
      const editDialog = page.getByRole('dialog', { name: 'Edit relationship type' })
      await editDialog.getByLabel('Name').fill(renamed)
      await editDialog.getByRole('button', { name: 'Save' }).click()
      await expect(editDialog).toBeHidden({ timeout: 15_000 })
      const renamedRow = settings.locator('[data-testid^="company-link-type-row-"]', { hasText: renamed })
      await expect(renamedRow).toBeVisible({ timeout: 15_000 })

      await renamedRow.getByRole('button', { name: 'Delete' }).click()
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
      await expect(section.getByTestId('company-links-hierarchy-summary'), 'no parent and no children hides the hierarchy group').toHaveCount(0)

      await page.getByRole('button', { name: 'Add relationship' }).first().click()
      const dialog = page.getByRole('dialog').filter({ hasText: 'Relate other companies to' })
      await dialog.getByLabel('Search all companies…').fill(outletName)
      await dialog.getByRole('button', { name: new RegExp(outletName) }).first().click()
      await dialog.getByTestId('company-link-add-type').click()
      await page.getByRole('option', { name: `QA Rel UI Franchise ${stamp}` }).click()
      await dialog.getByTestId('company-link-add-role-child').click()
      await dialog.getByRole('button', { name: 'Add relationship' }).click()
      await expect(dialog).toBeHidden({ timeout: 15_000 })

      const outletRow = section.getByRole('row', { name: new RegExp(outletName) })
      await expect(outletRow).toContainText('Franchisee', { timeout: 15_000 })
      expect((await readLinks(page.request, token, outlet)).items[0]).toMatchObject({ role: 'parent', label: 'Franchisor' })
      expect(await readParent(page, token, outlet), 'a descriptive relationship never writes the corporate parent').toBeNull()
      const hierarchy = await apiRequest(page.request, 'GET', `${COMPANIES_PATH}/${holding}/hierarchy`, { token })
      expect(await readJsonSafe<{ total?: number }>(hierarchy)).toMatchObject({ total: 0 })

      await outletRow.getByRole('button', { name: /Open actions/i }).click()
      await page.getByRole('menuitem', { name: 'Edit' }).click()
      const editDialog = page.getByTestId('company-link-edit-dialog')
      await editDialog.getByTestId('company-link-edit-role-parent').click()
      await editDialog.getByRole('button', { name: 'Save' }).click()
      await expect(editDialog).toBeHidden({ timeout: 15_000 })
      await expect(section.getByRole('row', { name: new RegExp(outletName) })).toContainText('Franchisor', { timeout: 15_000 })
      expect((await readLinks(page.request, token, outlet)).items[0]).toMatchObject({ role: 'child', label: 'Franchisee' })

      await section.getByRole('row', { name: new RegExp(outletName) }).getByRole('button', { name: /Open actions/i }).click()
      await page.getByRole('menuitem', { name: 'Remove' }).click()
      await page.getByRole('alertdialog').getByRole('button', { name: 'Remove' }).click()
      await expect(section.getByText('No relationships yet')).toBeVisible({ timeout: 15_000 })
      expect((await readLinks(page.request, token, holding)).total).toBe(0)
    } finally {
      await cleanupRelationshipFixtures(page.request, token, { companyIds, typeIds })
    }
  })

  test('TC-CRM-REL-012: the Relationships tab shows the corporate parent and children read-only', async ({ page }) => {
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
      const parentSection = await openRelationships(page, parent)
      const parentSummary = parentSection.getByTestId('company-links-hierarchy-summary')
      await expect(parentSummary).toBeVisible({ timeout: 20_000 })
      await expect(parentSummary.getByRole('link', { name: childName })).toHaveAttribute(
        'href',
        `/backend/customers/companies-v2/${child}?tab=hierarchy`,
      )
      await expect(parentSummary.getByRole('button', { name: /add|edit|remove/i })).toHaveCount(0)

      const childSection = await openRelationships(page, child as string)
      const childSummary = childSection.getByTestId('company-links-hierarchy-summary')
      await expect(childSummary.getByRole('link', { name: parentName })).toBeVisible({ timeout: 20_000 })
      await expect(childSection.getByText('No relationships yet')).toBeVisible()
    } finally {
      await deleteCompanies(page.request, token, companyIds)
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
