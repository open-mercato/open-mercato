import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { DataExitPart, DataExitRunItem } from '../../../data/entities'
import { dataExitRunIdSchema } from '../../../data/validators'
import { apiError, loadAccessibleRun, resolveDataExitRequest } from '../../../lib/apiContext'
import { dataExitErrorSchema, dataExitPartSchema, dataExitRunItemSchema, dataExitRunSchema } from '../../../lib/apiSchemas'
import { serializePart, serializeRun, serializeRunItem } from '../../../lib/serialize'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['data_exit.view'] },
}

type RouteContext = { params: Promise<{ id: string }> }

export async function GET(req: Request, route: RouteContext) {
  const { id } = await route.params
  if (!dataExitRunIdSchema.safeParse(id).success) return apiError('not_found', 404)
  const resolved = await resolveDataExitRequest(req)
  if (!resolved.ok) return resolved.response
  const { ctx } = resolved
  const run = await loadAccessibleRun(ctx, id)
  if (!run) return apiError('not_found', 404)
  const [items, parts] = await Promise.all([
    ctx.em.find(DataExitRunItem, { runId: run.id, deletedAt: null }, { orderBy: { position: 'asc' } }),
    ctx.em.find(DataExitPart, { runId: run.id }, { orderBy: { seq: 'asc' } }),
  ])
  return NextResponse.json({
    run: serializeRun(run),
    items: items.map(serializeRunItem),
    parts: parts.map(serializePart),
    failedFiles: run.checkpoint?.failedFiles?.length ?? 0,
  })
}

const detailSchema = z.object({
  run: dataExitRunSchema,
  items: z.array(dataExitRunItemSchema),
  parts: z.array(dataExitPartSchema),
  failedFiles: z.number(),
})

export const openApi: OpenApiRouteDoc = {
  tag: 'Data Exit',
  summary: 'Data exit run detail',
  methods: {
    GET: {
      summary: 'Get a data exit run',
      description: 'Run with per-module items and archive parts. Storage keys are never returned. Runs outside the caller access return 404.',
      responses: [{ status: 200, description: 'Run detail', schema: detailSchema }],
      errors: [
        { status: 401, description: 'Unauthorized', schema: dataExitErrorSchema },
        { status: 403, description: 'Missing data_exit.view', schema: dataExitErrorSchema },
        { status: 404, description: 'Run not found or outside the caller access', schema: dataExitErrorSchema },
      ],
    },
  },
}
