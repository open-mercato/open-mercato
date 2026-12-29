import { reportErrorSafely } from '../../lib/report-error-safely'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
/**
 * Workflow Definitions API
 *
 * Endpoints:
 * - GET /api/workflows/definitions - List workflow definitions
 * - POST /api/workflows/definitions - Create workflow definition
 */

import { Buffer } from 'node:buffer'
import { raw } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { WORKFLOW_LIST_MAX_OFFSET } from '../../data/pagination'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { escapeLikePattern } from '@open-mercato/shared/lib/db/escapeLikePattern'
import { workflowRouteAuth, type WorkflowRouteAuth, resolveWorkflowOrganizationId } from '../../lib/route-context'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { resolveOrganizationScopeFilter } from '@open-mercato/core/modules/directory/utils/organizationScopeFilter'
import { WorkflowDefinition } from '../../data/entities'
import {
  createWorkflowDefinitionInputSchema,
  createWorkflowDefinitionWriteSchema,
  type CreateWorkflowDefinitionApiInput,
  workflowListPaginationSchema,
} from '../../data/validators'
import { serializeWorkflowDefinition, serializeCodeWorkflowDefinition } from './serialize'
import {
  workflowDefinitionListResponseSchema,
  workflowDefinitionMutationResponseSchema,
  workflowErrorSchema,
} from '../openapi'
import type { CommandBus, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { parseDefinitionMutation } from '../../lib/definition-mutation-validation'
import { getAllCodeWorkflows } from '../../lib/code-registry'
import { CREATE_WORKFLOW_DEFINITION_COMMAND } from '../../commands/definitions'
import { collectAgentInvokeGrantWarnings } from '../../lib/agent-invoke-grant-warnings'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'

const logger = createLogger('workflows')

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['workflows.definitions.view'] },
  POST: { requireAuth: true, requireFeatures: ['workflows.definitions.create'] },
}

// Post-versioning and org isolation, the unique constraint is
// (workflow_id, version, tenant_id, organization_id); legacy names are still
// matched so the check survives a partially-migrated DB.
const WORKFLOW_ID_TENANT_UNIQUE_CONSTRAINT = 'workflow_definitions_workflow_id_tenant_id_unique'
const WORKFLOW_ID_VERSION_TENANT_UNIQUE_CONSTRAINT = 'workflow_definitions_workflow_id_version_tenant_id_unique'
const WORKFLOW_VERSION_TENANT_ORG_UNIQUE_CONSTRAINT = 'workflow_definitions_workflow_version_tenant_org_unique'

function isWorkflowIdUniqueConstraintError(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    return false
  }

  const value = error as Record<string, unknown>
  const constraint = value.constraint
  const code = value.code
  const message = typeof value.message === 'string' ? value.message : ''
  const detail = typeof value.detail === 'string' ? value.detail : ''

  if (
    constraint === WORKFLOW_VERSION_TENANT_ORG_UNIQUE_CONSTRAINT
    || constraint === WORKFLOW_ID_TENANT_UNIQUE_CONSTRAINT
    || constraint === WORKFLOW_ID_VERSION_TENANT_UNIQUE_CONSTRAINT
  ) {
    return true
  }

  if (
    code === '23505'
    && (
      detail.includes('(workflow_id, version, tenant_id, organization_id)')
      || detail.includes('(workflow_id, tenant_id)')
      || detail.includes('(workflow_id, version, tenant_id)')
    )
  ) {
    return true
  }

  return (
    message.includes(WORKFLOW_VERSION_TENANT_ORG_UNIQUE_CONSTRAINT)
    || message.includes(WORKFLOW_ID_TENANT_UNIQUE_CONSTRAINT)
    || message.includes(WORKFLOW_ID_VERSION_TENANT_UNIQUE_CONSTRAINT)
  )
}

/**
 * GET /api/workflows/definitions
 *
 * List workflow definitions with optional filters
 */
export async function GET(request: NextRequest, context?: WorkflowRouteAuth) {
  try {
    const container = await createRequestContainer()
    const em = container.resolve<EntityManager>('em')
    const auth = await workflowRouteAuth(request, context)

    if (!auth) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const scope = await resolveOrganizationScopeForRequest({ container, auth, request })
    const tenantId = auth.tenantId
    const orgFilter = resolveOrganizationScopeFilter(scope, auth)

    const { searchParams } = new URL(request.url)
    const enabled = searchParams.get('enabled')
    const workflowId = searchParams.get('workflowId')
    const search = searchParams.get('search')
    const kind = searchParams.get('kind')
    const lifecycle = searchParams.get('lifecycle')
    const versionParam = searchParams.get('version')
    const version = versionParam !== null && /^\d+$/.test(versionParam) ? parseInt(versionParam, 10) : null
    const pagination = workflowListPaginationSchema.safeParse({
      limit: searchParams.get('limit') ?? 50,
      offset: searchParams.get('offset') ?? undefined,
    })
    if (!pagination.success) {
      return NextResponse.json({ error: pagination.error.message }, { status: 400 })
    }
    const { limit, offset } = pagination.data

    // Build where clause with tenant scoping
    const where: any = {
      tenantId,
      ...orgFilter.where,
      deletedAt: null,
    }

    if (enabled !== null) {
      where.enabled = enabled === 'true'
    }

    if (workflowId) {
      where.workflowId = workflowId
    }

    if (kind) {
      where.kind = kind
    }

    if (lifecycle) {
      where.lifecycle = lifecycle
    }

    if (version !== null) {
      where.version = version
    }

    if (search) {
      where.$or = [
        { workflowId: { $ilike: `%${escapeLikePattern(search)}%` } },
        { workflowName: { $ilike: `%${escapeLikePattern(search)}%` } },
      ]
    }

    // Determine which code workflows are shadowed by a DB row (so we can
    // exclude them from the code-only list) without loading all DB rows.
    const enabledFilter = enabled !== null ? enabled === 'true' : null
    const searchLower = search ? search.toLowerCase() : null
    const codeWorkflows = getAllCodeWorkflows().filter((cw) => {
      // Code-based definitions are always kind=workflow / lifecycle=published.
      if (kind && kind !== 'workflow') return false
      if (lifecycle && lifecycle !== 'published') return false
      if (version !== null && cw.version !== version) return false
      if (searchLower) {
        const matches =
          cw.workflowId.toLowerCase().includes(searchLower) ||
          cw.workflowName.toLowerCase().includes(searchLower)
        if (!matches) return false
      }
      if (enabledFilter !== null && cw.enabled !== enabledFilter) return false
      if (workflowId && cw.workflowId !== workflowId) return false
      return true
    })
    const codeWorkflowIds = codeWorkflows.map(({ workflowId }) => workflowId)
    const shadowedRows = codeWorkflowIds.length
      ? await em.createQueryBuilder(WorkflowDefinition)
          .select('workflowId', true)
          .where({ tenantId, ...orgFilter.where, deletedAt: null, workflowId: { $in: codeWorkflowIds } })
          .execute('all')
      : []
    const shadowed = new Set(shadowedRows.map(({ workflowId }) => workflowId))

    const codeOnly = codeWorkflows
      .filter((cw) => !shadowed.has(cw.workflowId))
      .map((cw) => serializeCodeWorkflowDefinition(cw, `code:${cw.workflowId}`))

    const dbCount = await em.count(WorkflowDefinition, where)
    const total = dbCount + codeOnly.length

    const dbOffset = Math.max(0, offset - codeOnly.length)
    const dbWindow = offset < total
      ? await findWithDecryption(em, WorkflowDefinition, where, {
          orderBy: [
            { [raw((alias) => `${alias}.workflow_name COLLATE "C"`)]: 'ASC' },
            { id: 'ASC' },
          ],
          limit: limit + codeOnly.length,
          offset: dbOffset,
        }, { tenantId, organizationId: orgFilter.organizationIds?.length === 1 ? orgFilter.organizationIds[0] : null })
      : []

    const serializedDb = dbWindow.map(serializeWorkflowDefinition)
    const merged = [...serializedDb, ...codeOnly].sort((left, right) =>
      Buffer.compare(Buffer.from(left.workflowName), Buffer.from(right.workflowName)),
    )
    const pageOffset = offset - dbOffset
    const paginated = offset < total ? merged.slice(pageOffset, pageOffset + limit) : []

    return NextResponse.json({
      data: paginated,
      pagination: {
        total,
        limit,
        offset,
        hasMore: offset + limit < total && offset + limit <= WORKFLOW_LIST_MAX_OFFSET,
      },
    })
  } catch (error) {
    logger.error('Error listing workflow definitions', { err: error })
    reportErrorSafely(error, { module: 'workflows', code: 'workflows.api.definitions.get' })
    return NextResponse.json(
      { error: 'Failed to list workflow definitions' },
      { status: 500 }
    )
  }
}

/**
 * POST /api/workflows/definitions
 *
 * Create a new workflow definition
 */
export async function POST(request: NextRequest, context?: WorkflowRouteAuth) {
  try {
    const container = await createRequestContainer()
    const auth = await workflowRouteAuth(request, context)

    if (!auth) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const scope = await resolveOrganizationScopeForRequest({ container, auth, request })
    const tenantId = auth.tenantId
    const organizationId = await resolveWorkflowOrganizationId(scope, auth)

    // Check create permission
    const rbacService = container.resolve('rbacService')
    const hasPermission = await rbacService.userHasAllFeatures(
      auth.sub,
      ['workflows.definitions.create'],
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

    const input = await parseDefinitionMutation(createWorkflowDefinitionWriteSchema, await readJsonSafe(request))
    if (!tenantId || !organizationId) {
      return NextResponse.json({ error: 'Insufficient permissions' }, { status: 403 })
    }
    const guarded = await runRouteMutationGuards({
      container,
      req: request,
      auth: { userId: auth.sub, tenantId, organizationId, organizationScope: scope },
      input: { resourceKind: 'workflows.definition', operation: 'create', mutationPayload: input },
    })
    if (!guarded.ok) return guarded.response

    const ctx: CommandRuntimeContext = {
      container,
      auth,
      organizationScope: scope,
      selectedOrganizationId: organizationId,
      organizationIds: [organizationId],
      request,
    }
    const commandBus = container.resolve<CommandBus>('commandBus')
    const { result: definition } = await commandBus.execute<CreateWorkflowDefinitionApiInput, WorkflowDefinition>(
      CREATE_WORKFLOW_DEFINITION_COMMAND,
      { input: { ...input, ...guarded.modifiedPayload }, ctx },
    )
    await guarded.runAfterSuccess()

    const warnings = await collectAgentInvokeGrantWarnings(container, {
      definition: definition.definition,
      grantedFeatures: definition.grantedFeatures,
      scope: { tenantId: definition.tenantId, organizationId: definition.organizationId },
    })

    return NextResponse.json(
      {
        data: serializeWorkflowDefinition(definition),
        message: 'Workflow definition created successfully',
        ...(warnings.length ? { warnings } : {}),
      },
      { status: 201 }
    )
  } catch (error) {
    if (isCrudHttpError(error)) return NextResponse.json(error.body, { status: error.status })
    const interceptorRejection = getCommandInterceptorHttpRejection(error)
    if (interceptorRejection) return NextResponse.json(interceptorRejection.body, { status: interceptorRejection.status })
    if (isWorkflowIdUniqueConstraintError(error)) {
      return NextResponse.json(
        { error: 'Workflow definition with this ID already exists' },
        { status: 409 }
      )
    }

    logger.error('Error creating workflow definition', { err: error })
    getTelemetryRuntime()?.reportError(error, { module: 'workflows', code: 'definition_create_failed' })
    return NextResponse.json(
      { error: 'Failed to create workflow definition' },
      { status: 500 }
    )
  }
}

export const openApi = {
  methods: {
    GET: {
      summary: 'List workflow definitions',
      description: 'Get a list of workflow definitions with optional filters. Supports pagination and search.',
      tags: ['Workflows'],
      query: createWorkflowDefinitionInputSchema.pick({ workflowId: true, kind: true, lifecycle: true }).partial().extend({
        version: z.coerce.number().int().positive().optional(),
        enabled: z.boolean().optional(),
        search: z.string().optional(),
        limit: workflowListPaginationSchema.shape.limit.default(50).describe("Integer page size from 1 to 100."),
        offset: workflowListPaginationSchema.shape.offset.describe("Integer result offset from 0 to 100000."),
      }),
      responses: [
        {
          status: 400,
          description: 'Invalid pagination: page size must be an integer from 1 to 100 and offset an integer from 0 to 100000.',
          schema: z.object({ error: z.string() }),
        },
        {
          status: 200,
          description: 'List of workflow definitions with pagination',
          schema: workflowDefinitionListResponseSchema,
          example: {
            data: [
              {
                id: '123e4567-e89b-12d3-a456-426614174000',
                workflowId: 'checkout-flow',
                workflowName: 'Checkout Flow',
                description: 'Complete checkout workflow for processing orders',
                version: 1,
                definition: {
                  steps: [
                    {
                      stepId: 'start',
                      stepName: 'Start',
                      stepType: 'START',
                    },
                    {
                      stepId: 'validate-cart',
                      stepName: 'Validate Cart',
                      stepType: 'AUTOMATED',
                    },
                    {
                      stepId: 'end',
                      stepName: 'End',
                      stepType: 'END',
                    },
                  ],
                  transitions: [
                    {
                      transitionId: 'start-to-validate',
                      fromStepId: 'start',
                      toStepId: 'validate-cart',
                      trigger: 'auto',
                    },
                    {
                      transitionId: 'validate-to-end',
                      fromStepId: 'validate-cart',
                      toStepId: 'end',
                      trigger: 'auto',
                    },
                  ],
                },
                enabled: true,
                tenantId: '123e4567-e89b-12d3-a456-426614174001',
                organizationId: '123e4567-e89b-12d3-a456-426614174002',
                createdAt: '2025-12-08T10:00:00.000Z',
                updatedAt: '2025-12-08T10:00:00.000Z',
              },
            ],
            pagination: {
              total: 1,
              limit: 50,
              offset: 0,
              hasMore: false,
            },
          },
        },
      ],
    },
    POST: {
      summary: 'Create workflow definition',
      description: 'Create a workflow with START and END steps and at least one connecting transition. Additional metadata.editor fields share a 64 KiB UTF-8 JSON limit. Samples, annotations and fixtures have separate limits.',
      tags: ['Workflows'],
      requestBody: {
        schema: createWorkflowDefinitionWriteSchema,
        example: {
          workflowId: 'checkout-flow',
          workflowName: 'Checkout Flow',
          description: 'Complete checkout workflow for processing orders',
          version: 1,
          definition: {
            steps: [
              {
                stepId: 'start',
                stepName: 'Start',
                stepType: 'START',
              },
              {
                stepId: 'validate-cart',
                stepName: 'Validate Cart',
                stepType: 'AUTOMATED',
                description: 'Validate cart items and check inventory',
              },
              {
                stepId: 'payment',
                stepName: 'Process Payment',
                stepType: 'AUTOMATED',
                description: 'Charge payment method',
                retryPolicy: {
                  maxAttempts: 3,
                  backoffMs: 1000,
                },
              },
              {
                stepId: 'end',
                stepName: 'End',
                stepType: 'END',
              },
            ],
            transitions: [
              {
                transitionId: 'start-to-validate',
                fromStepId: 'start',
                toStepId: 'validate-cart',
                trigger: 'auto',
              },
              {
                transitionId: 'validate-to-payment',
                fromStepId: 'validate-cart',
                toStepId: 'payment',
                trigger: 'auto',
              },
              {
                transitionId: 'payment-to-end',
                fromStepId: 'payment',
                toStepId: 'end',
                trigger: 'auto',
                activities: [
                  {
                    activityName: 'Send Order Confirmation',
                    activityType: 'SEND_EMAIL',
                    config: {
                      to: '{{context.customerEmail}}',
                      subject: 'Order Confirmation #{{context.orderId}}',
                      template: 'order_confirmation',
                    },
                  },
                ],
              },
            ],
          },
          enabled: true,
        },
      },
      responses: [
        {
          status: 201,
          description: 'Workflow definition created successfully',
          schema: workflowDefinitionMutationResponseSchema,
          example: {
            data: {
              id: '123e4567-e89b-12d3-a456-426614174000',
              workflowId: 'checkout-flow',
              workflowName: 'Checkout Flow',
              description: 'Complete checkout workflow for processing orders',
              version: 1,
              definition: {
                steps: [
                  { stepId: 'start', stepName: 'Start', stepType: 'START' },
                  {
                    stepId: 'validate-cart',
                    stepName: 'Validate Cart',
                    stepType: 'AUTOMATED',
                  },
                  {
                    stepId: 'payment',
                    stepName: 'Process Payment',
                    stepType: 'AUTOMATED',
                  },
                  { stepId: 'end', stepName: 'End', stepType: 'END' },
                ],
                transitions: [
                  {
                    transitionId: 'start-to-validate',
                    fromStepId: 'start',
                    toStepId: 'validate-cart',
                    trigger: 'auto',
                  },
                  {
                    transitionId: 'validate-to-payment',
                    fromStepId: 'validate-cart',
                    toStepId: 'payment',
                    trigger: 'auto',
                  },
                  {
                    transitionId: 'payment-to-end',
                    fromStepId: 'payment',
                    toStepId: 'end',
                    trigger: 'auto',
                  },
                ],
              },
              enabled: true,
              tenantId: '123e4567-e89b-12d3-a456-426614174001',
              organizationId: '123e4567-e89b-12d3-a456-426614174002',
              createdAt: '2025-12-08T10:00:00.000Z',
              updatedAt: '2025-12-08T10:00:00.000Z',
            },
            message: 'Workflow definition created successfully',
          },
        },
        {
          status: 400,
          description: 'Validation error - invalid workflow structure',
          schema: workflowErrorSchema,
          example: {
            error: 'Validation failed',
            details: [
              {
                path: ['definition', 'steps'],
                code: 'custom',
                message: 'Workflow must have at least START and END steps',
              },
            ],
          },
        },
        {
          status: 409,
          description: 'Conflict - workflow with same ID and version already exists',
          schema: workflowErrorSchema,
          example: {
            error: 'Workflow definition with ID "checkout-flow" and version 1 already exists',
          },
        },
      ],
    },
  },
}

