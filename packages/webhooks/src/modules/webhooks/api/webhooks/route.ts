import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import type { EntityManager } from '@mikro-orm/postgresql'
import { makeCrudRoute } from '@open-mercato/shared/lib/crud/factory'
import type { CrudCtx } from '@open-mercato/shared/lib/crud/factory'
import { WebhookEntity } from '../../data/entities'
import { webhookCreateSchema, webhookUpdateSchema, webhookListQuerySchema } from '../../data/validators'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { escapeLikePattern } from '@open-mercato/shared/lib/db/escapeLikePattern'
import { isUuid } from '@open-mercato/shared/lib/crud/ids'
import { guardWriteBody } from '@open-mercato/shared/lib/crud/write-payload'
import { parseBooleanToken } from '@open-mercato/shared/lib/boolean'
import { ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE } from '@open-mercato/shared/lib/auth/organizationScope'
import type { WebhookCreateInput, WebhookUpdateInput } from '../../data/validators'
import type {
  WebhookCreateCommandResult,
  WebhookDeleteCommandInput,
  WebhookDeleteCommandResult,
  WebhookUpdateCommandInput,
  WebhookUpdateCommandResult,
} from '../../commands/webhooks'
import { invalidateWebhookSubscriptionCacheFor } from '../../lib/subscription-cache'
import { WEBHOOK_REDACTED_URL } from '../../lib/destination-redaction'
import { CrudHttpError, badRequest } from '@open-mercato/shared/lib/crud/errors'
import { cacheWebhookSecretAccess, serializeWebhookListItem } from '../helpers'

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

function guardedWriteSchema(schema: z.ZodTypeAny): z.ZodTypeAny {
  return z.preprocess((body) => guardWriteBody(schema, body, undefined).body, schema)
}

async function requireExistingWebhookTarget(id: unknown, ctx: CrudCtx): Promise<string> {
  const { translate } = await resolveTranslations()
  if (!isUuid(id)) throw badRequest(translate('webhooks.errors.invalidRequest', 'Invalid request payload'))
  if (!ctx.selectedOrganizationId) {
    throw new CrudHttpError(400, {
      error: translate('webhooks.errors.orgRequired', 'Organization context required'),
      code: ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE,
    })
  }
  return id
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
  actions: {
    create: {
      commandId: 'webhooks.webhooks.create',
      schema: guardedWriteSchema(webhookCreateSchema),
      response: async ({ result, ctx }: { result: WebhookCreateCommandResult; ctx: CrudCtx }) => {
        const { webhook, secret, canRevealCredentials } = result
        await invalidateWebhookSubscriptionCacheFor(ctx.container, webhook.tenantId)
        return {
          id: webhook.id,
          name: webhook.name,
          url: canRevealCredentials ? webhook.url : WEBHOOK_REDACTED_URL,
          secret,
          subscribedEvents: webhook.subscribedEvents,
          isActive: webhook.isActive,
        }
      },
    },
    update: {
      commandId: 'webhooks.webhooks.update',
      schema: guardedWriteSchema(webhookUpdateSchema),
      mapInput: async (
        { parsed, ctx }: { parsed: WebhookUpdateInput; ctx: CrudCtx },
      ): Promise<WebhookUpdateCommandInput> => ({ ...parsed, id: await requireExistingWebhookTarget(parsed.id, ctx) }),
      response: async ({ result, ctx }: { result: WebhookUpdateCommandResult; ctx: CrudCtx }) => {
        await invalidateWebhookSubscriptionCacheFor(ctx.container, result.webhook.tenantId)
        return { success: true }
      },
    },
    delete: {
      commandId: 'webhooks.webhooks.delete',
      mapInput: async (
        { parsed, ctx }: { parsed: { query?: { id?: unknown } }; ctx: CrudCtx },
      ): Promise<WebhookDeleteCommandInput> => ({ id: await requireExistingWebhookTarget(parsed.query?.id, ctx) }),
      response: async ({ result, ctx }: { result: WebhookDeleteCommandResult; ctx: CrudCtx }) => {
        await invalidateWebhookSubscriptionCacheFor(ctx.container, result.tenantId)
        return { success: true }
      },
    },
  },
  hooks: {
    beforeList: async (query, ctx) => {
      const auth = ctx.auth
      const { translate } = await resolveTranslations()
      if (!auth?.tenantId) throw json({ error: translate('webhooks.errors.tenantRequired', 'Tenant context required') }, { status: 400 })
      const { tenantId } = auth

      const page = Math.max(parseInt(query.page ?? '1', 10) || 1, 1)
      const pageSize = Math.min(Math.max(parseInt(query.pageSize ?? '20', 10) || 20, 1), 100)
      const search = (query.search ?? '').trim().toLowerCase()

      const organizationIds = Array.isArray(ctx.organizationIds) ? ctx.organizationIds : null
      if (organizationIds && organizationIds.length === 0) {
        throw json({ items: [], total: 0, page, pageSize, totalPages: 0 })
      }

      const em = ctx.container.resolve('em') as EntityManager
      const qb = em.createQueryBuilder(WebhookEntity, 'w')
      qb.where({ deletedAt: null })
      qb.andWhere({ tenantId })

      const selectedId = ctx.organizationScope ? ctx.selectedOrganizationId : auth.orgId
      const scopedOrganizationIds = organizationIds
        ?? ctx.organizationScope?.filterIds
        ?? (selectedId ? [selectedId] : ctx.organizationScope?.allowedIds ?? null)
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
      ],
    },
    POST: {
      summary: 'Create webhook',
      description: 'Creates a new webhook endpoint. A signing secret (whsec_ prefixed) is auto-generated and returned once.',
      requestBody: { contentType: 'application/json', schema: webhookCreateSchema, description: 'Webhook configuration.' },
      responses: [{ status: 201, description: 'Webhook created', schema: webhookCreateResponseSchema }],
      errors: [
        { status: 400, description: 'Invalid payload', schema: errorSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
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
          description: 'Invalid payload, a hidden header value with no stored value, or a URL change that keeps hidden header values for a caller without webhooks.secrets',
          schema: errorSchema,
        },
        { status: 404, description: 'Not found', schema: errorSchema },
      ],
    },
    DELETE: {
      summary: 'Delete webhook',
      description: 'Soft-deletes a webhook endpoint.',
      query: z.object({ id: z.string().uuid().describe('Webhook ID to delete') }),
      responses: [{ status: 200, description: 'Deleted', schema: successResponseSchema }],
      errors: [
        { status: 404, description: 'Not found', schema: errorSchema },
        { status: 403, description: 'Forbidden', schema: errorSchema },
      ],
    },
  },
}
