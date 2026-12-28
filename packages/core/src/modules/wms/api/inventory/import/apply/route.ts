import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { inventoryImportApplySchema } from '../../../../data/validators'
import { executeWmsInventoryImportRoute, readWmsInventoryImportJob } from '../helpers'

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['wms.import'] },
  GET: { requireAuth: true, requireFeatures: ['wms.import'] },
}

export async function POST(request: Request) {
  return executeWmsInventoryImportRoute({
    request,
    routePath: 'wms/inventory/import/apply',
    mode: 'apply',
  })
}

export async function GET(request: Request) {
  return readWmsInventoryImportJob(request)
}

const successSchema = z.object({
  ok: z.boolean(),
  importBatchId: z.string().uuid(),
  summary: z.object({
    applied: z.number(),
    skipped: z.number(),
    failed: z.number(),
  }),
})

const acceptedSchema = z.object({
  ok: z.literal(true),
  importBatchId: z.string().uuid(),
  progressJobId: z.string().uuid(),
})

const errorSchema = z.object({ error: z.string() })

export const openApi: OpenApiRouteDoc = {
  tag: 'WMS',
  summary: 'Apply inventory CSV import',
  methods: {
    GET: {
      summary: 'Read an inventory import job started by the signed-in user',
      query: z.object({ progressJobId: z.string().uuid() }),
      responses: [
        { status: 200, description: 'Progress and final per-row results' },
        { status: 404, description: 'Job not found in the selected organization' },
      ],
    },
    POST: {
      summary: 'Apply inventory CSV import',
      description:
        'Applies validated inventory import rows via wms.inventory.adjust commands. In additive mode, an unchanged row in the same importBatchId returns the original movement. In reconcile mode, the submitted delta must match live validation before replay, and the absolute target must match the original target. An edited applied row fails replay matching, even with a zero delta. New rows with zero delta are skipped.',
      query: z.object({ async: z.literal('1').optional() }),
      requestBody: { contentType: 'application/json', schema: inventoryImportApplySchema },
      responses: [
        { status: 200, description: 'Import applied', schema: successSchema },
        { status: 202, description: 'Background import accepted', schema: acceptedSchema },
      ],
      errors: [
        { status: 400, description: 'Validation failed', schema: errorSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 409, description: 'Partial apply failure', schema: errorSchema },
      ],
    },
  },
}
