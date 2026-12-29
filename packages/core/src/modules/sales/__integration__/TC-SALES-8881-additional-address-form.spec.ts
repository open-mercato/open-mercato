/**
 * TC-SALES-8881: sales document additional-address form fixes
 *
 * Covers the regressions and pre-existing defects reported in #8881:
 * - BUG-F2: delayed GET /api/customers/addresses does not switch New address back to Saved after typing
 * - BUG-F4: keyboard Enter moves focus into the form and Cancel restores focus to the Add address trigger
 * - L-1: editing an address removed by another actor shows translated copy (not the raw key), closes edit, and refreshes
 * - L-2: already-assigned saved addresses are hidden from the Saved address dropdown (and skipped when none remain)
 * - L-3: Saved address select, AddressEditor address-type select, and "+" button expose accessible names
 * - L-4: ArrowRight/ArrowLeft on the Address source radiogroup selects the focused option
 * - LOWS: delete confirmation copy reflects Audit Logs restore instead of claiming it cannot be undone
 *
 * Fixtures: one person, two customer addresses, and one quote/order, created via API and cleaned up in `finally`.
 */
import { expect, test, type APIRequestContext } from '@playwright/test'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { createPersonFixture, deleteEntityIfExists } from '@open-mercato/core/helpers/integration/crmFixtures'
import { deleteSalesEntityIfExists } from '@open-mercato/core/helpers/integration/salesFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = { dependsOnModules: ['sales', 'customers'] }

async function createCustomerAddress(
  request: APIRequestContext,
  token: string,
  data: Record<string, unknown>,
): Promise<string> {
  const response = await apiRequest(request, 'POST', '/api/customers/addresses', { token, data })
  expect(response.status()).toBe(201)
  const id = (await readJsonSafe<{ id?: string }>(response))?.id ?? null
  expect(typeof id).toBe('string')
  return id as string
}

async function createQuote(
  request: APIRequestContext,
  token: string,
  customerEntityId: string,
): Promise<string> {
  const response = await apiRequest(request, 'POST', '/api/sales/quotes', {
    token,
    data: { currencyCode: 'USD', customerEntityId },
  })
  expect(response.status()).toBe(201)
  const id = (await readJsonSafe<{ id?: string }>(response))?.id ?? null
  expect(typeof id).toBe('string')
  return id as string
}

test.describe('TC-SALES-8881: additional address form behavior and accessibility', () => {
  test('stays on New address after typing during a delayed saved-address fetch (BUG-F2)', async ({ page, request }) => {
    test.slow()
    const token = await getAuthToken(request, 'admin')
    const stamp = Date.now()
    let personId: string | null = null
    let addressId: string | null = null
    let quoteId: string | null = null
    let releaseAddresses!: () => void
    const addressesGate = new Promise<void>((resolve) => {
      releaseAddresses = resolve
    })
    let heldFirstRequest = false

    try {
      personId = await createPersonFixture(request, token, {
        firstName: 'Delayed',
        lastName: `Fetch ${stamp}`,
        displayName: `Delayed Fetch ${stamp}`,
      })
      addressId = await createCustomerAddress(request, token, {
        entityId: personId,
        name: `Magazyn Slow ${stamp}`,
        addressLine1: '10 Slow Street',
        city: 'Gdansk',
        postalCode: '80-001',
        country: 'PL',
      })
      quoteId = await createQuote(request, token, personId)

      await page.route('**/api/customers/addresses?*', async (route) => {
        if (route.request().method() === 'GET' && !heldFirstRequest) {
          heldFirstRequest = true
          await addressesGate
        }
        await route.continue()
      })

      await login(page)
      await page.goto(`/backend/sales/quotes/${encodeURIComponent(quoteId)}`, { waitUntil: 'domcontentloaded' })
      await page.getByRole('button', { name: 'Addresses' }).click()

      await page.getByRole('button', { name: 'Add address', exact: true }).first().click()
      const form = page.getByTestId('additional-address-form')
      const line1 = form.getByRole('textbox', { name: 'Address line 1' })
      await expect(line1).toBeVisible()
      await line1.fill('ul. Szybka 1')

      const loaded = page.waitForResponse((response) => {
        const url = new URL(response.url())
        return url.pathname === '/api/customers/addresses' && response.request().method() === 'GET'
      })
      releaseAddresses()
      expect((await loaded).status()).toBe(200)

      const source = form.getByRole('radiogroup', { name: 'Address source' })
      await expect(source).toBeVisible()
      await expect(source.getByRole('radio', { name: 'New address' })).toHaveAttribute('aria-checked', 'true')
      await expect(line1).toBeVisible()
      await expect(line1).toHaveValue('ul. Szybka 1')
    } finally {
      releaseAddresses()
      await page.unroute('**/api/customers/addresses?*').catch(() => {})
      await deleteSalesEntityIfExists(request, token, '/api/sales/quotes', quoteId)
      await deleteEntityIfExists(request, token, '/api/customers/addresses', addressId)
      await deleteEntityIfExists(request, token, '/api/customers/people', personId)
    }
  })

  test('hides assigned saved addresses, manages keyboard focus, exposes accessible names, and checks arrow-key selection', async ({ page, request }) => {
    test.slow()
    const token = await getAuthToken(request, 'admin')
    const stamp = Date.now()
    const nameA = `Magazyn Gdynia ${stamp}`
    const nameB = `Magazyn Gdansk ${stamp}`
    let personId: string | null = null
    let addressAId: string | null = null
    let addressBId: string | null = null
    let quoteId: string | null = null

    try {
      personId = await createPersonFixture(request, token, {
        firstName: 'Assigned',
        lastName: `Filter ${stamp}`,
        displayName: `Assigned Filter ${stamp}`,
      })
      addressAId = await createCustomerAddress(request, token, {
        entityId: personId,
        name: nameA,
        addressLine1: '1 Portowa',
        city: 'Gdynia',
        postalCode: '81-001',
        country: 'PL',
      })
      addressBId = await createCustomerAddress(request, token, {
        entityId: personId,
        name: nameB,
        addressLine1: '2 Dluga',
        city: 'Gdansk',
        postalCode: '80-001',
        country: 'PL',
      })
      quoteId = await createQuote(request, token, personId)

      await login(page)
      await page.goto(`/backend/sales/quotes/${encodeURIComponent(quoteId)}`, { waitUntil: 'domcontentloaded' })
      await page.getByRole('button', { name: 'Addresses' }).click()

      // Empty-state Enter opens form and moves focus inside it (BUG-F4)
      const emptyAdd = page.getByRole('button', { name: 'Add address', exact: true }).first()
      await emptyAdd.focus()
      await page.keyboard.press('Enter')

      const form = page.getByTestId('additional-address-form')
      await expect(form).toBeVisible()
      const savedRadio = form.getByRole('radio', { name: 'Saved address' })
      const newRadio = form.getByRole('radio', { name: 'New address' })
      await expect(savedRadio).toBeFocused()

      // Saved mode select has an accessible name (L-3)
      const savedSelect = form.getByRole('combobox', { name: 'Saved address' })
      await expect(savedSelect).toBeVisible()

      // Arrow keys select radio options (L-4)
      await page.keyboard.press('ArrowRight')
      await expect(newRadio).toBeFocused()
      await expect(newRadio).toHaveAttribute('aria-checked', 'true')

      // New mode address-type select and "+" button have accessible names (L-3)
      await expect(form.getByRole('combobox', { name: 'Address type' })).toBeVisible()
      await expect(form.getByRole('button', { name: 'Add type' })).toBeVisible()

      await page.keyboard.press('ArrowLeft')
      await expect(savedRadio).toBeFocused()
      await expect(savedRadio).toHaveAttribute('aria-checked', 'true')

      // Cancel restores focus to the empty-state Add address trigger (BUG-F4)
      await form.getByRole('button', { name: 'Cancel', exact: true }).click()
      await expect(form).toHaveCount(0)
      await expect(page.getByRole('button', { name: 'Add address', exact: true }).first()).toBeFocused()

      // Assign address A
      await page.keyboard.press('Enter')
      await expect(form).toBeVisible()
      await savedSelect.click()
      await page.getByRole('option', { name: new RegExp(nameA) }).click()
      const createdA = page.waitForResponse((response) => {
        return new URL(response.url()).pathname === '/api/sales/document-addresses' && response.request().method() === 'POST'
      })
      await form.getByRole('button', { name: 'Save address', exact: true }).click()
      expect((await createdA).status()).toBe(201)
      await expect(page.getByText(nameA)).toBeVisible()

      // Non-empty header Add address focuses form and restores focus on Cancel (BUG-F4)
      const headerAdd = page.getByRole('button', { name: 'Add address', exact: true }).first()
      await expect(headerAdd).toBeFocused()
      await page.keyboard.press('Enter')
      await expect(form.getByRole('radio', { name: 'Saved address' })).toBeFocused()

      // Already-assigned address A is hidden; B is still offered (L-2)
      await form.getByRole('combobox', { name: 'Saved address' }).click()
      await expect(page.getByRole('option', { name: new RegExp(nameB) })).toBeVisible()
      await expect(page.getByRole('option', { name: new RegExp(nameA) })).toHaveCount(0)
      await page.keyboard.press('Escape')

      await form.getByRole('button', { name: 'Cancel', exact: true }).click()
      await expect(headerAdd).toBeFocused()

      // Assign address B as well — no saved addresses left, so form opens straight on New address
      await page.keyboard.press('Enter')
      await form.getByRole('combobox', { name: 'Saved address' }).click()
      await page.getByRole('option', { name: new RegExp(nameB) }).click()
      const createdB = page.waitForResponse((response) => {
        return new URL(response.url()).pathname === '/api/sales/document-addresses' && response.request().method() === 'POST'
      })
      await form.getByRole('button', { name: 'Save address', exact: true }).click()
      expect((await createdB).status()).toBe(201)
      await expect(page.getByText(nameB)).toBeVisible()

      await headerAdd.click()
      await expect(form.getByRole('radiogroup', { name: 'Address source' })).toHaveCount(0)
      await expect(form.getByRole('textbox', { name: 'Address line 1' })).toBeVisible()
    } finally {
      await deleteSalesEntityIfExists(request, token, '/api/sales/quotes', quoteId)
      await deleteEntityIfExists(request, token, '/api/customers/addresses', addressAId)
      await deleteEntityIfExists(request, token, '/api/customers/addresses', addressBId)
      await deleteEntityIfExists(request, token, '/api/customers/people', personId)
    }
  })

  test('translates 404 on concurrent removal, refreshes list, and shows undo-accurate delete copy (L-1, LOWS)', async ({ page, request }) => {
    test.slow()
    const token = await getAuthToken(request, 'admin')
    const stamp = Date.now()
    const label = `Dostawa Krakow ${stamp}`
    let personId: string | null = null
    let quoteId: string | null = null
    let docAddressId: string | null = null

    try {
      personId = await createPersonFixture(request, token, {
        firstName: 'Concurrent',
        lastName: `Delete ${stamp}`,
        displayName: `Concurrent Delete ${stamp}`,
      })
      quoteId = await createQuote(request, token, personId)
      const created = await apiRequest(request, 'POST', '/api/sales/document-addresses', {
        token,
        data: {
          documentId: quoteId,
          documentKind: 'quote',
          name: label,
          addressLine1: '10 Rynek Glowny',
          city: 'Krakow',
          postalCode: '31-042',
          country: 'PL',
        },
      })
      expect(created.status()).toBe(201)
      docAddressId = (await readJsonSafe<{ id?: string }>(created))?.id ?? null
      expect(typeof docAddressId).toBe('string')

      await login(page)
      await page.goto(`/backend/sales/quotes/${encodeURIComponent(quoteId)}`, { waitUntil: 'domcontentloaded' })
      await page.getByRole('button', { name: 'Addresses' }).click()
      await expect(page.getByText(label)).toBeVisible()

      // Delete confirm copy should match Audit Logs undo behavior
      await page.getByRole('button', { name: 'Remove address', exact: true }).click()
      const dialog = page.getByRole('alertdialog')
      await expect(dialog).toContainText('Audit Logs')
      await expect(dialog).not.toContainText('cannot be undone')
      await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()

      // Start editing, then simulate another user removing the address
      await page.getByRole('button', { name: 'Edit address', exact: true }).click()
      await expect(page.getByRole('button', { name: 'Save address', exact: true })).toBeVisible()

      const deleted = await apiRequest(request, 'DELETE', '/api/sales/document-addresses', {
        token,
        data: { id: docAddressId, documentId: quoteId, documentKind: 'quote' },
      })
      expect(deleted.ok()).toBe(true)
      docAddressId = null

      const putResponsePromise = page.waitForResponse((response) => {
        return new URL(response.url()).pathname === '/api/sales/document-addresses' && response.request().method() === 'PUT'
      })
      await page.getByRole('button', { name: 'Save address', exact: true }).click()
      const putResponse = await putResponsePromise
      expect(putResponse.status()).toBe(404)
      const putBody = (await putResponse.json().catch(() => null)) as { error?: string } | null
      expect(putBody?.error).not.toBe('sales.document.address.not_found')
      expect(putBody?.error).toContain('removed')

      await expect(page.getByText('This address was removed or is no longer available. Refreshing the list.')).toBeVisible()
      await expect(page.getByText('sales.document.address.not_found')).toHaveCount(0)
      await expect(page.getByText(label)).toHaveCount(0)
    } finally {
      if (docAddressId && quoteId) {
        await apiRequest(request, 'DELETE', '/api/sales/document-addresses', {
          token,
          data: { id: docAddressId, documentId: quoteId, documentKind: 'quote' },
        }).catch(() => {})
      }
      await deleteSalesEntityIfExists(request, token, '/api/sales/quotes', quoteId)
      await deleteEntityIfExists(request, token, '/api/customers/people', personId)
    }
  })
})
