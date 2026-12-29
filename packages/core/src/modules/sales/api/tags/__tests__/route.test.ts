type CapturedCrudOptions = {
  orm: Record<string, unknown>
  indexer?: {
    entityType?: string
  }
  list: {
    entityId?: string
    fields?: string[]
    buildFilters: (query: Record<string, unknown>) => Promise<Record<string, unknown>>
  }
}

let capturedOptions: CapturedCrudOptions | undefined

jest.mock('@open-mercato/shared/lib/crud/factory', () => ({
  makeCrudRoute: jest.fn((options: CapturedCrudOptions) => {
    capturedOptions = options
    return {
      GET: jest.fn(),
      POST: jest.fn(),
      PUT: jest.fn(),
      DELETE: jest.fn(),
    }
  }),
}))

import { E } from '#generated/entities.ids.generated'
import { SalesDocumentTag } from '../../../data/entities'
import { metadata } from '../route'

describe('sales tags route configuration', () => {
  it('wires list.entityId so GET /api/sales/tags uses QueryEngine instead of the plain ORM fallback', () => {
    expect(capturedOptions).toBeDefined()
    expect(capturedOptions?.orm).toMatchObject({
      entity: SalesDocumentTag,
      idField: 'id',
      orgField: 'organizationId',
      tenantField: 'tenantId',
      softDeleteField: null,
    })
    expect(capturedOptions?.indexer).toEqual({
      entityType: E.sales.sales_document_tag,
    })
    expect(capturedOptions?.list).toMatchObject({
      entityId: E.sales.sales_document_tag,
      fields: ['id', 'slug', 'label', 'color', 'description', 'organization_id', 'tenant_id'],
    })
  })

  it('builds case-insensitive search filters across label, slug, and description', async () => {
    const filters = await capturedOptions!.list.buildFilters({ search: 'VIP %' })
    expect(filters).toEqual({
      $or: [
        { label: { $ilike: '%VIP \\%%' } },
        { slug: { $ilike: '%VIP \\%%' } },
        { description: { $ilike: '%VIP \\%%' } },
      ],
    })
  })

  it('keeps auth and sales order feature guards intact', () => {
    expect(metadata.GET).toEqual({ requireAuth: true, requireFeatures: ['sales.orders.view'] })
    expect(metadata.POST).toEqual({ requireAuth: true, requireFeatures: ['sales.orders.manage'] })
    expect(metadata.PUT).toEqual({ requireAuth: true, requireFeatures: ['sales.orders.manage'] })
    expect(metadata.DELETE).toEqual({ requireAuth: true, requireFeatures: ['sales.orders.manage'] })
  })
})
