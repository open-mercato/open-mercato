/** @jest-environment node */

import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { wmsCustomerVendorLookup } from '../vendorLookup'

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const VENDOR = '33333333-3333-4333-8333-333333333333'

describe('Customers vendor lookup', () => {
  const scope = { tenantId: TENANT, organizationId: ORG }

  it('accepts a vendor that query engine returns', async () => {
    const query = jest.fn(async () => ({ items: [{ id: VENDOR }] }))
    await expect(
      wmsCustomerVendorLookup.assertVendor(VENDOR, scope, { resolve: () => ({ query }) }),
    ).resolves.toBeUndefined()
    expect(query).toHaveBeenCalledWith('customers:customer_entity', expect.objectContaining({
      tenantId: TENANT,
      organizationId: ORG,
      filters: { id: { $eq: VENDOR } },
      fields: ['id'],
      decryptEncryptedFields: false,
    }))
  })

  it('rejects missing vendor with 422 invalid_vendor', async () => {
    const query = jest.fn(async () => ({ items: [] }))
    await expect(
      wmsCustomerVendorLookup.assertVendor(VENDOR, scope, { resolve: () => ({ query }) }),
    ).rejects.toMatchObject({ status: 422, body: { error: 'invalid_vendor' } })
  })

  it('reports an unavailable lookup when the request query engine is absent', async () => {
    const error = Object.assign(new Error("Could not resolve 'queryEngine'"), {
      name: 'AwilixResolutionError',
    })
    await expect(
      wmsCustomerVendorLookup.assertVendor(VENDOR, scope, {
        resolve: () => {
          throw error
        },
      }),
    ).rejects.toMatchObject({ status: 503, body: { error: 'vendor_lookup_unavailable' } })
  })

  it('maps transient query failures to 503 vendor_lookup_unavailable', async () => {
    const query = jest.fn(async () => {
      throw new Error('connection timed out')
    })
    try {
      await wmsCustomerVendorLookup.assertVendor(VENDOR, scope, { resolve: () => ({ query }) })
      throw new Error('expected reject')
    } catch (error) {
      expect(error).toBeInstanceOf(CrudHttpError)
      expect((error as CrudHttpError).status).toBe(503)
      expect((error as CrudHttpError).body).toMatchObject({ error: 'vendor_lookup_unavailable' })
    }
  })

  it('re-throws CrudHttpError from the query path unchanged', async () => {
    const query = jest.fn(async () => {
      throw new CrudHttpError(422, { error: 'invalid_vendor' })
    })
    await expect(
      wmsCustomerVendorLookup.assertVendor(VENDOR, scope, { resolve: () => ({ query }) }),
    ).rejects.toMatchObject({ status: 422, body: { error: 'invalid_vendor' } })
  })
})
