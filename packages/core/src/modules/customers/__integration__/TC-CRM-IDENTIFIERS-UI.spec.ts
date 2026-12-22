import { randomInt, randomUUID } from 'node:crypto'
import { expect, test as base, type Locator, type Page, type Response } from '@playwright/test'
import { apiRequest, getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import { acknowledgeGlobalNotices, login, setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth'
import { createUserFixture, deleteUserIfExists, setUserAclVisibility } from '@open-mercato/core/helpers/integration/authFixtures'
import { deleteEntityIfExists } from '@open-mercato/core/helpers/integration/crmFixtures'
import { expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { expectConflictBanner } from '@open-mercato/core/helpers/integration/optimisticLockUi'
import { fillControlledInput } from '@open-mercato/core/helpers/integration/ui'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'

export const integrationMeta = { dependsOnModules: ['customers', 'auth'] }

const companies = '/api/customers/companies'
const identifiers = '/api/customers/company-identifiers'
const detail = (id: string) => `/backend/customers/companies-v2/${id}`
const tab = (page: Page) => page.getByRole('tab', { name: 'Identifiers', exact: true })
const add = (page: Page) => page.getByRole('button', { name: 'Add identifier', exact: true })
const item = (page: Page, value: string) => page.getByRole('row').filter({ hasText: value })
const valueField = (editor: Locator) => editor.getByRole('textbox', { name: /^Value/ })
const register = (value: string) => ({ type: 'de_hrb', category: 'registration', country: 'DE', value })
const registerType = 'German commercial register number (HRB)'
const warning = 'Other companies use this identifier. You can still save it.'
const unique = () => randomUUID().replaceAll('-', '').slice(0, 10).toUpperCase()
type Row = { id: string; updatedAt: string; rawValue: string }
type Fixtures = {
  admin: string
  track: (id: string) => void
  company: (label: string, value?: string) => Promise<string>
  rows: (id: string) => Promise<Row[]>
}

const test = base.extend<Fixtures>({
  page: async ({ page }, provideFixture) => {
    const errors: string[] = []
    const check = (message: string) => {
      if (/hydrat(?:ion|ing|ed)|did not match|server rendered HTML didn't match|Minified React error #(418|419|42[1-5])\b/i.test(message)) {
        errors.push(message)
      }
    }
    page.on('console', (entry) => { if (['error', 'warning'].includes(entry.type())) check(entry.text()) })
    page.on('pageerror', (error) => { errors.push(error.message) })
    await provideFixture(page)
    expect(errors).toEqual([])
  },
  admin: async ({}, provideFixture) => {
    await provideFixture(await withCredentialIsolatedRequest((auth) => getAuthToken(auth, 'admin')))
  },
  track: async ({ request, admin }, provideFixture) => {
    const created: string[] = []
    try {
      await provideFixture((id) => { created.push(id) })
    } finally {
      for (const id of created.reverse()) await deleteEntityIfExists(request, admin, companies, id)
    }
  },
  company: async ({ request, admin, track }, provideFixture) => {
    await provideFixture(async (displayName, value) => {
      const response = await apiRequest(request, 'POST', companies, {
        token: admin, data: { displayName, identifiers: value ? [register(value)] : [] },
      })
      expect(response.status(), await response.text()).toBe(201)
      const id = expectId((await readJsonSafe<{ id: string }>(response))?.id, 'Company ID')
      track(id)
      return id
    })
  },
  rows: async ({ request, admin }, provideFixture) => {
    await provideFixture(async (id) => {
      const response = await apiRequest(request, 'GET', `${identifiers}?companyEntityId=${id}`, { token: admin })
      expect(response.ok()).toBeTruthy()
      const result = await readJsonSafe<{ items: Row[] }>(response)
      expect(result?.items).toBeDefined()
      return result!.items
    })
  },
})

async function mutate(page: Page, path: string, method: string, action: () => Promise<void>) {
  const [response] = await Promise.all([
    page.waitForResponse((response) =>
      response.request().method() === method && new URL(response.url()).pathname === path),
    action(),
  ])
  return response
}

async function chooseRegistration(page: Page, editor: Locator, value: string) {
  await editor.getByRole('combobox', { name: /^Category/ }).click()
  await page.getByRole('option', { name: 'Registration', exact: true }).click()
  await editor.getByRole('combobox', { name: /^Type/ }).click()
  await page.getByRole('option', { name: registerType, exact: true }).click()
  await expect(editor.getByRole('combobox', { name: /^Country/ })).toHaveText('Germany')
  await fillControlledInput(valueField(editor), value)
}

async function openTab(page: Page) {
  await expect(page.getByTestId('detail-tabs-row')).toHaveAttribute('aria-busy', 'false')
  const more = page.getByTestId('detail-tabs-more')
  const menuItem = page.getByRole('menuitem', { name: 'Identifiers', exact: true })
  await expect(async () => {
    if (await tab(page).isVisible()) {
      await tab(page).click({ timeout: 2_000 })
    } else {
      if (!(await menuItem.isVisible())) await more.click({ timeout: 2_000 })
      await menuItem.click({ timeout: 2_000 })
    }
    await expect(tab(page)).toHaveAttribute('aria-selected', 'true', { timeout: 2_000 })
  }).toPass({ timeout: 15_000 })
}

async function rowAction(page: Page, value: string, action: 'Edit' | 'Delete') {
  await item(page, value).getByRole('button', { name: 'Open actions', exact: true }).click()
  await page.getByRole('menuitem', { name: `${action} identifier`, exact: true }).click()
}

for (const timing of ['before', 'after']) {
  test(`TC-CRM-IDENTIFIERS-UI saves a company without identifiers when typing ${timing} tenant restoration`, async ({ page, admin, track, rows }) => {
    const { organizationId, tenantId } = getTokenContext(admin)
    await setAuthSessionCookies(page, admin)
    await page.context().clearCookies({ name: 'om_selected_tenant' })
    const scopeCookie = async (name: string) => (await page.context().cookies()).find((cookie) => cookie.name === name)?.value
    const release = Promise.withResolvers<void>()
    await page.route('**/api/directory/organization-switcher*', async (route) => {
      await release.promise
      await route.continue()
    })
    const name = page.getByRole('textbox', { name: /^Display name/i })
    const displayName = `Hillcrest Works ${unique()}`
    try {
      await page.goto('/backend/customers/companies/create', { waitUntil: 'domcontentloaded' })
      await expect(name).toBeEnabled()
      expect(await scopeCookie('om_selected_org')).toBe(organizationId)
      expect(await scopeCookie('om_selected_tenant')).toBeUndefined()
      if (timing === 'before') {
        await name.fill(displayName)
        await expect(name).toHaveValue(displayName)
      }
    } finally {
      release.resolve()
    }
    await expect.poll(() => scopeCookie('om_selected_tenant')).toBe(tenantId)
    if (timing === 'after') await name.fill(displayName)
    await expect(name).toHaveValue(displayName)
    const response = await mutate(page, companies, 'POST', () =>
      page.getByRole('button', { name: 'Create Company', exact: true }).first().click())
    expect(response.status()).toBe(201)
    const id = expectId((await response.json()).id, 'Company without identifiers')
    track(id)
    await expect(page).toHaveURL(new RegExp(`${detail(id)}$`))
    await expect(page.getByRole('heading', { name: displayName, exact: true, level: 1 })).toBeVisible()
    expect(await rows(id)).toEqual([])
  })
}

for (const viewport of [{ width: 1440, height: 980 }, { width: 640, height: 900 }, { width: 390, height: 844 }]) {
  test(`TC-CRM-IDENTIFIERS-UI creates, warns, edits and deletes at ${viewport.width}px`, async ({ page, company, track, rows }, testInfo) => {
    test.slow()
    await page.setViewportSize(viewport)
    await login(page, 'admin')
    const value = `HRB ${unique()}`
    const peer = `Northbank Services ${unique()}`
    await company(peer, value.toLowerCase().replace(' ', ''))
    await page.goto('/backend/customers/companies/create')
    await fillControlledInput(page.getByRole('textbox', { name: /^Display name/i }), `Northbank Logistics ${unique()}`)
    await add(page).click()
    const editor = page.locator('[data-crud-field-id="identifiers"]')
    await chooseRegistration(page, editor, value)
    await expect(editor.getByText(warning)).toBeVisible()
    await expect(editor.getByText(peer)).toBeVisible()
    await testInfo.attach(`identifier-draft-${viewport.width}`, { body: await editor.screenshot(), contentType: 'image/png' })
    const created = await mutate(page, companies, 'POST', () =>
      page.getByRole('button', { name: 'Create Company', exact: true }).first().click())
    expect(created.status()).toBe(201)
    const id = expectId((await created.json()).id, 'Company with draft')
    track(id)
    await expect(page).toHaveURL(new RegExp(`${detail(id)}$`))
    await openTab(page)
    const row = item(page, value)
    await expect(row).toContainText('Unverified')
    await expect(row).toContainText(registerType)
    await expect(page.getByText('Swipe for more columns', { exact: true })).toBeVisible({ visible: viewport.width < 768 })
    const [initial] = await rows(id)
    expect(initial.rawValue).toBe(value)
    await rowAction(page, value, 'Edit')
    const dialog = page.getByRole('dialog', { name: 'Edit identifier', exact: true })
    await expect(valueField(dialog)).toHaveValue(value)
    await valueField(dialog).press('Escape')
    await expect(dialog).toHaveCount(0)
    await expect(row.getByRole('button', { name: 'Open actions' })).toBeFocused()
    await rowAction(page, value, 'Edit')
    await expect(dialog.getByText(warning)).toBeVisible()
    const changed = `HRB ${unique()}`
    await fillControlledInput(valueField(dialog), changed)
    await expect(dialog.getByText(warning)).toHaveCount(0)
    const update = await mutate(page, identifiers, 'PUT', () => valueField(dialog).press('ControlOrMeta+Enter'))
    expect(update.status()).toBe(200)
    expect(await update.request().headerValue(OPTIMISTIC_LOCK_HEADER_NAME)).toBe(initial.updatedAt)
    await expect(dialog).toHaveCount(0)
    await expect(item(page, changed)).toBeVisible()
    const [updated] = await rows(id)
    expect(updated).toMatchObject({ id: initial.id, rawValue: changed })
    expect(updated.updatedAt).not.toBe(initial.updatedAt)
    await rowAction(page, changed, 'Delete')
    const confirm = page.getByRole('alertdialog', { name: 'Delete this identifier?' })
    const deletion = await mutate(page, identifiers, 'DELETE', () => confirm.getByRole('button', { name: 'Delete identifier' }).click())
    expect(deletion.ok()).toBeTruthy()
    expect(await deletion.request().headerValue(OPTIMISTIC_LOCK_HEADER_NAME)).toBe(updated.updatedAt)
    await expect(page.getByText('No identifiers yet', { exact: true })).toBeVisible()
    expect(await rows(id)).toEqual([])
  })
}

test('TC-CRM-IDENTIFIERS-UI adds an identifier from detail and keeps the newer value on a stale edit', async ({
  page, company, rows, request, admin,
}, testInfo) => {
  test.slow()
  const id = await company(`Meridian Trading ${unique()}`)
  const value = `HRB ${unique()}`
  await login(page, 'admin')
  await page.goto(`${detail(id)}?tab=identifiers`)
  await expect(page.getByText('No identifiers yet', { exact: true })).toBeVisible()
  await add(page).click()
  const addDialog = page.getByRole('dialog', { name: 'Add identifier', exact: true })
  await chooseRegistration(page, addDialog, value)
  const create = await mutate(page, identifiers, 'POST', () => valueField(addDialog).press('ControlOrMeta+Enter'))
  expect(create.status()).toBe(201)
  await expect(item(page, value)).toBeVisible()
  await testInfo.attach('identifier-detail', { body: await page.getByRole('tabpanel').screenshot(), contentType: 'image/png' })
  const [before] = await rows(id)
  await item(page, value).getByText(value, { exact: true }).click()
  const edit = page.getByRole('dialog', { name: 'Edit identifier', exact: true })
  await expect(valueField(edit)).toHaveValue(value)
  const newer = `HRB ${unique()}`
  const changed = await apiRequest(request, 'PUT', identifiers, {
    token: admin, data: { id: before.id, value: newer }, headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: before.updatedAt },
  })
  expect(changed.ok()).toBeTruthy()
  await fillControlledInput(valueField(edit), `HRB ${unique()}`)
  const responses: Response[] = []
  const observe = (response: Response) => {
    if (response.request().method() === 'PUT' && new URL(response.url()).pathname === identifiers) responses.push(response)
  }
  page.on('response', observe)
  try {
    await edit.getByRole('button', { name: 'Save', exact: true }).click()
    await expectConflictBanner(page)
  } finally {
    page.off('response', observe)
  }
  for (const response of responses) {
    expect(response.status()).toBe(409)
    expect(await response.request().headerValue(OPTIMISTIC_LOCK_HEADER_NAME)).toBe(before.updatedAt)
  }
  expect(await rows(id)).toMatchObject([{ id: before.id, rawValue: newer }])
})

async function showIdentityField(page: Page, label: RegExp) {
  const section = page.getByRole('button', { name: /^Identity$/i }).first()
  await expect(section).toBeVisible()
  if (await section.getAttribute('aria-expanded') !== 'true') await section.click()
  return page.getByRole('textbox', { name: label })
}

test('TC-CRM-IDENTIFIERS-UI refreshes VAT and the parent edit version after primary edits and deletion', async ({
  page, company, rows, request, admin,
}) => {
  test.slow()
  const id = await company(`Keystone Parts ${unique()}`)
  await login(page, 'admin')
  await page.goto(`${detail(id)}?tab=identifiers`)
  await add(page).click()
  const dialog = page.getByRole('dialog', { name: 'Add identifier', exact: true })
  const type = dialog.getByRole('combobox', { name: /^Type/ })
  await type.click()
  await page.getByRole('option', { name: /US employer identification number/ }).click()
  const selectedType = type.getByText('US employer identification number (EIN)', { exact: true })
  await expect(selectedType).toBeVisible()
  expect(await selectedType.evaluate((label) => (
    label.scrollWidth <= label.clientWidth && label.scrollHeight <= label.clientHeight
  ))).toBe(true)
  const digits = String(randomInt(100000000, 999999999))
  const raw = `${digits.slice(0, 2)}-${digits.slice(2)}`
  await fillControlledInput(valueField(dialog), raw)
  const create = await mutate(page, identifiers, 'POST', () => valueField(dialog).press('ControlOrMeta+Enter'))
  expect(create.status()).toBe(201)
  await expect(item(page, raw)).toContainText('Primary tax ID')
  const taxId = await showIdentityField(page, /^VAT ID/)
  await expect(taxId).toHaveValue(digits)
  await rowAction(page, raw, 'Edit')
  const edit = page.getByRole('dialog', { name: 'Edit identifier', exact: true })
  const changed = String(Number(digits) + 1)
  await fillControlledInput(valueField(edit), changed)
  const result = await mutate(page, identifiers, 'PUT', () => valueField(edit).press('ControlOrMeta+Enter'))
  expect(result.ok()).toBeTruthy()
  await expect(taxId).toHaveValue(changed)
  await rowAction(page, changed, 'Delete')
  const confirm = page.getByRole('alertdialog', { name: 'Delete this identifier?' })
  await expect(confirm.getByText(/also clears the company/)).toBeVisible()
  await confirm.getByRole('button', { name: 'Delete identifier' }).click()
  await expect(taxId).toHaveValue('')
  const refreshed = await apiRequest(request, 'GET', `${companies}/${id}`, { token: admin })
  expect(refreshed.ok()).toBeTruthy()
  const detailBody = await readJsonSafe<{ company: { updatedAt: string } }>(refreshed)
  expect(detailBody?.company.updatedAt).toBeTruthy()
  const name = await showIdentityField(page, /^Display name/i)
  await fillControlledInput(name, `Keystone Holdings ${unique()}`)
  await expect(add(page)).toBeDisabled()
  await expect(page.getByText('Save or discard your company changes before editing identifiers.')).toBeVisible()
  const parent = await mutate(page, companies, 'PUT', () => name.press('ControlOrMeta+Enter'))
  expect(parent.status()).toBe(200)
  expect(await parent.request().headerValue(OPTIMISTIC_LOCK_HEADER_NAME)).toBe(detailBody?.company.updatedAt)
  expect(parent.request().postDataJSON()).not.toHaveProperty('taxId')
  await expect(add(page)).toBeEnabled()
  expect(await rows(id)).toEqual([])
})

test('TC-CRM-IDENTIFIERS-UI keeps the tab read-only when the user has only company view', async ({
  page, company, admin, request,
}) => {
  const value = `HRB ${unique()}`
  const id = await company(`Overlook Industries ${unique()}`, value)
  const { organizationId } = getTokenContext(admin)
  const email = `identifier-viewer-${randomUUID()}@example.test`
  const password = `Fixture-${randomUUID()}!`
  const userId = await createUserFixture(request, admin, { email, password, organizationId, roles: [] })
  try {
    await setUserAclVisibility(request, admin, { userId, features: ['customers.companies.view'], organizations: [organizationId] })
    await page.context().clearCookies()
    await acknowledgeGlobalNotices(page)
    const signedIn = await page.request.post('/api/auth/login', { form: { email, password } })
    expect(signedIn.ok()).toBeTruthy()
    await page.goto(`${detail(id)}?tab=identifiers`)
    const row = item(page, value)
    await expect(row).toBeVisible()
    await expect(row.getByRole('button', { name: 'Open actions' })).toHaveCount(0)
    await expect(add(page)).toHaveCount(0)
    await row.getByText(value, { exact: true }).click()
    await expect(page.getByRole('dialog', { name: 'Edit identifier' })).toHaveCount(0)
  } finally {
    await deleteUserIfExists(request, admin, userId)
  }
})
