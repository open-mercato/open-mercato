import { randomUUID } from 'node:crypto'
import { expect, test as base, type APIRequestContext, type Locator, type Page } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth'
import { fillControlledInput } from '@open-mercato/core/helpers/integration/ui'
import {
  createCompanyFixture,
  createDealFixture,
  createPipelineFixture,
  createPipelineStageFixture,
  deleteEntityByBody,
  deleteEntityIfExists,
  readJsonSafe,
} from '@open-mercato/core/helpers/integration/crmFixtures'

const currencyLabels = [
  'EUR',
  'USD – US Dollar',
  'GBP – British Pound',
  'PLN – Polish Zloty',
  'CHF',
  'JPY – Japanese Yen',
  'KES – Kenyan Shilling',
]

type DealSetup = {
  token: string
  companyName: string
  companyId: string
  pipelineName: string
  pipelineId: string
  stageLabel: string
  stageId: string
}

const test = base.extend<{ dealSetup: DealSetup }>({
  dealSetup: async ({ request }, use) => {
    const token = await getAuthToken(request)
    const suffix = randomUUID()
    const companyName = `Currency regression company ${suffix}`
    const pipelineName = `Currency regression pipeline ${suffix}`
    const stageLabel = `Currency regression stage ${suffix}`
    let companyId: string | null = null
    let pipelineId: string | null = null
    let stageId: string | null = null
    try {
      ;[companyId, pipelineId] = await Promise.all([
        createCompanyFixture(request, token, companyName),
        createPipelineFixture(request, token, { name: pipelineName }),
      ])
      stageId = await createPipelineStageFixture(request, token, { pipelineId, label: stageLabel, order: 0 })
      await use({ token, companyName, companyId, pipelineName, pipelineId, stageLabel, stageId })
    } finally {
      await Promise.all([
        deleteEntityIfExists(request, token, '/api/customers/companies', companyId).catch(() => {}),
        (async () => {
          await deleteEntityByBody(request, token, '/api/customers/pipeline-stages', stageId).catch(() => {})
          await deleteEntityByBody(request, token, '/api/customers/pipelines', pipelineId).catch(() => {})
        })(),
      ])
    }
  },
})

async function expectSavedCurrency(request: APIRequestContext, token: string, dealId: string, currency: string) {
  const response = await apiRequest(request, 'GET', `/api/customers/deals/${encodeURIComponent(dealId)}`, { token })
  expect(response.ok()).toBeTruthy()
  const payload = await readJsonSafe<{ deal?: { valueCurrency?: string } }>(response)
  expect(payload?.deal?.valueCurrency).toBe(currency)
}

async function openSelectOptions(combobox: Locator, expectedOption: Locator): Promise<void> {
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    if (await expectedOption.isVisible().catch(() => false)) return
    await expect(combobox).toBeEnabled({ timeout: 3_000 })
    await combobox.click({ timeout: 2_000 }).catch(() => {})
    const opened = await expect(expectedOption).toBeVisible({ timeout: 1_500 }).then(() => true).catch(() => false)
    if (opened) return
  }
  await expect(expectedOption).toBeVisible({ timeout: 5_000 })
}

async function selectComboboxOption(page: Page, combobox: Locator, optionName: string): Promise<void> {
  const option = page.getByRole('option', { name: optionName, exact: true })
  await openSelectOptions(combobox, option)
  await option.press('Enter')
  await expect(combobox).toHaveText(optionName, { timeout: 5_000 })
}

async function expandFormPanelIfCollapsed(page: Page): Promise<void> {
  await expect(page.locator('[data-zone-layout-mode][data-persistence-hydrated="true"]').first()).toBeVisible({ timeout: 10_000 })
  const expand = page.getByRole('button', { name: 'Expand form panel', exact: true })
  if (await expand.isVisible().catch(() => false)) {
    await expand.click()
  }
}

test.beforeEach(async ({ page, request, baseURL }) => {
  await page.route('**/api/customers/dictionaries/currency', (route) => route.fulfill({
    json: {
      id: randomUUID(),
      entries: [
        { id: randomUUID(), value: 'jpy', label: 'JPY – Japanese Yen' },
        { id: randomUUID(), value: 'USD', label: 'USD – US Dollar' },
        { id: randomUUID(), value: 'KES', label: 'Kenyan Shilling' },
        { id: randomUUID(), value: 'EUR', label: 'EUR' },
        { id: randomUUID(), value: 'GBP', label: 'GBP – British Pound' },
        { id: randomUUID(), value: 'PLN', label: 'PLN – Polish Zloty' },
        { id: randomUUID(), value: 'CHF', label: null },
      ],
    },
  }))

  const token = await getAuthToken(request, 'admin')
  await setAuthSessionCookies(page, token, { baseUrl: baseURL, locale: 'en' })
})

test('TC-CRM-7498: the create selector shows currency codes once and saves USD', async ({ page, request, dealSetup }, testInfo) => {
  const { token, companyName, pipelineName, stageLabel } = dealSetup
  const dealTitle = `Currency regression deal ${randomUUID()}`
  let dealId: string | null = null

  const findCreatedDeal = async (strict = true) => {
    const response = await apiRequest(request, 'GET', `/api/customers/deals?search=${encodeURIComponent(dealTitle)}&pageSize=10`, { token })
    if (strict) expect(response.ok()).toBeTruthy()
    if (!response.ok()) return null
    const payload = await readJsonSafe<{ items?: Array<{ id: string; title: string }> }>(response)
    return payload?.items?.find((item) => item.title === dealTitle)?.id ?? null
  }

  try {
    const pipelinesReady = page.waitForResponse(
      (response) => response.request().method() === 'GET' && new URL(response.url()).pathname === '/api/customers/pipelines',
      { timeout: 10_000 },
    )
    const currenciesReady = page.waitForResponse(
      (response) => response.request().method() === 'GET' && new URL(response.url()).pathname === '/api/customers/dictionaries/currency',
      { timeout: 10_000 },
    )
    await page.goto('/backend/customers/deals/create', { waitUntil: 'domcontentloaded' })
    const [pipelinesResponse, currenciesResponse] = await Promise.all([pipelinesReady, currenciesReady])
    expect(pipelinesResponse.ok()).toBeTruthy()
    expect(currenciesResponse.ok()).toBeTruthy()

    const createButton = page.getByRole('button', { name: 'Create deal', exact: true }).first()
    await expect(createButton).toBeEnabled()
    await fillControlledInput(page.getByRole('textbox', { name: 'Deal title *', exact: true }), dealTitle)
    await fillControlledInput(page.getByRole('textbox', { name: 'Deal value', exact: true }), '100')

    const stagesReady = page.waitForResponse(
      (response) => response.request().method() === 'GET' && new URL(response.url()).pathname === '/api/customers/pipeline-stages',
      { timeout: 10_000 },
    )
    await selectComboboxOption(page, page.getByRole('combobox', { name: 'Pipeline', exact: true }), pipelineName)
    await stagesReady.catch(() => null)
    await page.getByRole('list', { name: pipelineName, exact: true })
      .getByRole('button', { name: stageLabel, exact: true }).click()

    const companiesSearch = page.waitForResponse((response) => {
      const url = new URL(response.url())
      return response.request().method() === 'GET'
        && url.pathname === '/api/customers/companies'
        && url.searchParams.get('search') === companyName
    }, { timeout: 10_000 })
    await fillControlledInput(page.getByRole('searchbox', { name: 'Companies', exact: true }), companyName)
    expect((await companiesSearch).ok()).toBeTruthy()
    await page.getByRole('button', { name: companyName, exact: true }).click()

    const createCurrency = page.getByRole('combobox', { name: 'Currency', exact: true })
    const usdOption = page.getByRole('option', { name: 'USD – US Dollar', exact: true })
    await openSelectOptions(createCurrency, usdOption)
    await expect(page.getByRole('option')).toHaveText(currencyLabels)
    await page.screenshot({ path: testInfo.outputPath('currency-create-options.png'), fullPage: true })
    // fullPage screenshots resize the viewport, which can close an open Radix Select portal.
    await openSelectOptions(createCurrency, usdOption)
    await usdOption.press('Enter')
    await expect(createCurrency).toHaveText('USD – US Dollar')
    await page.screenshot({ path: testInfo.outputPath('currency-create-usd.png'), fullPage: true })

    const created = page.waitForResponse(
      (response) => response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/customers/deals',
      { timeout: 10_000 },
    )
    await createButton.click()
    const createResponse = await created
    expect(createResponse.status()).toBe(201)
    expect(createResponse.request().postDataJSON()).toMatchObject({ valueCurrency: 'USD' })
    dealId = await findCreatedDeal()
    expect(dealId).toBeTruthy()
    await expectSavedCurrency(request, token, dealId!, 'USD')
  } finally {
    dealId ??= await findCreatedDeal(false).catch(() => null)
    await deleteEntityIfExists(request, token, '/api/customers/deals', dealId).catch(() => {})
  }
})

test('TC-CRM-7498: the edit selector shows currency codes once and persists JPY after reopening', async ({ page, request, dealSetup }, testInfo) => {
  const { token, companyId, pipelineId, stageId } = dealSetup
  const dealId = await createDealFixture(request, token, {
    title: `Currency regression deal ${randomUUID()}`,
    companyIds: [companyId],
    pipelineId,
    pipelineStageId: stageId,
    valueAmount: 100,
    valueCurrency: 'USD',
  })

  try {
    await page.goto(`/backend/customers/deals/${encodeURIComponent(dealId)}`, { waitUntil: 'domcontentloaded' })
    await expandFormPanelIfCollapsed(page)
    const editCurrency = page.locator('[data-crud-field-id="valueCurrency"]').getByRole('combobox')
    await expect(editCurrency).toHaveText('USD – US Dollar')
    const jpyOption = page.getByRole('option', { name: 'JPY – Japanese Yen', exact: true })
    await openSelectOptions(editCurrency, jpyOption)
    await expect(page.getByRole('option')).toHaveText(currencyLabels)
    await jpyOption.press('Enter')
    await expect(editCurrency).toHaveText('JPY – Japanese Yen')

    const updated = page.waitForResponse(
      (response) => response.request().method() === 'PUT' && new URL(response.url()).pathname === '/api/customers/deals',
      { timeout: 10_000 },
    )
    await page.getByRole('button', { name: 'Save', exact: true }).click()
    const updateResponse = await updated
    expect(updateResponse.status()).toBe(200)
    expect(updateResponse.request().postDataJSON()).toMatchObject({ valueCurrency: 'JPY' })
    await expectSavedCurrency(request, token, dealId, 'JPY')

    await page.reload({ waitUntil: 'domcontentloaded' })
    await expandFormPanelIfCollapsed(page)
    await expect(editCurrency).toHaveText('JPY – Japanese Yen')
    await page.screenshot({ path: testInfo.outputPath('currency-reopened-jpy.png'), fullPage: true })
  } finally {
    await deleteEntityIfExists(request, token, '/api/customers/deals', dealId).catch(() => {})
  }
})
