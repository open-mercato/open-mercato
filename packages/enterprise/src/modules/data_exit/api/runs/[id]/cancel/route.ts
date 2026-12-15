import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { dataExitErrorSchema, dataExitRunTransitionSchema } from '../../../../lib/apiSchemas'
import { handleRunAction } from '../../../../lib/runActions'
import { emitRunEvent } from '../../../../lib/runHooks'
import { requestCancel } from '../../../../lib/runStore'

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['data_exit.view'] },
}

type RouteContext = { params: Promise<{ id: string }> }

export async function POST(req: Request, route: RouteContext) {
  const { id } = await route.params
  return handleRunAction(
    req,
    id,
    'cancel',
    (ctx, run) => requestCancel(ctx.em, run),
    async (_ctx, before, run) => {
      if (before === run.status || run.status !== 'cancelled') return
      await emitRunEvent('data_exit.run.cancelled', {
        runId: run.id,
        tenantId: run.tenantId,
        organizationId: run.organizationId ?? null,
        status: run.status,
        requestedByUserId: run.requestedByUserId ?? null,
      })
    },
  )
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Data Exit',
  summary: 'Cancel a data exit run',
  methods: {
    POST: {
      summary: 'Cancel a data exit run',
      description:
        'A scheduled or queued run is cancelled at once; a running run is asked to stop and the worker cancels it at the next checkpoint. Sealed parts stay downloadable until retention expiry. Requires the scope feature of the run.',
      responses: [{ status: 200, description: 'New run state', schema: dataExitRunTransitionSchema }],
      errors: [
        { status: 401, description: 'Unauthorized', schema: dataExitErrorSchema },
        { status: 403, description: 'Missing the scope feature', schema: dataExitErrorSchema },
        { status: 404, description: 'Run not found or outside the caller access', schema: dataExitErrorSchema },
        { status: 409, description: 'not_cancellable: the run already finished', schema: dataExitErrorSchema },
      ],
    },
  },
}
