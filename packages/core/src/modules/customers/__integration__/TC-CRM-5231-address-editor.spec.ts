import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext, type Page } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth'
import {
  createCompanyFixture,
  createPersonFixture,
  deleteEntityIfExists,
} from '@open-mercato/core/helpers/integration/crmFixtures'
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { fillControlledInput } from '@open-mercato/core/helpers/integration/ui'

const addressesPath = '/api/customers/addresses'
const definitionsPath = '/api/entities/definitions'
const addressHost = 'customers:customer_address'

async function createDefinition(request: APIRequestContext, token: string, key: string, label: string) {
  const response = await apiRequest(request, 'POST', definitionsPath, {
    token,
    data: { entityId: addressHost, key, kind: 'text', configJson: { label, formEditable: true, listVisible: true } },
  })
  expect(response.ok()).toBe(true)
}

async function removeDefinition(request: APIRequestContext, token: string, key: string) {
  await apiRequest(request, 'DELETE', definitionsPath, { token, data: { entityId: addressHost, key } }).catch(() => {})
}

async function openAddressDraft(page: Page) {
  const addButton = page.getByRole('button', { name: /^(add address|let's add the first address)$/i }).first()
  const line1Input = page.getByPlaceholder(/^(address line 1|street)$/i)
  const deadline = Date.now() + 8_000
  while (Date.now() < deadline) {
    if (await line1Input.isVisible().catch(() => false)) return line1Input
    await addButton.click({ timeout: 2_000 }).catch(() => {})
    if (await expect(line1Input).toBeVisible({ timeout: 1_500 }).then(() => true).catch(() => false)) {
      return line1Input
    }
  }
  await expect(line1Input).toBeVisible({ timeout: 5_000 })
  return line1Input
}

async function enterAddress(page: Page, label: string, line1: string, note: string, awaitSavePost = true) {
  const line1Input = await openAddressDraft(page)
  await fillControlledInput(line1Input, line1)
  const noteInput = page.getByRole('textbox', { name: label })
  await expect(noteInput).toBeVisible({ timeout: 10_000 })
  await fillControlledInput(noteInput, note)
  const saveButton = page.getByRole('button', { name: /^save address/i })
  await expect(saveButton).toBeEnabled({ timeout: 5_000 })
  if (awaitSavePost) {
    const saved = page.waitForResponse(
      (response) => response.request().method() === 'POST' && new URL(response.url()).pathname === addressesPath,
      { timeout: 10_000 },
    )
    await saveButton.click()
    expect((await saved).ok()).toBe(true)
  } else {
    await saveButton.click()
  }
}

test.describe('CRM address custom fields', () => {
  for (const kind of ['people', 'companies'] as const) {
    test(`edits, reloads, and clears a ${kind} address value`, async ({ page, request, baseURL }) => {
      const token = await getAuthToken(request, 'admin')
      const suffix = randomUUID().slice(0, 8)
      const key = `address_note_${suffix}`
      const label = `Gate note ${suffix}`
      let parentId: string | null = null
      try {
        ;[, parentId] = await Promise.all([
          createDefinition(request, token, key, label),
          kind === 'people'
            ? createPersonFixture(request, token, { firstName: 'Address', lastName: suffix, displayName: `Address ${suffix}` })
            : createCompanyFixture(request, token, `Address Company ${suffix}`),
        ])
        await setAuthSessionCookies(page, token, { baseUrl: baseURL, locale: 'en' })
        const addressesLoaded = page.waitForResponse(
          (response) => response.request().method() === 'GET' && new URL(response.url()).pathname === addressesPath && response.ok(),
          { timeout: 10_000 },
        )
        await page.goto(`/backend/customers/${kind}/${parentId}?tab=addresses`, { waitUntil: 'domcontentloaded' })
        await addressesLoaded
        await expect(page.getByRole('tab', { name: 'Addresses' })).toHaveAttribute('aria-selected', 'true')
        await enterAddress(page, label, `148 Gate Street ${suffix}`, 'Use the north gate')
        await expect(page.getByText('Use the north gate', { exact: true })).toBeVisible()

        const reloadAddresses = page.waitForResponse(
          (response) => response.request().method() === 'GET' && new URL(response.url()).pathname === addressesPath && response.ok(),
          { timeout: 10_000 },
        )
        await page.reload({ waitUntil: 'domcontentloaded' })
        await reloadAddresses
        await expect(page.getByText('Use the north gate', { exact: true })).toBeVisible()
        await page.getByRole('button', { name: 'Edit address' }).click()
        const note = page.getByRole('textbox', { name: label })
        await expect(note).toBeVisible({ timeout: 10_000 })
        await expect(note).toHaveValue('Use the north gate')
        await fillControlledInput(note, 'Use the west gate')
        const firstUpdate = page.waitForResponse(
          (response) => response.request().method() === 'PUT' && new URL(response.url()).pathname === addressesPath,
          { timeout: 10_000 },
        )
        await note.press('Control+Enter')
        expect((await firstUpdate).ok()).toBe(true)
        await expect(note).toHaveCount(0, { timeout: 5_000 })
        await expect(page.getByText('Use the west gate', { exact: true })).toBeVisible()

        await page.getByRole('button', { name: 'Edit address' }).click()
        await expect(note).toBeVisible({ timeout: 10_000 })
        await note.fill('')
        const clearUpdate = page.waitForResponse(
          (response) => response.request().method() === 'PUT' && new URL(response.url()).pathname === addressesPath,
          { timeout: 10_000 },
        )
        await page.getByRole('button', { name: /^update address/i }).click()
        expect((await clearUpdate).ok()).toBe(true)
        await expect(note).toHaveCount(0)

        const secondReload = page.waitForResponse(
          (response) => response.request().method() === 'GET' && new URL(response.url()).pathname === addressesPath && response.ok(),
          { timeout: 10_000 },
        )
        await page.reload({ waitUntil: 'domcontentloaded' })
        await secondReload
        await page.getByRole('button', { name: 'Edit address' }).click()
        await expect(note).toBeVisible({ timeout: 10_000 })
        await expect(note).toHaveValue('')
      } finally {
        await Promise.all([
          deleteEntityIfExists(request, token, `/api/customers/${kind}`, parentId).catch(() => {}),
          removeDefinition(request, token, key),
        ])
      }
    })
  }

  test('keeps address custom-field labels and values inside their cards on desktop and mobile', async ({ page, request, baseURL }) => {
    const token = await getAuthToken(request, 'admin')
    const suffix = randomUUID().slice(0, 8)
    const gateKey = `gate_${suffix}`
    const slotKey = `slot_${suffix}`
    const gateLabel = `Gate instructions ${suffix}`
    const slotLabel = `Delivery slot ${suffix}`
    const gateValue = `NorthGate${suffix.repeat(12)}`
    let companyId: string | null = null
    let addressId: string | null = null
    try {
      ;[, , companyId] = await Promise.all([
        createDefinition(request, token, gateKey, gateLabel),
        createDefinition(request, token, slotKey, slotLabel),
        createCompanyFixture(request, token, `Address layout ${suffix}`),
      ])
      const created = await apiRequest(request, 'POST', addressesPath, {
        token, data: { entityId: companyId, addressLine1: 'Layout Street', customValues: { [gateKey]: gateValue, [slotKey]: 'Morning' } },
      })
      expect(created.status()).toBe(201)
      addressId = expectId((await readJsonSafe<{ id: string }>(created))?.id, 'address id')
      await setAuthSessionCookies(page, token, { baseUrl: baseURL, locale: 'en' })
      await page.goto(`/backend/customers/companies/${companyId}?tab=addresses`, { waitUntil: 'domcontentloaded' })
      const firstLabel = page.getByText(gateLabel, { exact: true })
      const secondLabel = page.getByText(slotLabel, { exact: true })
      const firstValue = page.getByText(gateValue, { exact: true })
      for (const width of [1280, 390]) {
        await page.setViewportSize({ width, height: 850 })
        await expect(firstValue).toBeVisible()
        await expect(secondLabel).toBeVisible()
        for (const label of [firstLabel, secondLabel]) {
          expect(await label.evaluate((element) => {
            const card = element.parentElement
            return card !== null && card.scrollWidth <= card.clientWidth + 1
          })).toBe(true)
        }
      }
    } finally {
      await deleteEntityIfExists(request, token, addressesPath, addressId).catch(() => {})
      await Promise.all([
        deleteEntityIfExists(request, token, '/api/customers/companies', companyId).catch(() => {}),
        removeDefinition(request, token, slotKey),
        removeDefinition(request, token, gateKey),
      ])
    }
  })

  test('retries only unfinished addresses after creating a company', async ({ page, request, baseURL }) => {
    test.slow()
    const token = await getAuthToken(request, 'admin')
    const suffix = randomUUID().slice(0, 8)
    const key = `address_retry_note_${suffix}`
    const label = `Access note ${suffix}`
    const blockedAddress = `20 Retry Avenue ${suffix}`
    const confirmedAddress = `19 Retry Avenue ${suffix}`
    const attempts: string[] = []
    let companyId: string | null = null
    let parentRequests = 0

    try {
      await createDefinition(request, token, key, label)
      await setAuthSessionCookies(page, token, { baseUrl: baseURL, locale: 'en' })
      await page.route(`**${addressesPath}`, async (route) => {
        const outgoing = route.request()
        if (outgoing.method() !== 'POST') return route.continue().catch(() => {})
        let line1 = ''
        try {
          line1 = (outgoing.postDataJSON() as { addressLine1?: string })?.addressLine1 ?? ''
        } catch {
          return route.continue().catch(() => {})
        }
        attempts.push(line1)
        if (line1 === blockedAddress) {
          const addressAttempts = attempts.filter((entry) => entry === blockedAddress).length
          if (addressAttempts === 1) {
            return route.fulfill({ status: 422, json: { error: 'Address data failed validation.' } }).catch(() => {})
          }
          if (addressAttempts === 2) {
            const saved = await route.fetch()
            if (!saved.ok()) return route.fulfill({ response: saved }).catch(() => {})
            return route.abort('connectionreset').catch(() => {})
          }
        }
        return route.continue().catch(() => {})
      })
      page.on('request', (outgoing) => {
        if (outgoing.method() === 'POST' && new URL(outgoing.url()).pathname === '/api/customers/companies') {
          parentRequests += 1
        }
      })
      const companyName = `Retry Company ${suffix}`
      await page.goto('/backend/customers/companies/create', { waitUntil: 'domcontentloaded' })
      const line1Input = await openAddressDraft(page)
      const noteInput = page.getByRole('textbox', { name: label })
      await expect(noteInput).toBeVisible({ timeout: 10_000 })
      const displayNameInput = page.locator('[data-crud-field-id="displayName"]').getByRole('textbox')
      await fillControlledInput(displayNameInput, companyName)
      await fillControlledInput(line1Input, blockedAddress)
      await fillControlledInput(noteInput, 'Keep this address draft')
      await expect(displayNameInput).toHaveValue(companyName, { timeout: 5_000 })
      await page.getByRole('button', { name: 'Create Company', exact: true }).first().click()
      const finishDraft = page.getByText('Finish editing the address before saving the customer.', { exact: true })
      await expect(finishDraft.first()).toBeVisible()
      expect(parentRequests).toBe(0)
      await page.getByRole('button', { name: /^save address/i }).click()
      await enterAddress(page, label, confirmedAddress, 'This address succeeds first', false)

      const parentCreated = page.waitForResponse((response) => (
        response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/customers/companies'
      ), { timeout: 10_000 })
      await page.getByRole('button', { name: 'Create Company', exact: true }).first().click()
      const response = await parentCreated
      const body = await response.json() as { id?: string; entityId?: string }
      companyId = expectId(body.id ?? body.entityId, 'company creation')

      const retryButton = page.getByRole('button', { name: 'Save remaining addresses' }).first()
      await expect(retryButton).toBeVisible()
      await expect(page.getByText('Keep this address draft', { exact: true })).toBeVisible()
      await expect(page.getByText('This address succeeds first', { exact: true })).toHaveCount(0)
      await retryButton.click()
      await expect(page.getByText('Save unconfirmed', { exact: true })).toBeVisible()
      await expect(page.getByRole('link', { name: 'Check address book (new tab)' })).toHaveAttribute(
        'href', `/backend/customers/companies/${companyId}?tab=addresses`,
      )
      await expect(retryButton).toHaveCount(0)
      await page.getByRole('button', { name: 'The address is there' }).click()
      await expect(retryButton).toBeVisible({ timeout: 5_000 })
      await retryButton.click()
      await expect(page).toHaveURL(new RegExp(`/backend/customers/companies-v2/${companyId}$`))
      expect(parentRequests).toBe(1)
      expect(attempts).toEqual([confirmedAddress, blockedAddress, blockedAddress])

      const addressResponse = await apiRequest(request, 'GET', `${addressesPath}?entityId=${companyId}`, { token })
      const result = await readJsonSafe<{ items: Array<{ customValues?: Record<string, unknown> }> }>(addressResponse)
      expect(result?.items.map((item) => item.customValues?.[key]).sort()).toEqual([
        'Keep this address draft',
        'This address succeeds first',
      ])
    } finally {
      await page.unroute(`**${addressesPath}`).catch(() => {})
      await Promise.all([
        deleteEntityIfExists(request, token, '/api/customers/companies', companyId).catch(() => {}),
        removeDefinition(request, token, key),
      ])
    }
  })
})
