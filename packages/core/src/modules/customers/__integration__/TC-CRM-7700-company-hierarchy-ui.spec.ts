import { randomUUID } from 'node:crypto'
import { expect, test as base, type Locator, type Page } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { fillControlledInput, waitForApiMutation } from '@open-mercato/core/helpers/integration/ui'

export const integrationMeta = { dependsOnModules: ['customers', 'auth'] }
const companiesApi = '/api/customers/companies'
const detailPath = (id: string) => `/backend/customers/companies-v2/${id}`
type Company = { id: string; name: string }
type Fixtures = {
  create: (label: string, parent?: Company) => Promise<Company>
  track: (id: string) => void
  parentOf: (company: Company) => Promise<string | null>
}

const test = base.extend<{ companies: Fixtures }>({
  page: async ({ page }, provideFixture) => {
    const hydrationErrors: string[] = []
    const check = (message: string) => {
      if (/hydrat(?:ion|ing|ed)|did not match|server rendered HTML didn't match|Minified React error #(418|419|42[1-5])\b/i.test(message)) {
        hydrationErrors.push(message)
      }
    }
    page.on('console', (entry) => { if (entry.type() === 'error' || entry.type() === 'warning') check(entry.text()) })
    page.on('pageerror', (error) => check(error.message))
    await login(page, 'admin')
    await provideFixture(page)
    expect(hydrationErrors).toEqual([])
  },
  companies: async ({ request }, provideFixture) => {
    const token = await getAuthToken(request, 'admin')
    const created: string[] = []
    try {
      await provideFixture({
        create: async (label, parent) => {
          const name = `${label} ${randomUUID()}`
          const response = await apiRequest(request, 'POST', companiesApi, {
            token, data: { displayName: name, parentCompanyId: parent?.id },
          })
          expect(response.status()).toBe(201)
          const payload = await readJsonSafe<{ id: string }>(response)
          const id = expectId(payload?.id, 'Created company ID')
          created.push(id)
          return { id, name }
        },
        track: (id) => { created.push(id) },
        parentOf: async ({ id }) => {
          const response = await apiRequest(request, 'GET', `${companiesApi}/${id}`, { token })
          expect(response.ok()).toBeTruthy()
          const detail = await readJsonSafe<{ parentCompanyId: string | null }>(response)
          expect(detail).toHaveProperty('parentCompanyId')
          return detail!.parentCompanyId
        },
      })
    } finally {
      for (const id of created.reverse()) {
        const response = await apiRequest(request, 'DELETE', `${companiesApi}?id=${id}`, { token })
        expect.soft(response.ok(), `Clean up company ${id}`).toBeTruthy()
      }
    }
  },
})

const parentTrigger = (page: Page) => page.getByRole('button', { name: /^Parent company(?:$|:)/i })
const displayName = (page: Page) => page.getByRole('textbox', { name: /^Display name/i })

async function revealField(page: Page, section: string, field: Locator) {
  const toggle = page.getByRole('button', { name: new RegExp(`^${section}$`, 'i') }).first()
  await expect(toggle).toBeVisible()
  if ((await toggle.getAttribute('aria-expanded')) !== 'true') await toggle.click()
  await expect(field).toBeVisible()
}

async function chooseParent(page: Page, company: Company) {
  await parentTrigger(page).click()
  await page.getByRole('combobox', { name: 'Parent company' }).fill(company.name)
  await page.getByRole('option', { name: company.name, exact: true }).click()
  await expect(parentTrigger(page)).toHaveText(company.name)
  await expect(parentTrigger(page)).toBeFocused()
}

async function saveWithShortcut(page: Page, companyId: string, status = 200) {
  const name = displayName(page)
  await revealField(page, 'Identity', name)
  const reload = status === 200 ? page.waitForResponse((response) =>
    response.request().method() === 'GET' && new URL(response.url()).pathname === `${companiesApi}/${companyId}`,
  ) : undefined
  const [response] = await Promise.all([
    waitForApiMutation(page, companiesApi, () => name.press('ControlOrMeta+Enter'), 'PUT'),
    reload,
  ])
  expect(response.status()).toBe(status)
  if (status === 200) await expect(page.getByRole('button', { name: 'Save', exact: true })).toBeDisabled()
  return response.request().postDataJSON()
}

test('HIER-UI-001 searches beyond the initial suggestions and creates a company with its parent', async ({ page, companies }) => {
  test.slow()
  const candidates: Company[] = []
  for (let index = 0; index < 21; index++) candidates.push(await companies.create('Parent'))
  await page.goto('/backend/customers/companies/create')
  await fillControlledInput(displayName(page), `Child ${randomUUID()}`)
  await parentTrigger(page).click()
  const options = page.getByRole('option')
  await expect(options).toHaveCount(20)
  const initialNames = await options.allTextContents()
  const parent = candidates.find((candidate) => !initialNames.includes(candidate.name))!
  await page.getByRole('combobox', { name: 'Parent company' }).fill(parent.name)
  await page.getByRole('option', { name: parent.name, exact: true }).click()
  const created = await waitForApiMutation(page, companiesApi, () => page.getByRole('button', { name: 'Create Company', exact: true }).first().click())
  expect(created.status()).toBe(201)
  const id = expectId((await created.json()).id, 'Created company ID')
  companies.track(id)
  await expect(page).toHaveURL(new RegExp(`${detailPath(id)}$`))
  await revealField(page, 'Business profile', parentTrigger(page))
  await expect(parentTrigger(page)).toHaveText(parent.name)
  const hierarchyTab = page.getByRole('tab', { name: 'Hierarchy' })
  if (await hierarchyTab.isVisible()) {
    await hierarchyTab.click()
  } else {
    await page.getByRole('button', { name: /^More/ }).click()
    await page.getByRole('menuitem', { name: 'Hierarchy' }).click()
  }
  const breadcrumb = page.getByRole('navigation', { name: 'Company hierarchy' })
  await expect(breadcrumb.getByRole('link', { name: parent.name })).toHaveAttribute('href', detailPath(parent.id))
})

test('HIER-UI-002 preserves, changes and clears a parent, and reports a cycle inline', async ({ page, companies }) => {
  test.slow()
  const initial = await companies.create('Initial')
  const other = await companies.create('Replacement')
  const child = await companies.create('Child', initial)
  const descendant = await companies.create('Descendant', child)
  await page.goto(`${detailPath(child.id)}?tab=hierarchy`)
  const name = displayName(page)
  await revealField(page, 'Identity', name)
  await fillControlledInput(name, `Renamed ${randomUUID()}`)
  expect(await saveWithShortcut(page, child.id)).not.toHaveProperty('parentCompanyId')
  expect(await companies.parentOf(child)).toBe(initial.id)

  await revealField(page, 'Business profile', parentTrigger(page))
  await chooseParent(page, other)
  expect(await saveWithShortcut(page, child.id)).toHaveProperty('parentCompanyId', other.id)
  const breadcrumb = page.getByRole('navigation', { name: 'Company hierarchy' })
  await expect(breadcrumb.getByRole('link', { name: other.name })).toBeVisible()
  expect(await companies.parentOf(child)).toBe(other.id)

  await page.getByRole('button', { name: 'Clear parent company' }).click()
  expect(await saveWithShortcut(page, child.id)).toHaveProperty('parentCompanyId', null)
  expect(await companies.parentOf(child)).toBeNull()
  await expect(breadcrumb.getByRole('link')).toHaveCount(0)

  await page.goto(`${detailPath(initial.id)}?tab=hierarchy`)
  await expect(page.getByText('This company has no parent or child companies.')).toBeVisible()
  await page.getByRole('button', { name: 'Set parent company' }).press('Enter')
  const search = page.getByRole('combobox', { name: 'Parent company' })
  await expect(search).toBeFocused()
  await search.press('Escape')
  await expect(parentTrigger(page)).toBeFocused()
  expect(await companies.parentOf(initial)).toBeNull()

  await page.goto(detailPath(child.id))
  await revealField(page, 'Business profile', parentTrigger(page))
  await chooseParent(page, descendant)
  await saveWithShortcut(page, child.id, 409)
  await expect(page.locator('[data-crud-field-id="parentCompanyId"]').getByText('This parent would create a cycle.')).toBeVisible()
  expect(await companies.parentOf(child)).toBeNull()
})

test('HIER-UI-003 deep-links, stacks the ancestor breadcrumb, paginates children and opens a child', async ({ page, companies }) => {
  test.slow()
  const root = await companies.create('Root')
  const parent = await companies.create('Parent', root)
  const children: Company[] = []
  for (let index = 0; index < 21; index++) children.push(await companies.create('Branch', parent))

  await page.goto(`${detailPath(parent.id)}?tab=hierarchy`)
  await expect(page.getByRole('tab', { name: 'Hierarchy' })).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByRole('row').filter({ hasText: children[0].name })).toBeVisible()
  await expect(page.getByRole('row').filter({ hasText: children[20].name })).toHaveCount(0)
  await page.getByRole('button', { name: 'Next page' }).click()
  const child = children[20]
  const childRow = page.getByRole('row').filter({ hasText: child.name })
  await expect(childRow).toBeVisible()
  await expect(page.getByRole('row').filter({ hasText: children[0].name })).toHaveCount(0)

  await page.setViewportSize({ width: 390, height: 844 })
  const breadcrumb = page.getByRole('navigation', { name: 'Company hierarchy' })
  await expect(breadcrumb.getByRole('list')).toHaveCSS('flex-direction', 'column')
  await expect(breadcrumb.getByRole('listitem')).toHaveText([root.name, parent.name])
  const notice = page.getByRole('region', { name: 'Enterprise GDPR notice' })
  if (await notice.isVisible()) {
    await notice.getByRole('button', { name: 'Dismiss' }).click()
    await expect(notice).toBeHidden()
  }
  const actions = childRow.getByRole('button', { name: 'Open actions' })
  await actions.evaluate((button) => button.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }))
  await actions.click()
  await page.getByRole('menuitem', { name: 'Open company' }).click()
  await expect(page).toHaveURL(new RegExp(`${detailPath(child.id)}$`))
})
