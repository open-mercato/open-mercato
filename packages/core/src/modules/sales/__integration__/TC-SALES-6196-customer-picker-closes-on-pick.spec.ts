/**
 * TC-SALES-6196: picking a customer in the sales document form ends the interaction
 *
 * On `/backend/sales/documents/create` the customer picker is a LookupSelect. Verifies:
 * - clicking a result closes the result list and empties the search box
 * - the picked customer shows in a selected summary with Change and Clear actions,
 *   never the raw record id
 * - Change reopens the list with the customer marked as selected
 * - picking fills in the customer's e-mail, and Clear removes the selection and that e-mail
 * - Clear keeps a recipient the user typed over the filled-in e-mail
 *
 * Each test creates its own customers and removes any saved quotes before the customers.
 */
import { test, expect, type APIRequestContext, type Page } from '@playwright/test'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { createPersonFixture, deleteEntityIfExists } from '@open-mercato/core/helpers/integration/crmFixtures'
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { deleteSalesEntityIfExists } from '@open-mercato/core/helpers/integration/salesFixtures'

export const integrationMeta = { dependsOnModules: ['sales', 'customers'] }

const quotes = '/api/sales/quotes'

async function submitQuote(page: Page) {
  const saved = page.waitForResponse(response =>
    response.request().method() === 'POST' && new URL(response.url()).pathname === quotes,
  )
  await page.getByRole('button', { name: 'Create', exact: true }).last().click()
  const response = await saved
  expect(response.status()).toBe(201)
  return expectId((await response.json()).id, 'saved quote')
}

async function readQuote(request: APIRequestContext, token: string, id: string) {
  const response = await apiRequest(request, 'GET', `${quotes}?id=${id}`, { token })
  expect(response.status()).toBe(200)
  type Quote = { id: string; customerEntityId: string; metadata?: { customerEmail?: string } | null }
  const quote = (await readJsonSafe<{ items: Quote[] }>(response))?.items[0]
  expect(quote?.id).toBe(id)
  return quote
}

// A first keystroke can land before the form hydrates and the fresh person can still be
// indexing, so retype until the search returns it.
async function pickCustomer(page: Page, displayName: string) {
  const search = page.getByPlaceholder('Search customers…')
  const option = page.getByRole('option', { name: new RegExp(displayName) }).first()
  await expect(async () => {
    await search.fill('')
    await search.fill(displayName)
    await expect(option).toBeVisible({ timeout: 5_000 })
  }).toPass({ timeout: 45_000 })
  await option.click()
}

test.describe('TC-SALES-6196: customer picker closes on pick', () => {
  test('changing to a customer without an email clears the previous recipient', async ({ page, request }) => {
    test.slow()
    const token = await getAuthToken(request, 'admin')
    const stamp = Date.now()
    const email = `qa-6196-change-${stamp}@example.test`
    const first = `QA First ${stamp}`
    const second = `QA Second ${stamp}`
    const records: string[] = []
    let quoteId: string | null = null
    try {
      records.push(await createPersonFixture(request, token, { firstName: 'QA', lastName: `First ${stamp}`, displayName: first, primaryEmail: email }))
      records.push(await createPersonFixture(request, token, { firstName: 'QA', lastName: `Second ${stamp}`, displayName: second }))
      await login(page, 'admin')
      await page.goto('/backend/sales/documents/create?kind=quote')
      const sendTo = page.getByLabel('Send to')
      const selected = page.getByTestId('lookup-select-selected')
      await pickCustomer(page, first)
      await expect(sendTo).toHaveValue(email)
      await selected.getByRole('button', { name: 'Change' }).click()
      await pickCustomer(page, second)
      await expect(selected).toContainText(second)
      await expect(sendTo).toHaveValue('')
      quoteId = await submitQuote(page)
      const saved = await readQuote(request, token, quoteId)
      expect(saved?.customerEntityId).toBe(records[1])
      expect(saved?.metadata?.customerEmail).toBeUndefined()
    } finally {
      await deleteSalesEntityIfExists(request, token, quotes, quoteId)
      for (const id of records) await deleteEntityIfExists(request, token, '/api/customers/people', id)
    }
  })

  test('saves the chosen recipient and copies separate delivery contacts to the customer', async ({ page, request }) => {
    test.slow()
    const token = await getAuthToken(request, 'admin')
    const stamp = Date.now()
    const displayName = `QA Buyer ${stamp}`
    const email = `qa-6196-buyer-${stamp}@example.test`
    const recipient = `qa-6196-manual-${stamp}@example.test`
    const delivery = [
      { group: 'Shipping address', addressLine1: '12 Warehouse Road', recipientName: 'QA Shipping', phone: '+442011111111' },
      { group: 'Billing address', addressLine1: '17 Accounts Road', recipientName: 'QA Billing', phone: '+442022222222' },
    ]
    let quoteId: string | null = null
    const personId = await createPersonFixture(request, token, {
      firstName: 'QA', lastName: `Buyer ${stamp}`, displayName, primaryEmail: email,
    })
    try {
      await login(page, 'admin')
      await page.goto('/backend/sales/documents/create?kind=quote')
      await pickCustomer(page, displayName)
      const sendTo = page.getByLabel('Send to')
      await expect(sendTo).toHaveValue(email)
      await sendTo.fill(recipient)
      await page.getByRole('switch', { name: 'Same as shipping' }).click()
      for (const contact of delivery) {
        const group = page.getByRole('group', { name: contact.group })
        await group.getByRole('switch', { name: 'Define new address' }).click()
        await group.getByRole('textbox', { name: /Address line 1|Street/ }).fill(contact.addressLine1)
        await group.getByPlaceholder('Company name', { exact: true }).fill(displayName)
        await group.getByRole('textbox', { name: 'Recipient name' }).fill(contact.recipientName)
        await group.getByRole('textbox', { name: 'Phone' }).fill(contact.phone)
        await group.getByRole('switch', { name: 'Save this address to the customer' }).click()
      }
      quoteId = await submitQuote(page)
      const saved = await readQuote(request, token, quoteId)
      expect(saved).toMatchObject({
        customerEntityId: personId,
        metadata: { customerEmail: recipient },
        shippingAddressSnapshot: { recipientName: delivery[0].recipientName },
        billingAddressSnapshot: { recipientName: delivery[1].recipientName },
      })
      const response = await apiRequest(request, 'GET', `/api/customers/addresses?entityId=${personId}`, { token })
      expect(response.status()).toBe(200)
      const addresses = (await readJsonSafe<{ items: Record<string, unknown>[] }>(response))?.items
      expect(addresses).toHaveLength(2)
      for (const contact of delivery) {
        expect(addresses).toContainEqual(expect.objectContaining({
          address_line1: contact.addressLine1, company_name: displayName,
          recipient_name: contact.recipientName, phone: contact.phone,
        }))
      }
    } finally {
      await deleteSalesEntityIfExists(request, token, quotes, quoteId)
      await deleteEntityIfExists(request, token, '/api/customers/people', personId)
    }
  })

  test('closes the list and shows the picked customer with Change and Clear', async ({ page, request }) => {
    test.slow()
    const stamp = Date.now()
    const displayName = `QA 6196 Customer ${stamp}`
    const email = `qa-6196-${stamp}@example.test`
    let token: string | null = null
    let personId: string | null = null

    try {
      token = await getAuthToken(request, 'admin')
      personId = await createPersonFixture(request, token, { firstName: 'QA', lastName: `Customer ${stamp}`, displayName, primaryEmail: email })
      await login(page, 'admin')

      await page.goto('/backend/sales/documents/create', { waitUntil: 'domcontentloaded' })
      const search = page.getByPlaceholder('Search customers…')
      await expect(search).toBeVisible({ timeout: 60_000 })

      await pickCustomer(page, displayName)

      // The summary row replaces the search box until Change reopens it.
      await expect(page.getByRole('listbox')).toHaveCount(0)
      await expect(search).toHaveCount(0)
      const summary = page.getByTestId('lookup-select-selected')
      await expect(summary).toContainText(displayName)
      await expect(summary).not.toContainText(String(personId))
      const sendTo = page.getByLabel('Send to')
      await expect(sendTo, 'picking the customer fills in their e-mail').toHaveValue(email, { timeout: 30_000 })

      await summary.getByRole('button', { name: 'Change' }).click()
      await expect(page.getByRole('option', { selected: true }).first()).toContainText(displayName, { timeout: 30_000 })
      await expect(search).toBeFocused()

      await page.getByRole('option', { name: new RegExp(displayName) }).first().click()
      await expect(summary).toContainText(displayName)
      await summary.getByRole('button', { name: 'Clear selection' }).click()
      await expect(page.getByTestId('lookup-select-selected')).toHaveCount(0)
      await expect(sendTo, 'the e-mail filled in from the customer goes with it').toHaveValue('')
      await expect(page.getByText(/belongs to/), 'no known-customer notice for the customer just cleared').toHaveCount(0)

      await pickCustomer(page, displayName)
      await expect(sendTo).toHaveValue(email, { timeout: 30_000 })
      const typedRecipient = `qa-6196-typed-${stamp}@example.test`
      await sendTo.fill(typedRecipient)
      await expect(sendTo).toHaveValue(typedRecipient)
      await summary.getByRole('button', { name: 'Clear selection' }).click()
      await expect(page.getByTestId('lookup-select-selected')).toHaveCount(0)
      await expect(sendTo, 'a recipient the user typed is not the filled-in e-mail, so it stays').toHaveValue(typedRecipient)
    } finally {
      await deleteEntityIfExists(request, token, '/api/customers/people', personId)
    }
  })
})
