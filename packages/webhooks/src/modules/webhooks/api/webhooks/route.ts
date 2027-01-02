import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import type { EntityManager } from '@mikro-orm/postgresql'
import { makeCrudRoute } from '@open-mercato/shared/lib/crud/factory'
import type { CrudCtx } from '@open-mercato/shared/lib/crud/factory'
import { WebhookEntity } from '../../data/entities'
import { webhookCreateSchema, webhookUpdateSchema, webhookListQuerySchema } from '../../data/validators'
import { generateWebhookSecret } from '@open-mercato/shared/lib/webhooks'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { escapeLikePattern } from '@open-mercato/shared/lib/db/escapeLikePattern'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { isGuidShape } from '@open-mercato/shared/lib/crud/ids'
import { parseBooleanToken } from '@open-mercato/shared/lib/boolean'
import type { WebhookCreateInput, WebhookUpdateInput } from '../../data/validators'
import { invalidateWebhookSubscriptionCacheFor } from '../../lib/subscription-cache'
import { applyWebhookActiveState } from '../../lib/activation'
import { planWebhookCustomHeadersUpdate } from '../../lib/custom-headers'
import { WEBHOOK_REDACTED_URL } from '../../lib/destination-redaction'
import { ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE } from '@open-mercato/shared/lib/auth/organizationScope'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import {
  buildOrganizationSelectionInvalidResponse,
  cacheWebhookSecretAccess,
  canRevealWebhookCredentialHeaders,
  resolveWebhookCrudCreateOrganizationId,
  resolveWebhookCrudListScope,
  resolveWebhookCrudTenantId,
  serializeWebhookListItem,
  translateWebhookCustomHeadersRejection,
} from '../helpers'

type WebhookCrudCtx = CrudCtx & {
  __webhookSecret?: string
  __revealDestination?: boolean
  __organizationId?: string
  __tenantId?: string
}

type CreatedWebhook = WebhookEntity & {
  __revealSecret?: string
  __revealDestination?: boolean
}

function json(payload: unknown, init: ResponseInit = { status: 200 }) {
  return new Response(JSON.stringify(payload), {
    ...init,
    headers: { 'content-type': 'application/json', ...(init.headers || {}) },
  })
}

const webhookListItemSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  url: z.string(),
  subscribedEvents: z.array(z.string()),
  httpMethod: z.string(),
  isActive: z.boolean(),
  deliveryStrategy: z.string(),
  maxRetries: z.number(),
  consecutiveFailures: z.number(),
  lastSuccessAt: z.string().nullable(),
  lastFailureAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
})

const webhookCollectionResponseSchema = z.object({
  items: z.array(webhookListItemSchema),
  total: z.number().int().nonnegative(),
  page: z.number().int().positive(),
  pageSize: z.number().int().positive(),
  totalPages: z.number().int().nonnegative(),
})

const webhookCreateResponseSchema = z.object({
  id: z.string(),
  name: z.string(),
  url: z.string(),
  secret: z.string(),
  subscribedEvents: z.array(z.string()),
  isActive: z.boolean(),
})

const successResponseSchema = z.object({ success: z.literal(true) })
const errorSchema = z.object({ error: z.string() })

function resolveTenantIdForInvalidation(entity: unknown, ctx: CrudCtx): string | null {
  const entityTenantId = (entity as { tenantId?: unknown } | null)?.tenantId
  if (typeof entityTenantId === 'string' && entityTenantId.length > 0) return entityTenantId
  return ctx.auth?.tenantId ?? null
}

const crud = makeCrudRoute<WebhookCreateInput, WebhookUpdateInput, z.infer<typeof webhookListQuerySchema>>({
  metadata: {
    GET: { requireAuth: true, requireFeatures: ['webhooks.view'] },
    POST: { requireAuth: true, requireFeatures: ['webhooks.manage'] },
    PUT: { requireAuth: true, requireFeatures: ['webhooks.manage'] },
    DELETE: { requireAuth: true, requireFeatures: ['webhooks.manage'] },
  },
  orm: { entity: WebhookEntity, orgField: 'organizationId' },
  events: { module: 'webhooks', entity: 'webhook', persistent: true },
  list: { schema: webhookListQuerySchema },
  create: {
    schema: webhookCreateSchema,
    mapToEntity: (input, ctx) => {
      const scopedCtx = ctx as WebhookCrudCtx
      const secret = scopedCtx.__webhookSecret
      if (!secret) throw new Error('Webhook secret not prepared')
      const resolvedOrg = scopedCtx.__organizationId
        ? { kind: 'allow' as const, organizationId: scopedCtx.__organizationId }
        : resolveWebhookCrudCreateOrganizationId(ctx)
      if (resolvedOrg.kind === 'forbidden') {
        throw new CrudHttpError(403, { error: 'Forbidden' })
      }
      if (resolvedOrg.kind === 'selection_rejected') {
        throw new CrudHttpError(422, {
          error: 'Your selected organization is no longer available. Please re-select an organization and try again.',
          code: 'organization_selection_invalid',
        })
      }
      if (resolvedOrg.kind !== 'allow') {
        throw new CrudHttpError(400, {
          error: 'Organization context required',
          code: ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE,
        })
      }
      const resolvedTenant = scopedCtx.__tenantId
        ? { kind: 'allow' as const, tenantId: scopedCtx.__tenantId }
        : resolveWebhookCrudTenantId(ctx)
      if (resolvedTenant.kind === 'forbidden') {
        throw new CrudHttpError(403, { error: 'Forbidden' })
      }
      if (resolvedTenant.kind !== 'allow') {
        throw new CrudHttpError(400, { error: 'Tenant context required' })
      }
      const tenantId = resolvedTenant.tenantId
      return {
        name: input.name,
        description: input.description ?? null,
        url: input.url,
        secret,
        subscribedEvents: input.subscribedEvents,
        httpMethod: input.httpMethod ?? 'POST',
        customHeaders: input.customHeaders ?? null,
        deliveryStrategy: input.deliveryStrategy ?? 'http',
        strategyConfig: input.strategyConfig ?? null,
        maxRetries: input.maxRetries ?? 10,
        timeoutMs: input.timeoutMs ?? 15000,
        rateLimitPerMinute: input.rateLimitPerMinute ?? 0,
        autoDisableThreshold: input.autoDisableThreshold ?? 100,
        integrationId: input.integrationId ?? null,
        organizationId: resolvedOrg.organizationId,
        tenantId,
      }
    },
    response: (entity: CreatedWebhook) => ({
      id: entity.id,
      name: entity.name,
      url: entity.__revealDestination ? entity.url : WEBHOOK_REDACTED_URL,
      secret: entity.__revealSecret ?? '***',
      subscribedEvents: entity.subscribedEvents,
      isActive: entity.isActive,
    }),
  },
  update: {
    schema: webhookUpdateSchema,
    applyToEntity: async (entity: WebhookEntity, input, ctx) => {
      const headersUpdate = planWebhookCustomHeadersUpdate({
        current: entity,
        next: input,
        canRevealCredentials: await canRevealWebhookCredentialHeaders(ctx.container, ctx.auth, entity),
      })
      if (!headersUpdate.ok) {
        throw new CrudHttpError(400, { error: await translateWebhookCustomHeadersRejection(headersUpdate) })
      }
      if (input.name !== undefined) entity.name = input.name
      if (input.description !== undefined) entity.description = input.description
      if (input.url !== undefined) entity.url = input.url
      if (input.subscribedEvents !== undefined) entity.subscribedEvents = input.subscribedEvents
      if (input.httpMethod !== undefined) entity.httpMethod = input.httpMethod
      if (headersUpdate.customHeaders !== undefined) entity.customHeaders = headersUpdate.customHeaders
      if (input.deliveryStrategy !== undefined) entity.deliveryStrategy = input.deliveryStrategy
      if (input.strategyConfig !== undefined) entity.strategyConfig = input.strategyConfig
      if (input.maxRetries !== undefined) entity.maxRetries = input.maxRetries
      if (input.timeoutMs !== undefined) entity.timeoutMs = input.timeoutMs
      if (input.rateLimitPerMinute !== undefined) entity.rateLimitPerMinute = input.rateLimitPerMinute
      if (input.autoDisableThreshold !== undefined) entity.autoDisableThreshold = input.autoDisableThreshold
      if (input.integrationId !== undefined) entity.integrationId = input.integrationId
      if (input.isActive !== undefined) applyWebhookActiveState(entity, input.isActive)
    },
  },
  del: { idFrom: 'query' },
  hooks: {
    beforeList: async (query, ctx) => {
      const auth = ctx.auth
      const { translate } = await resolveTranslations()
      const resolvedTenant = resolveWebhookCrudTenantId(ctx)
      if (resolvedTenant.kind === 'forbidden') {
        throw json({ error: translate('api.errors.forbidden', 'Forbidden') }, { status: 403 })
      }
      if (resolvedTenant.kind !== 'allow') {
        throw json({ error: translate('webhooks.errors.tenantRequired', 'Tenant context required') }, { status: 400 })
      }
      const { tenantId } = resolvedTenant

      const page = Math.max(parseInt(query.page ?? '1', 10) || 1, 1)
      const pageSize = Math.min(Math.max(parseInt(query.pageSize ?? '20', 10) || 20, 1), 100)
      const search = (query.search ?? '').trim().toLowerCase()

      const listScope = resolveWebhookCrudListScope(ctx)
      if (listScope.kind === 'forbidden') {
        throw json({ error: translate('api.errors.forbidden', 'Forbidden') }, { status: 403 })
      }
      if (listScope.kind === 'selection_rejected') {
        throw buildOrganizationSelectionInvalidResponse(translate, { clearCookie: true })
      }
      if (listScope.kind === 'empty') {
        throw json({ items: [], total: 0, page, pageSize, totalPages: 0 })
      }

      const em = ctx.container.resolve('em') as EntityManager
      const qb = em.createQueryBuilder(WebhookEntity, 'w')
      qb.where({ deletedAt: null })
      qb.andWhere({ tenantId })

      const scopedOrganizationIds = listScope.organizationIds
      if (scopedOrganizationIds) {
        qb.andWhere({ organizationId: { $in: scopedOrganizationIds } })
      }

      if (query.isActive !== undefined && query.isActive !== '') {
        const active = parseBooleanToken(query.isActive)
        if (active !== null) {
          qb.andWhere({ isActive: active })
        }
      }

      const canRevealSecrets = cacheWebhookSecretAccess(ctx.container, auth)

      if (search) {
        const searchableOrganizations = scopedOrganizationIds ?? (
          await qb.clone().select('organizationId', true).execute<Pick<WebhookEntity, 'organizationId'>[]>('all')
        ).map((item) => item.organizationId)
        const access = await Promise.all(searchableOrganizations.map((organizationId) =>
          canRevealSecrets({ tenantId, organizationId }),
        ))
        const urlSearchOrganizations = searchableOrganizations.filter((_, index) => access[index])
        const pattern = { $ilike: `%${escapeLikePattern(search)}%` }
        qb.andWhere(urlSearchOrganizations.length > 0
          ? {
            $or: [
              { name: pattern },
              { organizationId: { $in: urlSearchOrganizations }, url: pattern },
            ],
          }
          : { name: pattern })
      }

      qb.select([
        'id', 'tenantId', 'organizationId', 'name', 'description', 'url', 'subscribedEvents', 'httpMethod', 'isActive',
        'deliveryStrategy', 'maxRetries', 'consecutiveFailures', 'lastSuccessAt', 'lastFailureAt', 'createdAt', 'updatedAt',
      ])
      qb.orderBy({ createdAt: 'desc', id: 'desc' })
      qb.limit(pageSize).offset((page - 1) * pageSize)
      const [items, total] = await qb.getResultAndCount()

      const payload = {
        items: await Promise.all(items.map(async (item) =>
          serializeWebhookListItem(item, await canRevealSecrets(item)),
        )),
        total,
        page,
        pageSize,
        totalPages: Math.ceil(total / pageSize),
      }

      throw json(payload)
    },
    beforeCreate: async (input, ctx) => {
      const auth = ctx.auth
      const { translate } = await resolveTranslations()
      const resolvedTenant = resolveWebhookCrudTenantId(ctx)
      if (resolvedTenant.kind === 'forbidden') {
        throw json({ error: translate('api.errors.forbidden', 'Forbidden') }, { status: 403 })
      }
      if (resolvedTenant.kind !== 'allow') {
        throw json({ error: translate('webhooks.errors.tenantRequired', 'Tenant context required') }, { status: 400 })
      }
      const { tenantId } = resolvedTenant

      const resolvedOrg = resolveWebhookCrudCreateOrganizationId(ctx)
      if (resolvedOrg.kind === 'forbidden') {
        throw json({ error: translate('api.errors.forbidden', 'Forbidden') }, { status: 403 })
      }
      if (resolvedOrg.kind === 'selection_rejected') {
        throw buildOrganizationSelectionInvalidResponse(translate, { clearCookie: false })
      }
      if (resolvedOrg.kind === 'org_required') {
        throw json(
          {
            error: translate('webhooks.errors.orgRequired', 'Organization context required'),
            code: ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE,
          },
          { status: 400 },
        )
      }

      const scopedCtx = ctx as WebhookCrudCtx
      scopedCtx.__tenantId = tenantId
      scopedCtx.__organizationId = resolvedOrg.organizationId
      scopedCtx.__revealDestination = await canRevealWebhookCredentialHeaders(ctx.container, auth, {
        tenantId,
        organizationId: resolvedOrg.organizationId,
      })
      scopedCtx.__webhookSecret = generateWebhookSecret()

      return input
    },
    beforeUpdate: async (input, ctx) => {
      const { translate } = await resolveTranslations()
      const resolvedTenant = resolveWebhookCrudTenantId(ctx)
      if (resolvedTenant.kind === 'forbidden') {
        throw json({ error: translate('api.errors.forbidden', 'Forbidden') }, { status: 403 })
      }
      if (resolvedTenant.kind !== 'allow') {
        throw json({ error: translate('webhooks.errors.tenantRequired', 'Tenant context required') }, { status: 400 })
      }

      const resolvedOrg = resolveWebhookCrudCreateOrganizationId(ctx)
      if (resolvedOrg.kind === 'forbidden') {
        throw json({ error: translate('api.errors.forbidden', 'Forbidden') }, { status: 403 })
      }
      if (resolvedOrg.kind === 'selection_rejected') {
        throw buildOrganizationSelectionInvalidResponse(translate, { clearCookie: false })
      }
      if (resolvedOrg.kind === 'org_required') {
        throw json(
          {
            error: translate('webhooks.errors.orgRequired', 'Organization context required'),
            code: ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE,
          },
          { status: 400 },
        )
      }

      return input
    },
    afterCreate: async (entity, ctx) => {
      const scopedCtx = ctx as WebhookCrudCtx
      if (scopedCtx.__webhookSecret) {
        const created = entity as CreatedWebhook
        created.__revealSecret = scopedCtx.__webhookSecret
        created.__revealDestination = scopedCtx.__revealDestination
      }
      await invalidateWebhookSubscriptionCacheFor(ctx.container, resolveTenantIdForInvalidation(entity, ctx))
    },
    afterUpdate: async (entity, ctx) => {
      await invalidateWebhookSubscriptionCacheFor(ctx.container, resolveTenantIdForInvalidation(entity, ctx))
    },
    afterDelete: async (_id, ctx) => {
      await invalidateWebhookSubscriptionCacheFor(ctx.container, ctx.organizationScope?.tenantId ?? ctx.auth?.tenantId ?? null)
    },
    beforeDelete: async (id, ctx) => {
      const { translate } = await resolveTranslations()
      const resolvedTenant = resolveWebhookCrudTenantId(ctx)
      if (resolvedTenant.kind === 'forbidden') {
        throw json({ error: translate('api.errors.forbidden', 'Forbidden') }, { status: 403 })
      }
      if (resolvedTenant.kind !== 'allow') {
        throw json({ error: translate('webhooks.errors.tenantRequired', 'Tenant context required') }, { status: 400 })
      }
      const { tenantId } = resolvedTenant
      if (!isGuidShape(id)) {
        throw json({ error: translate('webhooks.errors.notFound', 'Webhook not found') }, { status: 404 })
      }

      const deleteScope = resolveWebhookCrudListScope(ctx)
      if (deleteScope.kind === 'forbidden') {
        throw json({ error: translate('api.errors.forbidden', 'Forbidden') }, { status: 403 })
      }
      if (deleteScope.kind === 'selection_rejected') {
        throw buildOrganizationSelectionInvalidResponse(translate, { clearCookie: false })
      }
      if (deleteScope.kind === 'empty') {
        throw json({ error: translate('webhooks.errors.notFound', 'Webhook not found') }, { status: 404 })
      }
      if (!deleteScope.selectedOrganizationId) {
        throw json(
          {
            error: translate('webhooks.errors.orgRequired', 'Organization context required'),
            code: ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE,
          },
          { status: 400 },
        )
      }

      const scopedOrganizationIds = deleteScope.organizationIds
      const em = ctx.container.resolve('em') as EntityManager
      const record = await findOneWithDecryption(
        em,
        WebhookEntity,
        {
          id,
          deletedAt: null,
          tenantId,
          ...(scopedOrganizationIds ? { organizationId: { $in: scopedOrganizationIds } } : {}),
        },
        {},
        { tenantId, organizationId: deleteScope.selectedOrganizationId },
      )
      if (!record) throw json({ error: translate('webhooks.errors.notFound', 'Webhook not found') }, { status: 404 })
    },
  },
})

export const metadata = crud.metadata
export const GET = crud.GET
export const POST = crud.POST
export const PUT = crud.PUT
export const DELETE = crud.DELETE

export const openApi: OpenApiRouteDoc = {
  summary: 'Manage webhooks',
  description: 'CRUD operations for webhook endpoints following the Standard Webhooks specification.',
  methods: {
    GET: {
      summary: 'List webhooks',
      description: 'Returns paginated webhooks for the current tenant and organization.',
      query: webhookListQuerySchema,
      responses: [{ status: 200, description: 'Webhook collection', schema: webhookCollectionResponseSchema }],
      errors: [
        { status: 400, description: 'Tenant context missing', schema: errorSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'Forbidden', schema: errorSchema },
        { status: 422, description: 'Selected organization is unavailable', schema: errorSchema },
      ],
    },
    POST: {
      summary: 'Create webhook',
      description: 'Creates a new webhook endpoint. A signing secret (whsec_ prefixed) is auto-generated and returned once.',
      requestBody: { contentType: 'application/json', schema: webhookCreateSchema, description: 'Webhook configuration.' },
      responses: [{ status: 201, description: 'Webhook created', schema: webhookCreateResponseSchema }],
      errors: [
        { status: 400, description: 'Invalid payload or missing single organization scope', schema: errorSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'Forbidden', schema: errorSchema },
        { status: 422, description: 'Selected organization is unavailable', schema: errorSchema },
      ],
    },
    PUT: {
      summary: 'Update webhook',
      description: 'Updates an existing webhook configuration.',
      requestBody: { contentType: 'application/json', schema: webhookUpdateSchema, description: 'Fields to update.' },
      responses: [{ status: 200, description: 'Webhook updated', schema: successResponseSchema }],
      errors: [
        {
          status: 400,
          description: 'Invalid payload, missing organization scope, a hidden header value with no stored value, or a URL change that keeps hidden header values for a caller without webhooks.secrets',
          schema: errorSchema,
        },
        { status: 403, description: 'Forbidden', schema: errorSchema },
        { status: 404, description: 'Not found', schema: errorSchema },
        { status: 422, description: 'Selected organization is unavailable', schema: errorSchema },
      ],
    },
    DELETE: {
      summary: 'Delete webhook',
      description: 'Soft-deletes a webhook endpoint.',
      query: z.object({ id: z.string().uuid().describe('Webhook ID to delete') }),
      responses: [{ status: 200, description: 'Deleted', schema: successResponseSchema }],
      errors: [
        { status: 400, description: 'Missing single organization scope', schema: errorSchema },
        { status: 404, description: 'Not found', schema: errorSchema },
        { status: 403, description: 'Forbidden', schema: errorSchema },
        { status: 422, description: 'Selected organization is unavailable', schema: errorSchema },
      ],
    },
  },
}
