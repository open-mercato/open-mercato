import { NextResponse } from 'next/server'
import { CustomerEntity } from '../../../data/entities'
import { labelAssignCommandSchema, labelAssignmentSchema, type LabelAssignCommandInput } from '../../../data/validators'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { isSuperAdminAuth } from '@open-mercato/shared/lib/auth/superAdmin'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { CrudHttpError, isCrudHttpError, notFound } from '@open-mercato/shared/lib/crud/errors'
import {
  assertExplicitBodyScopeMatches,
  buildCrudErrorResponse,
  buildScopedCommandContext,
  normalizeScopeId,
  resolveAuthorizedSingleOrgScope,
} from '../../../lib/authorizedOrgScope'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandBus } from '@open-mercato/shared/lib/commands'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { serializeOperationMetadata } from '@open-mercato/shared/lib/commands/operationMetadata'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { z } from 'zod'
import { resolveLabelActorUserId } from '../auth'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import {
  createMissingCustomerLabelTablesError,
  isMissingCustomerLabelTable,
} from '../table-errors'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'

const logger = createLogger('customers')

export const metadata = {
  POST: { requireAuth: true },
}

const labelAssignmentRequestSchema = labelAssignmentSchema.extend({
  organizationId: z.string().uuid().optional(),
})

const uuidSchema = z.string().uuid()

function extractRequestedOrganizationId(rawBody: unknown): string | undefined {
  if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) return undefined
  const candidate = (rawBody as Record<string, unknown>).organizationId
  if (typeof candidate !== 'string') return undefined
  const trimmed = candidate.trim()
  return uuidSchema.safeParse(trimmed).success ? trimmed : undefined
}

function resolveResourceKind(kind: 'person' | 'company' | null | undefined): string {
  if (kind === 'company') return 'customers.company'
  return 'customers.person'
}

function resolveRequiredFeature(kind: 'person' | 'company' | null | undefined): string {
  return kind === 'company' ? 'customers.companies.manage' : 'customers.people.manage'
}

export async function POST(req: Request) {
  try {
    const { translate } = await resolveTranslations()
    const container = await createRequestContainer()
    const auth = await getAuthFromRequest(req)
    const actorUserId = resolveLabelActorUserId(auth)
    if (!auth || (!isSuperAdminAuth(auth) && !normalizeScopeId(auth.tenantId)) || !actorUserId) {
      return NextResponse.json({ error: translate('customers.errors.unauthorized', 'Unauthorized') }, { status: 401 })
    }

    const rawBody = await readJsonSafe(req, {})
    const requestedOrganizationId = extractRequestedOrganizationId(rawBody)
    const scope = await resolveOrganizationScopeForRequest({
      container,
      auth,
      request: req,
      selectedId: requestedOrganizationId,
    })
    const resolved = await resolveAuthorizedSingleOrgScope({
      container,
      scope,
      auth,
      request: req,
      requestedOrganizationId,
      rejectedBodyOrganizationStatus: 'invalid_selection',
      translate,
    })
    let body = labelAssignmentRequestSchema.parse(rawBody)
    assertExplicitBodyScopeMatches(rawBody, resolved, translate)
    const { tenantId, organizationId } = resolved

    let rbac: Partial<RbacService> | null | undefined
    try {
      rbac = container.resolve('rbacService') as Partial<RbacService> | null | undefined
    } catch {
      rbac = null
    }
    if (!rbac || typeof rbac.userHasAllFeatures !== 'function') {
      throw new CrudHttpError(500, { error: translate('customers.errors.internal', 'Internal error') })
    }
    const [canManagePeople, canManageCompanies] = await Promise.all([
      rbac.userHasAllFeatures(resolved.scopedAuth.sub, ['customers.people.manage'], {
        tenantId,
        organizationId,
      }),
      rbac.userHasAllFeatures(resolved.scopedAuth.sub, ['customers.companies.manage'], {
        tenantId,
        organizationId,
      }),
    ])
    if (!canManagePeople && !canManageCompanies) {
      throw new CrudHttpError(403, { error: translate('customers.errors.access_denied', 'Access denied') })
    }

    const em = (container.resolve('em') as EntityManager).fork()
    const targetEntity = await findOneWithDecryption(
      em,
      CustomerEntity,
      {
        id: body.entityId,
        tenantId,
        organizationId,
        deletedAt: null,
      },
      undefined,
      { tenantId, organizationId },
    )
    if (!targetEntity) {
      throw notFound(translate('customers.errors.entity_not_found', 'Entity not found'))
    }
    const entityKind = targetEntity.kind === 'person' || targetEntity.kind === 'company' ? targetEntity.kind : null
    const resourceKind = resolveResourceKind(entityKind)
    const hasFeature = resolveRequiredFeature(entityKind) === 'customers.companies.manage'
      ? canManageCompanies
      : canManagePeople
    if (!hasFeature) {
      throw new CrudHttpError(403, { error: translate('customers.errors.access_denied', 'Access denied') })
    }

    const guardResult = await runRouteMutationGuards({
      container,
      req,
      auth: { tenantId, organizationId, userId: actorUserId, featurePrincipalId: resolved.scopedAuth.sub },
      input: {
        resourceKind,
        resourceId: body.entityId,
        operation: 'custom',
        mutationPayload: body,
      },
      legacyOperation: 'custom',
    })
    if (!guardResult.ok) {
      return guardResult.response
    }
    if (guardResult.modifiedPayload) {
      body = labelAssignmentRequestSchema.parse({ ...guardResult.modifiedPayload, entityId: body.entityId })
    }

    const commandInput = labelAssignCommandSchema.parse({
      labelId: body.labelId,
      entityId: body.entityId,
      tenantId,
      organizationId,
    } satisfies LabelAssignCommandInput)

    const commandBus = container.resolve('commandBus') as CommandBus
    const { result, logEntry } = await commandBus.execute<LabelAssignCommandInput, { assignmentId: string; created: boolean; entityKind: 'person' | 'company' | null }>(
      'customers.labels.assign',
      {
        input: commandInput,
        ctx: buildScopedCommandContext({ container, resolved, request: req }),
      },
    )

    await guardResult.runAfterSuccess()

    const response = NextResponse.json({ id: result.assignmentId }, { status: result.created ? 201 : 200 })
    if (result.created && logEntry?.undoToken && logEntry.id && logEntry.commandId) {
      response.headers.set(
        'x-om-operation',
        serializeOperationMetadata({
          id: logEntry.id,
          undoToken: logEntry.undoToken,
          commandId: logEntry.commandId,
          actionLabel: logEntry.actionLabel ?? null,
          resourceKind: logEntry.resourceKind ?? 'customers.labelAssignment',
          resourceId: logEntry.resourceId ?? result.assignmentId,
          executedAt: logEntry.createdAt instanceof Date ? logEntry.createdAt.toISOString() : new Date().toISOString(),
        }),
      )
    }
    return response
  } catch (err) {
    if (isMissingCustomerLabelTable(err)) {
      const migrationError = await createMissingCustomerLabelTablesError()
      return NextResponse.json(migrationError.body, { status: migrationError.status })
    }
    if (isCrudHttpError(err)) {
      return buildCrudErrorResponse(err)
    }
    if (err instanceof z.ZodError) {
      const { translate: fallbackTranslate } = await resolveTranslations()
      return NextResponse.json({ error: fallbackTranslate('customers.errors.validationFailed', 'Validation failed'), details: err.issues }, { status: 400 })
    }
    const interceptorRejection = getCommandInterceptorHttpRejection(err)
    if (interceptorRejection) {
      return NextResponse.json(interceptorRejection.body, { status: interceptorRejection.status })
    }
    logger.error('customers/labels/assign.POST', { err })
    const { translate: fallbackTranslate } = await resolveTranslations()
    return NextResponse.json(
      { error: fallbackTranslate('customers.errors.failed_to_assign_label', 'Failed to assign label') },
      { status: 500 },
    )
  }
}

const responseSchema = z.object({ id: z.string().uuid() })
const errorSchema = z.object({ error: z.string(), code: z.string().optional() })

export const openApi: OpenApiRouteDoc = {
  tag: 'Customers',
  summary: 'Assign label to entity',
  methods: {
    POST: {
      summary: 'Assign label',
      requestBody: { contentType: 'application/json', schema: labelAssignmentRequestSchema },
      responses: [
        { status: 201, description: 'Assigned', schema: responseSchema },
        { status: 200, description: 'Already assigned', schema: responseSchema },
      ],
      errors: [
        { status: 404, description: 'Label or entity not found', schema: errorSchema },
        { status: 422, description: 'Selected organization is unavailable', schema: errorSchema },
      ],
    },
  },
}
