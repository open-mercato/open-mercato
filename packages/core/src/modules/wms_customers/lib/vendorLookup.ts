import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import type { QueryEngine } from '@open-mercato/shared/lib/query/types'
import { E } from '#generated/entities.ids.generated'
import type { WmsVendorLookup } from '@open-mercato/core/modules/wms/lib/integrationLabels'
import { batchLoadById } from '@open-mercato/core/modules/wms/lib/listLabelLookup'

function mapVendorLookupFailure(error: unknown): CrudHttpError {
  if (error instanceof CrudHttpError) return error
  return new CrudHttpError(503, { error: 'vendor_lookup_unavailable' })
}

export const wmsCustomerVendorLookup: WmsVendorLookup = {
  async assertVendor(vendorId, scope, resolver) {
    try {
      const queryEngine = resolver.resolve('queryEngine') as QueryEngine
      const result = await queryEngine.query<{ id?: string }>(E.customers.customer_entity, {
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
        filters: { id: { $eq: vendorId } },
        fields: ['id'],
        page: { page: 1, pageSize: 1 },
      })
      if (!result.items[0]?.id) {
        throw new CrudHttpError(422, { error: 'invalid_vendor' })
      }
    } catch (error) {
      throw mapVendorLookupFailure(error)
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
