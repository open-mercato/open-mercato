import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveRequestOrganizationId } from '../../../../lib/requestOrganization'
import type { CommandBus, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import type { EntityManager } from '@mikro-orm/postgresql'
import { AgentRun } from '../../../../data/entities'
import {
  canViewRunContent,
  createRunContentViewer,
  RUN_OWNERSHIP_FIELDS,
  runContentForbiddenBody,
} from '../../../../lib/access/runContentAccess'
import type {
  CreateEvalCaseFromRunCommandInput,
  CreateEvalCaseFromRunCommandResult,
} from '../../../../commands/corrections'

/**
 * "Add to evals" from the trace inspector: drafts a golden-run `AgentEvalCase`
 * from the run's input/output. Idempotent — one golden-run case per run; a
 * repeat call returns the existing case with `created: false`.
 * The case copies the run's content, so the caller must be allowed to read it.
 */
export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['agent_orchestrator.eval.manage'] },
}

const errorSchema = z.object({ error: z.string() })
const resultSchema = z.object({
  evalCase: z.object({ id: z.string().uuid(), status: z.string() }),
  created: z.boolean(),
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
    return NextResponse.json({ error: 'Run not found' }, { status: 404 })
  }

  const container = await createRequestContainer()
  const organizationId = await resolveRequestOrganizationId({ req, auth, container })
  if (!organizationId) {
    return NextResponse.json({ error: 'Tenant context required' }, { status: 400 })
  }
  const em = (container.resolve('em') as EntityManager).fork()
  const run = await em.findOne(
    AgentRun,
    { id, tenantId: auth.tenantId, organizationId, deletedAt: null },
    { fields: [...RUN_OWNERSHIP_FIELDS] },
  )
  if (!run) return NextResponse.json({ error: 'Run not found' }, { status: 404 })
  if (!(await canViewRunContent(em, createRunContentViewer(container, auth, auth.tenantId), run))) {
    return NextResponse.json(runContentForbiddenBody(), { status: 403 })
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
    const { result } = await commandBus.execute<
      CreateEvalCaseFromRunCommandInput,
      CreateEvalCaseFromRunCommandResult
    >('agent_orchestrator.evalCases.createFromRun', {
      input: {
        tenantId: auth.tenantId,
        organizationId,
        agentRunId: id,
      },
      ctx: commandCtx,
    })
    return NextResponse.json({
      evalCase: { id: result.evalCaseId, status: result.status },
      created: result.created,
    })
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
  summary: 'Draft an eval case from a run',
  methods: {
    POST: {
      summary: 'Create a draft golden-run eval case from this run',
      description:
        'Drafts an AgentEvalCase (sourceType golden_run) from the run input/output. Idempotent per run — a repeat call returns the existing case with created: false. The caller must have started the run or hold agent_orchestrator.trace.view_content. Org-scoped; gated by agent_orchestrator.eval.manage.',
      responses: [{ status: 200, description: 'The draft eval case', schema: resultSchema }],
      errors: [
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'Missing agent_orchestrator.eval.manage, or the caller may not view the content of the run (`code: "run_content_forbidden"`)', schema: errorSchema },
        { status: 404, description: 'Unknown run id (or cross-tenant)', schema: errorSchema },
      ],
    },
  },
}
