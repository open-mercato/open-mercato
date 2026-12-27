import { randomUUID } from 'node:crypto'
import { ReflectMetadataProvider } from '@mikro-orm/decorators/legacy'
import { MikroORM } from '@mikro-orm/postgresql'
import { test, expect, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { deleteEntityIfExists } from '@open-mercato/core/helpers/integration/crmFixtures'
import { resolveIntegrationDatabaseUrl } from '@open-mercato/core/helpers/integration/dbFixtures'
import { expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { deleteSalesEntityIfExists } from '@open-mercato/core/helpers/integration/salesFixtures'
import { expectOperation, skipIfUndoTestsDisabled, undoOk } from '@open-mercato/core/helpers/integration/undoHarness'
import * as customerEntities from '@open-mercato/core/modules/customers/data/entities'
import { customerReferenceReader } from '@open-mercato/core/modules/customers/services/customerReferenceReader'
import * as salesEntities from '@open-mercato/core/modules/sales/data/entities'
import reconcileOnCustomerDelete from '../subscribers/reconcileOnCustomerDelete'

export const integrationMeta = { dependsOnModules: ['sales', 'customers', 'audit_logs'] }

const people = '/api/customers/people'
const addresses = '/api/customers/addresses'
const quotes = '/api/sales/quotes'
const orders = '/api/sales/orders'

async function createBuyer(request: APIRequestContext, token: string) {
  const person = await apiRequest(request, 'POST', people, {
    token, data: { displayName: `QA Buyer ${randomUUID()}`, firstName: 'QA', lastName: 'Buyer' },
  })
  expect(person.status()).toBe(201)
  const created = await readJsonSafe<{ id: string; personId: string }>(person)
  return {
    customerId: expectId(created?.id, 'customer'),
    profileId: expectId(created?.personId, 'person profile'),
  }
}

test('TC-SALES-14377: delivery details survive a person deletion while live quote references are cleared', async ({ request }) => {
  test.slow()
  const token = await getAuthToken(request, 'admin')
  const delivery = { addressLine1: '17 Test Drive', companyName: 'QA Warehouse', recipientName: 'QA Buyer', phone: '+442011111111' }
  let customerId: string | null = null
  let addressId: string | null = null
  let quoteId: string | null = null
  try {
    const buyer = await createBuyer(request, token)
    customerId = buyer.customerId
    const { profileId } = buyer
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

test('TC-SALES-14377: redelivering a person deletion after undo preserves new order and quote references', async ({ request }) => {
  skipIfUndoTestsDisabled()
  test.slow()
  const token = await getAuthToken(request, 'admin')
  const scope = getTokenContext(token)
  const { customerId, profileId } = await createBuyer(request, token)
  let orderId: string | null = null
  let quoteId: string | null = null
  try {
    const address = await apiRequest(request, 'POST', addresses, {
      token, data: { entityId: customerId, addressLine1: '17 Test Drive' },
    })
    expect(address.status()).toBe(201)
    const addressId = expectId((await readJsonSafe<{ id: string }>(address))?.id, 'address')
    const removal = await apiRequest(request, 'DELETE', people, { token, data: { id: customerId } })
    expect(removal.ok()).toBe(true)
    await undoOk(request, token, expectOperation(removal, 'person delete').undoToken, 'restore buyer')
    const references = {
      customerEntityId: customerId, customerContactId: profileId, shippingAddressId: addressId, billingAddressId: addressId,
    }
    const quote = await apiRequest(request, 'POST', quotes, { token, data: { ...references, currencyCode: 'USD' } })
    expect(quote.status()).toBe(201)
    quoteId = expectId((await readJsonSafe<{ id: string }>(quote))?.id, 'quote')
    const order = await apiRequest(request, 'POST', orders, {
      token,
      data: {
        ...references, currencyCode: 'USD',
        lines: [{ currencyCode: 'USD', quantity: 1, name: 'QA delivery', unitPriceNet: 0, unitPriceGross: 0 }],
      },
    })
    expect(order.status()).toBe(201)
    orderId = expectId((await readJsonSafe<{ id: string }>(order))?.id, 'order')
    const orm = await MikroORM.init({
      clientUrl: resolveIntegrationDatabaseUrl(),
      entities: [...Object.values(customerEntities), ...Object.values(salesEntities)].filter(entity => typeof entity === 'function'),
      metadataProvider: ReflectMetadataProvider,
    })
    try {
      const em = orm.em.fork()
      const services: Record<string, unknown> = { em, customerReferenceReader }
      await reconcileOnCustomerDelete(
        { ...scope, entityId: customerId, id: profileId, deletedAddressIds: [addressId] },
        { ...scope, resolve: <Service>(name: string) => services[name] as Service },
      )
      expect(await em.count(salesEntities.SalesOrder, { id: orderId, ...scope, ...references })).toBe(1)
      expect(await em.count(salesEntities.SalesQuote, { id: quoteId, ...scope, ...references })).toBe(1)
    } finally {
      await orm.close(true)
    }
  } finally {
    await deleteSalesEntityIfExists(request, token, orders, orderId)
    await deleteSalesEntityIfExists(request, token, quotes, quoteId)
    await deleteEntityIfExists(request, token, people, customerId)
  }
})
