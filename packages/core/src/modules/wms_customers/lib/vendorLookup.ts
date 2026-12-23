import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import type { QueryEngine } from '@open-mercato/shared/lib/query/types'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { E } from '#generated/entities.ids.generated'
import type { WmsVendorLookup } from '@open-mercato/core/modules/wms/lib/integrationLabels'
import { batchLoadById } from '@open-mercato/core/modules/wms/lib/listLabelLookup'

export const wmsCustomerVendorLookup: WmsVendorLookup = {
  async assertVendor(vendorId, scope, resolver) {
    try {
      const queryEngine = resolver.resolve('queryEngine') as QueryEngine
      const result = await queryEngine.query<{ id?: string }>(E.customers.customer_entity, {
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
        filters: { id: { $eq: vendorId } },
        // Existence check only reads id on encrypted customer_entity; skip DEK lookups (#5845).
        fields: ['id'],
        decryptEncryptedFields: false,
        page: { page: 1, pageSize: 1 },
      })
      if (!result.items[0]?.id) {
        throw new CrudHttpError(422, { error: 'invalid_vendor' })
      }
    } catch (error) {
      if (error instanceof CrudHttpError) throw error
      getTelemetryRuntime()?.reportError(error, { module: 'wms', code: 'wms.vendor_lookup_failed' })
      throw new CrudHttpError(503, { error: 'vendor_lookup_unavailable' })
    }
  },
  async loadLabels(ctx, ids) {
    const rows = await batchLoadById(
      ctx,
      E.customers.customer_entity,
      ids,
      ['id', 'display_name'],
      'vendor',
    )
    const labels = new Map<string, string | null>()
    for (const [id, row] of rows) {
      labels.set(id, typeof row.display_name === 'string' ? row.display_name : null)
    }
    return labels
  },
}
