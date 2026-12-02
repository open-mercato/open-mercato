import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { dataExitErrorSchema, dataExitRunTransitionSchema } from '../../../../lib/apiSchemas'
import { handleRunAction } from '../../../../lib/runActions'
import { emitRunEvent } from '../../../../lib/runHooks'
import { enqueueDataExitRun } from '../../../../lib/runService'
import { requestResume } from '../../../../lib/runStore'

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['data_exit.view'] },
}

type RouteContext = { params: Promise<{ id: string }> }

export async function POST(req: Request, route: RouteContext) {
  const { id } = await route.params
  return handleRunAction(
    req,
    id,
    'resume',
    (ctx, run) => requestResume(ctx.em, run),
    async (_ctx, _before, run, enqueue) => {
      if (!enqueue) return
      await enqueueDataExitRun(run.id)
      await emitRunEvent('data_exit.run.queued', {
        runId: run.id,
        tenantId: run.tenantId,
        organizationId: run.organizationId ?? null,
        status: run.status,
        requestedByUserId: run.requestedByUserId ?? null,
        resumed: true,
      })
    },
  )
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Data Exit',
  summary: 'Resume a data exit run',
  methods: {
    POST: {
      summary: 'Resume a data exit run',
      description:
        'Re-queues a failed or cancelled run marked resumable, or a running run whose worker stopped sending heartbeats. The worker continues from the last sealed part. Requires the scope feature of the run.',
      responses: [{ status: 200, description: 'New run state', schema: dataExitRunTransitionSchema }],
      errors: [
        { status: 401, description: 'Unauthorized', schema: dataExitErrorSchema },
        { status: 403, description: 'Missing the scope feature', schema: dataExitErrorSchema },
        { status: 404, description: 'Run not found or outside the caller access', schema: dataExitErrorSchema },
        { status: 409, description: 'not_resumable, or run_limit when another run for the scope is active', schema: dataExitErrorSchema },
      ],
    },
  },
}
