import { z } from 'zod'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { getZodIssueTranslation } from '@open-mercato/shared/lib/i18n/translate'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { emitWebhooksEvent } from '../../../events'
import {
  canRevealWebhookCredentialHeaders,
  findScopedWebhook,
  json,
  resolveWebhookRequestScope,
  serializeWebhookDetail,
  translateWebhookCustomHeadersRejection,
} from '../../helpers'
import { webhookUpdateSchema } from '../../../data/validators'
import { enforceCommandOptimisticLockWithGuards } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { invalidateWebhookSubscriptionCacheFor } from '../../../lib/subscription-cache'
import { applyWebhookActiveState } from '../../../lib/activation'
import { planWebhookCustomHeadersUpdate } from '../../../lib/custom-headers'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['webhooks.view'] },
  PUT: { requireAuth: true, requireFeatures: ['webhooks.manage'] },
  DELETE: { requireAuth: true, requireFeatures: ['webhooks.manage'] },
}

interface RouteContext {
  params: Promise<{ id: string }>
  auth?: AuthContext | null
}

const webhookDetailResponseSchema = z.object({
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
  customHeaders: z.record(z.string(), z.string()).nullable().describe(
    'All custom header values are returned as •••••••• unless the caller has webhooks.secrets for the webhook organization. Sending •••••••• back on update keeps the stored value.',
  ),
  strategyConfig: z.record(z.string(), z.unknown()).nullable().describe(
    'Strategy settings, including any destination, require webhooks.secrets for the webhook organization. Omit this field when updating an unrelated setting.',
  ),
  timeoutMs: z.number(),
  rateLimitPerMinute: z.number(),
  autoDisableThreshold: z.number(),
  integrationId: z.string().nullable(),
  maskedSecret: z.string(),
  previousSecretSetAt: z.string().nullable(),
})

const errorSchema = z.object({ error: z.string(), details: z.unknown().optional() })
const deleteResponseSchema = z.object({ success: z.literal(true) })

export async function GET(request: Request, context: RouteContext): Promise<Response> {
  const scope = await resolveWebhookRequestScope(request, context.auth)
  if (scope instanceof Response) return scope

  const params = await context.params
  const webhook = await findScopedWebhook(scope.em.fork(), scope, params.id)

  if (!webhook) {
    return json({ error: 'Webhook not found' }, { status: 404 })
  }

  const revealCredentialHeaders = await canRevealWebhookCredentialHeaders(scope.container, scope.auth, webhook)
  return json(serializeWebhookDetail(webhook, { revealCredentialHeaders }))
}

export async function PUT(request: Request, context: RouteContext): Promise<Response> {
  const scope = await resolveWebhookRequestScope(request, context.auth)
  if (scope instanceof Response) return scope

  const params = await context.params
  const em = scope.em.fork()
  const webhook = await findScopedWebhook(em, scope, params.id)

  if (!webhook) {
    return json({ error: 'Webhook not found' }, { status: 404 })
  }

  try {
    await enforceCommandOptimisticLockWithGuards(scope.container, {
      resourceKind: 'webhooks.endpoint',
      resourceId: webhook.id,
      current: webhook.updatedAt ?? null,
      request,
    })
  } catch (err) {
    if (isCrudHttpError(err)) return json(err.body, { status: err.status })
    throw err
  }

  const parsed = webhookUpdateSchema.safeParse(await request.json().catch(() => null))
  if (!parsed.success) {
    const { translate } = await resolveTranslations()
    const translateIssue = (issue: z.ZodIssue) => {
      const message = getZodIssueTranslation(issue)
      return message ? translate(message.key, message.fallback) : issue.message
    }
    const firstIssue = parsed.error.issues[0]
    return json(
      {
        error: firstIssue ? translateIssue(firstIssue) : translate('webhooks.errors.invalidRequest', 'Invalid request payload'),
        details: parsed.error.flatten(translateIssue),
      },
      { status: 400 },
    )
  }

  const input = parsed.data
  const revealCredentialHeaders = await canRevealWebhookCredentialHeaders(scope.container, scope.auth, webhook)
  const headersUpdate = planWebhookCustomHeadersUpdate({
    current: webhook,
    next: input,
    canRevealCredentials: revealCredentialHeaders,
  })
  if (!headersUpdate.ok) {
    return json({ error: await translateWebhookCustomHeadersRejection(headersUpdate) }, { status: 400 })
  }

  if (input.name !== undefined) webhook.name = input.name
  if (input.description !== undefined) webhook.description = input.description
  if (input.url !== undefined) webhook.url = input.url
  if (input.subscribedEvents !== undefined) webhook.subscribedEvents = input.subscribedEvents
  if (input.httpMethod !== undefined) webhook.httpMethod = input.httpMethod
  if (headersUpdate.customHeaders !== undefined) webhook.customHeaders = headersUpdate.customHeaders
  if (input.deliveryStrategy !== undefined) webhook.deliveryStrategy = input.deliveryStrategy
  if (input.strategyConfig !== undefined) webhook.strategyConfig = input.strategyConfig
  if (input.maxRetries !== undefined) webhook.maxRetries = input.maxRetries
  if (input.timeoutMs !== undefined) webhook.timeoutMs = input.timeoutMs
  if (input.rateLimitPerMinute !== undefined) webhook.rateLimitPerMinute = input.rateLimitPerMinute
  if (input.autoDisableThreshold !== undefined) webhook.autoDisableThreshold = input.autoDisableThreshold
  if (input.integrationId !== undefined) webhook.integrationId = input.integrationId
  if (input.isActive !== undefined) applyWebhookActiveState(webhook, input.isActive)

  await em.flush()

  await invalidateWebhookSubscriptionCacheFor(scope.container, webhook.tenantId)

  await emitWebhooksEvent('webhooks.webhook.updated', {
    webhookId: webhook.id,
    organizationId: webhook.organizationId,
    tenantId: webhook.tenantId,
  }, { persistent: true })

  return json(serializeWebhookDetail(webhook, { revealCredentialHeaders }))
}

export async function DELETE(request: Request, context: RouteContext): Promise<Response> {
  const scope = await resolveWebhookRequestScope(request, context.auth)
  if (scope instanceof Response) return scope

  const params = await context.params
  const em = scope.em.fork()
  const webhook = await findScopedWebhook(em, scope, params.id)
  const { translate } = await resolveTranslations()

  if (!webhook) {
    return json({ error: translate('webhooks.errors.notFound', 'Webhook not found') }, { status: 404 })
  }

  try {
    await enforceCommandOptimisticLockWithGuards(scope.container, {
      resourceKind: 'webhooks.endpoint',
      resourceId: webhook.id,
      current: webhook.updatedAt ?? null,
      request,
    })
  } catch (err) {
    if (isCrudHttpError(err)) return json(err.body, { status: err.status })
    throw err
  }

  webhook.deletedAt = new Date()
  await em.flush()

  await invalidateWebhookSubscriptionCacheFor(scope.container, webhook.tenantId)

  await emitWebhooksEvent('webhooks.webhook.deleted', {
    webhookId: webhook.id,
    organizationId: webhook.organizationId,
    tenantId: webhook.tenantId,
  }, { persistent: true })

  return json({ success: true })
}

export const openApi: OpenApiRouteDoc = {
  summary: 'Get webhook detail',
  description: 'Returns a single webhook configuration for the current tenant scope.',
  methods: {
    GET: {
      summary: 'Get webhook',
      description: 'Returns webhook configuration, masked secret metadata, and delivery settings.',
      pathParams: z.object({ id: z.string().uuid() }),
      responses: [{ status: 200, description: 'Webhook detail', schema: webhookDetailResponseSchema }],
      errors: [
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'Forbidden', schema: errorSchema },
        { status: 404, description: 'Webhook not found', schema: errorSchema },
        { status: 422, description: 'Selected organization is unavailable', schema: errorSchema },
      ],
    },
    PUT: {
      summary: 'Update webhook',
      description: 'Updates a single webhook configuration.',
      pathParams: z.object({ id: z.string().uuid() }),
      requestBody: {
        contentType: 'application/json',
        schema: webhookUpdateSchema,
        description: 'Webhook fields to update.',
      },
      responses: [{ status: 200, description: 'Webhook updated', schema: webhookDetailResponseSchema }],
      errors: [
        {
          status: 400,
          description: 'Invalid payload, a hidden header value with no stored value, or a URL change that keeps hidden header values for a caller without webhooks.secrets',
          schema: errorSchema,
        },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'Forbidden', schema: errorSchema },
        { status: 404, description: 'Webhook not found', schema: errorSchema },
        { status: 422, description: 'Selected organization is unavailable', schema: errorSchema },
      ],
    },
    DELETE: {
      summary: 'Delete webhook',
      description: 'Soft-deletes a webhook endpoint.',
      pathParams: z.object({ id: z.string().uuid() }),
      responses: [{ status: 200, description: 'Webhook deleted', schema: deleteResponseSchema }],
      errors: [
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'Forbidden', schema: errorSchema },
        { status: 404, description: 'Webhook not found', schema: errorSchema },
        { status: 422, description: 'Selected organization is unavailable', schema: errorSchema },
      ],
    },
  },
}
