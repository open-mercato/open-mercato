import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { CommandBus } from '@open-mercato/shared/lib/commands'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { CrudHttpError, isCrudHttpError, notFound } from '@open-mercato/shared/lib/crud/errors'
import { resolveDetailTenantScope } from '@open-mercato/shared/lib/crud/detailTenantScope'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { isOrganizationReadAccessAllowed } from '@open-mercato/core/modules/directory/utils/organizationScopeGuard'
import { resolveSingleOrganizationIdOrDeny } from '@open-mercato/core/modules/directory/utils/organizationScopeFilter'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { CustomerEntity, CustomerEntityRole } from '../data/entities'
import { entityRoleCreateSchema, entityRoleUpdateSchema, entityRoleDeleteSchema, type EntityRoleCreateInput, type EntityRoleUpdateInput, type EntityRoleDeleteInput } from '../data/validators'
import { withScopedPayload } from './utils'
import { resolveCustomersRequestContext, resolveAuthActorId } from '../lib/interactionRequestContext'
import { deriveDisplayNameFromEmail } from '../lib/displayName'
import { withOperationMetadata } from '../lib/operationMetadata'
import { createLogger } from '@open-mercato/shared/lib/logger'

const logger = createLogger('customers')

const paramsSchema = z.object({ id: z.string().uuid() })
const roleIdQuerySchema = z.object({ roleId: z.string().uuid() })
const deleteRoleQuerySchema = roleIdQuerySchema.extend({
  expectedRoleUpdatedAt: entityRoleDeleteSchema.shape.expectedRoleUpdatedAt,
})

const createBodySchema = z.object({
  roleType: z.string().trim().min(1).max(100),
  userId: z.string().uuid(),
})
const updateBodySchema = z.object({
  userId: z.string().uuid(),
})

const listItemSchema = z.object({
  id: z.string().uuid(),
  entityType: z.enum(['company', 'person']),
  entityId: z.string().uuid(),
  userId: z.string().uuid(),
  userName: z.string().nullable().optional(),
  userEmail: z.string().nullable().optional(),
  userPhone: z.string().nullable().optional(),
  roleType: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
})

const listResponseSchema = z.object({ items: z.array(listItemSchema) })
const okResponseSchema = z.object({ ok: z.boolean() })
const createResponseSchema = z.object({ id: z.string().uuid() })
const errorSchema = z.object({ error: z.string() })

type EntityType = 'company' | 'person'

type Translator = Awaited<ReturnType<typeof resolveTranslations>>['translate']

function getRoleContext(entityType: EntityType, entityId: string) {
  const resourceKind = entityType === 'company' ? 'customers.company' : 'customers.person'
  return { entityType, entityId, resourceKind, resourceId: entityId }
}

function buildValidationErrorResponse(error: z.ZodError, translate: Translator) {
  return NextResponse.json(
    { error: translate('customers.errors.validationFailed', 'Validation failed'), fieldErrors: error.flatten().fieldErrors },
    { status: 400 },
  )
}

async function buildContext(request: Request) {
  const context = await resolveCustomersRequestContext(request)
  return {
    ...context,
    ctx: context.commandContext,
  }
}

function ensureRouteOrganizationAccess(
  organizationId: string,
  scope: Awaited<ReturnType<typeof resolveCustomersRequestContext>>['scope'],
  auth: Awaited<ReturnType<typeof resolveCustomersRequestContext>>['auth'],
  notFoundMessage: string,
) {
  // Existence oracle (#5504): a caller who holds the feature but whose scope
  // excludes the record's organization is denied as not-found (the same response
  // the caller gets for a missing record), so this cannot reveal that the record
  // exists in an organization they cannot see.
  if (!isOrganizationReadAccessAllowed({ scope, auth, organizationId })) {
    throw notFound(notFoundMessage)
  }
}

async function ensureFeatureOnOrganization(
  container: Awaited<ReturnType<typeof resolveCustomersRequestContext>>['container'],
  auth: Awaited<ReturnType<typeof resolveCustomersRequestContext>>['auth'],
  feature: string,
  organizationId: string,
  translate: Translator,
) {
  const actorId = resolveAuthActorId(auth)
  if (!actorId) {
    throw new CrudHttpError(401, { error: translate('customers.errors.unauthorized', 'Unauthorized') })
  }
  let rbac: RbacService | undefined
  try {
    rbac = container.resolve('rbacService') as RbacService | undefined
  } catch (err) {
    logger.error('rbacService resolve failed', { component: 'entity-roles-factory', err })
    rbac = undefined
  }
  if (!rbac) {
    throw new CrudHttpError(500, { error: translate('customers.errors.internal', 'Internal error') })
  }
  const hasFeature = await rbac.userHasAllFeatures(actorId, [feature], {
    tenantId: auth.tenantId,
    organizationId,
  })
  if (!hasFeature) {
    throw new CrudHttpError(403, { error: translate('customers.errors.access_denied', 'Access denied') })
  }
}

async function resolveEntityRouteScope(
  em: Awaited<ReturnType<typeof resolveCustomersRequestContext>>['em'],
  auth: Awaited<ReturnType<typeof resolveCustomersRequestContext>>['auth'],
  scope: Awaited<ReturnType<typeof resolveCustomersRequestContext>>['scope'],
  entityType: EntityType,
  entityId: string,
  translate: Translator,
) {
  const tenantScope = resolveDetailTenantScope(
    { id: entityId, kind: entityType, deletedAt: null },
    auth,
  )
  if (!tenantScope.allowed) {
    throw notFound(translate('customers.errors.customer_not_found', 'Customer not found'))
  }
  const entity = await findOneWithDecryption(
    em,
    CustomerEntity,
    tenantScope.where,
    undefined,
    { tenantId: tenantScope.tenantId, organizationId: resolveSingleOrganizationIdOrDeny(scope, auth) ?? null },
  )
  if (!entity || (tenantScope.tenantId !== null && entity.tenantId !== tenantScope.tenantId)) {
    throw notFound(translate('customers.errors.customer_not_found', 'Customer not found'))
  }
  ensureRouteOrganizationAccess(entity.organizationId, scope, auth, translate('customers.errors.customer_not_found', 'Customer not found'))
  return {
    entity,
    organizationId: entity.organizationId,
    tenantId: entity.tenantId,
  }
}

async function resolveRoleRouteScope(
  em: Awaited<ReturnType<typeof resolveCustomersRequestContext>>['em'],
  auth: Awaited<ReturnType<typeof resolveCustomersRequestContext>>['auth'],
  scope: Awaited<ReturnType<typeof resolveCustomersRequestContext>>['scope'],
  entityType: EntityType,
  entityId: string,
  roleId: string,
  translate: Translator,
) {
  const tenantScope = resolveDetailTenantScope(
    { id: roleId, entityType, entityId, deletedAt: null },
    auth,
  )
  if (!tenantScope.allowed) {
    throw notFound(translate('customers.errors.role_not_found', 'Role not found'))
  }
  const role = await findOneWithDecryption(
    em,
    CustomerEntityRole,
    tenantScope.where,
    undefined,
    { tenantId: tenantScope.tenantId, organizationId: resolveSingleOrganizationIdOrDeny(scope, auth) ?? null },
  )
  if (
    !role ||
    (tenantScope.tenantId !== null && role.tenantId !== tenantScope.tenantId) ||
    role.entityType !== entityType ||
    role.entityId !== entityId
  ) {
    throw notFound(translate('customers.errors.role_not_found', 'Role not found'))
  }
  ensureRouteOrganizationAccess(role.organizationId, scope, auth, translate('customers.errors.role_not_found', 'Role not found'))
  return {
    role,
    organizationId: role.organizationId,
    tenantId: role.tenantId,
  }
}

function createScopedCommandContext(
  ctx: Awaited<ReturnType<typeof buildContext>>['ctx'],
  organizationId: string,
) {
  return {
    ...ctx,
    selectedOrganizationId: organizationId,
    organizationIds: [organizationId],
  }
}

export const entityRolesMetadata = {
  GET: { requireAuth: true, requireFeatures: ['customers.roles.view'] },
  POST: { requireAuth: true, requireFeatures: ['customers.roles.manage'] },
  PUT: { requireAuth: true, requireFeatures: ['customers.roles.manage'] },
  DELETE: { requireAuth: true, requireFeatures: ['customers.roles.manage'] },
}

export function buildEntityRolesOpenApi(entityType: EntityType): OpenApiRouteDoc {
  const label = entityType === 'company' ? 'company' : 'person'
  return {
    tag: 'Customers',
    summary: `${label.charAt(0).toUpperCase() + label.slice(1)} role assignments`,
    pathParams: paramsSchema,
    methods: {
      GET: {
        summary: `List roles for a ${label}`,
        responses: [{ status: 200, description: 'Role assignments', schema: listResponseSchema }],
        errors: [
          { status: 400, description: 'Invalid request', schema: errorSchema },
          { status: 401, description: 'Unauthorized', schema: errorSchema },
        ],
      },
      POST: {
        summary: `Assign a role to a ${label}`,
        requestBody: { contentType: 'application/json', schema: createBodySchema },
        responses: [{ status: 201, description: 'Role created', schema: createResponseSchema }],
        errors: [
          { status: 400, description: 'Invalid request', schema: errorSchema },
          { status: 401, description: 'Unauthorized', schema: errorSchema },
          { status: 409, description: 'Role already assigned', schema: errorSchema },
        ],
      },
      PUT: {
        summary: `Update a ${label} role assignment`,
        query: roleIdQuerySchema,
        requestBody: { contentType: 'application/json', schema: updateBodySchema },
        responses: [{ status: 200, description: 'Role updated', schema: okResponseSchema }],
        errors: [
          { status: 400, description: 'Invalid request', schema: errorSchema },
          { status: 401, description: 'Unauthorized', schema: errorSchema },
          { status: 404, description: 'Role not found', schema: errorSchema },
          { status: 409, description: 'Role assignment conflict', schema: errorSchema },
        ],
      },
      DELETE: {
        summary: `Remove a ${label} role assignment`,
        query: deleteRoleQuerySchema,
        responses: [{ status: 200, description: 'Role deleted', schema: okResponseSchema }],
        errors: [
          { status: 400, description: 'Invalid request', schema: errorSchema },
          { status: 401, description: 'Unauthorized', schema: errorSchema },
          { status: 404, description: 'Role not found', schema: errorSchema },
          { status: 409, description: 'Role assignment changed', schema: errorSchema },
        ],
      },
    },
  }
}

export function createEntityRolesHandlers(entityType: EntityType) {
  const resourceKind = entityType === 'company' ? 'customers.company' : 'customers.person'
  const logPrefix = entityType === 'company' ? 'customers.company.roles' : 'customers.person.roles'

  async function GET(request: Request, { params }: { params: { id: string } }) {
    const { translate } = await resolveTranslations()
    try {
      const { id: entityId } = paramsSchema.parse(params)
      const { container, em, auth, scope } = await buildContext(request)
      const targetScope = await resolveEntityRouteScope(em, auth, scope, entityType, entityId, translate)
      await ensureFeatureOnOrganization(container, auth, 'customers.roles.view', targetScope.organizationId, translate)

      const roles = await findWithDecryption(
        em,
        CustomerEntityRole,
        {
          entityType,
          entityId,
          organizationId: targetScope.organizationId,
          tenantId: targetScope.tenantId,
          deletedAt: null,
        },
        { orderBy: { roleType: 'asc' } },
        {
          tenantId: targetScope.tenantId,
          organizationId: targetScope.organizationId,
        },
      )

      const userIds = Array.from(new Set(roles.map((role) => role.userId).filter((value): value is string => typeof value === 'string' && value.length > 0)))
      const usersTenantScope = userIds.length
        ? resolveDetailTenantScope(
            { id: { $in: userIds }, deletedAt: null },
            { tenantId: targetScope.tenantId, isSuperAdmin: auth.isSuperAdmin === true },
          )
        : null
      const users = usersTenantScope?.allowed
        ? await findWithDecryption(
            em,
            User,
            usersTenantScope.where,
            undefined,
            {
              tenantId: usersTenantScope.tenantId,
              organizationId: targetScope.organizationId,
            },
          )
        : []
      const userMap = new Map(users.map((user) => [user.id, {
        name: user.name ?? deriveDisplayNameFromEmail(user.email) ?? null,
        email: user.email ?? null,
        phone: null,
      }]))

      return NextResponse.json({
        items: roles.map((role) => ({
          ...(userMap.has(role.userId)
            ? {
                userName: userMap.get(role.userId)?.name ?? null,
                userEmail: userMap.get(role.userId)?.email ?? null,
                userPhone: userMap.get(role.userId)?.phone ?? null,
              }
            : {}),
          id: role.id,
          entityType: role.entityType,
          entityId: role.entityId,
          userId: role.userId,
          roleType: role.roleType,
          createdAt: role.createdAt.toISOString(),
          updatedAt: role.updatedAt.toISOString(),
        })),
      })
    } catch (err) {
      if (isCrudHttpError(err)) return NextResponse.json(err.body, { status: err.status })
      if (err instanceof z.ZodError) return buildValidationErrorResponse(err, translate)
      logger.error('Entity roles GET failed', { component: logPrefix, err })
      return NextResponse.json({ error: translate('customers.errors.failed_to_load_roles', 'Failed to load roles') }, { status: 500 })
    }
  }

  async function POST(request: Request, { params }: { params: { id: string } }) {
    const { translate } = await resolveTranslations()
    try {
      const { id: entityId } = paramsSchema.parse(params)
      const { container, em, auth, scope, ctx } = await buildContext(request)
      const targetScope = await resolveEntityRouteScope(em, auth, scope, entityType, entityId, translate)
      await ensureFeatureOnOrganization(container, auth, 'customers.roles.manage', targetScope.organizationId, translate)
      const commandCtx = createScopedCommandContext(ctx, targetScope.organizationId)

      const rawBody = await readJsonSafe<Record<string, unknown>>(request, {})
      const scoped = withScopedPayload(
        {
          ...rawBody,
          organizationId: targetScope.organizationId,
          tenantId: targetScope.tenantId,
          ...getRoleContext(entityType, entityId),
        },
        commandCtx,
        translate,
      )
      let parsed = entityRoleCreateSchema.parse(scoped)

      const guardUserId = resolveAuthActorId(auth)
      const guardResult = await runRouteMutationGuards({
        container,
        req: request,
        auth: {
          tenantId: targetScope.tenantId,
          organizationId: targetScope.organizationId,
          userId: guardUserId,
        },
        input: {
          resourceKind,
          resourceId: entityId,
          operation: 'custom',
          mutationPayload: rawBody,
        },
        legacyOperation: 'custom',
      })
      if (!guardResult.ok) return guardResult.response

      if (guardResult.modifiedPayload) {
        parsed = entityRoleCreateSchema.parse({
          ...guardResult.modifiedPayload,
          tenantId: targetScope.tenantId,
          organizationId: targetScope.organizationId,
          ...getRoleContext(entityType, entityId),
        })
      }

      const commandBus = container.resolve('commandBus') as CommandBus
      const { result, logEntry } = await commandBus.execute<EntityRoleCreateInput, { roleId: string }>(
        'customers.entityRoles.create',
        { input: parsed, ctx: commandCtx },
      )

      await guardResult.runAfterSuccess()

      return withOperationMetadata(
        NextResponse.json({ id: result?.roleId ?? null }, { status: 201 }),
        logEntry,
        { resourceKind, resourceId: entityId },
      )
    } catch (err) {
      if (isCrudHttpError(err)) return NextResponse.json(err.body, { status: err.status })
      if (err instanceof z.ZodError) return buildValidationErrorResponse(err, translate)
      logger.error('Entity roles POST failed', { component: logPrefix, err })
      return NextResponse.json({ error: translate('customers.errors.failed_to_assign_role', 'Failed to assign role') }, { status: 500 })
    }
  }

  async function PUT(request: Request, { params }: { params: { id: string } }) {
    const { translate } = await resolveTranslations()
    try {
      const { id: entityId } = paramsSchema.parse(params)
      const { roleId } = roleIdQuerySchema.parse(Object.fromEntries(new URL(request.url).searchParams))
      const { container, em, auth, scope, ctx } = await buildContext(request)
      const targetScope = await resolveRoleRouteScope(em, auth, scope, entityType, entityId, roleId, translate)
      await ensureFeatureOnOrganization(container, auth, 'customers.roles.manage', targetScope.organizationId, translate)
      const commandCtx = createScopedCommandContext(ctx, targetScope.organizationId)

      const rawBody = await readJsonSafe<Record<string, unknown>>(request, {})
      const scoped = withScopedPayload(
        {
          ...rawBody,
          id: roleId,
          organizationId: targetScope.organizationId,
          tenantId: targetScope.tenantId,
        },
        commandCtx,
        translate,
      )
      let parsed = entityRoleUpdateSchema.parse(scoped)

      const guardUserId = resolveAuthActorId(auth)
      // The incoming optimistic-lock header versions the child role assignment
      // (`customers.entityRole`), not the parent company/person (`resourceKind`).
      // Strip it for parent-scoped route guards so they never compare the role's
      // updatedAt against the parent entity's updatedAt; `commandCtx.request`
      // retains the original header for `updateEntityRoleCommand`.
      const parentGuardHeaders = new Headers(request.headers)
      parentGuardHeaders.delete(OPTIMISTIC_LOCK_HEADER_NAME)
      const guardResult = await runRouteMutationGuards({
        container,
        req: { method: request.method, headers: parentGuardHeaders },
        auth: {
          tenantId: targetScope.tenantId,
          organizationId: targetScope.organizationId,
          userId: guardUserId,
        },
        input: {
          resourceKind,
          resourceId: entityId,
          operation: 'custom',
          mutationPayload: { ...rawBody, roleId },
        },
        legacyOperation: 'custom',
      })
      if (!guardResult.ok) return guardResult.response

      if (guardResult.modifiedPayload) {
        parsed = entityRoleUpdateSchema.parse({
          ...guardResult.modifiedPayload,
          tenantId: targetScope.tenantId,
          organizationId: targetScope.organizationId,
          id: roleId,
        })
      }

      const commandBus = container.resolve('commandBus') as CommandBus
      const { logEntry } = await commandBus.execute<EntityRoleUpdateInput, { roleId: string }>(
        'customers.entityRoles.update',
        { input: parsed, ctx: commandCtx },
      )

      await guardResult.runAfterSuccess()

      return withOperationMetadata(
        NextResponse.json({ ok: true }),
        logEntry,
        { resourceKind, resourceId: entityId },
      )
    } catch (err) {
      if (isCrudHttpError(err)) return NextResponse.json(err.body, { status: err.status })
      if (err instanceof z.ZodError) return buildValidationErrorResponse(err, translate)
      logger.error('Entity roles PUT failed', { component: logPrefix, err })
      return NextResponse.json({ error: translate('customers.errors.failed_to_update_role', 'Failed to update role') }, { status: 500 })
    }
  }

  async function DELETE(request: Request, { params }: { params: { id: string } }) {
    const { translate } = await resolveTranslations()
    try {
      const { id: entityId } = paramsSchema.parse(params)
      const { roleId, expectedRoleUpdatedAt } = deleteRoleQuerySchema.parse(Object.fromEntries(new URL(request.url).searchParams))
      const { container, em, auth, scope, ctx } = await buildContext(request)
      const targetScope = await resolveRoleRouteScope(em, auth, scope, entityType, entityId, roleId, translate)
      await ensureFeatureOnOrganization(container, auth, 'customers.roles.manage', targetScope.organizationId, translate)
      const commandCtx = createScopedCommandContext(ctx, targetScope.organizationId)

      const parsed = entityRoleDeleteSchema.parse(
        withScopedPayload(
          {
            id: roleId,
            ...(expectedRoleUpdatedAt ? { expectedRoleUpdatedAt } : {}),
            organizationId: targetScope.organizationId,
            tenantId: targetScope.tenantId,
          },
          commandCtx,
          translate,
        ),
      )
      const guardUserId = resolveAuthActorId(auth)
      const guardResult = await runRouteMutationGuards({
        container,
        req: request,
        auth: {
          tenantId: targetScope.tenantId,
          organizationId: targetScope.organizationId,
          userId: guardUserId,
        },
        input: {
          resourceKind,
          resourceId: entityId,
          operation: 'custom',
          mutationPayload: { roleId },
        },
        legacyOperation: 'custom',
      })
      if (!guardResult.ok) return guardResult.response

      const commandBus = container.resolve('commandBus') as CommandBus
      const { logEntry } = await commandBus.execute<EntityRoleDeleteInput, { roleId: string }>(
        'customers.entityRoles.delete',
        { input: parsed, ctx: commandCtx },
      )

      await guardResult.runAfterSuccess()

      return withOperationMetadata(
        NextResponse.json({ ok: true }),
        logEntry,
        { resourceKind, resourceId: entityId },
      )
    } catch (err) {
      if (isCrudHttpError(err)) return NextResponse.json(err.body, { status: err.status })
      if (err instanceof z.ZodError) return buildValidationErrorResponse(err, translate)
      logger.error('Entity roles DELETE failed', { component: logPrefix, err })
      return NextResponse.json({ error: translate('customers.errors.failed_to_delete_role', 'Failed to delete role') }, { status: 500 })
    }
  }

  return { GET, POST, PUT, DELETE }
}
