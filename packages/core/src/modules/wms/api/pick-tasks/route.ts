import { z } from 'zod'
import { makeCrudRoute } from '@open-mercato/shared/lib/crud/factory'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { E } from '#generated/entities.ids.generated'
import { PickTask } from '../../data/entities'
import { pickTaskListQuerySchema } from '../../data/validators'
import { createPagedListResponseSchema } from '../openapi'
import { attachWarehouseLabelsToListItems } from '../listEnrichers'
import { PICK_TASK_STATUSES, buildListedStatusFilter } from '../../lib/queueStatusFilter'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['wms.view'] },
}

const crud = makeCrudRoute({
  metadata,
  orm: {
    entity: PickTask,
    idField: 'id',
    orgField: 'organizationId',
    tenantField: 'tenantId',
    softDeleteField: 'deletedAt',
  },
  indexer: { entityType: E.wms.pick_task },
  list: {
    schema: pickTaskListQuerySchema,
    entityId: E.wms.pick_task,
    fields: [
      'id',
      'organization_id',
      'tenant_id',
      'pick_wave_id',
      'warehouse_id',
      'reservation_id',
      'source_balance_id',
      'sales_order_id',
      'catalog_variant_id',
      'source_location_id',
      'pack_location_id',
      'lot_id',
      'serial_number',
      'quantity_requested',
      'quantity_picked',
      'movement_attempt',
      'status',
      'assigned_to',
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
      if (query.assignedTo) filters.assigned_to = { $eq: query.assignedTo }
      const statusFilter = buildListedStatusFilter(query.status, PICK_TASK_STATUSES)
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

const pickTaskListItemSchema = z.object({
  id: z.string().uuid().nullable().optional(),
  organization_id: z.string().uuid().nullable().optional(),
  tenant_id: z.string().uuid().nullable().optional(),
  pick_wave_id: z.string().uuid().nullable().optional(),
  warehouse_id: z.string().uuid().nullable().optional(),
  warehouse_name: z.string().nullable().optional(),
  warehouse_code: z.string().nullable().optional(),
  reservation_id: z.string().uuid().nullable().optional(),
  source_balance_id: z.string().uuid().nullable().optional(),
  sales_order_id: z.string().uuid().nullable().optional(),
  catalog_variant_id: z.string().uuid().nullable().optional(),
  source_location_id: z.string().uuid().nullable().optional(),
  pack_location_id: z.string().uuid().nullable().optional(),
  lot_id: z.string().uuid().nullable().optional(),
  serial_number: z.string().nullable().optional(),
  quantity_requested: z.union([z.string(), z.number()]).nullable().optional(),
  quantity_picked: z.union([z.string(), z.number()]).nullable().optional(),
  movement_attempt: z.number().nullable().optional(),
  status: z.string().nullable().optional(),
  assigned_to: z.string().uuid().nullable().optional(),
  created_at: z.string().nullable().optional(),
  updated_at: z.string().nullable().optional(),
})

export const openApi: OpenApiRouteDoc = {
  tag: 'WMS',
  summary: 'Pick tasks',
  methods: {
    GET: {
      summary: 'List pick tasks',
      description: 'Returns paginated pick tasks. Tasks are created by wave release, not by this route.',
      query: pickTaskListQuerySchema,
      responses: [
        {
          status: 200,
          description: 'Pick task collection',
          schema: createPagedListResponseSchema(pickTaskListItemSchema),
        },
      ],
    },
  },
}
