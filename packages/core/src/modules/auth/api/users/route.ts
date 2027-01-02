/* eslint-disable @typescript-eslint/no-explicit-any */
import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { logCrudAccess, makeCrudRoute } from '@open-mercato/shared/lib/crud/factory'
import { defaultExportFilename, ensureColumns, normalizeExportFormat, serializeExport, toHeaderLabel } from '@open-mercato/shared/lib/crud/exporters'
import { logDataExport } from '@open-mercato/shared/lib/crud/export-audit'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { getAuthFromRequest, type AuthContext } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { userTimeZoneSchema } from '@open-mercato/shared/lib/date-locale/validation'
import { User, Role, UserRole } from '@open-mercato/core/modules/auth/data/entities'
import { userExportViewSchema } from '@open-mercato/core/modules/auth/data/validators'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { Organization, Tenant } from '@open-mercato/core/modules/directory/data/entities'
import { E } from '#generated/entities.ids.generated'
import { loadCustomFieldValues } from '@open-mercato/shared/lib/crud/custom-fields'
import { raw, type EntityManager } from '@mikro-orm/postgresql'
import { ARRAY_BOUND_LIST_THRESHOLD } from '@open-mercato/shared/lib/query/array-bound-list'
import { userCrudEvents, userCrudIndexer } from '@open-mercato/core/modules/auth/commands/users'
import {
  assertActorCanAccessUserTarget,
  assertActorCanAssignUserDestination,
  assertActorCanGrantRoleTokens,
  assertActorCanModifySuperAdminUserTarget,
  listSuperAdminUserIds,
  resolveUserDestinationRoles,
  throwUserDestinationOrganizationNotFound,
} from '@open-mercato/core/modules/auth/lib/grantChecks'
import { findAndCountWithDecryption, findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { isTenantDataEncryptionEnabled } from '@open-mercato/shared/lib/encryption/toggles'
import { buildPasswordSchema } from '@open-mercato/shared/lib/auth/passwordPolicy'
import { escapeLikePattern } from '@open-mercato/shared/lib/db/escapeLikePattern'
import { parseBooleanFlag } from '@open-mercato/shared/lib/boolean'
import { MAX_USER_LOOKUP_IDS, resolveUserIdFilter } from '@open-mercato/core/modules/auth/lib/userIdFilter'
import {
  findEntityIdsBySearchTokens,
  findEntityIdsBySearchTokensCompat,
  type SearchTokenDatabase,
  type SearchTokenScope,
} from '@open-mercato/shared/lib/search/tokenLookup'
import { resolveSearchTokenKeyDepsFromContainer, type SearchTokenKeyDeps } from '@open-mercato/shared/lib/search/tokenKey'
import { normalizeDisplayNameInput } from '@open-mercato/core/modules/auth/lib/displayName'
import { resolveAuthDeleteInput } from '@open-mercato/core/modules/auth/lib/deleteTarget'
import { isExplicitlyEmptyOrganizationScope } from '@open-mercato/shared/lib/auth/organizationScope'
import { SELECTED_ORGANIZATION_COOKIE } from '@open-mercato/core/modules/directory/constants'
import {
  getSelectedTenantFromRequest,
  isSelectionRejectedByFeatureScope,
  resolveOrganizationScopeForRequest,
  type OrganizationScope,
} from '@open-mercato/core/modules/directory/utils/organizationScope'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'

const CLEAR_SELECTED_ORG_COOKIE = `${SELECTED_ORGANIZATION_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax`
const USER_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const logger = createLogger('auth').child({ component: 'users' })

function resolveScopedOrganizationId(scope: OrganizationScope | null | undefined): string | null {
  if (!scope) return null
  if (scope.selectedId) return scope.selectedId
  if (Array.isArray(scope.filterIds) && scope.filterIds.length > 0) {
    return scope.filterIds[0] ?? null
  }
  if (Array.isArray(scope.allowedIds) && scope.allowedIds.length > 0) {
    return scope.allowedIds[0] ?? null
  }
  return null
}

function resolveWriteGrantOrganizationId(
  scope: OrganizationScope,
  payloadOrganizationId: unknown,
): string | null {
  if (scope.selectedId) return scope.selectedId
  const candidateOrgId = typeof payloadOrganizationId === 'string' && USER_UUID_RE.test(payloadOrganizationId.trim())
    ? payloadOrganizationId.trim()
    : null
  if (
    candidateOrgId
    && (scope.allowedIds === null || (Array.isArray(scope.allowedIds) && scope.allowedIds.includes(candidateOrgId)))
  ) {
    return candidateOrgId
  }
  return resolveScopedOrganizationId(scope)
}

function isFeatureOrEmptyRejectedSelection(scope: OrganizationScope): boolean {
  return (Array.isArray(scope.allowedIds) && scope.allowedIds.length === 0)
    || (typeof isSelectionRejectedByFeatureScope === 'function' && isSelectionRejectedByFeatureScope(scope))
}

async function buildRejectedReadScopeResponse(
  scope: OrganizationScope,
  options?: { requireValidSelection?: boolean },
): Promise<NextResponse | null> {
  if (!scope.selectionRejected) return null
  const { translate } = await resolveTranslations()
  if (isFeatureOrEmptyRejectedSelection(scope)) {
    return NextResponse.json({ error: translate('api.errors.forbidden', 'Forbidden') }, { status: 403 })
  }
  if (!options?.requireValidSelection) {
    return null
  }
  return NextResponse.json(
    {
      error: translate(
        'api.errors.organizationSelectionInvalid',
        'Your selected organization is no longer available. Please re-select an organization and try again.',
      ),
      code: 'organization_selection_invalid',
    },
    { status: 422, headers: { 'set-cookie': CLEAR_SELECTED_ORG_COOKIE } },
  )
}

async function assertAuthorizedWriteOrganizationScope(scope: OrganizationScope): Promise<void> {
  if (scope.selectionRejected) {
    const { translate } = await resolveTranslations()
    if (isFeatureOrEmptyRejectedSelection(scope)) {
      throw new CrudHttpError(403, { error: translate('api.errors.forbidden', 'Forbidden') })
    }
    throw new CrudHttpError(422, {
      error: translate(
        'api.errors.organizationSelectionInvalid',
        'Your selected organization is no longer available. Please re-select an organization and try again.',
      ),
      code: 'organization_selection_invalid',
    })
  }
  if (isExplicitlyEmptyOrganizationScope(scope)) {
    const { translate } = await resolveTranslations()
    throw new CrudHttpError(403, { error: translate('api.errors.forbidden', 'Forbidden') })
  }
}

const querySchema = z.object({
  id: z.string().uuid().optional(),
  ids: z.string().optional().describe('Comma-separated user identifiers, at most 100'),
  page: z.coerce.number().min(1).default(1),
  pageSize: z.coerce.number().min(1).max(100).default(50),
  search: z.string().optional(),
  name: z.string().optional(),
  organizationId: z.string().uuid().optional(),
  scopeToActiveOrganization: z.boolean().optional(),
  isConfirmed: z.boolean().optional(),
  roleIds: z.array(z.string().uuid()).optional(),
  format: z.enum(['csv', 'json', 'xml', 'markdown']).optional(),
  exportScope: z.enum(['view', 'full']).optional().describe('Download the current page or every matching user'),
  all: z.boolean().optional().describe('Request all matching users for an export'),
  viewIds: z.string().optional().describe('Comma-separated row IDs in display order, scoped to the current page. Requires viewFields.'),
  viewFields: z.string().optional().describe('Comma-separated visible user columns in display order. Requires viewIds.'),
}).passthrough()

const viewColumnLabels = {
  email: 'auth.users.list.columns.email',
  name: 'auth.users.list.columns.name',
  organizationName: 'auth.users.list.columns.organization',
  tenantName: 'auth.users.list.columns.tenant',
  roles: 'auth.users.list.columns.roles',
  isConfirmed: 'auth.users.list.columns.status',
}

const rawBodySchema = z.object({}).passthrough()

const passwordSchema = buildPasswordSchema()

const displayNameSchema = z.preprocess(
  normalizeDisplayNameInput,
  z.string().trim().min(1).max(120).nullable().optional(),
)

const userCreateSchema = z.object({
  email: z.string().email(),
  name: displayNameSchema,
  password: passwordSchema.optional(),
  sendInviteEmail: z.boolean().optional(),
  organizationId: z.string().uuid(),
  roles: z.array(z.string()).optional(),
}).refine(
  (data) => data.password || data.sendInviteEmail,
  { message: 'Either password or sendInviteEmail is required', path: ['password'] },
)

const userUpdateSchema = z.object({
  id: z.string().uuid(),
  email: z.string().email().optional(),
  name: displayNameSchema,
  password: passwordSchema.optional(),
  organizationId: z.string().uuid().optional(),
  roles: z.array(z.string()).optional(),
  isConfirmed: z.boolean().optional(),
  timezone: userTimeZoneSchema,
})

const userListItemSchema = z.object({
  id: z.string().uuid(),
  email: z.string().email(),
  name: z.string().nullable(),
  organizationId: z.string().uuid().nullable(),
  organizationName: z.string().nullable(),
  tenantId: z.string().uuid().nullable(),
  tenantName: z.string().nullable(),
  roles: z.array(z.string()),
  roleIds: z.array(z.string().uuid()).optional(),
  hasPassword: z.boolean().optional(),
  isConfirmed: z.boolean(),
  updatedAt: z.string().nullable().optional(),
})

const userListResponseSchema = z.object({
  items: z.array(userListItemSchema),
  total: z.number().int().nonnegative(),
  totalPages: z.number().int().positive(),
  isSuperAdmin: z.boolean().optional(),
})

const okResponseSchema = z.object({ ok: z.literal(true) })

const errorResponseSchema = z.object({ error: z.string(), code: z.string().optional() })

type CrudInput = Record<string, unknown>
type UserListFilter = Record<string, unknown>

// PostgreSQL rejects statements with more than 65,535 bind parameters, and `{ id: { $in } }`
// binds one parameter per ID. Above `ARRAY_BOUND_LIST_THRESHOLD`, bind a single `uuid[]` array
// literal so large search-token or role matches preserve exact pagination, sorting, and counts
// without exceeding the parameter limit.
function buildUserIdListPredicate(ids: readonly string[]): UserListFilter {
  if (ids.length <= ARRAY_BOUND_LIST_THRESHOLD) {
    return { id: { $in: ids as any } }
  }
  const uniqueValidUuids = Array.from(
    new Set(
      ids
        .map((id) => id.trim())
        .filter((id) => USER_UUID_RE.test(id)),
    ),
  )
  if (uniqueValidUuids.length === 0) {
    return { id: { $in: [] } }
  }
  const pgUuidArrayLiteral = `{${uniqueValidUuids.join(',')}}`
  return {
    [raw((alias) => `${alias}."id" = ANY(?::uuid[])`, [pgUuidArrayLiteral])]: [],
  }
}

// UserRole carries no tenant/organization columns of its own, so the caller's scope has to be
// expressed as a predicate on the `user` relation — MikroORM compiles that into a database-side
// join against `users` with the scope predicates in the WHERE clause, keeping the link lookup
// bounded to the scope instead of every tenant holding the role.
function buildRoleLinkFilter(
  roleIdList: string[],
  userScope: UserListFilter[],
  candidateUserIds: Set<string> | null,
): UserListFilter {
  const scope = candidateUserIds
    ? [...userScope, buildUserIdListPredicate(Array.from(candidateUserIds))]
    : userScope
  return {
    role: { $in: roleIdList },
    deletedAt: null,
    user: scope.length > 1 ? { $and: scope } : scope[0],
  }
}

const routeMetadata = {
  GET: { requireAuth: true, requireFeatures: ['auth.users.list'] },
  POST: { requireAuth: true, requireFeatures: ['auth.users.create'] },
  PUT: { requireAuth: true, requireFeatures: ['auth.users.edit'] },
  DELETE: { requireAuth: true, requireFeatures: ['auth.users.delete'] },
}

export const metadata = routeMetadata

const crud = makeCrudRoute<CrudInput, CrudInput, Record<string, unknown>>({
  metadata: routeMetadata,
  orm: {
    entity: User,
    idField: 'id',
    orgField: null,
    tenantField: null,
    softDeleteField: 'deletedAt',
  },
  events: userCrudEvents,
  indexer: userCrudIndexer,
  actions: {
    create: {
      commandId: 'auth.users.create',
      schema: rawBodySchema,
      mapInput: async ({ parsed, ctx }) => {
        const auth = ctx.auth
        if (!auth?.sub) throw new CrudHttpError(401, { error: 'Unauthorized' })
        const organizationScope = ctx.organizationScope
          ?? (ctx.request
            ? await resolveOrganizationScopeForRequest({
                container: ctx.container,
                auth,
                request: ctx.request,
                tenantId: auth.tenantId ?? null,
              })
            : null)
        if (!organizationScope) {
          const { translate } = await resolveTranslations()
          throw new CrudHttpError(403, { error: translate('api.errors.forbidden', 'Forbidden') })
        }
        await assertAuthorizedWriteOrganizationScope(organizationScope)
        const effectiveOrganizationId = resolveWriteGrantOrganizationId(organizationScope, parsed.organizationId)
        await assertCanAssignRoles(parsed.roles, parsed, {
          auth,
          em: ctx.container.resolve('em') as EntityManager,
          rbacService: ctx.container.resolve('rbacService') as RbacService,
          organizationId: effectiveOrganizationId,
        })
        return parsed
      },
      response: ({ result }) => ({
        id: String(result.user.id),
        ...(result.warning ? { _warning: result.warning } : {}),
      }),
      status: 201,
    },
    update: {
      commandId: 'auth.users.update',
      schema: rawBodySchema,
      mapInput: async ({ parsed, ctx }) => {
        // Validate payload shape before any target lookup so malformed fields
        // return 400 uniformly for foreign-tenant and unknown user IDs.
        userUpdateSchema.passthrough().parse(parsed)
        const auth = ctx.auth
        if (!auth?.sub) throw new CrudHttpError(401, { error: 'Unauthorized' })
        const em = ctx.container.resolve('em') as EntityManager
        const rbacService = ctx.container.resolve('rbacService') as RbacService
        const organizationScope = ctx.organizationScope
          ?? (ctx.request
            ? await resolveOrganizationScopeForRequest({
                container: ctx.container,
                auth,
                request: ctx.request,
                tenantId: auth.tenantId ?? null,
              })
            : null)
        if (!organizationScope) {
          const { translate } = await resolveTranslations()
          throw new CrudHttpError(403, { error: translate('api.errors.forbidden', 'Forbidden') })
        }
        await assertAuthorizedWriteOrganizationScope(organizationScope)
        const effectiveOrganizationId = resolveWriteGrantOrganizationId(organizationScope, parsed.organizationId)
        const targetContext = {
          em,
          rbacService,
          actorUserId: auth.sub,
          tenantId: auth.tenantId ?? null,
          organizationId: effectiveOrganizationId,
        }
        if (typeof parsed.id === 'string' && parsed.id.length) {
          await assertActorCanAccessUserTarget({
            ...targetContext,
            targetUserId: parsed.id,
            organizationScope,
          })
          await assertActorCanModifySuperAdminUserTarget({ ...targetContext, targetUserId: parsed.id })
        }
        if (typeof parsed.organizationId === 'string' && parsed.organizationId.length) {
          const destinationState = await assertCanAssignUserDestination(ctx.request, parsed, {
            auth,
            container: ctx.container,
            em,
            rbacService,
            organizationId: effectiveOrganizationId,
            organizationScope,
          })
          if (destinationState === 'missing') {
            const { translate } = await resolveTranslations()
            throw new CrudHttpError(404, { error: translate('auth.users.errors.notFound', 'User not found') })
          }
          if (destinationState === 'unchanged') {
            await assertCanAssignRolesForUpdate(parsed, {
              auth,
              em,
              rbacService,
              organizationId: effectiveOrganizationId,
              organizationScope,
            })
          }
        } else {
          await assertCanAssignRolesForUpdate(parsed, {
            auth,
            em,
            rbacService,
            organizationId: effectiveOrganizationId,
            organizationScope,
          })
        }
        return parsed
      },
      response: () => ({ ok: true }),
    },
    delete: {
      commandId: 'auth.users.delete',
      mapInput: async ({ parsed, ctx }) => {
        const { translate } = await resolveTranslations()
        const input = resolveAuthDeleteInput(parsed, translate('auth.delete.errors.idRequired'), {
          invalid: translate('auth.delete.errors.invalidId'),
          conflicting: translate('auth.delete.errors.conflictingIds'),
        })
        if (!ctx.auth?.sub) throw new CrudHttpError(401, { error: translate('auth.delete.errors.unauthorized') })
        const organizationScope = ctx.organizationScope
        if (!organizationScope) throw new CrudHttpError(403, { error: translate('api.errors.forbidden') })
        await assertAuthorizedWriteOrganizationScope(organizationScope)
        const effectiveOrganizationId = resolveScopedOrganizationId(organizationScope)
        const targetContext = {
          em: ctx.container.resolve('em') as EntityManager,
          rbacService: ctx.container.resolve('rbacService') as RbacService,
          actorUserId: ctx.auth.sub,
          tenantId: ctx.auth.tenantId ?? null,
          organizationId: effectiveOrganizationId,
        }
        await assertActorCanAccessUserTarget({
          ...targetContext,
          targetUserId: input.id,
          organizationScope,
        })
        await assertActorCanModifySuperAdminUserTarget({ ...targetContext, targetUserId: input.id })
        return input
      },
      response: () => ({ ok: true }),
    },
  },
})

export async function GET(req: Request, routeCtx?: { auth?: AuthContext }) {
  const auth = routeCtx?.auth ?? await getAuthFromRequest(req)
  if (!auth) return NextResponse.json({ items: [], total: 0, totalPages: 1 })
  const url = new URL(req.url)
  const rawRoleIds = url.searchParams.getAll('roleId').filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
  // Accept both the repeated (`?ids=a&ids=b`) and comma-joined (`?ids=a,b`) spellings.
  const rawIds = url.searchParams.getAll('ids').join(',') || undefined
  const userIdFilter = resolveUserIdFilter(rawIds, url.searchParams.get('id'))
  const parsed = querySchema.safeParse({
    id: url.searchParams.get('id') || undefined,
    ids: rawIds,
    page: url.searchParams.get('page') || undefined,
    // A caller resolving a batch of ids wants all of them; without this the default page of 50
    // would silently truncate a 100-id lookup.
    pageSize: url.searchParams.get('pageSize')
      || (rawIds && userIdFilter.kind === 'ids' ? String(Math.min(userIdFilter.ids.length, MAX_USER_LOOKUP_IDS)) : undefined),
    search: url.searchParams.get('search') || undefined,
    name: url.searchParams.get('name') || undefined,
    organizationId: url.searchParams.get('organizationId') || undefined,
    scopeToActiveOrganization: parseBooleanFlag(url.searchParams.get('scopeToActiveOrganization') || undefined),
    isConfirmed: parseBooleanFlag(url.searchParams.get('isConfirmed') || undefined),
    roleIds: rawRoleIds.length ? rawRoleIds : undefined,
    format: normalizeExportFormat(url.searchParams.get('format')) ?? undefined,
    exportScope: url.searchParams.get('exportScope') || undefined,
    all: parseBooleanFlag(url.searchParams.get('all') || undefined),
    viewIds: url.searchParams.get('viewIds') ?? undefined,
    viewFields: url.searchParams.get('viewFields') ?? undefined,
  })
  if (!parsed.success) return NextResponse.json({ items: [], total: 0, totalPages: 1 })
  const container = await createRequestContainer()
  const em = (container.resolve('em') as EntityManager)
  const { id, page, pageSize, search, name, organizationId, scopeToActiveOrganization, isConfirmed, roleIds } = parsed.data
  const actorTenantId = auth.tenantId ? String(auth.tenantId) : null
  const selectedTenantId = getSelectedTenantFromRequest(req)
  const trimmedSelectedTenantId = typeof selectedTenantId === 'string' && selectedTenantId.trim().length > 0
    ? selectedTenantId.trim()
    : null
  const requestScope = await resolveOrganizationScopeForRequest({
    container,
    auth,
    request: req,
    tenantId: trimmedSelectedTenantId ?? actorTenantId,
  })
  const rejectedScopeResponse = await buildRejectedReadScopeResponse(requestScope, {
    requireValidSelection: scopeToActiveOrganization === true,
  })
  if (rejectedScopeResponse) return rejectedScopeResponse
  if (isExplicitlyEmptyOrganizationScope(requestScope)) {
    return NextResponse.json({ items: [], total: 0, totalPages: 1, isSuperAdmin: false })
  }
  const effectiveScopeTenantId = requestScope.tenantId ?? actorTenantId
  const effectiveScopeOrganizationId = resolveScopedOrganizationId(requestScope)
  let isSuperAdmin = auth.isSuperAdmin === true
  try {
    if (auth.sub) {
      const rbacService = container.resolve('rbacService') as RbacService
      const acl = await rbacService.loadAcl(auth.sub, {
        tenantId: effectiveScopeTenantId,
        organizationId: effectiveScopeOrganizationId,
      })
      isSuperAdmin = isSuperAdmin || !!acl?.isSuperAdmin
    }
  } catch (err) {
    logger.error('Failed to resolve rbac', { err })
    reportTelemetryError(err, { module: 'auth', code: 'auth.users_list_rbac_failed' })
  }
  const filters: any[] = [{ deletedAt: null }]
  let effectiveTenantId: string | null = null
  let effectiveOrganizationIds: string[] | null = null
  let effectiveSelectedOrganizationId: string | null = null
  const { format, exportScope, all, viewIds, viewFields } = parsed.data
  const exportFormat = format === 'json' && !exportScope && !all ? undefined : format
  const fullExport = !!exportFormat && (exportScope === 'full' || (!exportScope && all === true))
  let view: z.infer<typeof userExportViewSchema> | undefined
  if (exportFormat && !fullExport && (viewIds !== undefined || viewFields !== undefined)) {
    const snapshot = userExportViewSchema.safeParse({ viewIds: viewIds?.split(','), viewFields: viewFields?.split(',') })
    if (!snapshot.success || (!isSuperAdmin && snapshot.data.viewFields.includes('tenantName'))) {
      const { translate } = await resolveTranslations()
      return NextResponse.json({ error: translate('api.errors.badRequest') }, { status: 400 })
    }
    view = snapshot.data
  }
  const fields = view ? Array.from(new Set(view.viewFields)) : undefined
  const respond = async (items: Record<string, unknown>[] = [], total = 0) => {
    if (!exportFormat) {
      return NextResponse.json({ items, total, totalPages: Math.max(1, Math.ceil(total / pageSize)), isSuperAdmin })
    }
    let columns
    if (fields) {
      const { translate } = await resolveTranslations()
      columns = fields.map((field) => ({ field, header: translate(viewColumnLabels[field], toHeaderLabel(field)) }))
    } else {
      columns = ensureColumns(items.length ? items : [userListItemSchema.omit({ hasPassword: true }).shape])
    }
    const serialized = serializeExport({ columns, rows: items }, exportFormat)
    const filename = defaultExportFilename(fullExport ? 'users_full' : 'users', exportFormat)
    await logDataExport({
      container,
      auth: { ...auth, orgId: effectiveSelectedOrganizationId ?? null },
      tenantId: effectiveTenantId ?? actorTenantId,
      organizationId: effectiveSelectedOrganizationId,
      resourceKind: 'auth.user',
      format: exportFormat,
      scope: fullExport ? 'full' : 'page',
      rowCount: items.length,
      filtered: Boolean(id || rawIds || search || name || organizationId || scopeToActiveOrganization || typeof isConfirmed === 'boolean' || roleIds?.length),
    })
    return new Response(serialized.body, {
      headers: {
        'content-type': serialized.contentType,
        'content-disposition': `attachment; filename="${filename}"`,
        'cache-control': 'private, no-store',
      },
    })
  }
  if (userIdFilter.kind === 'none') return respond()
  let usesSelectedTenantScope = false
  if (!isSuperAdmin) {
    if (!actorTenantId) {
      return respond()
    }
    effectiveTenantId = actorTenantId
    const superAdminUserIds = await listSuperAdminUserIds(em, actorTenantId)
    if (superAdminUserIds.size) {
      filters.push({ id: { $nin: Array.from(superAdminUserIds) as any } })
    }
    // Only explicit JSON staff-reference lookups can use tenant-wide visibility.
    if (exportFormat || userIdFilter.kind !== 'ids') {
      effectiveSelectedOrganizationId = requestScope.selectedId
      if (Array.isArray(requestScope.filterIds)) {
        if (requestScope.filterIds.length === 0) {
          return respond()
        }
        effectiveOrganizationIds = requestScope.filterIds
      } else if (Array.isArray(requestScope.allowedIds)) {
        if (requestScope.allowedIds.length === 0) {
          return respond()
        }
        effectiveOrganizationIds = requestScope.allowedIds
      }
    }
  } else if (trimmedSelectedTenantId) {
    if (!requestScope.tenantId) {
      return respond()
    }
    effectiveTenantId = requestScope.tenantId
    effectiveSelectedOrganizationId = requestScope.selectedId
    usesSelectedTenantScope = true
    if (Array.isArray(requestScope.filterIds)) {
      if (requestScope.filterIds.length === 0) {
        return respond()
      }
      effectiveOrganizationIds = requestScope.filterIds
    }
  }
  if (effectiveTenantId) {
    filters.push({ tenantId: effectiveTenantId })
  }
  if (effectiveOrganizationIds) {
    filters.push({ organizationId: { $in: effectiveOrganizationIds as any } })
  }
  const scopeOrganizationId = usesSelectedTenantScope
    ? effectiveSelectedOrganizationId
    : (requestScope.selectedId ?? (effectiveOrganizationIds?.length === 1 ? effectiveOrganizationIds[0] : null))
  const rawActorTenantId = (auth as { actorTenantId?: unknown }).actorTenantId
  const actorHomeTenantId = 'actorTenantId' in auth
    ? (typeof rawActorTenantId === 'string' && rawActorTenantId.trim().length > 0
        ? rawActorTenantId.trim()
        : null)
    : actorTenantId
  const superAdminOnHomeTenant = isSuperAdmin
    && (!effectiveTenantId || effectiveTenantId === actorHomeTenantId)
  // Superadmins keep their active organization synced on auth.orgId via applySuperAdminScope
  // (null when __all__ is chosen), whereas non-superadmins require an explicit selected
  // organization or a single authorized organization so raw home auth.orgId or an arbitrary
  // first entry from a multi-organization scope is never used as the active organization.
  const singleAuthorizedOrganizationId = requestScope.selectedId
    ?? (Array.isArray(requestScope.filterIds) && requestScope.filterIds.length === 1
      ? requestScope.filterIds[0] ?? null
      : Array.isArray(requestScope.allowedIds) && requestScope.allowedIds.length === 1
        ? requestScope.allowedIds[0] ?? null
        : null)
  const activeOrganizationId = isSuperAdmin
    ? (requestScope.selectedId ?? (superAdminOnHomeTenant && auth.orgId ? String(auth.orgId) : null))
    : singleAuthorizedOrganizationId
  if (organizationId) filters.push({ organizationId })
  // Recipient/assignee pickers scope to the caller's authorized active organization so they never
  // suggest users outside it.
  if (scopeToActiveOrganization) filters.push({ organizationId: activeOrganizationId })
  if (typeof isConfirmed === 'boolean') filters.push({ isConfirmed })
  const searchTokenOrganizationScope = resolveAuthorizedSearchTokenOrganizationScope({
    effectiveOrganizationIds,
    organizationId,
    scopeToActiveOrganization,
    activeOrganizationId,
  })
  const trimmedName = typeof name === 'string' ? name.trim() : ''
  if (trimmedName) {
    const searchPattern = `%${escapeLikePattern(trimmedName)}%`
    const displayNameFilters: UserListFilter[] = [{ name: { $ilike: searchPattern } }]
    const nameTokenScope: string | null | undefined = isSuperAdmin ? (effectiveTenantId ?? undefined) : auth.tenantId ?? null
    const matchedDisplayNameIds = await findUserIdsBySearchTokens(
      em,
      E.auth.user,
      trimmedName,
      { tenantId: nameTokenScope, ...searchTokenOrganizationScope },
      'name',
      resolveSearchTokenKeyDepsFromContainer(container),
    )
    if (matchedDisplayNameIds && matchedDisplayNameIds.length) {
      displayNameFilters.push(buildUserIdListPredicate(matchedDisplayNameIds))
    }
    filters.push(displayNameFilters.length > 1 ? { $or: displayNameFilters } : displayNameFilters[0])
  }
  // `?id=` and `?ids=` are already intersected by resolveUserIdFilter.
  let idFilter: Set<string> | null = userIdFilter.kind === 'ids' ? new Set(userIdFilter.ids) : null
  if (Array.isArray(roleIds) && roleIds.length > 0) {
    const uniqueRoleIds = Array.from(new Set(roleIds))
    const linksForRoles = await em.find(
      UserRole,
      buildRoleLinkFilter(uniqueRoleIds, filters, idFilter) as any,
    )
    const roleUserIds = new Set<string>()
    for (const link of linksForRoles) {
      const uid = String((link as any).user?.id || (link as any).user || '')
      if (uid) roleUserIds.add(uid)
    }
    if (roleUserIds.size === 0) return respond()
    if (idFilter) {
      // buildRoleLinkFilter already constrains the lookup to `user.id IN idFilter`, so this
      // intersection is enforced database-side; the loop stays as an application-level backstop
      // so the `?id=` + `?roleId=` contract does not depend on that predicate alone.
      for (const uid of Array.from(idFilter)) {
        if (!roleUserIds.has(uid)) idFilter.delete(uid)
      }
    } else {
      idFilter = roleUserIds
    }
    if (!idFilter || idFilter.size === 0) return respond()
  }
  const trimmedSearch = typeof search === 'string' ? search.trim() : ''
  if (trimmedSearch) {
    // Email is encrypted at rest, so plaintext search must go through search_tokens.
    const tenantScope: string | null | undefined = isSuperAdmin ? (effectiveTenantId ?? undefined) : auth.tenantId ?? null
    const searchFilters: any[] = []

    const tokenMatch = await findEntityIdsBySearchTokens({
      db: em.getKysely<SearchTokenDatabase>(),
      entityType: E.auth.user,
      query: trimmedSearch,
      scope: { tenantId: tenantScope, ...searchTokenOrganizationScope },
      keyDeps: resolveSearchTokenKeyDepsFromContainer(container),
    })
    if (tokenMatch.matched && tokenMatch.ids.length) {
      searchFilters.push(buildUserIdListPredicate(tokenMatch.ids))
    }

    const searchPattern = `%${escapeLikePattern(trimmedSearch)}%`
    if (!tokenMatch.matched && tokenMatch.reason === 'search-disabled' && !isTenantDataEncryptionEnabled()) {
      searchFilters.push({ email: { $ilike: searchPattern } })
      searchFilters.push({ name: { $ilike: searchPattern } })
    }
    const organizationSearchFilters: any[] = [
      { deletedAt: null },
      { name: { $ilike: searchPattern } },
    ]
    if (tenantScope) {
      organizationSearchFilters.push({ tenant: tenantScope })
    }
    const matchingOrganizations = await em.find(
      Organization,
      organizationSearchFilters.length > 1 ? { $and: organizationSearchFilters } : organizationSearchFilters[0],
    )
    const matchingOrganizationIds = matchingOrganizations
      .map((org) => (org?.id ? String(org.id) : null))
      .filter((orgId): orgId is string => typeof orgId === 'string' && orgId.length > 0)
    if (matchingOrganizationIds.length) {
      searchFilters.push({ organizationId: { $in: matchingOrganizationIds as any } })
    }

    const roleSearchFilters: any[] = [
      { deletedAt: null },
      { name: { $ilike: searchPattern } },
    ]
    if (tenantScope) {
      roleSearchFilters.push({ $or: [{ tenantId: tenantScope }, { tenantId: null }] })
    }
    const matchingRoles = await em.find(
      Role,
      roleSearchFilters.length > 1 ? { $and: roleSearchFilters } : roleSearchFilters[0],
    )
    const matchingRoleIds = matchingRoles
      .map((role) => (role?.id ? String(role.id) : null))
      .filter((roleId): roleId is string => typeof roleId === 'string' && roleId.length > 0)
    if (matchingRoleIds.length) {
      const roleSearchLinks = await em.find(
        UserRole,
        buildRoleLinkFilter(matchingRoleIds, filters, idFilter) as any,
      )
      const matchingRoleUserIds = Array.from(new Set(
        roleSearchLinks
          .map((link) => {
            const userRef = (link as any).user
            const userId = userRef?.id ?? userRef
            return userId ? String(userId) : null
          })
          .filter((userId): userId is string => typeof userId === 'string' && userId.length > 0),
      ))
      if (matchingRoleUserIds.length) {
        searchFilters.push(buildUserIdListPredicate(matchingRoleUserIds))
      }
    }

    if (!searchFilters.length) {
      return respond()
    }

    filters.push(searchFilters.length > 1 ? { $or: searchFilters } : searchFilters[0])
  }
  // `?id=` has no separate path: resolveUserIdFilter folds it into `idFilter`, and a `kind: 'none'`
  // outcome already returned above, so `idFilter` is null only when neither param was supplied.
  if (idFilter && idFilter.size) {
    filters.push(buildUserIdListPredicate(Array.from(idFilter)))
  }
  const where = filters.length > 1 ? { $and: filters } : filters[0]
  const scope = { tenantId: effectiveTenantId, organizationId: scopeOrganizationId }
  const limit = fullExport ? 100 : pageSize
  const [rows, count] = await findAndCountWithDecryption(
    em,
    User,
    where,
    { limit, offset: fullExport ? 0 : (page - 1) * pageSize, orderBy: { id: 'ASC' } },
    scope,
  )
  const exportMaxPages = 1000
  if (fullExport && count > limit * exportMaxPages) {
    throw new Error(`[internal] export exceeded ${exportMaxPages} pages; refusing to return a partial export`)
  }
  const options = { actorTenantId, effectiveTenantId, scopeOrganizationId, includePasswordStatus: !!id && !exportFormat }
  let visibleRows = rows
  if (view) {
    const byId = new Map(rows.map((row) => [row.id, row]))
    visibleRows = Array.from(new Set(view.viewIds)).flatMap((userId) => byId.get(userId) ?? [])
  }
  const items = await buildUserListItems(em, visibleRows, options)
  let cursor = rows.at(-1)?.id
  let exportPages = 1
  while (fullExport && cursor && items.length < count) {
    if (exportPages >= exportMaxPages) {
      throw new Error(`[internal] export exceeded ${exportMaxPages} pages; refusing to return a partial export`)
    }
    exportPages += 1
    const next = await findWithDecryption(
      em,
      User,
      { $and: [where, { id: { $gt: cursor } }] },
      { limit: Math.min(limit, count - items.length), orderBy: { id: 'ASC' } },
      scope,
    )
    if (!next.length) break
    items.push(...await buildUserListItems(em, next, options))
    cursor = next.at(-1)?.id
  }
  await logCrudAccess({
    container,
    auth: { ...auth, orgId: effectiveSelectedOrganizationId ?? null },
    request: req,
    items,
    fields,
    idField: 'id',
    resourceKind: 'auth.user',
    organizationId: effectiveSelectedOrganizationId,
    tenantId: effectiveTenantId ?? auth.tenantId ?? null,
    query: parsed.data,
    accessType: id ? 'read:item' : undefined,
  })
  return respond(items, count)
}

async function buildUserListItems(
  em: EntityManager,
  rows: User[],
  { actorTenantId, effectiveTenantId, scopeOrganizationId, includePasswordStatus }: {
    actorTenantId: string | null
    effectiveTenantId: string | null
    scopeOrganizationId: string | null
    includePasswordStatus: boolean
  },
) {
  const userIds = rows.map((user) => user.id)
  const links = userIds.length
    ? await findWithDecryption(
        em,
        UserRole,
        { user: { $in: userIds }, deletedAt: null },
        { populate: ['role'] },
        {
          tenantId: effectiveTenantId,
          organizationId: scopeOrganizationId,
        },
      )
    : []
  const roleMap: Record<string, string[]> = {}
  const roleIdMap: Record<string, string[]> = {}
  for (const link of links) {
    const uid = String(link.user?.id || link.user)
    const rname = String(link.role?.name || '')
    const rid = String(link.role?.id ?? '')
    if (!roleMap[uid]) roleMap[uid] = []
    if (!roleIdMap[uid]) roleIdMap[uid] = []
    if (rname) roleMap[uid].push(rname)
    if (rid) roleIdMap[uid].push(rid)
  }
  const orgIds = rows
    .map((user) => (user.organizationId ? String(user.organizationId) : null))
    .filter((id): id is string => !!id)
  const uniqueOrgIds = Array.from(new Set(orgIds))
  let orgMap: Record<string, string> = {}
  if (uniqueOrgIds.length) {
    const organizations = await em.find(
      Organization,
      { id: { $in: uniqueOrgIds }, deletedAt: null },
    )
    orgMap = organizations.reduce<Record<string, string>>((acc, org) => {
      const orgId = org?.id ? String(org.id) : null
      if (!orgId) return acc
      const rawName = org?.name
      const orgName = typeof rawName === 'string' && rawName.length > 0 ? rawName : orgId
      acc[orgId] = orgName
      return acc
    }, {})
  }
  const tenantIds = rows
    .map((user) => (user.tenantId ? String(user.tenantId) : null))
    .filter((id): id is string => !!id)
  const uniqueTenantIds = Array.from(new Set(tenantIds))
  let tenantMap: Record<string, string> = {}
  if (uniqueTenantIds.length) {
    const tenants = await em.find(
      Tenant,
      { id: { $in: uniqueTenantIds }, deletedAt: null },
    )
    tenantMap = tenants.reduce<Record<string, string>>((acc, tenant) => {
      const tenantId = tenant?.id ? String(tenant.id) : null
      if (!tenantId) return acc
      const rawName = tenant?.name
      const tenantName = typeof rawName === 'string' && rawName.length > 0 ? rawName : tenantId
      acc[tenantId] = tenantName
      return acc
    }, {})
  }
  const tenantByUser: Record<string, string | null> = {}
  const organizationByUser: Record<string, string | null> = {}
  for (const user of rows) {
    const uid = String(user.id)
    tenantByUser[uid] = user.tenantId ? String(user.tenantId) : null
    organizationByUser[uid] = user.organizationId ? String(user.organizationId) : null
  }
  const cfByUser = userIds.length
    ? await loadCustomFieldValues({
        em,
        entityId: E.auth.user,
        recordIds: userIds.map(String),
        tenantIdByRecord: tenantByUser,
        organizationIdByRecord: organizationByUser,
        tenantFallbacks: effectiveTenantId ? [effectiveTenantId] : actorTenantId ? [actorTenantId] : [],
      })
    : {}

  return rows.map((user) => {
    const uid = String(user.id)
    const orgId = user.organizationId ? String(user.organizationId) : null
    return {
      id: uid,
      email: String(user.email),
      name: user.name ? String(user.name) : null,
      organizationId: orgId,
      organizationName: orgId ? orgMap[orgId] ?? orgId : null,
      tenantId: user.tenantId ? String(user.tenantId) : null,
      tenantName: user.tenantId ? tenantMap[String(user.tenantId)] ?? String(user.tenantId) : null,
      roles: roleMap[uid] || [],
      roleIds: roleIdMap[uid] || [],
      ...(includePasswordStatus ? { hasPassword: !!user.passwordHash } : {}),
      isConfirmed: user.isConfirmed !== false,
      updatedAt: user.updatedAt instanceof Date ? user.updatedAt.toISOString() : null,
      ...(cfByUser[uid] || {}),
    }
  })
}

export const POST = async (req: Request) => {
  return crud.POST(req)
}

export const PUT = async (req: Request) => {
  return crud.PUT(req)
}

export const DELETE = crud.DELETE

function resolveAuthorizedSearchTokenOrganizationScope(params: {
  effectiveOrganizationIds: string[] | null
  organizationId: string | undefined
  scopeToActiveOrganization: boolean | undefined
  activeOrganizationId: string | null
}): Pick<SearchTokenScope, 'organizationId' | 'organizationIds'> {
  const { effectiveOrganizationIds, organizationId, scopeToActiveOrganization, activeOrganizationId } = params
  let exactOrg: string | null | undefined
  if (organizationId) {
    exactOrg = organizationId
  }
  if (scopeToActiveOrganization) {
    if (exactOrg !== undefined && exactOrg !== activeOrganizationId) {
      return { organizationIds: [] }
    }
    exactOrg = activeOrganizationId
  }
  if (exactOrg !== undefined) {
    if (effectiveOrganizationIds) {
      if (exactOrg === null || !effectiveOrganizationIds.includes(exactOrg)) {
        return { organizationIds: [] }
      }
    }
    return { organizationId: exactOrg }
  }
  if (effectiveOrganizationIds) {
    return { organizationIds: effectiveOrganizationIds }
  }
  return {}
}

async function findUserIdsBySearchTokens(
  em: EntityManager,
  entityType: string,
  search: string,
  scope: SearchTokenScope,
  field?: string,
  keyDeps?: SearchTokenKeyDeps,
): Promise<string[] | null> {
  return findEntityIdsBySearchTokensCompat({
    db: em.getKysely<SearchTokenDatabase>(),
    entityType,
    query: search,
    fields: field ? [field] : undefined,
    scope,
    keyDeps,
  })
}

async function assertCanAssignRoles(
  roles: unknown,
  payload: Record<string, unknown>,
  deps: {
    auth: NonNullable<AuthContext>
    em: EntityManager
    rbacService: RbacService
    organizationId: string | null
  },
) {
  if (!Array.isArray(roles)) return
  const tenantId = await resolveTargetTenantIdForRoleGrant(deps.em, payload, deps.auth.tenantId ?? null)
  await assertActorCanGrantRoleTokens({
    em: deps.em,
    rbacService: deps.rbacService,
    actorUserId: deps.auth.sub,
    tenantId,
    organizationId: deps.organizationId,
    roleTokens: roles,
  })
}

async function assertCanAssignRolesForUpdate(
  payload: Record<string, unknown>,
  deps: {
    auth: NonNullable<AuthContext>
    em: EntityManager
    rbacService: RbacService
    organizationId: string | null
    organizationScope: OrganizationScope
  },
) {
  if (!Array.isArray(payload.roles)) return
  const targetUserId = typeof payload.id === 'string' ? payload.id : null
  let targetUserOrganizationId: string | null = null
  if (targetUserId) {
    const targetUser = await findOneWithDecryption(
      deps.em,
      User,
      { id: targetUserId, deletedAt: null },
      {},
      { tenantId: null, organizationId: null },
    )
    if (!targetUser) {
      const { translate } = await resolveTranslations()
      throw new CrudHttpError(404, { error: translate('auth.users.errors.notFound', 'User not found') })
    }
    targetUserOrganizationId = targetUser.organizationId ? String(targetUser.organizationId) : null
  }
  const grantOrganizationId = !deps.organizationScope.selectedId
    && typeof payload.organizationId !== 'string'
    && targetUserOrganizationId
    ? resolveWriteGrantOrganizationId(deps.organizationScope, targetUserOrganizationId)
    : deps.organizationId
  const tenantId = await resolveTargetTenantIdForRoleGrant(deps.em, payload, deps.auth.tenantId ?? null)
  await assertActorCanGrantRoleTokens({
    em: deps.em,
    rbacService: deps.rbacService,
    actorUserId: deps.auth.sub,
    tenantId,
    organizationId: grantOrganizationId,
    roleTokens: payload.roles,
  })
}

async function assertCanAssignUserDestination(
  req: Request | undefined,
  payload: Record<string, unknown>,
  deps: {
    auth: NonNullable<AuthContext>
    container: Awaited<ReturnType<typeof createRequestContainer>>
    em: EntityManager
    rbacService: RbacService
    organizationId: string | null
    organizationScope: OrganizationScope
  },
): Promise<'changed' | 'unchanged' | 'missing'> {
  const organizationId = typeof payload.organizationId === 'string' ? payload.organizationId : null
  const targetUserId = typeof payload.id === 'string' ? payload.id : null
  if (!organizationId || !targetUserId) return 'unchanged'

  const { auth, container, em, rbacService } = deps
  const targetUser = await findOneWithDecryption(
    em,
    User,
    { id: targetUserId, deletedAt: null },
    {},
    { tenantId: null, organizationId: null },
  )
  if (!targetUser) return 'missing'
  const organization = await findOneWithDecryption(
    em,
    Organization,
    { id: organizationId },
    { populate: ['tenant'] },
    { tenantId: null, organizationId },
  )
  if (!organization) return throwUserDestinationOrganizationNotFound(400)
  const destinationTenantId = organization.tenant?.id ? String(organization.tenant.id) : null
  if (!destinationTenantId) return throwUserDestinationOrganizationNotFound(400)
  const currentOrganizationId = targetUser.organizationId ? String(targetUser.organizationId) : null
  const currentTenantId = targetUser.tenantId ? String(targetUser.tenantId) : null
  if (currentOrganizationId === organizationId && currentTenantId === destinationTenantId) {
    return 'unchanged'
  }
  const roles = await resolveUserDestinationRoles({
    em,
    targetUserId,
    destinationTenantId,
    roleTokens: payload.roles,
  })
  const destinationScope = deps.organizationScope.tenantId === destinationTenantId || auth.isSuperAdmin !== true || !req
    ? deps.organizationScope
    : await resolveOrganizationScopeForRequest({
        container,
        auth,
        request: req,
        tenantId: destinationTenantId,
      })
  await assertActorCanAssignUserDestination({
    em,
    rbacService,
    actorUserId: auth.sub,
    actorIsSuperAdmin: auth.isSuperAdmin === true,
    tenantId: auth.tenantId ?? null,
    organizationId: deps.organizationId,
    allowedOrganizationIds: destinationScope.allowedIds,
    destinationTenantId,
    destinationOrganizationId: organizationId,
    roles,
  })
  return 'changed'
}

async function resolveTargetTenantIdForRoleGrant(
  em: EntityManager,
  payload: Record<string, unknown>,
  fallbackTenantId: string | null,
): Promise<string | null> {
  const organizationId = typeof payload.organizationId === 'string' ? payload.organizationId : null
  if (organizationId) {
    const organization = await findOneWithDecryption(
      em,
      Organization,
      { id: organizationId },
      { populate: ['tenant'] },
      { tenantId: null, organizationId },
    )
    return organization?.tenant?.id ? String(organization.tenant.id) : fallbackTenantId
  }

  const userId = typeof payload.id === 'string' ? payload.id : null
  if (userId) {
    const user = await findOneWithDecryption(
      em,
      User,
      { id: userId, deletedAt: null },
      {},
      { tenantId: null, organizationId: null },
    )
    return user?.tenantId ? String(user.tenantId) : fallbackTenantId
  }

  return fallbackTenantId
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Authentication & Accounts',
  summary: 'User management',
  methods: {
    GET: {
      summary: 'List users',
      description:
        'Non-superadmins with auth.users.list browse users in the selected organization and its descendants, bounded by their tenant and organization visibility, excluding superadmin accounts. Selecting all organizations remains bounded by organization visibility. Explicit id/ids lookups retain tenant-wide staff-reference visibility, excluding superadmin accounts. Directory visibility does not grant access to organization-owned records. Super administrators may scope the response via the topbar tenant and organization selection; without a selected tenant, their list can span tenants. Search matches email, organization name, and role name. Pass organizationId for an exact organization filter, or scopeToActiveOrganization=1 to restrict results to the caller\'s exact active organization (used by recipient/assignee pickers); when the caller has no active organization, this selects only users with no organization. Pass isConfirmed=true to restrict results to active staff accounts (or isConfirmed=false for deactivated accounts). Both filters apply when supplied together. These optional list filters further narrow the effective scope. Pass ids=<uuid>,<uuid> (max 100) to resolve a known set of users in one request, for example to label a list of foreign keys; it intersects with id and roleId, and a supplied ids value that contains no valid identifier matches nothing.',
      query: querySchema,
      responses: [
        { status: 200, description: 'User collection or an export attachment. Exports follow the selected organization even with id or ids. View exports can include visible fields and row IDs in display order.', schema: userListResponseSchema },
      ],
      errors: [
        { status: 400, description: 'Invalid export view', schema: errorResponseSchema },
        { status: 403, description: 'Forbidden', schema: errorResponseSchema },
        { status: 422, description: 'Selected organization is unavailable when scoping to the active organization', schema: errorResponseSchema },
      ],
    },
    POST: {
      summary: 'Create user',
      description: 'Creates a new confirmed user within the specified organization, optional display name, and optional roles. The organization must be within the caller\'s descendant-expanded organization scope, whether or not roles are sent, and the roles must belong to its tenant and be grantable by the caller.',
      requestBody: {
        contentType: 'application/json',
        schema: userCreateSchema,
      },
      responses: [
        {
          status: 201,
          description: 'User created',
          schema: z.object({ id: z.string().uuid() }),
        },
      ],
      errors: [
        { status: 400, description: 'Invalid payload or duplicate email', schema: errorResponseSchema },
        { status: 401, description: 'Unauthorized', schema: errorResponseSchema },
        { status: 403, description: 'Attempted to assign privileged roles, or the organization is outside the caller\'s organization scope', schema: errorResponseSchema },
        { status: 422, description: 'Selected organization is unavailable', schema: errorResponseSchema },
      ],
    },
    PUT: {
      summary: 'Update user',
      description:
        'Updates profile fields including display name, organization assignment, credentials, or role memberships. A destination organization must be within the caller\'s descendant-expanded organization scope. Retained and newly assigned roles must belong to the destination tenant and be grantable by the caller. Setting isConfirmed=false deactivates the account: the user can no longer sign in and every active session is revoked; isConfirmed=true reactivates it. A tenant cannot drop below a protected role\'s minimum active holder count, so revoking the role from, deactivating, moving, or deleting the last active administrator is rejected.',
      requestBody: {
        contentType: 'application/json',
        schema: userUpdateSchema,
      },
      responses: [
        { status: 200, description: 'User updated', schema: okResponseSchema },
      ],
      errors: [
        { status: 400, description: 'Invalid payload, duplicate email, or the update would remove the last active holder of a protected role', schema: errorResponseSchema },
        { status: 401, description: 'Unauthorized', schema: errorResponseSchema },
        { status: 403, description: 'Destination organization is outside caller scope, or a retained or assigned role is not grantable', schema: errorResponseSchema },
        { status: 404, description: 'User or destination organization not found in the caller tenant scope', schema: errorResponseSchema },
        { status: 422, description: 'Selected organization is unavailable', schema: errorResponseSchema },
      ],
    },
    DELETE: {
      summary: 'Delete user',
      description: 'Deletes a user by identifier. Accepts a query ID, a JSON body ID, or matching IDs in both; conflicting or invalid IDs return HTTP 400. Rejected when the target is the last active holder of a protected role in the tenant. Undo support is provided via the command bus.',
      query: z.object({ id: z.string().uuid().describe('User identifier (also accepted in the JSON request body)') }),
      responses: [
        { status: 200, description: 'User deleted', schema: okResponseSchema },
      ],
      errors: [
        { status: 400, description: 'Missing, invalid or conflicting target IDs; user cannot be deleted, or is the last active holder of a protected role', schema: errorResponseSchema },
        { status: 401, description: 'Unauthorized', schema: errorResponseSchema },
        { status: 403, description: 'Forbidden', schema: errorResponseSchema },
        { status: 404, description: 'User not found', schema: errorResponseSchema },
        { status: 422, description: 'Selected organization is unavailable', schema: errorResponseSchema },
      ],
    },
  },
}
