import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveRequestOrganizationId } from '../../../../lib/requestOrganization'
import type { CommandBus, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { AgentEvalCase } from '../../../../data/entities'
import { findEvalSetOverflow } from '../../../../lib/eval/evalSetOverflow'
import type {
  ApproveEvalCaseCommandInput,
  ApproveEvalCaseCommandResult,
} from '../../../../commands/corrections'

/**
 * Engineer approval of a drafted eval case (draft → approved). Editable target,
 * so the command enforces an optimistic lock on `updatedAt`; a stale write
 * returns a structured 409 the client surfaces via `surfaceRecordConflict`.
 */
export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['agent_orchestrator.eval.manage'] },
}

const errorSchema = z.object({ error: z.string() })
const resultSchema = z.object({
  evalCaseId: z.string().uuid(),
  status: z.string(),
  updatedAt: z.string(),
  evalSetOverflow: z.object({ bytes: z.number().int(), maxBytes: z.number().int() }).optional(),
})
const optimisticLockConflictSchema = z.object({
  error: z.string(),
  code: z.string(),
  currentUpdatedAt: z.string(),
  expectedUpdatedAt: z.string(),
})

type RouteContext = { params: Promise<{ id: string }> }

export async function POST(req: Request, ctx: RouteContext) {
  const auth = await getAuthFromRequest(req)
  if (!auth) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  if (!auth.tenantId || !auth.sub) {
    return NextResponse.json({ error: 'Tenant context required' }, { status: 400 })
  }

  const { id } = await ctx.params
  if (!z.string().uuid().safeParse(id).success) {
    return NextResponse.json({ error: 'Invalid eval case id' }, { status: 400 })
  }

  const container = await createRequestContainer()
  const organizationId = await resolveRequestOrganizationId({ req, auth, container })
  if (!organizationId) {
    return NextResponse.json({ error: 'Tenant context required' }, { status: 400 })
  }
  const commandBus = container.resolve('commandBus') as CommandBus
  const commandCtx: CommandRuntimeContext = {
    container,
    auth: { sub: auth.sub, tenantId: auth.tenantId, orgId: organizationId } as CommandRuntimeContext['auth'],
    organizationScope: null,
    selectedOrganizationId: organizationId,
    organizationIds: [organizationId],
    request: req,
  }

  try {
    const { result } = await commandBus.execute<ApproveEvalCaseCommandInput, ApproveEvalCaseCommandResult>(
      'agent_orchestrator.evalCases.approve',
      {
        input: {
          tenantId: auth.tenantId,
          organizationId,
          evalCaseId: id,
          approvedByUserId: auth.sub,
        },
        ctx: commandCtx,
      },
    )
    const em = (container.resolve('em') as EntityManager).fork()
    const scope = { tenantId: auth.tenantId, organizationId }
    const approved = await findOneWithDecryption(em, AgentEvalCase, { id, ...scope }, undefined, scope)
    const evalSetOverflow = approved ? await findEvalSetOverflow(em, scope, approved.agentDefinitionId) : null
    return NextResponse.json(evalSetOverflow ? { ...result, evalSetOverflow } : result)
  } catch (err) {
    if (isCrudHttpError(err)) return NextResponse.json(err.body, { status: err.status })
    const interceptorRejection = getCommandInterceptorHttpRejection(err)
    if (interceptorRejection) {
      return NextResponse.json(interceptorRejection.body, { status: interceptorRejection.status })
    }
    throw err
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Agent Orchestrator',
  summary: 'Approve an eval case',
  methods: {
    POST: {
      summary: 'Approve a drafted eval case so it joins the exported regression set',
      description:
        'Flips a draft AgentEvalCase to approved. Enforces an optimistic lock on updatedAt (stale write → 409 surfaced via surfaceRecordConflict). When the approved cases of the agent no longer fit `OM_AGENT_EVAL_SET_MAX_BYTES`, the response carries `evalSetOverflow` and database runs fail until the set is reduced. Gated by agent_orchestrator.eval.manage.',
      responses: [{ status: 200, description: 'The approved eval case', schema: resultSchema }],
      errors: [
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'Missing agent_orchestrator.eval.manage', schema: errorSchema },
        { status: 404, description: 'Eval case not found (or cross-tenant)', schema: errorSchema },
        {
          status: 409,
          description: 'Optimistic-lock conflict (stale updatedAt) or not in draft',
          schema: optimisticLockConflictSchema,
        },
      ],
    },
  },
}
