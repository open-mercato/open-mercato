import { reportErrorSafely } from '../../lib/report-error-safely'
import { findAndCountWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
/**
 * Workflow Instances API
 *
 * Endpoints:
 * - GET /api/workflows/instances - List workflow instances
 * - POST /api/workflows/instances - Start a new workflow instance
 */

import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { WORKFLOW_LIST_MAX_OFFSET } from '../../data/pagination'
import { raw } from '@mikro-orm/core'
import { parseBooleanToken } from '@open-mercato/shared/lib/boolean'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { workflowRouteAuth, type WorkflowRouteAuth, resolveWorkflowOrganizationId } from '../../lib/route-context'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { resolveOrganizationScopeFilter } from '@open-mercato/core/modules/directory/utils/organizationScopeFilter'
import { isReservedTaskFieldName } from '../../lib/task-form-schema'
import { WorkflowInstance } from '../../data/entities'
import {
  startWorkflowInputSchema,
  type StartWorkflowApiInput,
  workflowInstanceStatusSchema,
  workflowRunOutcomeSchema,
  workflowListPaginationSchema,
} from '../../data/validators'
import {
  workflowInstanceResponseSchema,
  workflowBackgroundStartSchema,
  paginationSchema,
  validateStartResponseSchema,
} from '../openapi'
import type * as WorkflowExecutor from '../../lib/workflow-executor'
import { scheduleBackgroundWorkflow } from '../../lib/background-execution'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { findWorkflowDefinition } from '../../lib/find-definition'
import { isComponentKind } from '../../lib/component-guard'
import { buildStartedAtRange } from '../../lib/instance-date-filter'
import { isWorkflowRunOutcome } from '../../lib/run-outcome'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { stripReservedSubWorkflowLabels } from '../../lib/sub-workflow-labels'

const logger = createLogger('workflows')

const BUSINESS_KEY_ERROR_REASONS = new Set(['empty', 'tooLong', 'dryRun'])
const startRefusalDetailsSchema = validateStartResponseSchema.omit({ canStart: true })

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['workflows.instances.view'] },
  POST: { requireAuth: true, requireFeatures: ['workflows.instances.create'] },
}

/**
 * GET /api/workflows/instances
 *
 * List workflow instances with optional filters
 */
export async function GET(request: NextRequest, context?: WorkflowRouteAuth) {
  try {
    const container = await createRequestContainer()
    const em = container.resolve('em')
    const auth = await workflowRouteAuth(request, context)

    if (!auth) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const scope = await resolveOrganizationScopeForRequest({ container, auth, request })
    const tenantId = auth.tenantId
    const orgFilter = resolveOrganizationScopeFilter(scope, auth)

    if (!tenantId) {
      return NextResponse.json(
        { error: 'Missing tenant context' },
        { status: 400 }
      )
    }

    const { searchParams } = new URL(request.url)
    const workflowId = searchParams.get('workflowId')
    const status = searchParams.get('status')
    const outcome = searchParams.get('outcome')
    const correlationKey = searchParams.get('correlationKey')
    const businessKey = searchParams.get('businessKey')
    const entityType = searchParams.get('entityType')
    const entityId = searchParams.get('entityId')
    const parentInstanceId = searchParams.get('parentInstanceId')
    const hasParent = parseBooleanToken(searchParams.get('hasParent'))
    const attention = parseBooleanToken(searchParams.get('attention'))
    const dryRun = parseBooleanToken(searchParams.get('dryRun'))
    const pagination = workflowListPaginationSchema.safeParse({
      limit: searchParams.get('limit') ?? 50,
      offset: searchParams.get('offset') ?? undefined,
    })
    if (!pagination.success) {
      return NextResponse.json({ error: pagination.error.message }, { status: 400 })
    }
    const { limit, offset } = pagination.data

    // Spec 8.3 run-list date filter. An unparseable bound is a 400, never a
    // dropped predicate — a query built from an Invalid Date answers nothing
    // while looking like it answered something.
    const startedAtRange = buildStartedAtRange(
      searchParams.get('startedFrom'),
      searchParams.get('startedTo')
    )
    if (!startedAtRange.ok) {
      return NextResponse.json({ error: startedAtRange.error }, { status: 400 })
    }

    // Build where clause with tenant scoping
    const where: any = {
      deletedAt: null,
      tenantId,
      ...orgFilter.where,
    }

    if (workflowId) {
      where.workflowId = workflowId
    }

    if (status) {
      // Support comma-separated status values (e.g., "RUNNING,PAUSED,WAITING_FOR_ACTIVITIES")
      const statuses = status.split(',').map(s => s.trim()).filter(Boolean)
      if (statuses.length === 1) {
        where.status = statuses[0]
      } else if (statuses.length > 1) {
        where.status = { $in: statuses }
      }
    }

    // Outcome (the run's VERDICT) filters independently of `status` — the two
    // answer different questions and a caller narrowing by one must not have
    // the other narrowed for them. An unrecognised value is a 400 rather than a
    // dropped predicate: a filter that silently matches everything is the exact
    // invisible-omission failure this column exists to remove.
    if (outcome) {
      const requested = outcome.split(',').map((value) => value.trim()).filter(Boolean)
      const invalid = requested.filter((value) => !isWorkflowRunOutcome(value))
      if (invalid.length > 0) {
        return NextResponse.json(
          { error: `Unknown outcome: ${invalid.join(', ')}` },
          { status: 400 }
        )
      }
      if (requested.length === 1) {
        where.outcome = requested[0]
      } else if (requested.length > 1) {
        where.outcome = { $in: requested }
      }
    }

    if (correlationKey) {
      where.correlationKey = correlationKey
    }

    if (businessKey) {
      where.businessKey = businessKey
    }

    // Simulations are excluded from the run list by DEFAULT (spec section 8.2:
    // "excludes the instance from KPIs"). A caller that wants them asks for
    // them with `dryRun=true`; `dryRun=false` is the same as omitting it.
    where.isDryRun = dryRun === true

    if (startedAtRange.range) {
      where.startedAt = startedAtRange.range
    }

    // For JSONB metadata filtering, use $contains with explicit key-value pairs
    // MikroORM's dot notation creates table joins, not JSON access. One
    // containment predicate for the whole subject, so the
    // `workflow_instances_metadata_gin_idx` (jsonb_path_ops) answers it.
    if (entityType || entityId) {
      where.$and = where.$and || []
      where.$and.push({
        metadata: {
          $contains: {
            ...(entityType ? { entityType } : {}),
            ...(entityId ? { entityId } : {}),
          },
        },
      })
    }

    // Parent/sub-workflow filtering. The parent linkage is stored in
    // metadata.labels.parentInstanceId (set by the SUB_WORKFLOW step handler).
    // - parentInstanceId: return only the direct children of that parent
    //   (JSONB containment; works for equality).
    // - hasParent=false: return only top-level/standalone instances, and
    //   hasParent=true only children. Absence of a key cannot be expressed via
    //   $contains, so use a JSON-path predicate (null = IS NULL).
    if (parentInstanceId) {
      where.$and = where.$and || []
      where.$and.push({
        metadata: { $contains: { labels: { parentInstanceId } } },
      })
    } else if (hasParent !== null) {
      where.$and = where.$and || []
      // Unqualified column reference is unambiguous here — the instance list
      // query is single-table (tenant/org scope adds predicates, not joins).
      const parentIdPath = raw(`(metadata #>> '{labels,parentInstanceId}')`)
      where.$and.push({ [parentIdPath]: hasParent ? { $ne: null } : null })
    }

    // Failure-queue park filter (spec 5.9): instances parked by a `failureQueue`
    // error directive carry an engine-owned metadata.attention marker.
    if (attention !== null) {
      where.$and = where.$and || []
      const attentionPath = raw(`(metadata #>> '{attention,reason}')`)
      where.$and.push({ [attentionPath]: attention ? { $ne: null } : null })
    }

    const [instances, total] = await findAndCountWithDecryption(em, WorkflowInstance, where, {
        orderBy: { createdAt: 'DESC', id: 'DESC' },
        limit,
        offset,
      }, { tenantId, organizationId: orgFilter.organizationIds?.length === 1 ? orgFilter.organizationIds[0] : null })

    return NextResponse.json({
      data: instances,
      pagination: {
        total,
        limit,
        offset,
        hasMore: offset + limit < total && offset + limit <= WORKFLOW_LIST_MAX_OFFSET,
      },
    })
  } catch (error) {
    logger.error('Error listing workflow instances', { err: error })
    reportErrorSafely(error, { module: 'workflows', code: 'workflows.api.instances.get' })
    return NextResponse.json(
      { error: 'Failed to list workflow instances' },
      { status: 500 }
    )
  }
}

/**
 * POST /api/workflows/instances
 *
 * Start a new workflow instance
 */
export async function POST(request: NextRequest, context?: WorkflowRouteAuth) {
  let workflowExecutor: typeof WorkflowExecutor | undefined
  try {
    const container = await createRequestContainer()
    workflowExecutor = container.resolve<typeof WorkflowExecutor>('workflowExecutor')
    const em = container.resolve('em')
    const auth = await workflowRouteAuth(request, context)

    if (!auth) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const scope = await resolveOrganizationScopeForRequest({ container, auth, request })
    const tenantId = auth.tenantId
    const organizationId = await resolveWorkflowOrganizationId(scope, auth)

    if (!tenantId || !organizationId) {
      return NextResponse.json(
        { error: 'Missing tenant or organization context' },
        { status: 400 }
      )
    }

    // Check create permission
    const rbacService = container.resolve('rbacService')
    const hasPermission = await rbacService.userHasAllFeatures(
      auth.sub,
      ['workflows.instances.create'],
      {
        tenantId,
        organizationId,
      }
    )

    if (!hasPermission) {
      return NextResponse.json(
        { error: 'Insufficient permissions' },
        { status: 403 }
      )
    }

    const body = await readJsonSafe(request)

    // Validate input
    const validation = startWorkflowInputSchema.safeParse(body)
    if (!validation.success) {
      return NextResponse.json(
        {
          error: 'Validation failed',
          details: validation.error.issues,
        },
        { status: 400 }
      )
    }

    const input: StartWorkflowApiInput = validation.data
    if (Object.keys(input.initialContext ?? {}).some(isReservedTaskFieldName)) {
      return NextResponse.json({ error: 'Reserved workflow context key' }, { status: 400 })
    }

    // Dry run (spec section 8.2) is the definition-author's test loop, not a
    // way to start instances, so it carries its own grant on top of
    // `instances.create` — the same feature the per-node Test step uses.
    if (input.dryRun || input.stepThrough) {
      const canTestRun = await rbacService.userHasAllFeatures(
        auth.sub,
        ['workflows.definitions.test_run'],
        { tenantId, organizationId }
      )
      if (!canTestRun) {
        return NextResponse.json(
          { error: 'Insufficient permissions' },
          { status: 403 }
        )
      }
    }

    // Reject standalone start of a reusable component. Components have no
    // trigger and may only be invoked as a SUB_WORKFLOW; this guard lives on
    // the manual-start path only, so sub-workflow invocation is unaffected.
    const startDefinition = await findWorkflowDefinition(em, {
      workflowId: input.workflowId,
      version: input.version,
      tenantId,
      organizationId,
    })
    if (startDefinition && isComponentKind(startDefinition.kind)) {
      return NextResponse.json(
        { error: 'This workflow is a reusable component and cannot be started standalone; invoke it from a SUB_WORKFLOW step.' },
        { status: 400 }
      )
    }

    // Server-authoritative actor; do not trust client-supplied metadata.initiatedBy.
    // The step-through marker and sub-workflow parent linkage labels are
    // engine-owned for the same reason: they are set ONLY by the engine,
    // never from client metadata.
    const { labels: rawLabels, ...restMetadata } = input.metadata ?? {}
    const sanitizedLabels = stripReservedSubWorkflowLabels(rawLabels)
    const metadata = {
      ...restMetadata,
      ...(sanitizedLabels ? { labels: sanitizedLabels } : {}),
      initiatedBy: auth.sub,
      ...(input.stepThrough ? { stepThrough: { enabled: true as const, releaseStepId: null } } : {}),
    }

    // Start workflow. With a business key this may hand back the instance
    // that already owns the key; that one is never executed a second time.
    const { instance, created } = await workflowExecutor.startOrReuseWorkflow(em, {
      workflowId: input.workflowId,
      version: input.version,
      initialContext: input.initialContext || {},
      correlationKey: input.correlationKey,
      businessKey: input.businessKey,
      reusePolicy: input.reusePolicy,
      metadata,
      isDryRun: input.dryRun === true,
      tenantId,
      organizationId,
    }, container)

    if (!created) {
      const { translate } = await resolveTranslations()
      return NextResponse.json(
        {
          data: {
            instance,
            created: false,
            execution: {
              status: instance.status,
              currentStep: instance.currentStepId,
              message: translate(
                'workflows.instances.businessKey.reused.execution',
                'Existing workflow instance returned for business key',
              ),
            },
          },
          message: translate(
            'workflows.instances.businessKey.reused.message',
            'Workflow instance already exists for this business key',
          ),
        },
        { status: 200 }
      )
    }

    // Advance the workflow asynchronously after responding (non-blocking, so the
    // frontend can poll step-by-step progress). This is a fire-and-forget task in
    // this process — NOT a durable queue job — so it does not survive a process
    // restart; the executor durably marks the instance FAILED on error, and the
    // async-activity worker / retry endpoint resume any instance left mid-flight.
    await scheduleBackgroundWorkflow(instance.id, tenantId, { userId: auth.sub })

    return NextResponse.json(
      {
        data: {
          instance,
          created: true,
          execution: {
            status: instance.status,
            currentStep: instance.currentStepId,
            message: 'Workflow execution started',
          },
        },
        message: 'Workflow started successfully',
      },
      { status: 201 }
    )
  } catch (error) {
    if (isCrudHttpError(error)) return NextResponse.json(error.body, { status: error.status })

    // The route and DI registration can load separate copies of the executor.
    // Only the constructor that issued the error can identify a public refusal.
    if (workflowExecutor?.WorkflowExecutionError && error instanceof workflowExecutor.WorkflowExecutionError) {
      if (error.code === 'DEFINITION_NOT_FOUND') {
        return NextResponse.json(
          { error: error.message },
          { status: 404 }
        )
      }
      if (error.code === 'DEFINITION_DISABLED') {
        return NextResponse.json(
          { error: error.message },
          { status: 400 }
        )
      }
      if (error.code === 'INVALID_BUSINESS_KEY') {
        const { translate } = await resolveTranslations()
        const reason = (error.details as { reason?: unknown } | undefined)?.reason
        const message = typeof reason === 'string' && BUSINESS_KEY_ERROR_REASONS.has(reason)
          ? translate(`workflows.instances.businessKey.errors.${reason}`, error.message)
          : error.message
        return NextResponse.json(
          { error: message },
          { status: 400 }
        )
      }
      if (error.code === 'INVALID_DEFINITION') {
        return NextResponse.json(
          { error: error.message },
          { status: 400 }
        )
      }
      if (error.code === 'START_PRE_CONDITIONS_FAILED') {
        const details = startRefusalDetailsSchema.safeParse(error.details)
        return NextResponse.json(
          {
            error: error.message,
            code: error.code,
            details: details.success ? details.data : undefined,
          },
          { status: 422 }
        )
      }
    }

    logger.error('Error starting workflow', { err: error })
    reportErrorSafely(error, { module: 'workflows', code: 'workflows.api.instances.post' })
    return NextResponse.json(
      { error: 'Failed to start workflow' },
      { status: 500 }
    )
  }
}

export const openApi = {
  methods: {
    GET: {
      summary: 'List workflow instances',
      description: 'Get a list of workflow instances with optional filters. Supports pagination and filtering by status, workflowId, correlationKey, etc.',
      tags: ['Workflows'],
      query: z.object({
        workflowId: z.string().optional(),
        status: workflowInstanceStatusSchema.optional(),
        dryRun: z.boolean().optional(),
        outcome: workflowRunOutcomeSchema.optional().describe('Filter by the run VERDICT, independently of status. Comma-separated for several (e.g. partial_failure,failure). An unknown value is a 400.'),
        correlationKey: z.string().optional(),
        businessKey: z.string().optional().describe('Exact business key (idempotency key) the instance was started with. Keys are unique per workflow, so pass `workflowId` alongside it: without one the lookup can only use the tenant/organization prefix of `workflow_instances_business_key_idx`.'),
        entityType: z.string().optional(),
        entityId: z.string().optional(),
        parentInstanceId: z.string().optional().describe('Return only direct sub-workflow children of this parent instance.'),
        hasParent: z.boolean().optional().describe('false = only top-level/standalone instances; true = only sub-workflow children. Ignored when parentInstanceId is set.'),
        attention: z.boolean().optional().describe('true = only instances parked by a failure-queue error directive; false = only instances without an attention marker.'),
        startedFrom: z.string().optional().describe('Lower bound on startedAt. A calendar day (YYYY-MM-DD) is taken from 00:00:00.000Z; a full ISO timestamp is taken verbatim.'),
        startedTo: z.string().optional().describe('Upper bound on startedAt, inclusive. A calendar day (YYYY-MM-DD) covers the whole day up to 23:59:59.999Z.'),
        limit: workflowListPaginationSchema.shape.limit.default(50).describe("Integer page size from 1 to 100."),
        offset: workflowListPaginationSchema.shape.offset.describe("Integer result offset from 0 to 100000."),
      }),
      responses: [
        {
          status: 200,
          description: 'List of workflow instances',
          schema: z.object({
            data: z.array(workflowInstanceResponseSchema),
            pagination: paginationSchema,
          }),
        },
        {
          status: 400,
          description: 'Invalid pagination, date range, or outcome',
          schema: z.object({ error: z.string() }),
        },
        {
          status: 401,
          description: 'Unauthorized',
          schema: z.object({ error: z.string() }),
        },
        {
          status: 500,
          description: 'Internal server error',
          schema: z.object({ error: z.string() }),
        },
      ],
    },
    POST: {
      summary: 'Start workflow instance',
      description: 'Start a new workflow instance from a workflow definition. The workflow will execute immediately. With `businessKey`, a start whose key another instance of the same workflow already holds returns that instance with 200 and `created: false` instead of starting a second one (`reusePolicy` decides whether a key may start a new run after the previous one ended).',
      tags: ['Workflows'],
      requestBody: {
        contentType: 'application/json',
        schema: startWorkflowInputSchema,
        description: 'Workflow instance configuration including workflowId, initial context, and metadata.',
      },
      responses: [
        {
          status: 201,
          description: 'Workflow started successfully',
          schema: z.object({
            data: z.object({
              instance: workflowInstanceResponseSchema,
              created: z.literal(true),
              execution: workflowBackgroundStartSchema,
            }),
            message: z.string(),
          }),
        },
        {
          status: 200,
          description: 'An instance already holds the business key; it is returned and not executed again',
          schema: z.object({
            data: z.object({
              instance: workflowInstanceResponseSchema,
              created: z.literal(false),
              execution: workflowBackgroundStartSchema,
            }),
            message: z.string(),
          }),
        },
        {
          status: 400,
          description: 'Bad request - Validation failed, definition disabled/invalid, or a business key on a dry run',
          schema: z.object({
            error: z.string(),
            details: z.any().optional(),
          }),
        },
        {
          status: 401,
          description: 'Unauthorized',
          schema: z.object({ error: z.string() }),
        },
        {
          status: 403,
          description: 'Forbidden - Insufficient permissions',
          schema: z.object({ error: z.string() }),
        },
        {
          status: 404,
          description: 'Workflow definition not found',
          schema: z.object({ error: z.string() }),
        },
        {
          status: 422,
          description: 'A required start precondition failed',
          schema: z.object({
            error: z.string(),
            code: z.literal('START_PRE_CONDITIONS_FAILED'),
            details: startRefusalDetailsSchema.optional(),
          }),
        },
        {
          status: 500,
          description: 'Internal server error',
          schema: z.object({ error: z.string() }),
        },
      ],
    },
  },
}
