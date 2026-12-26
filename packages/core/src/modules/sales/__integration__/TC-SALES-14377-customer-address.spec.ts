import { randomUUID } from 'node:crypto'
import { test, expect } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { deleteEntityIfExists } from '@open-mercato/core/helpers/integration/crmFixtures'
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { deleteSalesEntityIfExists } from '@open-mercato/core/helpers/integration/salesFixtures'

export const integrationMeta = { dependsOnModules: ['sales', 'customers'] }

const people = '/api/customers/people'
const addresses = '/api/customers/addresses'
const quotes = '/api/sales/quotes'

test('TC-SALES-14377: delivery details survive a person deletion while live quote references are cleared', async ({ request }) => {
  test.slow()
  const token = await getAuthToken(request, 'admin')
  const delivery = { addressLine1: '17 Test Drive', companyName: 'QA Warehouse', recipientName: 'QA Buyer', phone: '+442011111111' }
  let customerId: string | null = null
  let addressId: string | null = null
  let quoteId: string | null = null
  try {
    const person = await apiRequest(request, 'POST', people, {
      token, data: { displayName: `QA Buyer ${randomUUID()}`, firstName: 'QA', lastName: 'Buyer' },
    })
    expect(person.status()).toBe(201)
    const created = await readJsonSafe<{ id: string; personId: string }>(person)
    customerId = expectId(created?.id, 'customer')
    const profileId = expectId(created?.personId, 'person profile')
    const address = await apiRequest(request, 'POST', addresses, {
      token, data: { ...delivery, entityId: customerId, addressLine2: 'Suite 7', postalCode: '30120', country: 'US' },
    })
    expect(address.status()).toBe(201)
    addressId = expectId((await readJsonSafe<{ id: string }>(address))?.id, 'address')
    const cleared = { addressLine2: null, postalCode: null, country: null }
    const edit = await apiRequest(request, 'PUT', addresses, { token, data: { id: addressId, ...cleared } })
    expect(edit.status()).toBe(200)
    const quote = await apiRequest(request, 'POST', quotes, {
      token,
      data: {
        currencyCode: 'USD', customerEntityId: customerId, customerContactId: profileId,
        shippingAddressId: addressId, billingAddressId: addressId,
      },
    })
    expect(quote.status()).toBe(201)
    quoteId = expectId((await readJsonSafe<{ id: string }>(quote))?.id, 'quote')
    const read = async () => {
      const response = await apiRequest(request, 'GET', `${quotes}?id=${quoteId}`, { token })
      expect(response.status()).toBe(200)
      return (await readJsonSafe<{ items: Record<string, unknown>[] }>(response))?.items[0]
    }
    const snapshot = { ...delivery, ...cleared }
    expect(await read()).toMatchObject({
      customerEntityId: customerId, customerContactId: profileId, shippingAddressId: addressId, billingAddressId: addressId,
      shippingAddressSnapshot: snapshot, billingAddressSnapshot: snapshot,
    })

    const removal = await apiRequest(request, 'DELETE', people, { token, data: { id: customerId } })
    expect(removal.ok()).toBe(true)
    customerId = addressId = null
    await expect.poll(read, { timeout: 15_000 }).toMatchObject({
      customerEntityId: null, customerContactId: null, shippingAddressId: null, billingAddressId: null,
      shippingAddressSnapshot: snapshot, billingAddressSnapshot: snapshot,
    })
  } finally {
    await deleteSalesEntityIfExists(request, token, quotes, quoteId)
    await deleteEntityIfExists(request, token, addresses, addressId)
    await deleteEntityIfExists(request, token, people, customerId)
  }
})
