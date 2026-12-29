import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { deleteSalesEntityIfExists } from '@open-mercato/core/helpers/integration/salesFixtures'

export const integrationMeta = {
  dependsOnModules: ['sales'],
  requiredEnvVars: ['OM_WMS_STANDALONE_SCENARIO'],
}

const QUOTES_PATH = '/api/sales/quotes'

test.describe('Sales with Customers disabled', () => {
  test.skip(process.env.OM_WMS_STANDALONE_SCENARIO !== 'fulfillment', 'Requires the Customers-free fulfillment app')

  test('creates a quote with snapshots and keeps them when the same references are resent', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const references = {
      customerEntityId: randomUUID(),
      shippingAddressId: randomUUID(),
      billingAddressId: randomUUID(),
    }
    const snapshots = {
      customerSnapshot: { customer: { displayName: 'External buyer' } },
      shippingAddressSnapshot: { addressLine1: '1 Dock Road', country: 'US' },
      billingAddressSnapshot: { addressLine1: '5 Main Street', country: 'US' },
    }
    let quoteId: string | null = null
    try {
      const created = await apiRequest(request, 'POST', QUOTES_PATH, {
        token,
        data: { currencyCode: 'USD', ...references, ...snapshots },
      })
      expect(created.ok(), `Quote create returned HTTP ${created.status()}`).toBe(true)
      quoteId = expectId((await readJsonSafe<{ id?: string }>(created))?.id, 'Quote ID')

      const updated = await apiRequest(request, 'PUT', QUOTES_PATH, {
        token,
        data: { id: quoteId, ...references, comments: 'Reviewed' },
      })
      expect(updated.ok(), `Quote update returned HTTP ${updated.status()}`).toBe(true)

      const listed = await apiRequest(request, 'GET', `${QUOTES_PATH}?id=${quoteId}`, { token })
      expect(listed.ok(), `Quote list returned HTTP ${listed.status()}`).toBe(true)
      const result = await readJsonSafe<{ items?: unknown[] }>(listed)
      expect(result?.items).toMatchObject([{ id: quoteId, comment: 'Reviewed', ...references, ...snapshots }])
    } finally {
      await deleteSalesEntityIfExists(request, token, QUOTES_PATH, quoteId)
    }
  })

  test('uses document-only customer and currency fields in the create form', async ({ page, request }) => {
    const token = await getAuthToken(request, 'admin')
    const customerRequests: string[] = []
    const displayName = `External buyer ${randomUUID()}`
    let quoteId: string | null = null
    try {
      await login(page, 'admin')
      page.on('request', (outgoing) => {
        const path = new URL(outgoing.url()).pathname
        if (path.startsWith('/api/customers/')) customerRequests.push(path)
      })
      await page.goto('/backend/sales/documents/create?kind=quote')
      await page.getByRole('textbox', { name: 'Customer', exact: true }).fill(displayName)
      await page.getByRole('textbox', { name: 'Send to', exact: true }).fill('buyer@example.test')
      await page.getByRole('textbox', { name: 'Currency', exact: true }).fill('EUR')

      // Verify manual address editor in Customers-free Fulfillment (#11524, #11527)
      await page.getByLabel('Define new address').first().click()
      await expect(page.getByRole('combobox', { name: 'Address type' }).first()).toBeVisible()
      await expect(page.getByRole('link', { name: 'Manage address types' })).toHaveCount(0)
      await expect(page.getByRole('button', { name: /Add (address )?type/i })).toHaveCount(0)

      const form = page.locator('form').filter({
        has: page.getByRole('textbox', { name: 'Currency', exact: true }),
      })
      const [response] = await Promise.all([
        page.waitForResponse((response) =>
          response.request().method() === 'POST' && new URL(response.url()).pathname === QUOTES_PATH,
        ),
        form.getByRole('button', { name: 'Create', exact: true }).click(),
      ])
      expect(response.ok()).toBe(true)
      const payload: { id?: string } = await response.json()
      quoteId = expectId(payload.id, 'Quote ID')

      const listed = await apiRequest(request, 'GET', `${QUOTES_PATH}?id=${quoteId}`, { token })
      expect(listed.ok()).toBe(true)
      const result = await readJsonSafe<{ items?: unknown[] }>(listed)
      expect(result?.items).toMatchObject([{
        id: quoteId,
        currencyCode: 'EUR',
        customerEntityId: null,
        customerSnapshot: { customer: { displayName } },
        contactEmail: 'buyer@example.test',
      }])
      expect(customerRequests).toEqual([])
    } finally {
      await deleteSalesEntityIfExists(request, token, QUOTES_PATH, quoteId)
    }
  })
})
