import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { expect, test as base, type Page } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { acknowledgeGlobalNotices, login } from '@open-mercato/core/helpers/integration/auth'
import {
  createRoleFixture, createUserFixture, deleteRoleIfExists, deleteUserIfExists, setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { CONFLICT_DIALOG_TESTID, expectConflictBanner } from '@open-mercato/core/helpers/integration/optimisticLockUi'
import { fillControlledInput, waitForApiMutation } from '@open-mercato/core/helpers/integration/ui'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { relationshipTypeFixtures } from './helpers/companyRelationshipTypeFixtures'

export const integrationMeta = { dependsOnModules: ['customers', 'auth', 'perspectives'] }

const companies = '/api/customers/companies'
const listPath = '/backend/customers/companies'
const dictionary = '/api/customers/dictionaries/company_relationship_types'
const perspectives = '/api/perspectives/customers.companies.list'
const detailPath = (id: string) => `/backend/customers/companies-v2/${id}`
const uniqueMarker = () => `crm${randomUUID().replaceAll('-', '')}`

type Fixtures = ReturnType<typeof relationshipTypeFixtures>
type Option = Awaited<ReturnType<Fixtures['createOption']>>
const test = base.extend<{ records: Fixtures; adminToken: string }>({
  adminToken: async ({ request }, run) => { await run(await getAuthToken(request, 'admin')) },
  records: async ({ request, adminToken }, run) => {
    const records = relationshipTypeFixtures(request, adminToken)
    try {
      await run(records)
    } finally {
      await records.cleanup()
    }
  },
  page: async ({ page, context }, run) => {
    await login(page, 'admin')
    const errors: string[] = []
    const record = (message: string, url?: string) => {
      if (/hydrat(?:ion|ing|ed)|did not match|server rendered HTML didn't match|(?:Minified React error #|react\.dev\/errors\/)(?:418|419|42[1-5])\b/i.test(message)) {
        errors.push(`${url ?? ''} ${message}`)
      }
    }
    context.on('console', (message) => {
      if (message.type() === 'error' || message.type() === 'warning') record(message.text(), message.page()?.url())
    })
    context.on('weberror', (event) => record(event.error().message, event.page()?.url()))
    await run(page)
    expect(errors, 'Company routes must hydrate without React mismatches').toEqual([])
  },
})

const typeField = (page: Page) => page.getByRole('button', { name: 'Company types', exact: true })
const removeType = (page: Page, option: Option) => page.getByRole('button', { name: `Remove ${option.label}`, exact: true })
const save = (page: Page) => page.getByRole('button', { name: 'Save', exact: true })

async function showBusinessProfile(page: Page) {
  const section = page.getByRole('button', { name: /^Business profile$/i }).first()
  await expect(section).toBeVisible()
  if ((await section.getAttribute('aria-expanded')) !== 'true') await section.click()
  await expect(typeField(page)).toBeEnabled()
}

async function loginWithCredentials(page: Page, email: string, password: string) {
  await page.context().clearCookies()
  await acknowledgeGlobalNotices(page)
  const response = await page.request.post('/api/auth/login', { form: { email, password } })
  expect(response.status(), 'Company viewer login').toBe(200)
  const token = expectId((await readJsonSafe<{ token?: string }>(response))?.token, 'Company viewer token')
  const scope = getTokenContext(token)
  const url = process.env.BASE_URL || 'http://localhost:3000'
  await page.context().addCookies([
    { name: 'om_selected_tenant', value: scope.tenantId, url, sameSite: 'Lax' },
    { name: 'om_selected_org', value: scope.organizationId, url, sameSite: 'Lax' },
  ])
}

async function selectTypes(page: Page, options: Option[]) {
  await typeField(page).click()
  for (const option of options) {
    const choice = page.getByRole('option', { name: option.label, exact: true })
    await choice.click()
    if (await choice.isHidden()) {
      await expect(removeType(page, option)).toBeVisible()
      await typeField(page).click()
    }
    await expect(choice).toHaveAttribute('aria-checked', 'true')
  }
  await page.keyboard.press('Escape')
  for (const option of options) await expect(removeType(page, option)).toBeVisible()
}

const operators = {
  has_any_of: ['Both', 'First', 'Second'],
  has_all_of: ['Both'],
  has_none_of: ['Other', 'Unclassified'],
  is_empty: ['Unclassified'],
}
type Operator = keyof typeof operators

async function filterByTypes(page: Page, operator: Operator, options: Option[]) {
  const panel = page.getByTestId('advanced-filter-panel')
  await page.getByTestId('advanced-filter-trigger').click()
  await panel.getByRole('button', { name: 'Add condition', exact: true }).click()
  const fieldSearch = page.getByRole('textbox', { name: 'Search field…' })
  await fieldSearch.fill('Company types')
  await expect(page.getByRole('option', { name: 'Company types', exact: true })).toHaveAttribute('aria-selected', 'true')
  await fieldSearch.press('Enter')
  await panel.getByLabel('Select operator').click()
  const choices = page.getByRole('listbox').getByRole('option')
  await expect.poll(async () => (await choices.allTextContents()).sort())
    .toEqual(Object.keys(operators).map((key) => key.replaceAll('_', ' ')).sort())
  await page.getByRole('option', { name: operator.replaceAll('_', ' '), exact: true }).click()
  const tags = panel.getByTestId('tags-value-input')
  for (const option of options) {
    await tags.getByRole('textbox').fill(option.label)
    await tags.getByRole('button', { name: option.label, exact: true }).click()
    await expect(tags.getByRole('button', { name: `Remove ${option.label}`, exact: true })).toBeVisible()
  }
  if (operator === 'is_empty') await expect(tags).toHaveCount(0)
  await panel.getByLabel('Select operator').focus()
  await page.keyboard.press('Escape')
  await expect(panel).toBeHidden()
  await expect(page.getByTestId('active-filter-chip')).toContainText('Company types')
}

async function expectFilterUrl(page: Page, operator: Operator, options: Option[], search: string) {
  const prefix = 'filter[root][children][0]'
  await expect(page).toHaveURL((url) =>
    url.searchParams.get('search') === search
    && url.searchParams.get(`${prefix}[field]`) === 'relationship_type'
    && url.searchParams.get(`${prefix}[op]`) === operator
    && url.searchParams.get(`${prefix}[value]`) === (options.length ? JSON.stringify(options.map((option) => option.token)) : null),
  )
}

async function expectCompanies(page: Page, names: string[]) {
  const table = page.getByRole('table').filter({ has: page.getByRole('columnheader', { name: /Company types/ }) })
  const rows = table.getByRole('row').filter({ has: page.getByRole('cell') })
  for (const name of names) await expect(rows.getByRole('link', { name, exact: true })).toBeVisible()
  await expect(rows).toHaveCount(names.length)
}

test('TC-CRM-7700 creates a company with two types and renders both dictionary labels on detail and list', async ({ page, records }) => {
  const marker = uniqueMarker()
  const name = `${marker} New company`
  const first = await records.createOption(`Partner ${marker}`, `Alliance ${marker}`)
  const second = await records.createOption(`Supplier ${marker}`, `Vendor ${marker}`)
  await page.goto(`${listPath}/create`)
  await fillControlledInput(page.getByRole('textbox', { name: /^Display name/i }), name)
  await selectTypes(page, [first, second])
  const response = await waitForApiMutation(page, companies, () =>
    page.getByRole('button', { name: 'Create Company', exact: true }).first().click())
  expect(response.status()).toBe(201)
  const id = expectId((await response.json()).id, 'Company created by the form')
  records.trackCompany(id)
  expect((await records.company(id)).relationshipType).toEqual([first.token, second.token])
  await expect(page).toHaveURL((url) => url.pathname === detailPath(id))
  await showBusinessProfile(page)
  await expect(removeType(page, first)).toBeVisible()
  await expect(removeType(page, second)).toBeVisible()

  await page.goto(`${listPath}?search=${marker}`)
  await expectCompanies(page, [name])
  const labels = page.getByRole('row').filter({ has: page.getByRole('link', { name, exact: true }) })
    .getByRole('cell').filter({ has: page.getByText(first.label, { exact: true }) })
  await expect(labels.getByText(second.label, { exact: true })).toBeVisible()
})

test('TC-CRM-7700 the first v2 type edit persists and a second stale editor sees a conflict', async ({ page, context, records }) => {
  const marker = uniqueMarker()
  const original = await records.createOption(`initial-${marker}`, `Original ${marker}`)
  const winner = await records.createOption(`winner-${marker}`, `Partner ${marker}`)
  const stale = await records.createOption(`stale-${marker}`, `Reseller ${marker}`)
  const id = await records.createCompany(`${marker} Existing company`, [original.token])
  const initialVersion = (await records.company(id)).updatedAt
  const second = await context.newPage()
  try {
    for (const editor of [page, second]) {
      await editor.goto(detailPath(id))
      await showBusinessProfile(editor)
      await expect(removeType(editor, original)).toBeVisible()
      await removeType(editor, original).click()
    }
    await selectTypes(second, [stale])
    await selectTypes(page, [winner])
    const updated = await waitForApiMutation(page, companies, () => save(page).click(), 'PUT')
    expect(updated.status()).toBe(200)
    expect(await updated.request().headerValue(OPTIMISTIC_LOCK_HEADER_NAME)).toBe(initialVersion)
    const committed = await records.company(id)
    expect(committed.relationshipType).toEqual([winner.token])
    expect(committed.updatedAt).not.toBe(initialVersion)
    await expect(save(page)).toBeDisabled()

    const staleStatuses: number[] = []
    second.on('response', (response) => {
      if (response.request().method() === 'PUT' && new URL(response.url()).pathname === companies) {
        staleStatuses.push(response.status())
      }
    })
    if (!(await second.getByTestId(CONFLICT_DIALOG_TESTID).isVisible())) await save(second).click()
    await expectConflictBanner(second)
    if (staleStatuses.length) expect(staleStatuses).toEqual([409])
    else await expect(second.getByTestId(CONFLICT_DIALOG_TESTID)).toBeVisible()
    expect(await records.company(id)).toMatchObject({ relationshipType: [winner.token], updatedAt: committed.updatedAt })
    await page.reload()
    await showBusinessProfile(page)
    await expect(removeType(page, winner)).toBeVisible()
    await expect(removeType(page, original)).toHaveCount(0)
  } finally {
    await second.close()
  }
})

test('TC-CRM-7700 a company viewer reads the assigned v2 types without a picker or remove control', async ({ page, request, records, adminToken }) => {
  const marker = uniqueMarker()
  const investor = await records.createOption(`investor-${marker}`, `Investor ${marker}`)
  const id = await records.createCompany(`${marker} Viewed company`, [investor.token])
  const scope = getTokenContext(adminToken)
  const email = `types-viewer-${marker}@example.test`
  const password = `Qa1!${randomUUID()}`
  let roleId: string | null = null
  let userId: string | null = null
  try {
    roleId = await createRoleFixture(request, adminToken, { name: `types-viewer-${marker}`, tenantId: scope.tenantId })
    await setRoleAclFeatures(request, adminToken, {
      roleId, features: ['customers.companies.view'], organizations: [scope.organizationId],
    })
    userId = await createUserFixture(request, adminToken, {
      email, password, organizationId: scope.organizationId, roles: [roleId],
    })
    await loginWithCredentials(page, email, password)
    await page.goto(detailPath(id))
    const section = page.getByRole('button', { name: /^Business profile$/i }).first()
    await expect(section).toBeVisible()
    if ((await section.getAttribute('aria-expanded')) !== 'true') await section.click()
    const types = page.getByRole('group', { name: 'Company types', exact: true })
    await expect(types.getByText(investor.label, { exact: true })).toBeVisible()
    await expect(types.getByRole('button')).toHaveCount(0)
    await expect(typeField(page)).toHaveCount(0)
    await expect(removeType(page, investor)).toHaveCount(0)
    expect((await records.company(id)).relationshipType).toEqual([investor.token])
  } finally {
    await deleteUserIfExists(request, adminToken, userId)
    await deleteRoleIfExists(request, adminToken, roleId)
  }
})

for (const operator of Object.keys(operators) as Operator[]) {
  test(`TC-CRM-7700 company type filter ${operator} returns the exact rows before and after reload`, async ({ page, records }) => {
    const marker = uniqueMarker()
    const first = await records.createOption(`Partner ${marker}`, `Alliance ${marker}`)
    const second = await records.createOption(`Supplier ${marker}`, `Vendor ${marker}`)
    const other = await records.createOption(`other-${marker}`)
    const cohorts = { Both: [first.token, second.token], First: [first.token], Second: [second.token], Other: [other.token], Unclassified: [] }
    for (const [label, types] of Object.entries(cohorts)) await records.createCompany(`${marker} ${label}`, types)
    await page.goto(`${listPath}?search=${marker}`)
    await expectCompanies(page, Object.keys(cohorts).map((name) => `${marker} ${name}`))
    const selected = operator === 'is_empty' ? [] : [first, second]
    await filterByTypes(page, operator, selected)
    const matching = operators[operator].map((name) => `${marker} ${name}`)
    await expectFilterUrl(page, operator, selected, marker)
    await expectCompanies(page, matching)
    await page.reload()
    await expect(page.getByTestId('active-filter-chip')).toContainText('Company types')
    await expectFilterUrl(page, operator, selected, marker)
    await expectCompanies(page, matching)
  })
}

test('TC-CRM-7700 a saved perspective restores the type filter and exports the matching company', async ({ page, request, records, adminToken }) => {
  const marker = uniqueMarker()
  const viewName = `CRM types ${marker}`
  const option = await records.createOption(`Partner ${marker}`, `Partner label ${marker}`)
  const name = `${marker} Included`
  const other = `${marker} Excluded`
  const id = await records.createCompany(name, [option.token])
  await records.createCompany(other)
  let viewId: string | null = null
  try {
    await page.goto(`${listPath}?search=${marker}`)
    await expectCompanies(page, [name, other])
    await filterByTypes(page, 'has_any_of', [option])
    await expectCompanies(page, [name])
    await page.getByTestId('data-table-open-views-sidebar').click()
    await page.getByRole('button', { name: 'New', exact: true }).click()
    await page.getByPlaceholder('View name...').fill(viewName)
    const created = await waitForApiMutation(page, perspectives, () =>
      page.getByRole('button', { name: 'Create view', exact: true }).click())
    expect(created.ok()).toBe(true)
    viewId = expectId((await created.json()).perspective?.id, 'Saved perspective ID')
    await page.getByRole('button', { name: 'Close', exact: true }).click()
    const switcher = page.getByRole('button', { name: viewName, exact: true })
    await expect(switcher).toBeVisible()
    await page.getByTestId('active-filter-chip').getByRole('button', { name: 'Remove filter' }).click()
    await expectCompanies(page, [name, other])
    await switcher.click()
    await page.getByRole('dialog').getByRole('button', { name: viewName, exact: true }).click()
    await expectFilterUrl(page, 'has_any_of', [option], marker)
    await expectCompanies(page, [name])

    await page.getByRole('button', { name: 'Export', exact: true }).click()
    const [download] = await Promise.all([
      page.context().waitForEvent('download'),
      page.getByRole('menu').getByRole('button', { name: 'JSON', exact: true }).first().click(),
    ])
    const path = expectId(await download.path(), 'Current view JSON download')
    const rows: unknown = JSON.parse(await readFile(path, 'utf8'))
    expect(rows).toEqual([expect.objectContaining({ Id: id, 'Display Name': name, 'Relationship Type': [option.token] })])
  } finally {
    if (viewId) {
      const deleted = await apiRequest(request, 'DELETE', `${perspectives}/${viewId}`, { token: adminToken })
      expect(deleted.ok()).toBe(true)
    }
  }
})

test('TC-CRM-7700 the Company types settings section adds and renames entries with keyboard submit and cancel', async ({ page, records }) => {
  const marker = uniqueMarker()
  const existing = await records.createOption(`${marker}-existing`, `Existing ${marker}`)
  const value = `${marker}-partner`
  const label = `New ${marker}`
  const renamed = `Renamed ${marker}`
  await page.goto('/backend/config/customers#customer-dictionary-company_relationship_types')
  const section = page.getByRole('region', { name: 'Company types', exact: true })
  await expect(page.getByRole('heading', { name: 'Company types', exact: true }).first()).toBeVisible()
  const search = section.getByPlaceholder('Search entries…')
  await search.fill(marker)
  await expect(section.getByRole('cell', { name: existing.label, exact: true })).toBeVisible()
  await section.getByRole('button', { name: 'Add entry', exact: true }).click()
  const dialog = page.getByRole('dialog')
  const labelInput = dialog.getByRole('textbox', { name: 'Label', exact: true })
  await dialog.getByRole('textbox', { name: /^Value/ }).fill(value)
  await labelInput.fill(label)
  const created = await waitForApiMutation(page, dictionary, () => labelInput.press('ControlOrMeta+Enter'))
  expect(created.status()).toBe(201)
  const id = expectId((await created.json()).id, 'Dictionary entry created in settings')
  records.trackOption(id)
  await expect(dialog).toBeHidden()
  const row = section.getByRole('row').filter({ has: page.getByRole('cell', { name: value, exact: true }) })
  await row.getByRole('cell', { name: label, exact: true }).click()
  await labelInput.fill(`Discarded ${marker}`)
  await labelInput.press('Escape')
  await expect(dialog).toBeHidden()
  await row.getByRole('cell', { name: label, exact: true }).click()
  await expect(labelInput).toHaveValue(label)
  await labelInput.fill(renamed)
  const edited = await waitForApiMutation(page, `${dictionary}/${id}`, () => labelInput.press('ControlOrMeta+Enter'), 'PATCH')
  expect(edited.ok()).toBe(true)
  expect(edited.request().postDataJSON()).toEqual({ label: renamed })
  await expect(dialog).toBeHidden()
  await expect(row.getByRole('cell', { name: renamed, exact: true })).toBeVisible()
  await page.reload()
  await search.fill(marker)
  await expect(row.getByRole('cell', { name: renamed, exact: true })).toBeVisible()
})
