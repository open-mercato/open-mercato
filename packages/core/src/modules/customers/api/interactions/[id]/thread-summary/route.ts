import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import { E } from '#generated/entities.ids.generated'
import { resolveRouteRecordReadGuard, type RecordReadGuard } from '@open-mercato/shared/lib/access/route'
import { getAuthFromRequest, type AuthContext } from '@open-mercato/shared/lib/auth/server'
import type { CommandBus } from '@open-mercato/shared/lib/commands'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveSupportedLocalesForRequest } from '@open-mercato/shared/lib/i18n/locale-registry'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { authorizeFeatures } from '@open-mercato/shared/security/featurePolicy'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { resolveSingleOrganizationIdOrDeny } from '@open-mercato/core/modules/directory/utils/organizationScopeFilter'
import { isOrganizationReadAccessAllowed } from '@open-mercato/core/modules/directory/utils/organizationScopeGuard'
import {
  EMAIL_THREAD_SUMMARY_CREATE_COMMAND_ID,
  type EmailThreadSummaryCreateResult,
} from '../../../../commands/emailThreadSummaries'
import { CustomerEmailThreadSummary, CustomerInteraction } from '../../../../data/entities'
import {
  emailThreadSummarySentimentSchema,
  type EmailThreadSummaryCreateCommandInput,
} from '../../../../data/validators'
import { listGrantsForViewerOnPerson, listSharedChannelIds } from '../../../../lib/conversationShares'
import {
  buildEmailThreadSummaryPrompt,
  computeMessageSetDigest,
  EMAIL_THREAD_SUMMARY_FEATURE,
  EMAIL_THREAD_SUMMARY_RESOURCE_KIND,
  EMAIL_THREAD_SUMMARY_WINDOW_SIZE,
} from '../../../../lib/emailThreadSummary'
import {
  acquireEmailThreadSummaryFlight,
  checkEmailThreadSummaryRateLimit,
} from '../../../../lib/emailThreadSummaryGuards'
import { runEmailThreadSummary } from '../../../../lib/emailThreadSummaryRunner'
import { readSummaryEpoch, resolveStaffUserIdsByEmail } from '../../../../lib/emailThreadSummaryStore'
import {
  loadEmailThreadWindowMessages,
  resolveEmailThreadMembership,
  type EmailThreadMessageReader,
} from '../../../../lib/personEmailThreads'
import { isEmailHiddenFrom } from '../../../../lib/visibilityFilter'

const logger = createLogger('customers').child({ component: 'email-thread-summary' })

export const metadata = {
  path: '/customers/interactions/[id]/thread-summary',
  POST: {
    requireAuth: true,
    requireFeatures: ['customers.interactions.view'],
  },
}

const refusalReasonSchema = z.enum(['unavailable', 'forbidden', 'empty', 'busy', 'failed'])

const summaryResponseSchema = z.object({
  ok: z.literal(true),
  summary: z.string(),
  sentiment: emailThreadSummarySentimentSchema,
  messageCount: z.number().int(),
  generatedAt: z.string(),
  cached: z.boolean(),
})

const refusalResponseSchema = z.object({
  ok: z.literal(false),
  reason: refusalReasonSchema,
})

const errorResponseSchema = z.object({ error: z.string() })

type RefusalReason = z.infer<typeof refusalReasonSchema>

type RouteContext = { params: Promise<{ id: string }> | { id: string }; auth?: AuthContext }

type AnchorInteraction = Pick<
  CustomerInteraction,
  'id' | 'organizationId' | 'entity' | 'externalMessageId' | 'authorUserId' | 'visibility' | 'channelId' | 'interactionType'
>

const ANCHOR_FIELDS = [
  'id',
  'organizationId',
  'entity',
  'externalMessageId',
  'authorUserId',
  'visibility',
  'channelId',
  'interactionType',
] as const

async function notFound(translate: (key: string, fallback?: string) => string): Promise<Response> {
  return NextResponse.json({ error: translate('customers.emailSummary.errors.notFound', 'Email not found') }, { status: 404 })
}

const EMAIL_CONTENT_PROBE = 'readable'

/**
 * A summary repeats the subject and the body, so a viewer whose field access hides or masks
 * either of them on interactions must not get one.
 */
async function mayReadEmailContent(recordAccess: RecordReadGuard): Promise<boolean> {
  const projected: Record<string, unknown> = await recordAccess.projectRecord(E.customers.customer_interaction, {
    title: EMAIL_CONTENT_PROBE,
    body: EMAIL_CONTENT_PROBE,
  })
  return projected.title === EMAIL_CONTENT_PROBE && projected.body === EMAIL_CONTENT_PROBE
}

function refusal(reason: RefusalReason): Response {
  return NextResponse.json({ ok: false, reason })
}

function readErrorCode(error: unknown): string | null {
  if (typeof error !== 'object' || error === null) return null
  const code: unknown = Reflect.get(error, 'code')
  return typeof code === 'string' ? code : null
}

function reportStoreFailure(shape: { code: string | null; reason: string | null; interactionId: string }): void {
  logger.warn('Email thread summary was not stored', shape)
  getTelemetryRuntime()?.reportError(new Error('[internal] email_thread_summary_store_failed'), {
    module: 'customers',
    code: 'customers.email_thread_summary_store_failed',
    attributes: { code: shape.code ?? undefined, reason: shape.reason ?? undefined },
  })
}

export async function POST(req: Request, context: RouteContext): Promise<Response> {
  const { translate, locale: resolvedLocale } = await resolveTranslations({
    supportedLocales: await resolveSupportedLocalesForRequest(),
  })
  const { id } = await context.params
  if (!z.string().uuid().safeParse(id).success) {
    return NextResponse.json(
      { error: translate('customers.emailSummary.errors.invalidInteractionId', 'Invalid interaction id') },
      { status: 400 },
    )
  }

  const auth = context.auth !== undefined ? context.auth : await getAuthFromRequest(req)
  if (!auth?.sub || !auth?.tenantId) {
    return NextResponse.json({ error: translate('customers.emailSummary.errors.unauthorized', 'Unauthorized') }, { status: 401 })
  }
  if (auth.isApiKey) {
    return NextResponse.json({ error: translate('customers.emailSummary.errors.apiKeyForbidden', 'Forbidden') }, { status: 403 })
  }
  const tenantId = auth.tenantId
  const viewerUserId = auth.sub

  const container = await createRequestContainer()
  // Fork: the decrypted anchor and thread rows stay out of the identity map of the request EntityManager that the guards, the AI runtime and the command bus share.
  const em = (container.resolve('em') as EntityManager).fork()

  const epoch = await readSummaryEpoch(em, tenantId)

  const organizationScope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
  const interaction = (await findOneWithDecryption(
    em,
    CustomerInteraction,
    { id, tenantId, deletedAt: null, interactionType: 'email' },
    { fields: ANCHOR_FIELDS },
    { tenantId, organizationId: resolveSingleOrganizationIdOrDeny(organizationScope, auth) ?? null },
  )) as AnchorInteraction | null
  if (!interaction) return notFound(translate)

  const organizationId = interaction.organizationId ?? null
  const entityId = interaction.entity?.id ?? null
  const externalMessageId = interaction.externalMessageId ?? null
  if (!organizationId || !entityId || !externalMessageId) return notFound(translate)
  if (!isOrganizationReadAccessAllowed({ scope: organizationScope, auth, organizationId })) return notFound(translate)

  const recordAccess = resolveRouteRecordReadGuard(container, { request: req, auth })
  const [interactionReadable, entityReadable] = await Promise.all([
    recordAccess.canRead(E.customers.customer_interaction, id),
    recordAccess.canRead(E.customers.customer_entity, entityId),
  ])
  if (!interactionReadable || !entityReadable) return notFound(translate)
  if (!(await mayReadEmailContent(recordAccess))) return notFound(translate)

  const dataScope = { tenantId, organizationId }
  const [sharedConversations, sharedChannelIds] = await Promise.all([
    listGrantsForViewerOnPerson(em, dataScope, viewerUserId, entityId),
    listSharedChannelIds(em, dataScope, viewerUserId),
  ])
  const anchorHidden = isEmailHiddenFrom({
    interactionType: interaction.interactionType,
    visibility: interaction.visibility,
    authorUserId: interaction.authorUserId,
    currentUserId: viewerUserId,
    personEntityId: entityId,
    sharedConversations,
    channelId: interaction.channelId,
    sharedChannelIds,
  })
  if (anchorHidden) return notFound(translate)

  const membership = await resolveEmailThreadMembership(em, {
    anchor: { entityId, externalMessageId },
    tenantId,
    organizationId,
    viewerUserId,
    sharedConversations,
    sharedChannelIds,
    threadReader: tryResolve<EmailThreadMessageReader>(container, 'messageThreadReader') ?? null,
    filterReadableInteractionIds: (ids) => recordAccess.filterIds(E.customers.customer_interaction, ids),
    windowSize: EMAIL_THREAD_SUMMARY_WINDOW_SIZE,
  })
  if (!membership.ok) {
    if (membership.reason === 'not_found') return notFound(translate)
    return refusal('unavailable')
  }
  if (membership.window.length === 0) return refusal('empty')

  const messageSetDigest = computeMessageSetDigest(membership.window)
  const locale = resolvedLocale
  const summaryKey = {
    tenantId,
    organizationId,
    entityId,
    threadKey: membership.threadKey,
    messageSetDigest,
    locale,
  }

  const stored = await findOneWithDecryption(em, CustomerEmailThreadSummary, summaryKey, undefined, dataScope)
  if (stored) {
    return NextResponse.json({
      ok: true,
      summary: stored.summary,
      sentiment: stored.sentiment,
      messageCount: stored.messageCount,
      generatedAt: stored.createdAt.toISOString(),
      cached: true,
    })
  }

  const rbacService = container.resolve('rbacService') as RbacService
  const acl = await rbacService.loadAcl(viewerUserId, dataScope)
  const maySummarize = authorizeFeatures([EMAIL_THREAD_SUMMARY_FEATURE], {
    grantedFeatures: acl.features,
    unrestricted: acl.isSuperAdmin,
  })
  if (!maySummarize) return refusal('forbidden')

  const rateLimited = await checkEmailThreadSummaryRateLimit(container, { userId: viewerUserId, tenantId })
  if (rateLimited) return rateLimited

  const flight = await acquireEmailThreadSummaryFlight(container, {
    tenantId,
    organizationId,
    entityId,
    messageSetDigest,
    locale,
  })
  if (!flight.acquired) return refusal('busy')

  try {
    const guardResult = await runRouteMutationGuards({
      container,
      req,
      auth: { tenantId, organizationId, userId: viewerUserId },
      input: {
        resourceKind: EMAIL_THREAD_SUMMARY_RESOURCE_KIND,
        resourceId: id,
        operation: 'create',
      },
    })
    if (!guardResult.ok) return guardResult.response

    const entries = await loadEmailThreadWindowMessages(em, { window: membership.window, tenantId, organizationId })
    const staffUserIdByEmail = await resolveStaffUserIdsByEmail(
      em,
      dataScope,
      entries.filter((entry) => entry.message.direction === 'inbound').map((entry) => entry.message.fromEmail),
    )
    const prompt = buildEmailThreadSummaryPrompt({
      messages: entries.map((entry) => ({
        direction: entry.message.direction,
        fromName: entry.message.fromName,
        fromEmail: entry.message.fromEmail,
        authorUserId: entry.authorUserId,
        subject: entry.message.subject,
        bodyText: entry.message.bodyText,
        sentAt: entry.message.sentAt,
      })),
      staffUserIdByEmail,
      locale,
    })
    if (prompt.empty) return refusal('empty')

    const run = await runEmailThreadSummary({
      container,
      prompt: prompt.prompt,
      authContext: {
        tenantId,
        organizationId,
        userId: viewerUserId,
        features: acl.features,
        isSuperAdmin: acl.isSuperAdmin,
      },
      interactionId: id,
      entityId,
      messageCount: prompt.messageCount,
    })
    if (!run.ok) return refusal(run.reason)

    let storeResult: EmailThreadSummaryCreateResult
    try {
      const commandBus = container.resolve('commandBus') as CommandBus
      const execution = await commandBus.execute<EmailThreadSummaryCreateCommandInput, EmailThreadSummaryCreateResult>(
        EMAIL_THREAD_SUMMARY_CREATE_COMMAND_ID,
        {
          input: {
            ...summaryKey,
            summary: run.output.summary,
            sentiment: run.output.sentiment,
            messageCount: prompt.messageCount,
            expectedEpoch: epoch,
          },
          ctx: {
            container,
            auth,
            organizationScope: null,
            selectedOrganizationId: organizationId,
            organizationIds: [organizationId],
          },
        },
      )
      storeResult = execution.result
    } catch (error) {
      const rejection = getCommandInterceptorHttpRejection(error)
      if (rejection) return NextResponse.json(rejection.body, { status: rejection.status })
      reportStoreFailure({ code: readErrorCode(error), reason: null, interactionId: id })
      return refusal('failed')
    }

    if (storeResult.inserted) {
      await guardResult.runAfterSuccess()
      return NextResponse.json({
        ok: true,
        summary: run.output.summary,
        sentiment: run.output.sentiment,
        messageCount: prompt.messageCount,
        generatedAt: new Date().toISOString(),
        cached: false,
      })
    }

    if (storeResult.reason === 'stale') {
      logger.info('Email thread summary was not stored', { code: null, reason: 'stale', interactionId: id })
      return refusal('failed')
    }
    if (storeResult.reason) {
      reportStoreFailure({ code: null, reason: storeResult.reason, interactionId: id })
      return refusal('failed')
    }

    const winner = await findOneWithDecryption(em, CustomerEmailThreadSummary, summaryKey, undefined, dataScope)
    if (!winner) return refusal('failed')
    return NextResponse.json({
      ok: true,
      summary: winner.summary,
      sentiment: winner.sentiment,
      messageCount: winner.messageCount,
      generatedAt: winner.createdAt.toISOString(),
      cached: true,
    })
  } finally {
    await flight.release()
  }
}

export const openApi = {
  tags: ['Customers', 'Email'],
  methods: {
    POST: {
      summary: 'Get or generate the AI summary and sentiment of an email thread',
      description:
        'Returns the stored summary of the thread the email belongs to, as the caller can read it, or generates one. '
        + 'Reading a stored summary needs customers.interactions.view; generating needs customers.email.summarize. '
        + 'Session only: API keys are refused. Refusals are 200 bodies with ok=false; '
        + 'reason=busy means another request is generating the same summary right now and the caller may retry shortly.',
      tags: ['Customers', 'Email'],
      responses: [
        {
          status: 200,
          description: 'The summary, or a refusal with a reason',
          schema: z.union([summaryResponseSchema, refusalResponseSchema]),
        },
      ],
      errors: [
        { status: 400, description: 'Invalid interaction id', schema: errorResponseSchema },
        { status: 401, description: 'Unauthorized', schema: errorResponseSchema },
        { status: 403, description: 'API key caller or missing customers.interactions.view', schema: errorResponseSchema },
        { status: 404, description: 'Email not found, not a channel email, or not readable', schema: errorResponseSchema },
        { status: 422, description: 'Rejected by a mutation guard or a command interceptor' },
        { status: 429, description: 'Generation rate limit reached', schema: errorResponseSchema },
      ],
    },
  },
}

export default POST
