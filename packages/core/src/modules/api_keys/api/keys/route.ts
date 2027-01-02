import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import type { EntityManager, FilterQuery } from '@mikro-orm/postgresql'
import { makeCrudRoute } from '@open-mercato/shared/lib/crud/factory'
import type { CrudCtx } from '@open-mercato/shared/lib/crud/factory'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { Role, User } from '@open-mercato/core/modules/auth/data/entities'
import { Organization } from '@open-mercato/core/modules/directory/data/entities'
import { ApiKey } from '../../data/entities'
import { createApiKeySchema } from '../../data/validators'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { enforceTenantSelection, resolveIsSuperAdmin } from '@open-mercato/core/modules/auth/lib/tenantAccess'
import { escapeLikePattern } from '@open-mercato/shared/lib/db/escapeLikePattern'
import { assertActorCanGrantRoles } from '@open-mercato/core/modules/auth/lib/grantChecks'
import { isOrganizationAccessAllowed } from '@open-mercato/shared/lib/auth/organizationAccess'
import { isExplicitlyEmptyOrganizationScope } from '@open-mercato/shared/lib/auth/organizationScope'
import { isSelectionRejectedByFeatureScope } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { SELECTED_ORGANIZATION_COOKIE } from '@open-mercato/shared/lib/scope/cookies'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type { CreateApiKeyCommandInput } from '../../commands/keys'

const listQuerySchema = z.object({
  page: z.string().optional(),
  pageSize: z.string().optional(),
  search: z.string().optional(),
})

const apiKeyRoleSchema = z.object({
  id: z.string().describe('Role identifier or alias assigned to the key'),
  name: z.string().nullable().describe('Display name of the mapped role, if available'),
})

const apiKeyListItemSchema = z.object({
  id: z.string().describe('API key identifier'),
  name: z.string().describe('Friendly label used to identify the key'),
  description: z.string().nullable().describe('Optional free-form description'),
  keyPrefix: z.string().describe('Public prefix exposed to clients'),
  organizationId: z.string().uuid().nullable().describe('Organization scope of the key'),
  organizationName: z.string().nullable().describe('Resolved organization display name'),
  createdAt: z.string().describe('Creation timestamp (ISO 8601)'),
  updatedAt: z.string().nullable().optional().describe('Version for deletion, initially the creation time (ISO 8601)'),
  lastUsedAt: z.string().nullable().describe('Last time the key was observed in use (ISO 8601)'),
  expiresAt: z.string().nullable().describe('When the key expires (ISO 8601)'),
  roles: z.array(apiKeyRoleSchema).describe('Effective roles applied when this key authenticates'),
})

const apiKeyCollectionResponseSchema = z.object({
  items: z.array(apiKeyListItemSchema),
  total: z.number().int().nonnegative(),
  page: z.number().int().positive(),
  pageSize: z.number().int().positive(),
  totalPages: z.number().int().nonnegative(),
})

const apiKeyCreateResponseSchema = z.object({
  id: z.string().describe('Newly created API key identifier'),
  name: z.string(),
  keyPrefix: z.string(),
  secret: z.string().describe('Full API key value. Shown once for secure persistence.').optional(),
  tenantId: z.string().uuid().nullable(),
  organizationId: z.string().uuid().nullable(),
  roles: z.array(apiKeyRoleSchema),
})

const deleteResponseSchema = z.object({
  success: z.literal(true),
})

const errorSchema = z.object({
  error: z.string(),
})

function json(payload: unknown, init: ResponseInit = { status: 200 }) {
  return new Response(JSON.stringify(payload), {
    ...init,
    headers: { 'content-type': 'application/json', ...(init.headers || {}) },
  })
}

function normalizeOrganizationId(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed.toLowerCase() : null
}

function assertValidOrganizationSelection(
  ctx: CrudCtx,
  translate: (key: string, fallback?: string) => string,
  options: { clearCookieOnReject?: boolean } = {},
): void {
  const scope = ctx.organizationScope
  if (!scope?.selectionRejected) return
  if (typeof isSelectionRejectedByFeatureScope === 'function' && isSelectionRejectedByFeatureScope(scope)) {
    throw json({ error: translate('api.errors.forbidden', 'Forbidden') }, { status: 403 })
  }
  const headers = options.clearCookieOnReject
    ? { 'set-cookie': `${SELECTED_ORGANIZATION_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax` }
    : undefined
  throw json(
    {
      error: translate(
        'api.errors.organizationSelectionInvalid',
        'Your selected organization is no longer available. Please re-select an organization and try again.',
      ),
      code: 'organization_selection_invalid',
    },
    { status: 422, headers },
  )
}

async function prepareCreateCommandInput(
  input: z.infer<typeof createApiKeySchema>,
  ctx: CrudCtx,
): Promise<CreateApiKeyCommandInput> {
  const auth = ctx.auth
  const { translate } = await resolveTranslations()
  if (!auth?.tenantId) {
    throw json({ error: translate('api_keys.errors.tenantRequired', 'Tenant context required') }, { status: 400 })
  }
  assertValidOrganizationSelection(ctx, translate)

  const requestedTenant = Object.prototype.hasOwnProperty.call(input, 'tenantId')
    ? input.tenantId
    : auth.tenantId
  const targetTenantId = await enforceTenantSelection(ctx, requestedTenant)
  if (!targetTenantId) {
    const message = translate('api_keys.errors.tenantMustMatchCreator')
    throw json({ error: message, fieldErrors: { tenantId: message } }, { status: 400 })
  }
  const em = ctx.container.resolve('em') as EntityManager
  const normalizedTargetTenantId = targetTenantId.toLowerCase()
  const creator = await findOneWithDecryption(
    em,
    User,
    { id: auth.sub, tenantId: normalizedTargetTenantId, deletedAt: null },
    { fields: ['tenantId', 'organizationId'] },
    { tenantId: normalizedTargetTenantId, organizationId: null },
  )
  if (!creator || creator.tenantId?.toLowerCase() !== normalizedTargetTenantId) {
    const message = translate('api_keys.errors.tenantMustMatchCreator')
    throw json({ error: message, fieldErrors: { tenantId: message } }, { status: 400 })
  }

  const scope = ctx.organizationScope ?? null
  const allowedIds = scope ? scope.allowedIds : []
  const normalizedAllowedIds = Array.isArray(allowedIds)
    ? allowedIds.map((id) => id.toLowerCase())
    : allowedIds
  const isSuperAdmin = await resolveIsSuperAdmin(ctx)
  const hasExplicitOrganizationId = Object.prototype.hasOwnProperty.call(input, 'organizationId')
  const fallbackOrganizationId = scope && scope.selectedId !== undefined
    ? scope.selectedId
    : (ctx.selectedOrganizationId ?? null)
  const organizationId = normalizeOrganizationId(
    hasExplicitOrganizationId ? (input.organizationId ?? null) : fallbackOrganizationId,
  )
  if (
    (!isSuperAdmin && isExplicitlyEmptyOrganizationScope(scope))
    || !isOrganizationAccessAllowed({
      isSuperAdmin,
      allowedOrganizationIds: normalizedAllowedIds,
      targetOrganizationId: organizationId,
    })
  ) {
    throw json({ error: translate('api_keys.errors.organizationOutOfScope', 'Organization out of scope') }, { status: 403 })
  }
  if (organizationId && creator.organizationId?.toLowerCase() !== organizationId) {
    const message = translate('api_keys.errors.organizationMustMatchCreator')
    throw json({ error: message, fieldErrors: { organizationId: message } }, { status: 400 })
  }

  const roleTokens = input.roles.filter((value) => value.trim().length > 0)
  const roleEntities: Role[] = []
  for (const token of roleTokens) {
    const value = token.trim()
    let role: Role | null = null
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) {
      role = await em.findOne(Role, { id: value, deletedAt: null })
    }
    if (!role) {
      const candidates = await em.find(Role, {
        name: value,
        deletedAt: null,
        $or: [{ tenantId: normalizedTargetTenantId }, { tenantId: null }],
      } as FilterQuery<Role>, { limit: 5 })
      role = candidates.find((candidate) => (
        candidate.tenantId !== null
        && String(candidate.tenantId).toLowerCase() === normalizedTargetTenantId
      )) ?? candidates.find((candidate) => candidate.tenantId === null) ?? null
    }
    if (!role) {
      throw json({ error: translate('api_keys.errors.roleNotFound', `Role ${value} not found`, { identifier: value }) }, { status: 400 })
    }
    const roleTenantId = role.tenantId ? String(role.tenantId).toLowerCase() : null
    if (roleTenantId && roleTenantId !== normalizedTargetTenantId) {
      throw json({ error: translate('api_keys.errors.roleWrongTenant', `Role ${role.name} belongs to another tenant`, { role: role.name ?? value }) }, { status: 400 })
    }
    roleEntities.push(role)
  }
  await assertActorCanGrantRoles({
    em,
    rbacService: ctx.container.resolve('rbacService') as RbacService,
    actorUserId: auth.sub,
    tenantId: normalizedTargetTenantId,
    organizationId,
    roles: roleEntities,
  })

  return {
    name: input.name,
    description: input.description ?? null,
    tenantId: normalizedTargetTenantId,
    organizationId,
    roleIds: roleEntities.map((role) => String(role.id)),
    expiresAt: input.expiresAt ?? null,
  }
}

const crud = makeCrudRoute<
  z.infer<typeof createApiKeySchema>,
  never,
  z.infer<typeof listQuerySchema>
>({
  metadata: {
    GET: { requireAuth: true, requireFeatures: ['api_keys.view'] },
    POST: { requireAuth: true, requireFeatures: ['api_keys.create'] },
    DELETE: { requireAuth: true, requireFeatures: ['api_keys.delete'] },
  },
  orm: { entity: ApiKey, orgField: null },
  list: { schema: listQuerySchema },
  del: { idFrom: 'query' },
  actions: {
    create: {
      commandId: 'api_keys.keys.create',
      schema: createApiKeySchema,
      mapInput: ({ parsed, ctx }) => prepareCreateCommandInput(parsed, ctx),
      response: ({ result }) => result,
    },
    delete: {
      commandId: 'api_keys.keys.delete',
      mapInput: async ({ raw, ctx }) => {
        const { translate } = await resolveTranslations()
        assertValidOrganizationSelection(ctx, translate)
        return { id: String(raw.query?.id ?? '') }
      },
      response: () => ({ success: true }),
    },
  },
  hooks: {
    beforeList: async (query, ctx) => {
      const auth = ctx.auth
      const { translate } = await resolveTranslations()
      if (!auth?.tenantId) throw json({ error: translate('api_keys.errors.tenantRequired', 'Tenant context required') }, { status: 400 })
      assertValidOrganizationSelection(ctx, translate, { clearCookieOnReject: true })
      const page = Math.max(parseInt(query.page ?? '1', 10) || 1, 1)
      const pageSize = Math.min(Math.max(parseInt(query.pageSize ?? '20', 10) || 20, 1), 200)
      const search = (query.search ?? '').trim().toLowerCase()

      const scope = ctx.organizationScope ?? null
      const rawOrganizationIds = Array.isArray(ctx.organizationIds) ? ctx.organizationIds : null
      if (
        (rawOrganizationIds && rawOrganizationIds.length === 0)
        || isExplicitlyEmptyOrganizationScope(scope)
      ) {
        throw json({ items: [], total: 0, page, pageSize, totalPages: 0 })
      }

      const isSuperAdmin = await resolveIsSuperAdmin(ctx)
      const allowedIds = scope ? scope.allowedIds : []
      const tenantWideAccess = isOrganizationAccessAllowed({
        targetOrganizationId: null,
        allowedOrganizationIds: allowedIds,
        isSuperAdmin,
      })

      let organizationConstraint: { organizationId: string | { $in: string[] } } | null = null
      const allowedIdSet = Array.isArray(scope?.allowedIds)
        ? new Set(scope.allowedIds.map((id) => id.trim().toLowerCase()))
        : null
      if (rawOrganizationIds?.length) {
        const effectiveOrganizationIds = !isSuperAdmin && allowedIdSet
          ? rawOrganizationIds.filter((id) => allowedIdSet.has(id.trim().toLowerCase()))
          : rawOrganizationIds
        if (effectiveOrganizationIds.length === 0) {
          throw json({ items: [], total: 0, page, pageSize, totalPages: 0 })
        }
        organizationConstraint = { organizationId: { $in: effectiveOrganizationIds } }
      } else if (!isSuperAdmin && allowedIdSet && Array.isArray(scope?.allowedIds)) {
        const selectedId = scope.selectedId && allowedIdSet.has(scope.selectedId.trim().toLowerCase())
          ? scope.selectedId
          : null
        const effectiveOrganizationIds = selectedId ? [selectedId] : scope.allowedIds
        organizationConstraint = { organizationId: { $in: effectiveOrganizationIds } }
      } else if (!isSuperAdmin && !scope) {
        throw json({ items: [], total: 0, page, pageSize, totalPages: 0 })
      } else {
        const fallbackOrganizationId = scope && scope.selectedId !== undefined
          ? scope.selectedId
          : (ctx.selectedOrganizationId ?? auth.orgId ?? null)
        if (fallbackOrganizationId) {
          organizationConstraint = { organizationId: fallbackOrganizationId }
        }
      }

      const em = (ctx.container.resolve('em') as EntityManager)
      const qb = em.createQueryBuilder(ApiKey, 'k')
      qb.where({ deletedAt: null, sessionToken: null, sessionTokenHash: null })
      qb.andWhere({ tenantId: auth.tenantId })
      if (organizationConstraint) {
        qb.andWhere(tenantWideAccess
          ? { $or: [{ organizationId: null }, organizationConstraint] }
          : organizationConstraint)
      }
      if (search) {
        const pattern = `%${escapeLikePattern(search)}%`
        qb.andWhere({
          $or: [
            { name: { $ilike: pattern } },
            { keyPrefix: { $ilike: pattern } },
          ],
        })
      }
      qb.orderBy({ createdAt: 'desc' })
      qb.limit(pageSize).offset((page - 1) * pageSize)
      const [items, total] = await qb.getResultAndCount()

      if (!items.length) {
        throw json({ items: [], total, page, pageSize, totalPages: Math.ceil(total / pageSize) })
      }

      const roleIdSet = new Set<string>()
      const orgIdSet = new Set<string>()
      for (const item of items) {
        if (Array.isArray(item.rolesJson)) {
          for (const roleId of item.rolesJson) roleIdSet.add(String(roleId))
        }
        if (item.organizationId) orgIdSet.add(String(item.organizationId))
      }

      const roleIdArray = Array.from(roleIdSet)
      const organizationIdArray = Array.from(orgIdSet)
      const roleFilter: FilterQuery<Role> = { id: { $in: roleIdArray } }
      const organizationFilter: FilterQuery<Organization> = { id: { $in: organizationIdArray } }
      const [roles, organizations] = await Promise.all([
        roleIdArray.length ? em.find(Role, roleFilter) : [],
        organizationIdArray.length ? em.find(Organization, organizationFilter) : [],
      ])
      const roleMap = new Map(roles.map((role) => [String(role.id), role.name ?? null]))
      const orgMap = new Map(organizations.map((org) => [String(org.id), org.name ?? null]))

      const payload = {
        items: items.map((item) => ({
          id: item.id,
          name: item.name,
          description: item.description ?? null,
          keyPrefix: item.keyPrefix,
          organizationId: item.organizationId ?? null,
          organizationName: item.organizationId ? orgMap.get(String(item.organizationId)) ?? null : null,
          createdAt: item.createdAt,
          updatedAt: item.updatedAt ?? item.createdAt ?? null,
          lastUsedAt: item.lastUsedAt ?? null,
          expiresAt: item.expiresAt ?? null,
          roles: Array.isArray(item.rolesJson)
            ? item.rolesJson.map((id) => ({ id, name: roleMap.get(String(id)) ?? null }))
            : [],
        })),
        total,
        page,
        pageSize,
        totalPages: Math.ceil(total / pageSize),
      }

      throw json(payload)
    },
  },
})

export const metadata = crud.metadata
export const GET = crud.GET
export const POST = crud.POST
export const DELETE = crud.DELETE

export const openApi: OpenApiRouteDoc = {
  summary: 'Manage API keys',
  description:
    'Provides list, creation, and deletion capabilities for API keys scoped to the authenticated tenant and organization.',
  methods: {
    GET: {
      summary: 'List API keys',
      description:
        'Returns paginated API keys visible to the current user, including per-key role assignments and organization context.',
      query: listQuerySchema,
      responses: [
        {
          status: 200,
          description: 'Collection of API keys',
          schema: apiKeyCollectionResponseSchema,
        },
      ],
      errors: [
        { status: 400, description: 'Tenant context missing', schema: errorSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'Forbidden by organization scope', schema: errorSchema },
        { status: 422, description: 'Selected organization is no longer available', schema: errorSchema },
      ],
    },
    POST: {
      summary: 'Create API key',
      description:
        'Creates a new API key, returning the one-time secret value together with the generated key prefix and scope details.',
      requestBody: {
        contentType: 'application/json',
        schema: createApiKeySchema,
        description: 'API key definition including optional scope and role assignments.',
      },
      responses: [
        {
          status: 201,
          description: 'API key created successfully',
          schema: apiKeyCreateResponseSchema,
        },
      ],
      errors: [
        { status: 400, description: 'Invalid payload or missing tenant context', schema: errorSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'Organization outside allowed scope', schema: errorSchema },
        { status: 422, description: 'Selected organization is no longer available', schema: errorSchema },
      ],
    },
    DELETE: {
      summary: 'Delete API key',
      description:
        'Removes an API key by identifier. The key must belong to the current tenant and fall within the requester organization scope.',
      query: z.object({
        id: z.string().uuid().describe('API key identifier to delete'),
      }),
      responses: [
        { status: 200, description: 'Key deleted successfully', schema: deleteResponseSchema },
      ],
      errors: [
        { status: 400, description: 'Missing or invalid identifier', schema: errorSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'Organization outside allowed scope', schema: errorSchema },
        { status: 404, description: 'Key not found within scope', schema: errorSchema },
        { status: 409, description: 'The key has changed since it was loaded', schema: errorSchema },
        { status: 422, description: 'Selected organization is no longer available', schema: errorSchema },
      ],
    },
  },
}
