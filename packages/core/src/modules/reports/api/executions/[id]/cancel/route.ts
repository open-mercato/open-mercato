import { NextResponse } from 'next/server'
import { z } from 'zod'
import { resolveReportsRequestAccess } from '../../../../lib/access'
import { runGuardedReportsCommand } from '../../../../lib/mutation'
import type { ExecutionCancelResult } from '../../../../commands/execution'
import { reportsTag, reportsErrorSchema } from '../../../openapi'

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['reports.view'] },
}

const cancelResponseSchema = z.object({
  id: z.string().uuid(),
  status: z.enum(['pending', 'running', 'completed', 'failed', 'cancelled']),
})

/** Cancel an async execution (requester or `reports.admin`). */
export async function POST(req: Request, ctx: { params?: { id?: string } }) {
  const executionId = ctx.params?.id
  if (!executionId || !z.string().uuid().safeParse(executionId).success) {
    return NextResponse.json({ error: { code: 'BAD_REQUEST', message: 'execution id is required' } }, { status: 400 })
  }
  const resolved = await resolveReportsRequestAccess(req)
  if (!resolved.ok) return resolved.response
  const outcome = await runGuardedReportsCommand<{ id: string }, ExecutionCancelResult>({
    req,
    auth: resolved.auth,
    access: resolved.access,
    container: resolved.container,
    commandId: 'reports.execution.cancel',
    resourceKind: 'reports.execution',
    resourceId: executionId,
    operation: 'update',
    payload: { id: executionId },
  })
  if (!outcome.ok) return outcome.response
  return NextResponse.json({ id: outcome.result.executionId, status: outcome.result.status })
}

export const openApi = {
  tag: reportsTag,
  summary: 'Cancel an async report execution',
  methods: {
    POST: {
      summary: 'Cancel an async execution',
      description: 'A pending execution is cancelled at once; a running one is asked to stop: its ProgressJob turns cancelling and the worker aborts the running statement (`pg_cancel_backend`). Terminal executions are returned unchanged. Requester or `reports.admin` only.',
      tags: [reportsTag],
      responses: [{ status: 200, description: 'Execution status after the request', schema: cancelResponseSchema }],
      errors: [
        { status: 400, description: 'Invalid execution id', schema: reportsErrorSchema },
        { status: 404, description: 'Execution not found or not owned by the caller', schema: reportsErrorSchema },
      ],
    },
  },
}
