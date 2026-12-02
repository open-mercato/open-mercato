import { expect, test, type APIRequestContext } from '@playwright/test'
import { login } from '@open-mercato/core/modules/core/__integration__/helpers/auth'
import { apiRequest, getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api'
import { deleteEntityByBody, readJsonSafe } from '@open-mercato/core/modules/core/__integration__/helpers/crmFixtures'
import { waitForApiMutation } from '@open-mercato/core/modules/core/__integration__/helpers/ui'

/**
 * TC-CRM-8389 (UI): pick a parent company on the company detail form, then navigate the
 * group from the Hierarchy tab of both companies.
 * Spec: .ai/specs/2026-10-22-crm-company-hierarchy.md
 */

const COMPANIES_PATH = '/api/customers/companies'

async function createCompany(request: APIRequestContext, token: string, displayName: string): Promise<string> {
  const response = await apiRequest(request, 'POST', COMPANIES_PATH, { token, data: { displayName } })
  expect(response.status(), `create ${displayName}`).toBe(201)
  const body = await readJsonSafe<{ id?: string }>(response)
  expect(typeof body?.id).toBe('string')
  return body?.id as string
}

async function readParent(request: APIRequestContext, token: string, id: string): Promise<string | null> {
  const response = await apiRequest(request, 'GET', `${COMPANIES_PATH}/${id}`, { token })
  const body = await readJsonSafe<{ profile?: { parentCompanyId?: string | null } | null }>(response)
  return body?.profile?.parentCompanyId ?? null
}

test('TC-CRM-8389: set a parent company from the detail form and browse the hierarchy', async ({ page }) => {
  test.slow()
  const token = await getAuthToken(page.request, 'admin')
  const stamp = Date.now()
  const parentName = `QA Hier UI Holding ${stamp}`
  const childName = `QA Hier UI Branch ${stamp}`
  let parentId: string | null = null
  let childId: string | null = null

  try {
    parentId = await createCompany(page.request, token, parentName)
    childId = await createCompany(page.request, token, childName)

    await login(page, 'admin')
    await page.goto(`/backend/customers/companies-v2/${childId}`)

    const parentField = page.locator('[data-crud-field-id="parentCompanyId"]').first()
    if (!(await parentField.isVisible().catch(() => false))) {
      await page.getByRole('button', { name: /^hierarchy$/i }).first().click()
    }
    await expect(parentField).toBeVisible({ timeout: 20_000 })
    await parentField.locator('input').first().fill(`Holding ${stamp}`)
    await parentField.getByText(parentName, { exact: true }).first().click()

    const form = parentField.locator('xpath=ancestor::form[1]')
    const saved = await waitForApiMutation(
      page,
      COMPANIES_PATH,
      () => form.evaluate((node) => {
        if (!(node instanceof HTMLFormElement)) throw new Error('parent picker is not inside a form')
        node.requestSubmit()
      }),
      'PUT',
      15_000,
    )
    expect(saved.status(), 'saving the parent should succeed').toBeLessThan(400)
    await expect.poll(() => readParent(page.request, token, childId as string), { timeout: 15_000 }).toBe(parentId)

    await page.goto(`/backend/customers/companies-v2/${childId}?tab=hierarchy`)
    const path = page.getByRole('navigation', { name: 'Company hierarchy path' })
    await expect(path.getByRole('link', { name: parentName })).toBeVisible({ timeout: 20_000 })

    await path.getByRole('link', { name: parentName }).click()
    await expect(page).toHaveURL(new RegExp(`/backend/customers/companies-v2/${parentId}`))
    await page.goto(`/backend/customers/companies-v2/${parentId}?tab=hierarchy`)
    const section = page.getByTestId('company-hierarchy-section')
    await expect(section.getByText('This company has no parent company.')).toBeVisible({ timeout: 20_000 })
    await expect(section.getByRole('link', { name: childName })).toBeVisible()
  } finally {
    if (childId) {
      await apiRequest(page.request, 'PUT', COMPANIES_PATH, { token, data: { id: childId, parentCompanyId: null } }).catch(() => undefined)
    }
    await deleteEntityByBody(page.request, token, COMPANIES_PATH, childId)
    await deleteEntityByBody(page.request, token, COMPANIES_PATH, parentId)
  }
})
