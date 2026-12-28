import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { resolveSingleOrganizationIdOrDeny } from '@open-mercato/core/modules/directory/utils/organizationScopeFilter'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import type { CommandBus, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import type { EntityManager } from '@mikro-orm/postgresql'
import { processExecutionStartSchema } from '../../../../data/validators'
import { ProcessDefinition } from '../../../../data/entities'
import { manualTrigger, parseProcessTriggers } from '../../../../lib/tasks/triggers'
import type {
  StartProcessExecutionInput,
  StartProcessExecutionResult,
} from '../../../../commands/processes'

/**
 * A successfully accepted business execution returns `202 { executionId }`.
 *
 * This is the external contract: a caller asks a PROCESS to run and gets back an
 * execution id to poll or subscribe to. It never exposes an agent, a runtime or a
 * workflow step, so the process can be re-implemented underneath without breaking
 * the integration.
 *
 * Callable by a human session or an ApiKey bearer whose role grants
 * `agent_orchestrator.processes.run`, and only when the definition DECLARES a
 * `{ kind: 'manual' }` trigger (403 otherwise): hand-starting is a declared
 * capability rather than an ambient one.
 *
 * `{ kind: 'manual', ref: <userId> }` records the INVOKER. It is provenance and
 * never an ACL identity — the run executes under the bound workflow definition's
 * own least-privilege principal, whoever started it.
 */
export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['agent_orchestrator.processes.run'] },
}

const errorSchema = z.object({ error: z.string() })
const unavailableSchema = z.object({ error: z.string(), code: z.literal('workflows_unavailable') })
const acceptedSchema = z.object({ executionId: z.string().uuid() })

type RouteContext = { params: Promise<{ id: string }> }

export async function POST(req: Request, ctx: RouteContext) {
  const auth = await getAuthFromRequest(req)
  if (!auth) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  if (!auth.tenantId || !auth.sub) {
    return NextResponse.json({ error: 'Tenant context required' }, { status: 400 })
  }

  const { id } = await ctx.params
  if (!z.string().uuid().safeParse(id).success) {
    return NextResponse.json({ error: 'Process definition not found' }, { status: 404 })
  }

  const body = await readJsonSafe(req, {})
  const parsed = processExecutionStartSchema.safeParse(body)
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'Validation failed', fieldErrors: parsed.error.flatten().fieldErrors },
      { status: 400 },
    )
  }

  const container = await createRequestContainer()

  // Fail-closed single-org attribution (same rule as the playground run route):
  // an execution must land in exactly one organization's ledger/caseload.
  const scope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
  let organizationId: string | null
  try {
    organizationId = resolveSingleOrganizationIdOrDeny(scope, auth) ?? null
  } catch (err) {
    if (isCrudHttpError(err)) {
      return NextResponse.json(err.body, { status: err.status })
    }
    throw err
  }
  if (!organizationId) {
    return NextResponse.json(
      { error: 'Select a single organization before starting a process.' },
      { status: 400 },
    )
  }

  // The declared manual trigger is resolved BEFORE the mutation guard so an
  // undeclared hand-start never reaches the command or an approval queue. The
  // command re-checks it — this is the surface that also enforces the trigger's
  // own `requireFeatures`, which only a request-scoped RBAC lookup can answer.
  const em = (container.resolve('em') as EntityManager).fork()
  const definition = await em.findOne(ProcessDefinition, {
    id,
    tenantId: auth.tenantId,
    organizationId,
    deletedAt: null,
  })
  if (!definition) return NextResponse.json({ error: 'Process definition not found' }, { status: 404 })
  const manual = manualTrigger(parseProcessTriggers(definition.triggers))
  if (!manual) {
    return NextResponse.json(
      { error: 'This process declares no manual trigger — add one to start it by hand.' },
      { status: 403 },
    )
  }
  if (manual.requireFeatures.length > 0) {
    const rbac = container.resolve('rbacService') as {
      userHasAllFeatures: (
        userId: string,
        features: string[],
        scope: { tenantId: string | null; organizationId: string | null },
      ) => Promise<boolean>
    }
    const allowed = await rbac.userHasAllFeatures(auth.sub, manual.requireFeatures, {
      tenantId: auth.tenantId,
      organizationId,
    })
    if (!allowed) {
      return NextResponse.json(
        { error: 'Missing the features this process requires to be started by hand.' },
        { status: 403 },
      )
    }
  }

  const guardResult = await runRouteMutationGuards({
    container,
    req,
    auth: { tenantId: auth.tenantId, organizationId, userId: auth.sub },
    input: {
      resourceKind: 'agent_orchestrator.process_execution',
      resourceId: id,
      operation: 'create',
      mutationPayload: parsed.data,
    },
    legacyOperation: 'custom',
  })
  if (!guardResult.ok) {
    return guardResult.response
  }

  const guarded = processExecutionStartSchema.safeParse(guardResult.modifiedPayload ?? parsed.data)
  if (!guarded.success) {
    return NextResponse.json(
      { error: 'Validation failed', fieldErrors: guarded.error.flatten().fieldErrors },
      { status: 400 },
    )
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

  // Both a human session and an ApiKey bearer are MANUAL entry — the difference
  // is which principal id the provenance ref carries.
  const triggeredBy = { kind: 'manual' as const, ref: auth.sub }

  let result: StartProcessExecutionResult
  try {
    const executed = await commandBus.execute<StartProcessExecutionInput, StartProcessExecutionResult>(
      'agent_orchestrator.processes.startExecution',
      {
        input: {
          tenantId: auth.tenantId,
          organizationId,
          processDefinitionId: id,
          input: guarded.data.input,
          idempotencyKey: guarded.data.idempotencyKey ?? null,
          sourceEntityType: guarded.data.sourceEntityType ?? null,
          sourceEntityId: guarded.data.sourceEntityId ?? null,
          triggeredBy,
        },
        ctx: commandCtx,
      },
    )
    result = executed.result
  } catch (err) {
    if (isCrudHttpError(err)) return NextResponse.json(err.body, { status: err.status })
    const interceptorRejection = getCommandInterceptorHttpRejection(err)
    if (interceptorRejection) {
      return NextResponse.json(interceptorRejection.body, { status: interceptorRejection.status })
    }
    throw err
  }

  await guardResult.runAfterSuccess()

  return NextResponse.json({ executionId: result.executionId }, { status: 202 })
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Agent Orchestrator',
  summary: 'Start a business execution',
  methods: {
    POST: {
      summary: 'Start one execution of this process asynchronously',
      description:
        'Requires the definition to declare a { kind: "manual" } trigger (403 otherwise) plus any features that trigger names. Validates input against the definition inputSchema when set, dedupes on idempotencyKey so one key can never produce two executions, and starts the bound workflow. Returns 202 with the executionId immediately; observe completion via the agent_orchestrator.process.execution.* events or GET /executions/:id. Gated by agent_orchestrator.processes.run (session or API key).',
      responses: [{ status: 202, description: 'Execution accepted', schema: acceptedSchema }],
      errors: [
        { status: 400, description: 'Validation failed (body or inputSchema)', schema: errorSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        {
          status: 403,
          description:
            'Missing agent_orchestrator.processes.run, no declared manual trigger, or missing the trigger\'s requireFeatures',
          schema: errorSchema,
        },
        { status: 404, description: 'Unknown process definition id (or cross-tenant)', schema: errorSchema },
        { status: 409, description: 'Process definition disabled', schema: errorSchema },
        {
          status: 503,
          description: 'The workflows module is unavailable (code: workflows_unavailable); no execution is created',
          schema: unavailableSchema,
        },
      ],
    },
  },
}
