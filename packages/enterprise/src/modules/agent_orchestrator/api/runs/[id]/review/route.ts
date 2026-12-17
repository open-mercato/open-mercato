import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import type { CommandBus, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveRequestOrganizationId } from '../../../../lib/requestOrganization'
import { acknowledgeRunReviewSchema, runReviewDispositionSchema } from '../../../../data/validators'
import type {
  AcknowledgeRunReviewCommandInput,
  AcknowledgeRunReviewCommandResult,
} from '../../../../commands/reviewAcknowledgement'
import { RUN_CORRELATION_KEY } from '../../../../lib/identity/runActionCorrelation'

/**
 * Acknowledge a trace run in the `needs-review` / `not-applicable` queues.
 * Persists an append-only `AgentRunReview` record through the audited Command
 * path (mutation guard + optimistic lock on `AgentRun.updatedAt`).
 * Gated by `agent_orchestrator.guardrail.manage`.
 */
export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['agent_orchestrator.guardrail.manage'] },
}

const errorSchema = z.object({ error: z.string(), code: z.string().optional() })
const reviewResponseSchema = z.object({
  review: z.object({
    id: z.string().uuid(),
    agentRunId: z.string().uuid(),
    disposition: runReviewDispositionSchema,
    note: z.string().nullable(),
    reviewedByUserId: z.string().uuid(),
    reviewedByName: z.string().nullable(),
    reviewedAt: z.string(),
  }),
  created: z.boolean(),
})

const conflictSchema = z.object({
  error: z.string(),
  code: z.string().optional(),
  currentUpdatedAt: z.string().optional(),
  expectedUpdatedAt: z.string().optional(),
})

type RouteContext = { params: Promise<{ id: string }> }

export async function POST(req: Request, ctx: RouteContext) {
  const { t } = await resolveTranslations()
  const auth = await getAuthFromRequest(req)
  if (!auth) return NextResponse.json({ error: t('agent_orchestrator.errors.unauthorized') }, { status: 401 })
  if (!auth.tenantId || !auth.sub) {
    return NextResponse.json({ error: t('agent_orchestrator.errors.tenant_required') }, { status: 400 })
  }

  const { id } = await ctx.params
  if (!z.string().uuid().safeParse(id).success) {
    return NextResponse.json({ error: t('agent_orchestrator.trace.compare.notFoundError') }, { status: 404 })
  }

  const body = await readJsonSafe<unknown>(req, null)
  const parsed = acknowledgeRunReviewSchema.safeParse(body)
  if (!parsed.success) {
    return NextResponse.json(
      { error: t('agent_orchestrator.errors.validation_failed'), fieldErrors: parsed.error.flatten().fieldErrors },
      { status: 400 },
    )
  }

  const container = await createRequestContainer()
  const organizationId = await resolveRequestOrganizationId({ req, auth, container })
  if (!organizationId) {
    return NextResponse.json({ error: t('agent_orchestrator.errors.tenant_required') }, { status: 400 })
  }

  const commandBus = container.resolve('commandBus') as CommandBus
  const commandCtx: CommandRuntimeContext = {
    container,
    auth: {
      sub: auth.sub,
      tenantId: auth.tenantId,
      orgId: organizationId,
    } as CommandRuntimeContext['auth'],
    organizationScope: null,
    selectedOrganizationId: organizationId,
    organizationIds: [organizationId],
    request: req,
    auditCorrelation: { [RUN_CORRELATION_KEY]: id },
  }

  const input: AcknowledgeRunReviewCommandInput = {
    tenantId: auth.tenantId,
    organizationId,
    agentRunId: id,
    userId: auth.sub,
    disposition: parsed.data.disposition,
    note: parsed.data.note,
  }

  try {
    const { result } = await commandBus.execute<
      AcknowledgeRunReviewCommandInput,
      AcknowledgeRunReviewCommandResult
    >('agent_orchestrator.runs.acknowledgeReview', { input, ctx: commandCtx })
    return NextResponse.json(result)
  } catch (err) {
    if (isCrudHttpError(err)) {
      return NextResponse.json(err.body, { status: err.status })
    }
    const interceptorRejection = getCommandInterceptorHttpRejection(err)
    if (interceptorRejection) {
      return NextResponse.json(interceptorRejection.body, { status: interceptorRejection.status })
    }
    throw err
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Agent Orchestrator',
  summary: 'Acknowledge review of an agent run',
  methods: {
    POST: {
      summary: 'Mark an agent run as reviewed',
      description:
        'Records an append-only human review acknowledgement (`acknowledged`, `escalated`, or `false_positive`) with an optional encrypted note for a terminal run. Routes through the audited `agent_orchestrator.runs.acknowledgeReview` command (mutation guard + optimistic lock). Org-scoped; gated by `agent_orchestrator.guardrail.manage`.',
      requestBody: {
        contentType: 'application/json',
        schema: acknowledgeRunReviewSchema,
        description: 'Review disposition and optional note.',
      },
      responses: [{ status: 200, description: 'Recorded review acknowledgement', schema: reviewResponseSchema }],
      errors: [
        { status: 400, description: 'Validation failed or tenant context missing', schema: errorSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'Missing agent_orchestrator.guardrail.manage', schema: errorSchema },
        { status: 404, description: 'Unknown run id (or cross-tenant)', schema: errorSchema },
        { status: 409, description: 'Run still running, already reviewed with a different verdict, or optimistic-lock conflict', schema: conflictSchema },
      ],
    },
  },
}
