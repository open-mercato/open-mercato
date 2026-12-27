import { randomUUID } from 'node:crypto'
import { expect, test as base, type APIResponse, type Locator, type Page } from '@playwright/test'
import { apiRequest, getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import { login, setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth'
import { deleteGeneralEntityIfExists, expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { expectConflictBanner } from '@open-mercato/core/helpers/integration/optimisticLockUi'
import { fillControlledInput, waitForApiMutation } from '@open-mercato/core/helpers/integration/ui'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'

export const integrationMeta = { dependsOnModules: ['customers', 'currencies', 'dictionaries', 'auth'] }

const deals = '/api/customers/deals'
const lines = '/api/customers/deal-line-items'
const currencyList = '**/api/customers/dictionaries/currency*'

type Fields = Record<string, unknown>
type Deal = { updatedAt: string; valueAmount: string | null; valueCurrency: string | null; valueMode: string }
type Line = { id: string; updatedAt: string; name: string; quantity: string; lineTotal: { amount: string; currencyCode: string } }
type Fixtures = {
  admin: string
  createDeal: (fields?: Fields) => Promise<string>
  deal: (id: string) => Promise<Deal>
  rows: (dealId: string) => Promise<Line[]>
  write: (path: string, data: Fields, version?: string) => Promise<APIResponse>
}

const test = base.extend<Fixtures>({
  page: async ({ page }, provide) => {
    const errors: string[] = []
    const check = (message: string) => {
      if (/hydrat(?:ion|ing|ed)|did not match|server rendered HTML didn't match|Minified React error #(418|419|42[1-5])\b/i.test(message)) {
        errors.push(message)
      }
    }
    page.on('console', (entry) => { if (['error', 'warning'].includes(entry.type())) check(entry.text()) })
    page.on('pageerror', (error) => { errors.push(error.message) })
    await provide(page)
    expect(errors).toEqual([])
  },
  admin: async ({}, provide) => {
    await provide(await withCredentialIsolatedRequest((auth) => getAuthToken(auth, 'admin')))
  },
  createDeal: async ({ request, admin }, provide) => {
    const created: string[] = []
    try {
      await provide(async (fields = {}) => {
        const response = await apiRequest(request, 'POST', deals, {
          token: admin, data: { title: `Lines ${randomUUID()}`, valueAmount: '500', valueCurrency: 'EUR', ...fields },
        })
        expect(response.status(), await response.text()).toBe(201)
        const id = expectId((await readJsonSafe<{ id: string }>(response))?.id, 'Deal ID')
        created.push(id)
        return id
      })
    } finally {
      for (const id of created) await deleteGeneralEntityIfExists(request, admin, deals, id)
    }
  },
  deal: async ({ request, admin }, provide) => {
    await provide(async (id) => (await (await apiRequest(request, 'GET', `${deals}/${id}?view=lite`, { token: admin })).json()).deal)
  },
  rows: async ({ request, admin }, provide) => {
    await provide(async (dealId) => (await (await apiRequest(request, 'GET', `${lines}?dealId=${dealId}`, { token: admin })).json()).items)
  },
  write: async ({ request, admin }, provide) => {
    await provide(async (path, data, version) => {
      const response = await apiRequest(request, version ? 'PUT' : 'POST', path, {
        token: admin, data, headers: version ? { [OPTIMISTIC_LOCK_HEADER_NAME]: version } : {},
      })
      expect(response.ok(), await response.text()).toBe(true)
      return response
    })
  },
})

async function openLines(page: Page, dealId: string, label = 'Lines') {
  await page.goto(`/backend/customers/deals/${dealId}`)
  await expect(page.getByTestId('detail-tabs-row')).toHaveAttribute('aria-busy', 'false')
  const tab = page.getByRole('tab', { name: label, exact: true })
  const menuItem = page.getByRole('menuitem', { name: label, exact: true })
  await expect(async () => {
    if (await tab.isVisible()) await tab.click({ timeout: 2_000 })
    else {
      if (!(await menuItem.isVisible())) await page.getByTestId('detail-tabs-more').click({ timeout: 2_000 })
      await menuItem.click({ timeout: 2_000 })
    }
    await expect(tab).toHaveAttribute('aria-selected', 'true', { timeout: 2_000 })
  }).toPass({ timeout: 20_000 })
}

const dialog = (page: Page) => page.getByRole('dialog')
const button = (scope: Page | Locator, name: string) => scope.getByRole('button', { name, exact: true })
const field = (page: Page, name: RegExp) => dialog(page).getByRole('textbox', { name })
const currencyStep = (page: Page) => dialog(page).getByTestId('deal-line-currency-step')

async function startLine(page: Page, name: string, unitPrice: string) {
  await button(page, 'Add line').click()
  await fillControlledInput(field(page, /^Name/), name)
  await fillControlledInput(field(page, /^Unit price/), unitPrice)
}

async function chooseCurrency(page: Page, code: string) {
  await currencyStep(page).getByRole('combobox').click()
  await page.getByRole('option', { name: new RegExp(`^${code}\\b`) }).click()
}

async function rowAction(page: Page, name: string, action: string) {
  await page.getByRole('row').filter({ hasText: name }).getByRole('button', { name: 'Open actions', exact: true }).click()
  await page.getByRole('menuitem', { name: action, exact: true }).click()
}

for (const viewport of [{ width: 1440, height: 980 }, { width: 390, height: 844 }]) {
  test(`TC-CRM-LINES-UI adds, reprices and deletes a line and switches the value source at ${viewport.width}px`, async ({ page, createDeal, deal, rows }) => {
    test.slow()
    await page.setViewportSize(viewport)
    await login(page, 'admin')
    const dealId = await createDeal()
    await openLines(page, dealId)
    await expect(page.getByText('No lines yet')).toBeVisible()

    await startLine(page, 'Discarded', '1')
    await page.keyboard.press('Escape')
    await expect(dialog(page)).toHaveCount(0)
    await expect(button(page, 'Add line')).toBeFocused()

    await startLine(page, 'Implementation', '100.1234')
    await fillControlledInput(field(page, /^Quantity/), '2.5')
    await expect(dialog(page).getByRole('checkbox', { name: /^Calculate the deal value from lines/ })).not.toBeChecked()
    expect((await waitForApiMutation(page, lines, () => page.keyboard.press('ControlOrMeta+Enter'))).status()).toBe(201)
    await expect(page.getByRole('row').filter({ hasText: 'Implementation' })).toBeVisible()
    await expect(page.getByText('Manual override').first()).toBeVisible()
    expect(await deal(dealId)).toMatchObject({ valueMode: 'manual', valueAmount: '500' })
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0)
    const table = page.getByRole('table').filter({ hasText: 'Implementation' })
    expect(await table.evaluate((node) => node.scrollWidth - node.parentElement!.clientWidth)).toBeLessThanOrEqual(0)

    const confirmation = page.getByRole('alertdialog')
    await button(page, 'Calculate from lines').click()
    await expect(confirmation).toContainText('250.3085')
    await button(confirmation, 'Cancel').click()
    await expect(confirmation).toHaveCount(0)
    expect(await deal(dealId)).toMatchObject({ valueMode: 'manual', valueAmount: '500' })
    await button(page, 'Calculate from lines').click()
    expect((await waitForApiMutation(page, deals, () => button(confirmation, 'Calculate from lines').click(), 'PUT')).status()).toBe(200)
    await expect(button(page, 'Enter manually')).toBeEnabled()
    await expect(page.getByText('Manual override')).toHaveCount(0)
    expect(await deal(dealId)).toMatchObject({ valueMode: 'line_items', valueAmount: '250.3085' })

    await rowAction(page, 'Implementation', 'Edit line')
    await dialog(page).getByRole('combobox', { name: /^Discount/ }).click()
    await page.getByRole('option', { name: 'Percent', exact: true }).click()
    await fillControlledInput(field(page, /^Discount \(%\)/), '10')
    expect((await waitForApiMutation(page, lines, () => button(dialog(page), 'Save').click(), 'PUT')).status()).toBe(200)
    await expect(dialog(page)).toHaveCount(0)
    await expect.poll(async () => (await deal(dealId)).valueAmount).toBe('225.2777')

    await rowAction(page, 'Implementation', 'Delete line')
    await button(confirmation, 'Cancel').click()
    await expect(confirmation).toHaveCount(0)
    expect(await rows(dealId)).toHaveLength(1)
    await rowAction(page, 'Implementation', 'Delete line')
    expect((await waitForApiMutation(page, lines, () => button(confirmation, 'Delete line').click(), 'DELETE')).status()).toBe(200)
    await expect(page.getByText('No lines yet')).toBeVisible()
    expect(await deal(dealId)).toMatchObject({ valueMode: 'line_items', valueAmount: '0' })
  })
}

test('TC-CRM-LINES-UI reads localized decimals and explains invalid ones', async ({ page, admin, createDeal, rows }) => {
  test.slow()
  await setAuthSessionCookies(page, admin, { locale: 'de' })
  const dealId = await createDeal()
  await openLines(page, dealId, 'Positionen')
  await button(page, 'Position hinzufügen').click()
  await fillControlledInput(field(page, /^Name/), 'Beratung')
  await fillControlledInput(field(page, /^Menge/), '0')
  await fillControlledInput(field(page, /^Einzelpreis/), '1.234,5')
  await page.keyboard.press('ControlOrMeta+Enter')
  await expect(dialog(page).getByText(/^Geben Sie eine Menge über 0/).first()).toBeVisible()
  await fillControlledInput(field(page, /^Menge/), '1,5')
  expect((await waitForApiMutation(page, lines, () => page.keyboard.press('ControlOrMeta+Enter'))).status()).toBe(201)
  expect(await rows(dealId)).toMatchObject([{ quantity: '1.5', lineTotal: { amount: '1851.75', currencyCode: 'EUR' } }])
})

test('TC-CRM-LINES-UI saves a missing currency first, then reviews a later currency change', async ({ page, createDeal, deal, rows, write }) => {
  test.slow()
  await login(page, 'admin')
  const dealId = await createDeal({ valueCurrency: undefined })
  await openLines(page, dealId)

  await startLine(page, 'Canceled', '5')
  await chooseCurrency(page, 'EUR')
  await button(dialog(page), 'Cancel').click()
  await expect(dialog(page)).toHaveCount(0)
  expect(await deal(dealId)).toMatchObject({ valueCurrency: null, valueAmount: '500' })

  await startLine(page, 'Onboarding', '80')
  await expect(button(dialog(page), 'Save')).toBeDisabled()
  await expect(button(currencyStep(page), 'Save currency')).toBeDisabled()
  await chooseCurrency(page, 'EUR')
  await write(deals, { id: dealId, description: 'Edited elsewhere' }, (await deal(dealId)).updatedAt)
  expect((await waitForApiMutation(page, deals, () => button(currencyStep(page), 'Save currency').click(), 'PUT')).status()).toBe(409)
  await expect(currencyStep(page).getByText('The deal changed while you were editing. Check the currency and save it again.')).toBeVisible()
  expect(await deal(dealId)).toMatchObject({ valueCurrency: null })
  expect((await waitForApiMutation(page, deals, () => button(currencyStep(page), 'Save currency').click(), 'PUT')).status()).toBe(200)
  await expect(currencyStep(page)).toHaveCount(0)
  await expect(field(page, /^Name/)).toHaveValue('Onboarding')
  await expect(field(page, /^Unit price \(EUR\)/)).toHaveValue('80')
  expect(await deal(dealId)).toMatchObject({ valueCurrency: 'EUR', valueAmount: '500', valueMode: 'manual' })
  expect(await rows(dealId)).toEqual([])

  await write(deals, { id: dealId, valueCurrency: 'USD' }, (await deal(dealId)).updatedAt)
  expect((await waitForApiMutation(page, lines, () => button(dialog(page), 'Save').click())).status()).toBe(409)
  await expect(dialog(page).getByText('The deal currency changed from EUR to USD. The prices you entered are not converted.')).toBeVisible()
  await expect(button(dialog(page), 'Save')).toBeDisabled()
  await button(dialog(page), 'Use these prices in USD').click()
  expect((await waitForApiMutation(page, lines, () => button(dialog(page), 'Save').click())).status()).toBe(201)
  expect(await rows(dealId)).toMatchObject([{ name: 'Onboarding', lineTotal: { amount: '80', currencyCode: 'USD' } }])
  expect(await deal(dealId)).toMatchObject({ valueAmount: '500', valueMode: 'manual' })
})

test('TC-CRM-LINES-UI reviews a price when another user picks a different currency first', async ({ page, createDeal, deal, rows, write }) => {
  test.slow()
  await login(page, 'admin')
  const dealId = await createDeal({ valueCurrency: undefined })
  await openLines(page, dealId)
  await startLine(page, 'Onboarding', '80')
  await chooseCurrency(page, 'EUR')
  await write(deals, { id: dealId, valueCurrency: 'USD' }, (await deal(dealId)).updatedAt)
  expect((await waitForApiMutation(page, deals, () => button(currencyStep(page), 'Save currency').click(), 'PUT')).status()).toBe(409)
  await expect(dialog(page).getByText('The deal currency changed from EUR to USD. The prices you entered are not converted.')).toBeVisible()
  await expect(field(page, /^Unit price \(EUR\)/)).toHaveValue('80')
  await expect(button(dialog(page), 'Save')).toBeDisabled()
  expect(await rows(dealId)).toEqual([])
})

test('TC-CRM-LINES-UI explains an unavailable or empty currency list and keeps the entered line', async ({ page, createDeal, deal }) => {
  test.slow()
  await login(page, 'admin')
  const dealId = await createDeal({ valueCurrency: undefined })
  await page.route(currencyList, (route) => route.fulfill({ status: 500, json: { error: 'Currency list is unavailable' } }))
  await openLines(page, dealId)
  await startLine(page, 'Training', '40')
  await expect(currencyStep(page).getByText('Currency list is unavailable').first()).toBeVisible()
  await expect(button(currencyStep(page), 'Save currency')).toBeDisabled()
  await expect(currencyStep(page).getByRole('link', { name: 'Open currency settings' })).toHaveAttribute('href', '/backend/currencies')
  await expect(field(page, /^Name/)).toHaveValue('Training')
  await page.unroute(currencyList)

  await page.route(currencyList, (route) => route.fulfill({ json: { id: randomUUID(), entries: [] } }))
  await openLines(page, dealId)
  await startLine(page, 'Training', '40')
  await currencyStep(page).getByRole('combobox').click()
  await expect(page.getByRole('option', { name: /^EUR\b/ })).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(button(dialog(page), 'Save')).toBeDisabled()
  await expect(field(page, /^Name/)).toHaveValue('Training')
  expect(await deal(dealId)).toMatchObject({ valueCurrency: null })
})

test('TC-CRM-LINES-UI keeps an edit that lost a race and shows the conflict', async ({ page, createDeal, deal, rows, write }) => {
  test.slow()
  await login(page, 'admin')
  const dealId = await createDeal()
  await write(lines, {
    dealId, clientMutationId: randomUUID(), expectedDealUpdatedAt: (await deal(dealId)).updatedAt,
    name: 'Support', quantity: '1', unitPrice: { amount: '10', currencyCode: 'EUR' },
  })
  await openLines(page, dealId)
  await rowAction(page, 'Support', 'Edit line')
  await fillControlledInput(field(page, /^Name/), 'Support plus')
  const [line] = await rows(dealId)
  await write(lines, { id: line.id, quantity: '4' }, line.updatedAt)
  expect((await waitForApiMutation(page, lines, () => button(dialog(page), 'Save').click(), 'PUT')).status()).toBe(409)
  await expectConflictBanner(page)
  await expect(page.getByRole('textbox', { name: /^Name/, includeHidden: true })).toHaveValue('Support plus')
  expect(await rows(dealId)).toMatchObject([{ name: 'Support', quantity: '4' }])
})
