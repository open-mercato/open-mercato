import { z } from 'zod'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import type { CommandBus, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { getZodIssueTranslation } from '@open-mercato/shared/lib/i18n/translate'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import {
  canRevealWebhookCredentialHeaders,
  findScopedWebhook,
  json,
  resolveWebhookRequestScope,
  serializeWebhookDetail,
  type WebhookRequestScope,
} from '../../helpers'
import { webhookUpdateSchema } from '../../../data/validators'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import type {
  WebhookDeleteCommandInput,
  WebhookDeleteCommandResult,
  WebhookUpdateCommandInput,
  WebhookUpdateCommandResult,
} from '../../../commands/webhooks'
import { invalidateWebhookSubscriptionCacheFor } from '../../../lib/subscription-cache'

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

function buildCommandContext(scope: WebhookRequestScope, request: Request): CommandRuntimeContext {
  return {
    container: scope.container,
    auth: scope.auth ? { ...scope.auth, tenantId: scope.tenantId } : null,
    tenantId: scope.tenantId,
    organizationScope: null,
    selectedOrganizationId: scope.organizationId,
    organizationIds: scope.allowedOrganizationIds,
    request,
  }
}

function commandErrorResponse(err: unknown): Response {
  if (isCrudHttpError(err)) return json(err.body, { status: err.status })
  const rejection = getCommandInterceptorHttpRejection(err)
  if (rejection) return json(rejection.body, { status: rejection.status })
  throw err
}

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

  try {
    const commandBus = scope.container.resolve('commandBus') as CommandBus
    const { result } = await commandBus.execute<WebhookUpdateCommandInput, WebhookUpdateCommandResult>(
      'webhooks.webhooks.update',
      { input: { ...parsed.data, id: params.id }, ctx: buildCommandContext(scope, request) },
    )
    await invalidateWebhookSubscriptionCacheFor(scope.container, result.webhook.tenantId)
    return json(serializeWebhookDetail(result.webhook, { revealCredentialHeaders: result.canRevealCredentials }))
  } catch (err) {
    return commandErrorResponse(err)
  }
}

export async function DELETE(request: Request, context: RouteContext): Promise<Response> {
  const scope = await resolveWebhookRequestScope(request, context.auth)
  if (scope instanceof Response) return scope

  const params = await context.params
  try {
    const commandBus = scope.container.resolve('commandBus') as CommandBus
    const { result } = await commandBus.execute<WebhookDeleteCommandInput, WebhookDeleteCommandResult>(
      'webhooks.webhooks.delete',
      { input: { id: params.id }, ctx: buildCommandContext(scope, request) },
    )
    await invalidateWebhookSubscriptionCacheFor(scope.container, result.tenantId)
    return json({ success: true })
  } catch (err) {
    return commandErrorResponse(err)
  }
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
        { status: 404, description: 'Webhook not found', schema: errorSchema },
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
        { status: 404, description: 'Webhook not found', schema: errorSchema },
      ],
    },
    DELETE: {
      summary: 'Delete webhook',
      description: 'Soft-deletes a webhook endpoint.',
      pathParams: z.object({ id: z.string().uuid() }),
      responses: [{ status: 200, description: 'Webhook deleted', schema: deleteResponseSchema }],
      errors: [
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 404, description: 'Webhook not found', schema: errorSchema },
      ],
    },
  },
}
