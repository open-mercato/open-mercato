/**
 * @deprecated Use /api/customers/interactions instead. This route is maintained
 * as a compatibility bridge per SPEC-046b. Will be removed in a future release.
 */
import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import type { CommandBus } from '@open-mercato/shared/lib/commands'
import { CrudHttpError, forbidden, isCrudHttpError, notFound } from '@open-mercato/shared/lib/crud/errors'
import { parseBooleanToken } from '@open-mercato/shared/lib/boolean'
import { isUnrestrictedOrganizationScope } from '@open-mercato/shared/lib/auth/organizationAccess'
import { isExplicitlyEmptyOrganizationScope } from '@open-mercato/shared/lib/auth/organizationScope'
import {
  isAllOrganizationsSelection,
  parseSelectedOrganizationCookie,
  SELECTED_ORGANIZATION_COOKIE,
} from '@open-mercato/shared/lib/scope/cookies'
import {
  isSelectionRejectedByFeatureScope,
  type OrganizationScope,
} from '@open-mercato/core/modules/directory/utils/organizationScope'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import type { QueryEngine } from '@open-mercato/shared/lib/query/types'
import { createCustomersCrudOpenApi, createPagedListResponseSchema, defaultOkResponseSchema } from '../openapi'
import { CustomerEntity, CustomerInteraction, CustomerTodoLink } from '../../data/entities'
import { interactionInjectedFieldsSchema, todoLinkWithTodoCreateSchema } from '../../data/validators'
import { withOperationMetadata } from '../../lib/operationMetadata'
import { resolveCustomerInteractionFeatureFlags } from '../../lib/interactionFeatureFlags'
import { resolveCustomersRequestContext } from '../../lib/interactionRequestContext'
import {
  EXAMPLE_TODO_SOURCE,
  CUSTOMER_INTERACTION_TODO_ADAPTER_SOURCE,
} from '../../lib/interactionCompatibility'
import {
  filterTodoRows,
  listCanonicalTodoRows,
  listLegacyTodoRows,
  normalizeTodoSearch,
  paginateTodoRows,
  sortTodoRows,
  resolveLegacyTodoDetails,
  type CustomerTodoRow,
} from '../../lib/todoCompatibility'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { resolveRouteRecordReadGuard } from '@open-mercato/shared/lib/access/route'
import { filterReadableCanonicalTodoRows, filterRowsByCustomerParents, filterRowsForRecordReadOrmScope } from '../../lib/recordAccess'
import { E } from '#generated/entities.ids.generated'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'

const logger = createLogger('customers')

const querySchema = z.object({
  page: z.coerce.number().min(1).default(1),
  pageSize: z.coerce.number().min(1).max(100).default(50),
  search: z.string().optional(),
  all: z.string().optional(),
  entityId: z.string().uuid().optional(),
})

const todoCreateBodySchema = todoLinkWithTodoCreateSchema.omit({
  tenantId: true,
  organizationId: true,
}).extend({ injectedFields: interactionInjectedFieldsSchema }).passthrough()

const todoUpdateBodySchema = z
  .object({
    id: z.string().uuid(),
    linkId: z.string().uuid().optional(),
    title: z.string().trim().min(1).max(200).optional(),
    isDone: z.boolean().optional(),
    is_done: z.boolean().optional(),
    injectedFields: interactionInjectedFieldsSchema,
    customFields: z.record(z.string(), z.unknown()).optional(),
    customValues: z.record(z.string(), z.unknown()).optional(),
  })
  .passthrough()

const todoDeleteBodySchema = z.object({
  id: z.string().uuid(),
  todoId: z.string().uuid().optional(),
})

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['customers.interactions.view'], legacyRequireFeatures: [['customers.view']] },
  POST: { requireAuth: true, requireFeatures: ['customers.interactions.manage'] },
  PUT: { requireAuth: true, requireFeatures: ['customers.interactions.manage'] },
  DELETE: { requireAuth: true, requireFeatures: ['customers.interactions.manage'] },
}

const DEPRECATION_HEADERS = {
  Deprecation: 'true',
  Sunset: 'Tue, 30 Jun 2026 00:00:00 GMT',
  Link: '</api/customers/interactions>; rel="successor-version"',
}

// Caps the per-source fetch window used by the deprecated merged (legacy +
// canonical bridge) read path. Keeps memory bounded on tenants with large
// todo history; deep-pagination beyond this window is not supported here —
// use /api/customers/interactions instead.
const MERGED_TODO_FETCH_CAP = 2000

function resolveGuardUserId(auth: {
  sub?: string | null
  userId?: string | null
  keyId?: string | null
}): string {
  if (typeof auth.sub === 'string' && auth.sub.trim().length > 0) return auth.sub
  if (typeof auth.userId === 'string' && auth.userId.trim().length > 0) return auth.userId
  if (typeof auth.keyId === 'string' && auth.keyId.trim().length > 0) return auth.keyId
  return 'system'
}

function withAdapterHeaders(response: Response): Response {
  const headers = new Headers(response.headers)
  Object.entries(DEPRECATION_HEADERS).forEach(([key, value]) => headers.set(key, value))
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}

async function legacyAdaptersDisabledResponse(): Promise<Response> {
  const { translate } = await resolveTranslations()
  return withAdapterHeaders(NextResponse.json(
    {
      error: translate(
        'customers.interactions.legacyAdapters.disabled',
        'This legacy adapter has been disabled. Use /api/customers/interactions instead.',
      ),
    },
    { status: 410 },
  ))
}

function normalizeTodoStatusInput(body: z.infer<typeof todoUpdateBodySchema>): boolean | undefined {
  if (typeof body.isDone === 'boolean') return body.isDone
  if (typeof body.is_done === 'boolean') return body.is_done
  return undefined
}

function collectTodoCustomValues(
  body: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const direct =
    body.customValues && typeof body.customValues === 'object'
      ? { ...(body.customValues as Record<string, unknown>) }
      : {}
  if (body.todoCustom && typeof body.todoCustom === 'object') {
    Object.assign(direct, body.todoCustom as Record<string, unknown>)
  }
  if (body.customFields && typeof body.customFields === 'object') {
    Object.assign(direct, body.customFields as Record<string, unknown>)
  }
  return Object.keys(direct).length > 0 ? direct : undefined
}

type TodoOrganizationScope = OrganizationScope | null | undefined

function readRequestedOrganizationFromRequest(request: Request): string | null {
  const cookieContainer = (request as { cookies?: { get?: (name: string) => { value: string } | undefined } }).cookies
  if (cookieContainer && typeof cookieContainer.get === 'function') {
    const val = cookieContainer.get(SELECTED_ORGANIZATION_COOKIE)?.value
    return typeof val === 'string' && val.trim().length > 0 ? val.trim() : null
  }
  const cookieHeader = typeof request.headers?.get === 'function' ? request.headers.get('cookie') : null
  const parsed = parseSelectedOrganizationCookie(cookieHeader)
  return typeof parsed === 'string' && parsed.trim().length > 0 ? parsed.trim() : null
}

async function assertValidWriteOrganizationScope(
  request: Request,
  scope: TodoOrganizationScope,
  selectedOrganizationId: string | null,
): Promise<string | null> {
  if (isExplicitlyEmptyOrganizationScope(scope)) {
    throw forbidden()
  }
  const requestedOrganizationId = readRequestedOrganizationFromRequest(request)
  const requestedConcreteMismatch = Boolean(
    scope
    && requestedOrganizationId
    && !isAllOrganizationsSelection(requestedOrganizationId)
    && requestedOrganizationId !== scope.selectedId,
  )
  if (scope?.selectionRejected || requestedConcreteMismatch) {
    if (typeof isSelectionRejectedByFeatureScope === 'function' && isSelectionRejectedByFeatureScope(scope)) {
      throw forbidden()
    }
    const { translate } = await resolveTranslations()
    throw new CrudHttpError(422, {
      error: translate(
        'api.errors.organizationSelectionInvalid',
        'Your selected organization is no longer available. Please re-select an organization and try again.',
      ),
      code: 'organization_selection_invalid',
    })
  }
  const normalizedSelected = typeof selectedOrganizationId === 'string' && selectedOrganizationId.trim().length > 0
    ? selectedOrganizationId.trim()
    : null
  if (normalizedSelected && (
    (Array.isArray(scope?.allowedIds) && !scope.allowedIds.includes(normalizedSelected))
    || (Array.isArray(scope?.filterIds) && !scope.filterIds.includes(normalizedSelected))
  )) {
    throw forbidden()
  }
  return normalizedSelected
}

async function resolveTodoCreateOrganizationId(input: {
  request: Request
  em: EntityManager
  container: { resolve: (name: string) => unknown }
  auth: { sub?: string | null; tenantId: string; isSuperAdmin?: boolean }
  scope: TodoOrganizationScope
  selectedOrganizationId: string | null
  organizationIds: readonly string[] | null
  entityId: string
}): Promise<string> {
  const validatedSelected = await assertValidWriteOrganizationScope(
    input.request,
    input.scope,
    input.selectedOrganizationId,
  )
  if (validatedSelected) return validatedSelected

  const isUnrestricted = isUnrestrictedOrganizationScope({
    isSuperAdmin: input.auth.isSuperAdmin === true,
    allowedOrganizationIds: input.scope?.allowedIds,
  })
  const filterIds = Array.isArray(input.scope?.filterIds)
    ? input.scope.filterIds
    : Array.isArray(input.organizationIds)
      ? input.organizationIds
      : null

  if (isUnrestricted || (filterIds && filterIds.length > 0)) {
    const entity = await input.em.findOne(
      CustomerEntity,
      {
        id: input.entityId,
        tenantId: input.auth.tenantId,
        deletedAt: null,
        ...(filterIds ? { organizationId: { $in: [...filterIds] } } : {}),
      },
      { fields: ['id', 'organizationId'] },
    )
    const entityOrgId = typeof entity?.organizationId === 'string' && entity.organizationId.trim().length > 0
      ? entity.organizationId.trim()
      : null
    if (entityOrgId) {
      if (Array.isArray(input.scope?.allowedIds) && !input.scope.allowedIds.includes(entityOrgId)) {
        throw forbidden()
      }
      if (input.auth.isSuperAdmin !== true) {
        const actorSub = typeof input.auth.sub === 'string' && input.auth.sub.trim().length > 0
          ? input.auth.sub.trim()
          : null
        if (!actorSub) {
          throw forbidden()
        }
        let rbac: RbacService | null = null
        try {
          rbac = (input.container.resolve('rbacService') as RbacService | undefined) ?? null
        } catch {
          rbac = null
        }
        if (!rbac || typeof rbac.userHasAllFeatures !== 'function') {
          throw forbidden()
        }
        const allowed = await rbac.userHasAllFeatures(actorSub, ['customers.interactions.manage'], {
          tenantId: input.auth.tenantId,
          organizationId: entityOrgId,
        })
        if (!allowed) {
          throw forbidden()
        }
      }
      return entityOrgId
    }
  }

  const { translate } = await resolveTranslations()
  throw new CrudHttpError(400, {
    error: translate('customers.errors.organization_required', 'Organization context is required'),
  })
}

async function findLegacyTodoLink(
  em: EntityManager,
  target: { linkId?: string; todoId?: string },
  tenantId: string,
  organizationIds: readonly string[] | null,
  isUnrestricted: boolean,
): Promise<CustomerTodoLink | null> {
  if (!isUnrestricted && (!organizationIds || organizationIds.length === 0)) {
    return null
  }
  const orgFilter = !isUnrestricted && organizationIds
    ? { organizationId: { $in: [...organizationIds] } }
    : {}
  if (target.linkId) {
    const byLinkId = await em.findOne(CustomerTodoLink, { id: target.linkId, tenantId, ...orgFilter }, { populate: ['entity'] })
    if (byLinkId) return byLinkId
  }
  if (target.todoId) {
    return await em.findOne(CustomerTodoLink, { todoId: target.todoId, tenantId, ...orgFilter }, { populate: ['entity'] })
  }
  return null
}

async function ensureCanonicalTodoBridge(
  em: EntityManager,
  queryEngine: QueryEngine,
  commandBus: CommandBus,
  commandContext: Parameters<CommandBus['execute']>[1]['ctx'],
  link: CustomerTodoLink,
): Promise<string> {
  const existing = await em.findOne(CustomerInteraction, {
    id: link.todoId,
    tenantId: link.tenantId,
    organizationId: link.organizationId,
  })
  if (existing) return existing.id

  const detailMap = await resolveLegacyTodoDetails(
    queryEngine,
    [link],
    link.tenantId,
    [link.organizationId],
  )
  const source =
    typeof link.todoSource === 'string' && link.todoSource.trim().length > 0
      ? link.todoSource
      : EXAMPLE_TODO_SOURCE
  const detail = detailMap.get(`${source}:${link.todoId}`) ?? null
  const entityId = typeof link.entity === 'string' ? link.entity : link.entity.id

  await commandBus.execute('customers.interactions.create', {
    input: {
      id: link.todoId,
      tenantId: link.tenantId,
      organizationId: link.organizationId,
      entityId,
      interactionType: 'task',
      title: detail?.title ?? null,
      body: detail?.description ?? null,
      status: detail?.isDone ? 'done' : 'planned',
      scheduledAt: detail?.dueAt ?? null,
      priority: detail?.priority ?? null,
      source: CUSTOMER_INTERACTION_TODO_ADAPTER_SOURCE,
      ...(detail?.customValues ? { customValues: detail.customValues } : {}),
    },
    ctx: commandContext,
  })

  return link.todoId
}

async function resolveCanonicalTodoTargetId(
  em: EntityManager,
  queryEngine: QueryEngine,
  commandBus: CommandBus,
  commandContext: Parameters<CommandBus['execute']>[1]['ctx'],
  target: { todoId?: string; linkId?: string },
  tenantId: string,
  organizationIds: readonly string[] | null,
  isUnrestricted: boolean,
): Promise<string> {
  if (!isUnrestricted && (!organizationIds || organizationIds.length === 0)) {
    throw notFound('Todo not found')
  }
  const orgFilter = !isUnrestricted && organizationIds
    ? { organizationId: { $in: [...organizationIds] } }
    : {}
  if (target.todoId) {
    const interaction = await em.findOne(CustomerInteraction, { id: target.todoId, tenantId, ...orgFilter })
    if (interaction) return interaction.id
  }

  const legacyLink = await findLegacyTodoLink(em, target, tenantId, organizationIds, isUnrestricted)
  if (!legacyLink) {
    if (!target.todoId) throw notFound('Todo not found')
    return target.todoId
  }

  return ensureCanonicalTodoBridge(
    em,
    queryEngine,
    commandBus,
    commandContext,
    legacyLink,
  )
}

export async function GET(request: Request): Promise<Response> {
  try {
    const { auth, em, organizationIds, container, selectedOrganizationId, scope } =
      await resolveCustomersRequestContext(request)
    const query = querySchema.parse(Object.fromEntries(new URL(request.url).searchParams))
    const flags = await resolveCustomerInteractionFeatureFlags(container, auth.tenantId)
    if (!flags.legacyAdapters) {
      return await legacyAdaptersDisabledResponse()
    }
    const exportAll = parseBooleanToken(query.all) === true
    const isUnrestricted = isUnrestrictedOrganizationScope({
      isSuperAdmin: auth.isSuperAdmin === true,
      allowedOrganizationIds: scope?.allowedIds,
    })
    if (!isUnrestricted && (!organizationIds || organizationIds.length === 0)) {
      logger.warn('customers.todos.list collapsed organization scope', {
        tenantId: auth.tenantId,
        organizationIds,
        selectedId: scope?.selectedId ?? null,
        allowedIdsCount: scope?.allowedIds?.length ?? null,
      })
      return withAdapterHeaders(
        NextResponse.json({
          items: [],
          total: 0,
          page: exportAll ? 1 : query.page,
          pageSize: exportAll ? 0 : query.pageSize,
          totalPages: 1,
        }),
      )
    }
    const queryEngine = container.resolve('queryEngine') as QueryEngine
    const search = normalizeTodoSearch(query.search)
    const recordAccess = resolveRouteRecordReadGuard(container, { request, auth })
    const readTodoParents = (row: CustomerTodoRow) => ({ entityId: row.customer?.id ?? null })
    const interactionAccessScope = await recordAccess.ormScope(E.customers.customer_interaction, em, CustomerInteraction)

    if (flags.unified) {
      const canonical = await listCanonicalTodoRows(
        em,
        container,
        auth,
        selectedOrganizationId,
        organizationIds,
        {
          entityId: query.entityId,
          pagination: exportAll ? null : { page: query.page, pageSize: query.pageSize },
          searchText: search,
          isUnrestricted,
          accessScope: interactionAccessScope,
          recordAccess,
        },
      )
      const readableItems = await filterRowsByCustomerParents(
        recordAccess,
        await filterRowsForRecordReadOrmScope(
          recordAccess,
          interactionAccessScope,
          E.customers.customer_interaction,
          canonical.items,
          (row) => row.todoId,
        ),
        readTodoParents,
      )
      const total = canonical.total - (canonical.items.length - readableItems.length)
      return withAdapterHeaders(
        NextResponse.json({
          items: readableItems,
          total,
          page: exportAll ? 1 : query.page,
          pageSize: exportAll ? readableItems.length : query.pageSize,
          totalPages: exportAll ? 1 : Math.max(1, Math.ceil(total / query.pageSize)),
        }),
      )
    }

    const legacyWindow = exportAll
      ? null
      : Math.min(MERGED_TODO_FETCH_CAP, Math.max(query.pageSize, query.page * query.pageSize + query.pageSize))
    const [legacyRows, canonicalRows] = await Promise.all([
      listLegacyTodoRows(em, queryEngine, auth.tenantId, organizationIds, query.entityId, {
        limit: legacyWindow,
        isUnrestricted,
      }),
      listCanonicalTodoRows(
        em,
        container,
        auth,
        selectedOrganizationId,
        organizationIds,
        {
          entityId: query.entityId,
          includeDeleted: true,
          source: CUSTOMER_INTERACTION_TODO_ADAPTER_SOURCE,
          limit: legacyWindow,
          isUnrestricted,
        },
      ),
    ])
    const mergedRows = [
      ...legacyRows.filter((row) => !canonicalRows.bridgeIds.has(row.todoId)),
      ...canonicalRows.items,
    ]
    const readableRows = await filterRowsByCustomerParents(
      recordAccess,
      await filterReadableCanonicalTodoRows(recordAccess, mergedRows),
      readTodoParents,
    )
    const filteredRows = filterTodoRows(sortTodoRows(readableRows), search)
    const paged = paginateTodoRows(filteredRows, query.page, query.pageSize, exportAll)

    return withAdapterHeaders(
      NextResponse.json({
        items: paged.items,
        total: paged.total,
        page: paged.page,
        pageSize: paged.pageSize,
        totalPages: paged.totalPages,
      }),
    )
  } catch (err) {
    if (isCrudHttpError(err)) {
      return withAdapterHeaders(
        NextResponse.json(err.body, { status: err.status, ...(err.headers ? { headers: err.headers } : {}) }),
      )
    }
    if (err instanceof z.ZodError) {
      return withAdapterHeaders(
        NextResponse.json({ error: 'Validation failed', details: err.issues }, { status: 400 }),
      )
    }
    logger.error('customers.todos.get failed', { err })
    return withAdapterHeaders(
      NextResponse.json({ error: 'Internal server error' }, { status: 500 }),
    )
  }
}

export async function POST(request: Request): Promise<Response> {
  try {
    const { commandContext, container, em, auth, selectedOrganizationId, scope, organizationIds } =
      await resolveCustomersRequestContext(request)
    const flags = await resolveCustomerInteractionFeatureFlags(container, auth.tenantId)
    if (!flags.legacyAdapters) {
      return await legacyAdaptersDisabledResponse()
    }
    const commandBus = container.resolve('commandBus') as CommandBus
    let body = todoCreateBodySchema.parse(await readJsonSafe<Record<string, unknown>>(request, {}))
    const targetOrganizationId = await resolveTodoCreateOrganizationId({
      request,
      em,
      container,
      auth,
      scope,
      selectedOrganizationId,
      organizationIds,
      entityId: body.entityId,
    })
    const guardUserId = resolveGuardUserId(auth)
    const guardResult = await runRouteMutationGuards({
      container,
      req: request,
      auth: {
        tenantId: auth.tenantId,
        organizationId: targetOrganizationId,
        userId: guardUserId,
      },
      input: {
        resourceKind: 'customers.todoLink',
        resourceId: body.entityId,
        operation: 'create',
        mutationPayload: body,
      },
      legacyOperation: 'create',
    })
    if (!guardResult.ok) {
      return withAdapterHeaders(guardResult.response)
    }
    if (guardResult.modifiedPayload) {
      body = todoCreateBodySchema.parse({ ...guardResult.modifiedPayload, entityId: body.entityId })
    }
    const customValues = collectTodoCustomValues(body as Record<string, unknown>)

    const { result, logEntry } = await commandBus.execute('customers.interactions.create', {
      input: {
        tenantId: auth.tenantId,
        organizationId: targetOrganizationId,
        entityId: body.entityId,
        interactionType: 'task',
        title: body.title,
        status: body.is_done === true || body.isDone === true ? 'done' : 'planned',
        source: CUSTOMER_INTERACTION_TODO_ADAPTER_SOURCE,
        ...(body.injectedFields !== undefined ? { injectedFields: body.injectedFields } : {}),
        ...(customValues ? {
          customValues,
          priority: typeof customValues.priority === 'number' ? customValues.priority : null,
          body: typeof customValues.description === 'string' ? customValues.description : null,
          scheduledAt:
            typeof customValues.due_at === 'string'
              ? customValues.due_at
              : typeof customValues.dueAt === 'string'
                ? customValues.dueAt
                : null,
        } : {}),
      },
      ctx: targetOrganizationId === selectedOrganizationId
        ? commandContext
        : { ...commandContext, selectedOrganizationId: targetOrganizationId },
    })
    await guardResult.runAfterSuccess()

    const interactionId =
      result &&
      typeof result === 'object' &&
      'interactionId' in result &&
      typeof result.interactionId === 'string'
        ? result.interactionId
        : result &&
            typeof result === 'object' &&
            'id' in result &&
            typeof result.id === 'string'
          ? result.id
          : null
    return withAdapterHeaders(
      withOperationMetadata(
        NextResponse.json(
          {
            linkId: interactionId,
            todoId: interactionId,
          },
          { status: 201 },
        ),
        logEntry,
        { resourceKind: 'customers.todoLink', resourceId: interactionId },
      ),
    )
  } catch (err) {
    if (isCrudHttpError(err)) {
      return withAdapterHeaders(
        NextResponse.json(err.body, { status: err.status, ...(err.headers ? { headers: err.headers } : {}) }),
      )
    }
    const interceptorRejection = getCommandInterceptorHttpRejection(err)
    if (interceptorRejection) {
      return withAdapterHeaders(NextResponse.json(interceptorRejection.body, { status: interceptorRejection.status }))
    }
    if (err instanceof z.ZodError) {
      return withAdapterHeaders(
        NextResponse.json({ error: 'Validation failed', details: err.issues }, { status: 400 }),
      )
    }
    logger.error('customers.todos.post failed', { err })
    return withAdapterHeaders(
      NextResponse.json({ error: 'Internal server error' }, { status: 500 }),
    )
  }
}

export async function PUT(request: Request): Promise<Response> {
  try {
    const { commandContext, container, em, auth, selectedOrganizationId, scope, organizationIds } =
      await resolveCustomersRequestContext(request)
    const flags = await resolveCustomerInteractionFeatureFlags(container, auth.tenantId)
    if (!flags.legacyAdapters) {
      return await legacyAdaptersDisabledResponse()
    }
    const validatedSelectedOrganizationId = await assertValidWriteOrganizationScope(request, scope, selectedOrganizationId)
    const isUnrestricted = isUnrestrictedOrganizationScope({
      isSuperAdmin: auth.isSuperAdmin === true,
      allowedOrganizationIds: scope?.allowedIds,
    })
    const commandBus = container.resolve('commandBus') as CommandBus
    const queryEngine = container.resolve('queryEngine') as QueryEngine
    let body = todoUpdateBodySchema.parse(await readJsonSafe<Record<string, unknown>>(request, {}))
    const guardUserId = resolveGuardUserId(auth)
    const guardResult = await runRouteMutationGuards({
      container,
      req: request,
      auth: {
        tenantId: auth.tenantId,
        organizationId: validatedSelectedOrganizationId,
        userId: guardUserId,
      },
      input: {
        resourceKind: 'customers.todoLink',
        resourceId: body.linkId ?? body.id,
        operation: 'update',
        mutationPayload: body,
      },
    })
    if (!guardResult.ok) {
      return withAdapterHeaders(guardResult.response)
    }
    if (guardResult.modifiedPayload) {
      body = todoUpdateBodySchema.parse({ ...guardResult.modifiedPayload, id: body.id, linkId: body.linkId })
    }
    const interactionId = flags.unified
      ? body.id
      : await resolveCanonicalTodoTargetId(
          em,
          queryEngine,
          commandBus,
          commandContext,
          {
            todoId: body.id,
            linkId: body.linkId,
          },
          auth.tenantId,
          organizationIds,
          isUnrestricted,
        )
    const customValues = collectTodoCustomValues(body as Record<string, unknown>)
    const nextDone = normalizeTodoStatusInput(body)

    const { logEntry } = await commandBus.execute('customers.interactions.update', {
      input: {
        id: interactionId,
        ...(body.injectedFields !== undefined ? { injectedFields: body.injectedFields } : {}),
        ...(body.title !== undefined ? { title: body.title } : {}),
        ...(nextDone !== undefined ? { status: nextDone ? 'done' : 'planned' } : {}),
        ...(customValues ? {
          customValues,
          ...(customValues.priority !== undefined
            ? { priority: typeof customValues.priority === 'number' ? customValues.priority : null }
            : {}),
          ...(customValues.description !== undefined
            ? { body: typeof customValues.description === 'string' ? customValues.description : null }
            : {}),
          ...(customValues.due_at !== undefined || customValues.dueAt !== undefined
            ? {
                scheduledAt:
                  typeof customValues.due_at === 'string'
                    ? customValues.due_at
                    : typeof customValues.dueAt === 'string'
                      ? customValues.dueAt
                      : null,
              }
            : {}),
        } : {}),
      },
      ctx: commandContext,
    })
    await guardResult.runAfterSuccess()

    return withAdapterHeaders(
      withOperationMetadata(
        NextResponse.json({ ok: true }),
        logEntry,
        { resourceKind: 'customers.todoLink', resourceId: body.linkId ?? body.id },
      ),
    )
  } catch (err) {
    if (isCrudHttpError(err)) {
      return withAdapterHeaders(
        NextResponse.json(err.body, { status: err.status, ...(err.headers ? { headers: err.headers } : {}) }),
      )
    }
    const interceptorRejection = getCommandInterceptorHttpRejection(err)
    if (interceptorRejection) {
      return withAdapterHeaders(NextResponse.json(interceptorRejection.body, { status: interceptorRejection.status }))
    }
    if (err instanceof z.ZodError) {
      return withAdapterHeaders(
        NextResponse.json({ error: 'Validation failed', details: err.issues }, { status: 400 }),
      )
    }
    logger.error('customers.todos.put failed', { err })
    return withAdapterHeaders(
      NextResponse.json({ error: 'Internal server error' }, { status: 500 }),
    )
  }
}

export async function DELETE(request: Request): Promise<Response> {
  try {
    const { commandContext, container, em, auth, selectedOrganizationId, scope, organizationIds } =
      await resolveCustomersRequestContext(request)
    const flags = await resolveCustomerInteractionFeatureFlags(container, auth.tenantId)
    if (!flags.legacyAdapters) {
      return await legacyAdaptersDisabledResponse()
    }
    const validatedSelectedOrganizationId = await assertValidWriteOrganizationScope(request, scope, selectedOrganizationId)
    const isUnrestricted = isUnrestrictedOrganizationScope({
      isSuperAdmin: auth.isSuperAdmin === true,
      allowedOrganizationIds: scope?.allowedIds,
    })
    const commandBus = container.resolve('commandBus') as CommandBus
    const queryEngine = container.resolve('queryEngine') as QueryEngine
    const body = todoDeleteBodySchema.parse(await readJsonSafe<Record<string, unknown>>(request, {}))
    const guardUserId = resolveGuardUserId(auth)
    const guardResult = await runRouteMutationGuards({
      container,
      req: request,
      auth: {
        tenantId: auth.tenantId,
        organizationId: validatedSelectedOrganizationId,
        userId: guardUserId,
      },
      input: {
        resourceKind: 'customers.todoLink',
        resourceId: body.id,
        operation: 'delete',
        mutationPayload: body,
      },
    })
    if (!guardResult.ok) {
      return withAdapterHeaders(guardResult.response)
    }
    const interactionId = flags.unified
      ? body.todoId ?? body.id
      : await resolveCanonicalTodoTargetId(
          em,
          queryEngine,
          commandBus,
          commandContext,
          {
            linkId: body.id,
            todoId: body.todoId ?? body.id,
          },
          auth.tenantId,
          organizationIds,
          isUnrestricted,
        )

    const { logEntry } = await commandBus.execute('customers.interactions.delete', {
      input: { id: interactionId },
      ctx: commandContext,
    })
    await guardResult.runAfterSuccess()

    return withAdapterHeaders(
      withOperationMetadata(
        NextResponse.json({ ok: true }),
        logEntry,
        { resourceKind: 'customers.todoLink', resourceId: body.id },
      ),
    )
  } catch (err) {
    if (isCrudHttpError(err)) {
      return withAdapterHeaders(
        NextResponse.json(err.body, { status: err.status, ...(err.headers ? { headers: err.headers } : {}) }),
      )
    }
    const interceptorRejection = getCommandInterceptorHttpRejection(err)
    if (interceptorRejection) {
      return withAdapterHeaders(NextResponse.json(interceptorRejection.body, { status: interceptorRejection.status }))
    }
    if (err instanceof z.ZodError) {
      return withAdapterHeaders(
        NextResponse.json({ error: 'Validation failed', details: err.issues }, { status: 400 }),
      )
    }
    logger.error('customers.todos.delete failed', { err })
    return withAdapterHeaders(
      NextResponse.json({ error: 'Internal server error' }, { status: 500 }),
    )
  }
}

const todoItemSchema = z.object({
  id: z.string(),
  todoId: z.string(),
  todoSource: z.string(),
  todoTitle: z.string().nullable(),
  todoIsDone: z.boolean().nullable(),
  todoStatus: z.string().nullable().optional(),
  todoPriority: z.number().nullable().optional(),
  todoSeverity: z.string().nullable().optional(),
  todoDescription: z.string().nullable().optional(),
  todoDueAt: z.string().nullable().optional(),
  todoCustomValues: z.record(z.string(), z.unknown()).nullable().optional(),
  todoOrganizationId: z.string().nullable(),
  todoUpdatedAt: z.string().nullable().optional(),
  organizationId: z.string(),
  tenantId: z.string(),
  createdAt: z.string(),
  externalHref: z.string().nullable().optional(),
  _integrations: z.record(z.string(), z.unknown()).optional(),
  customer: z.object({
    id: z.string().nullable(),
    displayName: z.string().nullable(),
    kind: z.string().nullable(),
  }),
})

const todoCreateResponseSchema = z.object({
  linkId: z.string().uuid().nullable(),
  todoId: z.string().uuid().nullable(),
})

export const openApi: OpenApiRouteDoc = createCustomersCrudOpenApi({
  resourceName: 'CustomerTodo',
  querySchema,
  listResponseSchema: createPagedListResponseSchema(todoItemSchema),
  create: {
    schema: todoCreateBodySchema,
    responseSchema: todoCreateResponseSchema,
    description: 'DEPRECATED (sunset 2026-06-30): Creates a customer task. Use POST /api/customers/interactions instead.',
  },
  update: {
    schema: todoUpdateBodySchema,
    responseSchema: defaultOkResponseSchema,
    description: 'DEPRECATED (sunset 2026-06-30): Updates a customer task. Use PUT /api/customers/interactions instead.',
  },
  del: {
    schema: todoDeleteBodySchema,
    responseSchema: defaultOkResponseSchema,
    description: 'DEPRECATED (sunset 2026-06-30): Deletes a customer task. Use DELETE /api/customers/interactions instead.',
  },
})
