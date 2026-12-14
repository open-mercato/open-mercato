import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest } from '@open-mercato/core/helpers/integration/api'
import { createCompanyFixture, deleteEntityIfExists } from '@open-mercato/core/helpers/integration/crmFixtures'
import { deleteGeneralEntityIfExists } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createCrudFixture, withReceivedStock } from '../../wms/__integration__/helpers/wmsFixtures'

export const integrationMeta = {
  dependsOnModules: ['catalog', 'customers', 'wms'],
  requiredEnvVars: ['OM_WMS_STANDALONE_SCENARIO'],
}

test('legacy WMS configuration still resolves Customers-backed ASN vendors', async ({ request }) => {
  test.skip(process.env.OM_WMS_STANDALONE_SCENARIO !== 'legacy', 'Covers the legacy Customers integration')

  await withReceivedStock(request, async ({ token, scope, warehouseId }) => {
    let vendorId: string | null = null
    let asnId: string | null = null
    try {
      const vendorName = `Legacy vendor ${randomUUID().slice(0, 8)}`
      vendorId = await createCompanyFixture(request, token, vendorName)
      const rejected = await apiRequest(request, 'POST', '/api/wms/asns', {
        token, data: { ...scope, warehouseId, vendorId: randomUUID(), expectedAt: new Date().toISOString() },
      })
      expect(rejected.status()).toBe(422)
      expect(await rejected.json()).toMatchObject({ error: 'invalid_vendor' })
      asnId = await createCrudFixture(request, token, '/api/wms/asns', {
        ...scope, warehouseId, vendorId, expectedAt: new Date().toISOString(),
      })
      const asns = await apiRequest(request, 'GET', `/api/wms/asns?ids=${encodeURIComponent(asnId)}&pageSize=1`, { token })
      expect(asns.ok()).toBeTruthy()
      expect(await asns.json()).toMatchObject({ items: [expect.objectContaining({ vendor_name: vendorName })] })
    } finally {
      await deleteGeneralEntityIfExists(request, token, '/api/wms/asns', asnId)
      await deleteEntityIfExists(request, token, '/api/customers/companies', vendorId)
    }
  })
})
