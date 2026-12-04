import { z } from 'zod'
import { makeCrudRoute } from '@open-mercato/shared/lib/crud/factory'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { E } from '#generated/entities.ids.generated'
import { PackingTask } from '../../data/entities'
import { packingTaskListQuerySchema } from '../../data/validators'
import { createPagedListResponseSchema } from '../openapi'
import { attachWarehouseLabelsToListItems } from '../listEnrichers'
import { PACKING_TASK_STATUSES, buildListedStatusFilter } from '../../lib/queueStatusFilter'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['wms.view'] },
}

const crud = makeCrudRoute({
  metadata,
  orm: {
    entity: PackingTask,
    idField: 'id',
    orgField: 'organizationId',
    tenantField: 'tenantId',
    softDeleteField: 'deletedAt',
  },
  indexer: { entityType: E.wms.packing_task },
  list: {
    schema: packingTaskListQuerySchema,
    entityId: E.wms.packing_task,
    fields: [
      'id',
      'organization_id',
      'tenant_id',
      'pick_wave_id',
      'warehouse_id',
      'sales_order_id',
      'sales_shipment_id',
      'pack_location_id',
      'status',
      'label_status',
      'label_request_id',
      'created_at',
      'updated_at',
    ],
    sortFieldMap: {
      status: 'status',
      createdAt: 'created_at',
      updatedAt: 'updated_at',
    },
    buildFilters: async (query) => {
      const filters: Record<string, unknown> = {}
      if (query.warehouseId) filters.warehouse_id = { $eq: query.warehouseId }
      if (query.pickWaveId) filters.pick_wave_id = { $eq: query.pickWaveId }
      if (query.salesOrderId) filters.sales_order_id = { $eq: query.salesOrderId }
      const statusFilter = buildListedStatusFilter(query.status, PACKING_TASK_STATUSES)
      if (statusFilter) filters.status = statusFilter
      if (typeof query.ids === 'string' && query.ids.trim().length > 0) {
        filters.id = {
          $in: query.ids.split(',').map((value) => value.trim()).filter((value) => value.length > 0),
        }
      }
      return filters
    },
  },
  hooks: {
    afterList: async (payload, ctx) => {
      await attachWarehouseLabelsToListItems(payload, ctx)
    },
  },
})

export const GET = crud.GET

const packingTaskListItemSchema = z.object({
  id: z.string().uuid().nullable().optional(),
  organization_id: z.string().uuid().nullable().optional(),
  tenant_id: z.string().uuid().nullable().optional(),
  pick_wave_id: z.string().uuid().nullable().optional(),
  warehouse_id: z.string().uuid().nullable().optional(),
  warehouse_name: z.string().nullable().optional(),
  warehouse_code: z.string().nullable().optional(),
  sales_order_id: z.string().uuid().nullable().optional(),
  sales_shipment_id: z.string().uuid().nullable().optional(),
  pack_location_id: z.string().uuid().nullable().optional(),
  status: z.string().nullable().optional(),
  label_status: z.string().nullable().optional(),
  label_request_id: z.string().uuid().nullable().optional(),
  created_at: z.string().nullable().optional(),
  updated_at: z.string().nullable().optional(),
})

export const openApi: OpenApiRouteDoc = {
  tag: 'WMS',
  summary: 'Packing tasks',
  methods: {
    GET: {
      summary: 'List packing tasks',
      description: 'Returns paginated packing tasks. Tasks are created when a wave finishes picking an order, not by this route.',
      query: packingTaskListQuerySchema,
      responses: [
        {
          status: 200,
          description: 'Packing task collection',
          schema: createPagedListResponseSchema(packingTaskListItemSchema),
        },
      ],
    },
  },
}
