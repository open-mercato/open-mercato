import { randomUUID } from 'node:crypto'
import { expect, type APIRequestContext, type Locator, type Page, type Response } from '@playwright/test'
import { apiRequest } from '@open-mercato/core/helpers/integration/api'
import { setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { fillControlledInput, waitForApiMutation } from '@open-mercato/core/helpers/integration/ui'
import { ENTERPRISE_GDPR_NOTICE_ACK_COOKIE } from '@open-mercato/shared/lib/enterprise/gdpr-warning'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { withRelationshipHealthEditor } from './helpers/relationshipHealth'

export const integrationMeta = { dependsOnModules: ['customers', 'auth', 'directory', 'entities'] }

const healthLabel = 'Relationship health'
const healthKind = 'relationship_health'
const entities = { people: 'person', companies: 'company' } as const
type Collection = keyof typeof entities
type Option = { value: string; label: string }
const marker = () => `health${randomUUID().replaceAll('-', '')}`
const apiPath = (collection: Collection) => `/api/customers/${collection}`
const listPath = (collection: Collection) => `/backend/customers/${collection}`
const detailPath = (collection: Collection, id: string) => `${listPath(collection)}-v2/${id}`
const legacyDetailPath = (collection: Collection, id: string) => `${listPath(collection)}/${id}`

function makeRecords(request: APIRequestContext, token: string) {
  const { tenantId, organizationId } = getTokenContext(token)
  const headers = { Cookie: `om_selected_tenant=${tenantId}; om_selected_org=${organizationId}; locale=en` }
  const cleanupPaths: string[] = []
  function track(collection: Collection, id: string) {
    cleanupPaths.push(`${apiPath(collection)}?id=${id}`)
    return id
  }
  async function create(path: string, data: Record<string, unknown>) {
    const response = await apiRequest(request, 'POST', path, { token, headers, data, retryTransport: false })
    expect(response.status(), `Create fixture at ${path}`).toBe(201)
    return expectId((await readJsonSafe<{ id: string }>(response))?.id, `Created ID at ${path}`)
  }
  async function customer(collection: Collection, prefix: string, suffix: string, fields: Record<string, unknown>) {
    const id = await create(apiPath(collection), {
      displayName: `${prefix} ${suffix}`,
      ...(collection === 'people' && { firstName: prefix, lastName: suffix }),
      ...fields,
    })
    return track(collection, id)
  }
  return {
    track,
    customer,
    async option(kind = healthKind): Promise<Option> {
      const value = marker()
      const option = { value, label: `Label ${value}` }
      const path = `/api/customers/dictionaries/${kind}`
      const id = await create(path, option)
      cleanupPaths.push(`${path}/${id}`)
      return option
    },
    async legacyCompany() {
      const path = `/api/customers/dictionaries/${healthKind}`
      const label = 'Monitor closely'
      const optionId = await create(path, { value: 'monitor', label })
      cleanupPaths.push(`${path}/${optionId}`)
      const id = await customer('companies', marker(), 'Legacy', { customFields: { relationship_health: 'monitor' } })
      await withClient(async (client) => {
        const updated = await client.query(
          `update customer_entities set relationship_health = null, relationship_health_hash = null
           where id = $1 and tenant_id = $2 and organization_id = $3 and kind = 'company' and deleted_at is null`,
          [id, tenantId, organizationId],
        )
        expect(updated.rowCount).toBe(1)
      })
      return { id, label }
    },
    async update(collection: Collection, id: string, data: Record<string, unknown>) {
      const response = await apiRequest(request, 'PUT', apiPath(collection), { token, headers, data: { id, ...data } })
      expect(response.status(), `Concurrent update of ${collection} ${id}`).toBe(200)
    },
    async detail(collection: Collection, id: string) {
      const response = await apiRequest(request, 'GET', `${apiPath(collection)}/${id}`, { token, headers })
      expect(response.status()).toBe(200)
      const body = await readJsonSafe<Record<string, Record<string, unknown>>>(response)
      if (!body) throw new Error('[internal] Missing customer detail response')
      const record = body[entities[collection]]
      expect(record).toMatchObject({ id })
      return { record, customFields: body.customFields }
    },
    async cleanup() {
      const failures: unknown[] = []
      for (const path of cleanupPaths.reverse()) {
        try {
          const response = await apiRequest(request, 'DELETE', path, { token, headers })
          expect([200, 204, 404], `Delete fixture at ${path}`).toContain(response.status())
        } catch (error) {
          failures.push(error)
        }
      }
      expect(failures, 'Fixture cleanup failures').toEqual([])
    },
  }
}

const test = withRelationshipHealthEditor().extend<{ records: ReturnType<typeof makeRecords> }>({
  records: async ({ page, request, baseURL, editor }, run) => {
    await setAuthSessionCookies(page, editor, { baseUrl: baseURL, locale: 'en' })
    await page.context().addCookies([{
      name: ENTERPRISE_GDPR_NOTICE_ACK_COOKIE,
      value: 'ack',
      url: baseURL ?? process.env.BASE_URL ?? 'http://localhost:3000',
      sameSite: 'Lax',
    }])
    const records = makeRecords(request, editor)
    try {
      await run(records)
    } finally {
      await records.cleanup()
    }
  },
})

async function reveal(page: Page, section: RegExp, field: Locator) {
  const toggle = page.getByRole('button', { name: section }).first()
  await expect(toggle).toBeVisible()
  if ((await toggle.getAttribute('aria-expanded')) !== 'true') await toggle.click()
  await expect(field).toBeVisible()
}

async function healthEditor(page: Page, collection: Collection, detail: boolean) {
  const field = page.getByRole('combobox', { name: healthLabel, exact: true })
  const renewal = page.locator('[data-crud-field-id="cf_renewal_quarter"]').getByRole('combobox')
  if (detail) {
    await reveal(page, collection === 'companies' ? /^Classification$/i : /^Company & role$/i, field)
    if (collection === 'companies') await reveal(page, /^Custom attributes$/i, renewal)
  }
  if (collection === 'companies') {
    await expect(renewal).toBeEnabled()
    await expect(page.locator('[data-crud-field-id="cf_relationship_health"]')).toHaveCount(0)
  }
  for (const name of ['Status', 'Lifecycle stage']) {
    await expect(page.getByRole('combobox', { name, exact: true })).toBeEnabled()
  }
  await expect(field).toHaveCount(1)
  await expect(field).toBeEnabled()
  return field
}

function expectNativeWrite(response: Response, value: string | null) {
  expect(response.request().postDataJSON()).toMatchObject({ relationshipHealth: value })
  expect(response.request().postData()).not.toContain('relationship_health')
}

const operators = {
  is: ['First'],
  is_not: ['Second', 'Other'],
  is_any_of: ['First', 'Second'],
  is_none_of: ['Other'],
  is_empty: ['Empty'],
}
type Operator = keyof typeof operators

async function applyColumnFilter(page: Page, operator: Operator, options: Option[]) {
  const panel = page.getByTestId('advanced-filter-panel')
  await page.getByTestId('advanced-filter-trigger').click()
  await panel.getByRole('button', { name: 'Add condition', exact: true }).click()
  await page.getByRole('textbox', { name: 'Search field…' }).fill(healthLabel)
  await page.getByRole('option', { name: healthLabel, exact: true }).click()
  const selector = panel.getByLabel('Select operator')
  await selector.click()
  const choices = page.getByRole('listbox').getByRole('option')
  await expect.poll(async () => (await choices.allTextContents()).sort())
    .toEqual(Object.keys(operators).map((key) => key.replaceAll('_', ' ')).sort())
  await page.getByRole('option', { name: operator.replaceAll('_', ' '), exact: true }).click()
  if (options.length) {
    await panel.getByLabel('Select value').click()
    for (const option of options) {
      const choice = page.getByRole('option', { name: option.label, exact: true })
      await choice.click()
      if (options.length > 1) await expect(choice).toHaveAttribute('aria-selected', 'true')
    }
    if (options.length > 1) await panel.getByTestId('multi-value-trigger').click()
  } else {
    await expect(panel.getByLabel('Select value')).toHaveCount(0)
  }
  await selector.focus()
  await page.keyboard.press('Escape')
  await expect(panel).toBeHidden()
  await expect(page.getByTestId('active-filter-chip')).toContainText(healthLabel)
}

for (const collection of Object.keys(entities) as Collection[]) {
  test(`TC-CRM-7700 ${collection} create and detail have one editable health control and persist its selection`, async ({ page, records }) => {
    const prefix = marker()
    const initial = await records.option()
    const changed = await records.option()
    await page.goto(`${listPath(collection)}/create`)
    if (collection === 'people') {
      await fillControlledInput(page.getByRole('textbox', { name: /^First name/ }), prefix)
      await fillControlledInput(page.getByRole('textbox', { name: /^Last name/ }), 'Person')
    } else {
      await fillControlledInput(page.getByRole('textbox', { name: /^Display name/ }), `${prefix} Company`)
    }
    const field = await healthEditor(page, collection, false)
    await field.click()
    await page.getByRole('option', { name: initial.label, exact: true }).click()
    await expect(field).toHaveText(initial.label)
    const submit = collection === 'people' ? 'Create Person' : 'Create Company'
    const created = await waitForApiMutation(page, apiPath(collection), () =>
      page.getByRole('button', { name: submit, exact: true }).first().click())
    expect(created.status()).toBe(201)
    const id = records.track(collection, expectId((await created.json()).id, 'Created customer ID'))
    expectNativeWrite(created, initial.value)
    await expect(page).toHaveURL((url) => url.pathname === detailPath(collection, id))
    const editor = await healthEditor(page, collection, true)
    await expect(editor).toHaveText(initial.label)
    await editor.click()
    await page.getByRole('option', { name: changed.label, exact: true }).click()
    const saved = await waitForApiMutation(page, apiPath(collection), () =>
      page.getByRole('button', { name: 'Save', exact: true }).click(), 'PUT')
    expect(saved.status()).toBe(200)
    expectNativeWrite(saved, changed.value)
    expect((await records.detail(collection, id)).record.relationshipHealth).toBe(changed.value)
  })

  for (const operator of Object.keys(operators) as Operator[]) {
    test(`TC-CRM-7700 ${collection} relationship health column filter ${operator} returns the exact rows`, async ({ page, records }) => {
      const prefix = marker()
      const first = await records.option()
      const second = await records.option()
      const values = { First: first.value, Second: second.value, Other: marker(), Empty: null }
      for (const [suffix, relationshipHealth] of Object.entries(values)) {
        await records.customer(collection, prefix, suffix, { relationshipHealth })
      }
      await page.goto(`${listPath(collection)}?search=${prefix}`)
      const heading = page.getByRole('columnheader', { name: /\bRelationship health\b/ })
      await expect(heading).toHaveCount(1)
      await expect(heading).toBeVisible()
      const table = page.getByRole('table').filter({ has: heading })
      const rows = table.getByRole('row').filter({ has: page.getByRole('cell') })
      await expect(rows).toHaveCount(4)
      await expect(rows.filter({ hasText: `${prefix} First` }).getByRole('cell', { name: first.label, exact: true })).toBeVisible()
      const options = operator === 'is_empty' ? [] : operator.endsWith('_of') ? [first, second] : [first]
      const value = options.length > 1 ? JSON.stringify(options.map((option) => option.value)) : options[0]?.value ?? null
      const [response] = await Promise.all([
        page.waitForResponse((response) => {
          const url = new URL(response.url())
          const rule = 'filter[root][children][0]'
          return url.pathname === apiPath(collection) && response.request().method() === 'GET'
            && url.searchParams.get('search') === prefix
            && url.searchParams.get(`${rule}[field]`) === healthKind
            && url.searchParams.get(`${rule}[op]`) === operator
            && url.searchParams.get(`${rule}[value]`) === value
        }),
        applyColumnFilter(page, operator, options),
      ])
      expect(response.status()).toBe(200)
      await expect(rows).toHaveCount(operators[operator].length)
      for (const suffix of operators[operator]) {
        await expect(rows.getByRole('link', { name: `${prefix} ${suffix}`, exact: true })).toBeVisible()
      }
    })
  }
}

for (const action of ['Use this value', 'Clear legacy value']) {
  test(`TC-CRM-7700 legacy-only company alert saves “${action}”`, async ({ page, records, health, editor }) => {
    const { id, label } = await records.legacyCompany()
    const api = health.customers('companies', { token: editor })
    const matches = () => api.list({ id, relationshipHealth: 'MONITOR' })
    const before = await records.detail('companies', id)
    expect(before.record.relationshipHealth).toBeNull()
    expect(before.customFields.relationship_health).toBe('monitor')
    expect(await matches()).toMatchObject({ total: 0, items: [] })
    await page.goto(detailPath('companies', id))
    const field = await healthEditor(page, 'companies', true)
    await expect(field).toHaveText('Select relationship health')
    const warning = page.getByRole('alert').filter({ hasText: 'Not reconciled' })
    await expect(warning).toContainText(`The previous custom field shows “${label}”.`)
    await expect(warning.getByRole('button', { name: 'Use this value' })).toBeEnabled()
    await expect(warning.getByRole('button', { name: 'Clear legacy value' })).toBeEnabled()
    await expect(page.getByTestId('company-detail-header')).toContainText('(Not reconciled)')
    await warning.getByRole('button', { name: action }).click()
    const expected = action === 'Use this value' ? 'monitor' : null
    if (expected) await expect(field).toHaveText(label)
    else await expect(page.getByRole('status').filter({ hasText: 'Saving will clear the previous custom field value.' })).toBeVisible()
    const saved = await waitForApiMutation(page, apiPath('companies'), () =>
      page.getByRole('button', { name: 'Save', exact: true }).click(), 'PUT')
    expect(saved.status()).toBe(200)
    expectNativeWrite(saved, expected)
    const after = await records.detail('companies', id)
    expect(after.record.relationshipHealth).toBe(expected)
    expect(after.customFields.relationship_health ?? null).toBe(expected)
    expect(await matches()).toMatchObject(expected
      ? { total: 1, items: [{ id, relationship_health: expected }] }
      : { total: 0, items: [] })
    await expect(page.getByTestId('company-detail-header')).not.toContainText('(Not reconciled)')
    await expect(warning).toHaveCount(0)
  })
}

for (const action of ['Use this value', 'Clear legacy value']) {
  test(`TC-CRM-7700 legacy-only company detail tile saves “${action}” at once`, async ({ page, records }) => {
    const { id, label } = await records.legacyCompany()
    await page.goto(legacyDetailPath('companies', id))
    const warning = page.getByRole('alert').filter({ hasText: 'Not reconciled' })
    await expect(warning).toContainText(`The previous custom field shows “${label}”.`)
    await expect(page.locator('[data-crud-field-id="cf_relationship_health"]')).toHaveCount(0)
    const saved = await waitForApiMutation(page, apiPath('companies'), () =>
      warning.getByRole('button', { name: action, exact: true }).click(), 'PUT')
    expect(saved.status()).toBe(200)
    const expected = action === 'Use this value' ? 'monitor' : null
    expectNativeWrite(saved, expected)
    await expect(warning).toHaveCount(0)
    const after = await records.detail('companies', id)
    expect(after.record.relationshipHealth).toBe(expected)
    expect(after.customFields.relationship_health ?? null).toBe(expected)
    await page.reload()
    await expect(page.getByRole('alert').filter({ hasText: 'Not reconciled' })).toHaveCount(0)
    if (expected) await expect(page.getByText(label, { exact: true }).first()).toBeVisible()
  })
}

test('TC-CRM-7700 a stale legacy-only alert save on the company detail shows the conflict bar and changes nothing', async ({ page, records }) => {
  const { id } = await records.legacyCompany()
  await page.goto(legacyDetailPath('companies', id))
  const warning = page.getByRole('alert').filter({ hasText: 'Not reconciled' })
  await expect(warning).toBeVisible()
  await records.update('companies', id, { displayName: `Stale ${marker()}` })
  const rejected = await waitForApiMutation(page, apiPath('companies'), () =>
    warning.getByRole('button', { name: 'Use this value', exact: true }).click(), 'PUT')
  expect(rejected.status()).toBe(409)
  expect(rejected.request().headers()[OPTIMISTIC_LOCK_HEADER_NAME]).toBeTruthy()
  await expect(page.getByTestId('record-conflict-banner')).toContainText(/modified by someone else/i)
  const after = await records.detail('companies', id)
  expect(after.record.relationshipHealth).toBeNull()
  expect(after.customFields.relationship_health).toBe('monitor')
})

test('TC-CRM-7700 editing health in Edit tags preserves the other classification editors and values', async ({ page, records }) => {
  const status = await records.option('statuses')
  const lifecycle = await records.option('lifecycle-stages')
  const temperature = await records.option('temperature')
  const renewal = await records.option('renewal-quarters')
  const health = await records.option()
  const fields = { status: status.value, lifecycleStage: lifecycle.value, temperature: temperature.value, renewalQuarter: renewal.value }
  const id = await records.customer('companies', marker(), 'Tags', { ...fields, customFields: { renewal_quarter: 'Q3' } })
  await page.goto(detailPath('companies', id))
  const edit = page.getByRole('button', { name: 'Edit tags', exact: true })
  const dialog = page.getByRole('dialog', { name: 'Edit tags' })
  await edit.click()
  await dialog.getByRole('button', { name: `${healthLabel} 0`, exact: true }).click()
  await dialog.getByRole('button', { name: health.label, exact: true }).click()
  const saved = await waitForApiMutation(page, apiPath('companies'), () =>
    dialog.getByRole('button', { name: 'Save', exact: true }).click(), 'PUT')
  expect(saved.status()).toBe(200)
  expect(saved.request().postDataJSON()).toEqual({ id, relationshipHealth: health.value })
  await expect(dialog).toBeHidden()
  await expect(page.getByTestId('company-detail-header')).toContainText(health.label)
  const after = await records.detail('companies', id)
  expect(after.record).toMatchObject({ ...fields, relationshipHealth: health.value })
  expect(after.customFields.renewal_quarter).toBe('Q3')
  await edit.click()
  const categories = { Status: status, Lifecycle: lifecycle, Temperature: temperature, 'Renewal quarter': renewal, [healthLabel]: health }
  for (const [name, option] of Object.entries(categories)) {
    await dialog.getByRole('button', { name: `${name} 1`, exact: true }).click()
    await expect(dialog.getByRole('button', { name: option.label, exact: true, pressed: true })).toBeEnabled()
  }
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
})

for (const collection of ['people', 'companies'] as const) {
  test(`TC-CRM-7700 a stale ${collection} health save from Edit tags shows the conflict bar and keeps the newer value`, async ({ page, records }) => {
    const first = await records.option()
    const newer = await records.option()
    const stale = await records.option()
    const id = await records.customer(collection, marker(), 'Stale', { relationshipHealth: first.value })
    await page.goto(detailPath(collection, id))
    const edit = page.getByRole('button', { name: 'Edit tags', exact: true })
    await expect(edit).toBeVisible()
    await records.update(collection, id, { relationshipHealth: newer.value })
    const dialog = page.getByRole('dialog', { name: 'Edit tags' })
    await edit.click()
    await dialog.getByRole('button', { name: `${healthLabel} 1`, exact: true }).click()
    await dialog.getByRole('button', { name: stale.label, exact: true }).click()
    const rejected = await waitForApiMutation(page, apiPath(collection), () =>
      dialog.getByRole('button', { name: 'Save', exact: true }).click(), 'PUT')
    expect(rejected.status()).toBe(409)
    expect(rejected.request().headers()[OPTIMISTIC_LOCK_HEADER_NAME]).toBeTruthy()
    expect(rejected.request().postDataJSON()).toEqual({ id, relationshipHealth: stale.value })
    await expect(dialog).toBeHidden()
    await expect(page.getByTestId('record-conflict-banner')).toContainText(/modified by someone else/i)
    const after = await records.detail(collection, id)
    expect(after.record.relationshipHealth).toBe(newer.value)
  })
}

test('TC-CRM-7700 dictionary settings shows the relationship health section and its entries', async ({ page, records }) => {
  const entry = await records.option()
  await page.goto(`/backend/config/customers#customer-dictionary-${healthKind}`)
  const section = page.getByRole('region', { name: healthLabel, exact: true })
  await expect(section).toBeVisible()
  await section.getByPlaceholder('Search entries…').fill(entry.value)
  await expect(section.getByRole('cell', { name: entry.label, exact: true })).toBeVisible()
})
