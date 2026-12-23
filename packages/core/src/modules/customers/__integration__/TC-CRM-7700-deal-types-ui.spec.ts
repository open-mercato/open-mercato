import { randomUUID } from 'node:crypto'
import { expect, test as base, type APIRequestContext, type Locator, type Page } from '@playwright/test'
import { z } from 'zod'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { acknowledgeGlobalNotices, login } from '@open-mercato/core/helpers/integration/auth'
import { createUserFixture, deleteUserIfExists, setUserAclVisibility } from '@open-mercato/core/helpers/integration/authFixtures'
import {
  createCompanyFixture, createDealFixture, createPipelineFixture, createPipelineStageFixture,
  deleteEntityByBody, deleteEntityIfExists, readJsonSafe,
} from '@open-mercato/core/helpers/integration/crmFixtures'
import { deleteEntityByPathIfExists, getTokenContext } from '@open-mercato/core/helpers/integration/generalFixtures'
import { fillControlledInput, waitForApiMutation } from '@open-mercato/core/helpers/integration/ui'

export const integrationMeta = { dependsOnModules: ['customers', 'auth'] }

const dealsApi = '/api/customers/deals'
const dictionaryApi = '/api/customers/dictionaries/deal_types'
const dealsPage = '/backend/customers/deals'
const idSchema = z.object({ id: z.string().uuid() })
const entrySchema = idSchema.extend({ value: z.string(), label: z.string() })
const detailSchema = z.object({
  deal: idSchema.extend({
    title: z.string(), dealType: z.string().nullable(),
    pipelineId: z.string().nullable(), pipelineStageId: z.string().nullable(),
  }),
  linkedCompanyIds: z.array(z.string()),
})

function makeRecords(request: APIRequestContext, token: string, onCleanup: (remove: () => Promise<void>) => void) {
  function trackDeal(id: string) {
    onCleanup(() => deleteEntityIfExists(request, token, dealsApi, id))
    return id
  }
  function trackEntry(id: string) {
    onCleanup(() => deleteEntityByPathIfExists(request, token, `${dictionaryApi}/${id}`))
  }
  return {
    trackEntry,
    async entry() {
      const marker = randomUUID()
      const data = { value: `Motion-${marker}`, label: `Account expansion ${marker}` }
      const response = await apiRequest(request, 'POST', dictionaryApi, { token, data })
      expect(response.status()).toBe(201)
      const entry = entrySchema.parse(await readJsonSafe(response))
      trackEntry(entry.id)
      expect(entry).toMatchObject(data)
      return entry
    },
    async deal(input: Parameters<typeof createDealFixture>[2]) {
      return trackDeal(await createDealFixture(request, token, input))
    },
    async company() {
      const id = await createCompanyFixture(request, token, `Deal type company ${randomUUID()}`)
      onCleanup(() => deleteEntityIfExists(request, token, '/api/customers/companies', id))
      return id
    },
    async lane() {
      const marker = randomUUID()
      const pipelineId = await createPipelineFixture(request, token, { name: `Deal type pipeline ${marker}`, isDefault: false })
      onCleanup(() => deleteEntityByBody(request, token, '/api/customers/pipelines', pipelineId))
      const label = `Qualifying ${marker}`
      const pipelineStageId = await createPipelineStageFixture(request, token, { pipelineId, label, order: 0 })
      onCleanup(() => deleteEntityByBody(request, token, '/api/customers/pipeline-stages', pipelineStageId))
      return { label, pipelineId, pipelineStageId }
    },
    async createdBy(button: Locator) {
      const response = await waitForApiMutation(button.page(), dealsApi, () => button.click())
      expect(response.status()).toBe(201)
      return trackDeal(idSchema.parse(await response.json()).id)
    },
    async detail(id: string) {
      const response = await apiRequest(request, 'GET', `${dealsApi}/${id}`, { token })
      expect(response.status()).toBe(200)
      return detailSchema.parse(await readJsonSafe(response))
    },
  }
}

const test = base.extend<{
  adminToken: string
  records: ReturnType<typeof makeRecords>
  dealType: z.infer<typeof entrySchema>
  adminPage: Page
}>({
  adminToken: async ({ request }, provideFixture) => { await provideFixture(await getAuthToken(request, 'admin')) },
  records: async ({ request, adminToken }, provideFixture) => {
    const cleanups: Array<() => Promise<void>> = []
    try {
      await provideFixture(makeRecords(request, adminToken, (remove) => cleanups.push(remove)))
    } finally {
      const failures: unknown[] = []
      for (const remove of cleanups.reverse()) {
        try {
          await remove()
        } catch (error) {
          failures.push(error)
        }
      }
      expect(failures, 'Fixture cleanup failures').toEqual([])
    }
  },
  dealType: async ({ records }, provideFixture) => { await provideFixture(await records.entry()) },
  page: async ({ page }, provideFixture) => {
    const hydrationErrors: string[] = []
    const recordHydrationError = (message: string) => {
      if (/hydrat(?:ion|ing)|(?:Minified React error #|react\.dev\/errors\/)(?:418|419|421|422|423|425)\b/i.test(message)) {
        hydrationErrors.push(message)
      }
    }
    page.on('pageerror', (error) => recordHydrationError(error.message))
    page.on('console', (message) => {
      if (message.type() === 'error') recordHydrationError(message.text())
    })
    await provideFixture(page)
    expect(hydrationErrors, 'CRM pages should hydrate without errors').toEqual([])
  },
  adminPage: async ({ page }, provideFixture) => {
    await login(page, 'admin')
    await page.context().addCookies([{ name: 'locale', value: 'en', url: new URL(page.url()).origin }])
    await provideFixture(page)
  },
})

function typeField(scope: Page | Locator) {
  return scope.getByRole('combobox', { name: 'Deal type', exact: true })
}

async function selectType(field: Locator, label: string) {
  await field.click()
  await field.page().getByRole('option', { name: label, exact: true }).click()
  await expect(field).toHaveText(label)
}

async function expand(group: Locator) {
  if (await group.getAttribute('aria-expanded') === 'false') await group.click()
}

async function openEditor(page: Page, id: string) {
  await page.goto(`${dealsPage}/${id}`)
  const field = typeField(page)
  const panel = page.getByRole('button', { name: 'Expand form panel', exact: true })
  const group = page.getByRole('button', { name: /^Deal details\b/i, expanded: false })
  await expect(field.or(panel).or(group).first()).toBeVisible()
  if (await panel.isVisible()) await panel.click()
  await expect(field.or(group).first()).toBeVisible()
  if (await group.isVisible()) await group.click()
  await expect(field).toBeEnabled()
  return field
}

async function saveEditor(page: Page) {
  const save = page.getByRole('button', { name: 'Save', exact: true })
  const response = await waitForApiMutation(page, dealsApi, () => save.click(), 'PUT')
  expect(response.status()).toBe(200)
}

function rowWithTitle(page: Page, title: string) {
  return page.getByRole('row').filter({ has: page.getByText(title, { exact: true }) })
}

function card(page: Page, title: string) {
  return page.getByLabel(`Deal: ${title}`, { exact: true })
}

async function openPipeline(page: Page, pipelineId: string) {
  await page.goto(`${dealsPage}/pipeline?pipelineId=${pipelineId}`)
}

test.describe('TC-CRM-7700 deal types — standalone create', () => {
  test('saves the selected dictionary value from More details', async ({ adminPage: page, records, dealType }) => {
    const title = `Standalone ${randomUUID()}`
    await page.goto(`${dealsPage}/create`)
    const create = page.getByRole('button', { name: 'Create deal', exact: true }).first()
    await expect(create).toBeEnabled()
    await fillControlledInput(page.getByRole('textbox', { name: /^Deal title\b/ }), title)
    await expand(page.getByRole('button', { name: 'More details', exact: true }))
    await selectType(typeField(page), dealType.label)
    const id = await records.createdBy(create)
    expect((await records.detail(id)).deal).toMatchObject({ title, dealType: dealType.value })
  })
})

test.describe('TC-CRM-7700 deal types — embedded create on companies-v2', () => {
  test('saves a typed deal linked to the company', async ({ adminPage: page, records, dealType }) => {
    const companyId = await records.company()
    const title = `Embedded ${randomUUID()}`
    await page.goto(`/backend/customers/companies-v2/${companyId}?tab=deals`)
    await expect(page.getByRole('tab', { name: /^Deals\b/ })).toHaveAttribute('aria-selected', 'true')
    await page.getByRole('button', { name: 'Add deal', exact: true }).first().click()
    const dialog = page.getByRole('dialog', { name: 'Create deal', exact: true })
    await fillControlledInput(dialog.getByRole('textbox', { name: /^Title\b/ }), title)
    await selectType(typeField(dialog), dealType.label)
    const id = await records.createdBy(dialog.getByRole('button', { name: /^Save deal\b/ }))
    expect(await records.detail(id)).toMatchObject({
      deal: { title, dealType: dealType.value }, linkedCompanyIds: [companyId],
    })
  })
})

test.describe('TC-CRM-7700 deal types — Kanban quick create', () => {
  test('saves the selected type in the chosen lane', async ({ adminPage: page, records, dealType }) => {
    const lane = await records.lane()
    const title = `Quick ${randomUUID()}`
    await openPipeline(page, lane.pipelineId)
    await page.getByRole('button', { name: `Quickly add a deal to ${lane.label}`, exact: true }).click()
    const dialog = page.getByRole('dialog', { name: 'Quick deal', exact: true })
    await fillControlledInput(dialog.getByRole('textbox', { name: /^Deal title\b/ }), title)
    await expand(dialog.getByRole('button', { name: /^More details\b/ }))
    await selectType(typeField(dialog), dealType.label)
    const id = await records.createdBy(dialog.getByRole('button', { name: 'Add deal', exact: true }))
    expect((await records.detail(id)).deal).toMatchObject({
      title, dealType: dealType.value, pipelineId: lane.pipelineId, pipelineStageId: lane.pipelineStageId,
    })
  })
})

test.describe('TC-CRM-7700 deal types — detail edit', () => {
  test('retains an unknown token when only the title is edited', async ({ adminPage: page, records }) => {
    const unknown = `Legacy-${randomUUID()}`
    const id = await records.deal({ title: `Detail ${randomUUID()}`, dealType: unknown })
    const title = `Renamed ${randomUUID()}`
    const field = await openEditor(page, id)
    await expect(field).toHaveText(`${unknown} (not in list)`)
    await fillControlledInput(page.getByRole('textbox', { name: /^Title\b/ }), title)
    await saveEditor(page)
    expect((await records.detail(id)).deal).toMatchObject({ title, dealType: unknown })
  })

  test('changes the type and explicitly clears it with Unspecified', async ({ adminPage: page, records, dealType }) => {
    const previous = await records.entry()
    const id = await records.deal({ title: `Change and clear ${randomUUID()}`, dealType: previous.value })
    const field = await openEditor(page, id)
    await expect(field).toHaveText(previous.label)
    await selectType(field, dealType.label)
    await saveEditor(page)
    expect((await records.detail(id)).deal.dealType).toBe(dealType.value)
    await openEditor(page, id)
    await expect(field).toHaveText(dealType.label)
    await selectType(field, 'Unspecified')
    await saveEditor(page)
    expect((await records.detail(id)).deal.dealType).toBeNull()
  })
})

test.describe('TC-CRM-7700 deal types — deals list Duplicate', () => {
  test('copies the type from the source row', async ({ adminPage: page, records, dealType }) => {
    const title = `List duplicate ${randomUUID()}`
    const source = await records.deal({ title, dealType: dealType.value })
    await page.goto(`${dealsPage}?search=${encodeURIComponent(title)}`)
    await rowWithTitle(page, title).getByRole('button', { name: 'Open actions', exact: true }).click()
    const id = await records.createdBy(page.getByRole('menuitem', { name: 'Duplicate', exact: true }))
    expect(id).not.toBe(source)
    expect((await records.detail(id)).deal).toMatchObject({ title: `${title} (copy)`, dealType: dealType.value })
  })
})

test.describe('TC-CRM-7700 deal types — pipeline card Duplicate', () => {
  test('copies the card type into a separate deal in the same lane', async ({ adminPage: page, records, dealType }) => {
    const { pipelineId, pipelineStageId } = await records.lane()
    const title = `Card duplicate ${randomUUID()}`
    const source = await records.deal({ title, pipelineId, pipelineStageId, dealType: dealType.value })
    await openPipeline(page, pipelineId)
    await card(page, title).getByRole('button', { name: 'Deal actions', exact: true }).click()
    const id = await records.createdBy(page.getByRole('menuitem', { name: 'Duplicate', exact: true }))
    expect(id).not.toBe(source)
    expect((await records.detail(id)).deal).toMatchObject({
      title: `${title} (copy)`, dealType: dealType.value, pipelineId, pipelineStageId,
    })
  })
})

test.describe('TC-CRM-7700 deal types — read-only detail', () => {
  test('resolves the dictionary label with only customers.deals.view', async ({ page, request, adminToken, records, dealType }) => {
    const { tenantId, organizationId } = getTokenContext(adminToken)
    const email = `deal-type-viewer-${randomUUID()}@example.test`
    const password = `Qa1!${randomUUID()}`
    const title = `Viewer deal ${randomUUID()}`
    const id = await records.deal({ title, dealType: dealType.value })
    const userId = await createUserFixture(request, adminToken, { email, password, organizationId, roles: [] })
    try {
      await setUserAclVisibility(request, adminToken, { userId, organizations: [organizationId], features: ['customers.deals.view'] })
      await page.context().clearCookies()
      await acknowledgeGlobalNotices(page)
      const signedIn = await page.request.post('/api/auth/login', { form: { email, password } })
      expect(signedIn.status()).toBe(200)
      const url = new URL(signedIn.url()).origin
      await page.context().addCookies([
        { url, name: 'locale', value: 'en' },
        { url, name: 'om_selected_tenant', value: tenantId },
        { url, name: 'om_selected_org', value: organizationId },
      ])
      await page.goto(`${dealsPage}/${id}`)
      await expect(page.getByRole('heading', { name: title, exact: true })).toBeVisible()
      const fact = page.getByRole('term').filter({ hasText: /^Deal type$/ }).locator('..')
      await expect(fact.getByRole('definition')).toHaveText(dealType.label)
      await expect(typeField(page)).toHaveCount(0)
      await expect(page.getByRole('button', { name: 'Save', exact: true })).toHaveCount(0)
    } finally {
      await deleteUserIfExists(request, adminToken, userId)
    }
  })
})

test.describe('TC-CRM-7700 deal types — list column and filter', () => {
  test('shows labels and raw tokens and filters the rows by type', async ({ adminPage: page, records, dealType }) => {
    const prefix = `List filter ${randomUUID()}`
    const matching = `${prefix} matching`
    const other = `${prefix} other`
    const raw = `Unconfigured-${randomUUID()}`
    await records.deal({ title: matching, dealType: dealType.value })
    await records.deal({ title: other, dealType: raw })
    await page.goto(`${dealsPage}?search=${encodeURIComponent(prefix)}`)
    await expect(page.getByRole('columnheader', { name: /^Deal type\b/ })).toBeVisible()
    const kept = rowWithTitle(page, matching)
    const removed = rowWithTitle(page, other)
    await expect(kept.getByRole('cell', { name: dealType.label, exact: true })).toBeVisible()
    await expect(removed.getByRole('cell', { name: raw, exact: true })).toBeVisible()
    await page.getByRole('button', { name: 'Advanced filters', exact: true }).click()
    await page.getByRole('button', { name: 'Add condition', exact: true }).click()
    await page.getByRole('option', { name: 'Deal type', exact: true }).click()
    await page.getByRole('combobox', { name: 'Select value', exact: true }).click()
    const [filtered] = await Promise.all([
      page.waitForResponse((response) => {
        const url = new URL(response.url())
        return url.pathname === dealsApi && url.searchParams.get('filter[root][children][0][value]') === dealType.value
      }),
      page.getByRole('option', { name: dealType.label, exact: true }).click(),
    ])
    expect(filtered.status()).toBe(200)
    const params = new URL(filtered.url()).searchParams
    expect(params.get('filter[root][children][0][field]')).toBe('deal_type')
    expect(params.has('dealType')).toBe(false)
    expect(params.has('dealTypeEmpty')).toBe(false)
    await page.keyboard.press('Escape')
    await expect(page.getByRole('row').filter({ hasText: prefix })).toHaveCount(1)
    await expect(kept).toBeVisible()
    await expect(removed).toHaveCount(0)
  })
})

test.describe('TC-CRM-7700 deal types — pipeline chip', () => {
  test('keeps the lane count and value in sync with typed and unspecified cards', async ({ adminPage: page, records, dealType }) => {
    const { label, pipelineId, pipelineStageId } = await records.lane()
    const typed = `Typed ${randomUUID()}`
    const untyped = `Unspecified ${randomUUID()}`
    const lane = { pipelineId, pipelineStageId, valueCurrency: 'USD' }
    await records.deal({ ...lane, title: typed, dealType: dealType.value, valueAmount: 125 })
    await records.deal({ ...lane, title: untyped, dealType: null, valueAmount: 70 })
    await openPipeline(page, pipelineId)
    const count = page.getByText(label, { exact: true }).locator('..')
    const header = count.locator('..')
    await expect(card(page, typed)).toBeVisible()
    await expect(card(page, untyped)).toBeVisible()
    await expect(count.getByText('2', { exact: true })).toBeVisible()
    await expect(header.getByText('195 USD', { exact: true })).toBeVisible()

    const chip = page.getByRole('button', { name: /^Deal type:/ })
    const popover = page.getByRole('dialog', { name: 'Deal type', exact: true })
    for (const scenario of [
      { choice: dealType.label, param: 'dealType', value: dealType.value, kept: typed, hidden: untyped, total: '125 USD' },
      { choice: 'Unspecified', param: 'dealTypeEmpty', value: 'true', kept: untyped, hidden: typed, total: '70 USD' },
    ]) {
      await chip.click()
      await popover.getByRole('button', { name: scenario.choice, exact: true }).click()
      const [aggregate] = await Promise.all([
        page.waitForResponse((response) => {
          const url = new URL(response.url())
          return url.pathname === `${dealsApi}/aggregate` && url.searchParams.get(scenario.param) === scenario.value
        }),
        popover.getByRole('button', { name: 'Apply', exact: true }).click(),
      ])
      expect(aggregate.status()).toBe(200)
      expect(await aggregate.json()).toMatchObject({
        perStage: expect.arrayContaining([expect.objectContaining({ stageId: pipelineStageId, count: 1 })]),
      })
      await expect(chip).toHaveAccessibleName(`Deal type: ${scenario.choice}`)
      await expect(card(page, scenario.kept)).toBeVisible()
      await expect(card(page, scenario.hidden)).toHaveCount(0)
      await expect(count.getByText('1', { exact: true })).toBeVisible()
      await expect(header.getByText(scenario.total, { exact: true })).toBeVisible()
    }
  })
})

test.describe('TC-CRM-7700 deal types — dictionary settings', () => {
  test('adds, relabels and deletes an entry in Deal types', async ({ adminPage: page, records, dealType }) => {
    const value = `${dealType.value}-added`
    const label = `${dealType.label} added`
    const revised = `${dealType.label} revised`
    await page.goto('/backend/config/customers#customer-dictionary-deal_types')
    const section = page.getByRole('region', { name: 'Deal types', exact: true })
    await section.getByPlaceholder('Search entries…').fill(dealType.value)
    const original = section.getByRole('cell', { name: dealType.label, exact: true })
    await expect(original).toBeVisible()
    await section.getByRole('button', { name: 'Add entry', exact: true }).click()
    const add = page.getByRole('dialog', { name: 'Add entry', exact: true })
    await add.getByRole('textbox', { name: /^Value\b/ }).fill(value)
    await add.getByRole('textbox', { name: 'Label', exact: true }).fill(label)
    const created = await waitForApiMutation(page, dictionaryApi, () => add.getByRole('button', { name: 'Save', exact: true }).click())
    expect(created.status()).toBe(201)
    const { id } = idSchema.parse(await created.json())
    records.trackEntry(id)

    const row = section.getByRole('row').filter({ has: page.getByRole('cell', { name: value, exact: true }) })
    await expect(row.getByRole('cell', { name: label, exact: true })).toBeVisible()
    await row.getByRole('cell', { name: value, exact: true }).click()
    const edit = page.getByRole('dialog', { name: 'Edit entry', exact: true })
    await edit.getByRole('textbox', { name: 'Label', exact: true }).fill(revised)
    await edit.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(row.getByRole('cell', { name: revised, exact: true })).toBeVisible()

    await row.getByRole('button', { name: 'Open actions', exact: true }).click()
    await page.getByRole('menuitem', { name: 'Delete', exact: true }).click()
    const confirm = page.getByRole('alertdialog', { name: `Delete "${revised}"?`, exact: true })
    const deleted = await waitForApiMutation(page, `${dictionaryApi}/${id}`, () => confirm.getByRole('button', { name: 'Confirm', exact: true }).click(), 'DELETE')
    expect(deleted.ok()).toBe(true)
    await expect(row).toHaveCount(0)
    await expect(original).toBeVisible()
  })
})
