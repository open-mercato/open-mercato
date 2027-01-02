import { isDeepStrictEqual } from 'node:util'
import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { isApprovedAiMutation } from '@open-mercato/shared/lib/ai/api-operation-runner'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { resolveSingleOrganizationIdOrDeny } from '@open-mercato/core/modules/directory/utils/organizationScopeFilter'
import { isOrganizationReadAccessAllowed } from '@open-mercato/core/modules/directory/utils/organizationScopeGuard'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { resolveAuthActorId } from '../../../../lib/interactionRequestContext'
import { CustomerEntity } from '../../../../data/entities'
import { listGrantsForViewerOnPerson, listSharedChannelIds } from '../../../../lib/conversationShares'
import { isMessageOnPersonEmailHistory } from '../../../../lib/personEmailThreads'
import { CRM_OUTREACH_POLICY_ID } from '../../../../lib/outreachSuppression'
import type { SendAsUserService } from '@open-mercato/core/modules/communication_channels/lib/send-as-user'

export const metadata = {
  path: '/customers/people/[id]/emails',
  POST: {
    requireAuth: true,
    requireFeatures: ['customers.email.compose'],
  },
}

const MAX_COMPOSE_PLAIN_BODY_CHARS = 50_000
const MAX_COMPOSE_HTML_BODY_CHARS = 100_000

const composeSchema = z
  .object({
    userChannelId: z.string().uuid(),
    to: z.array(z.string().email()).min(1).max(50),
    cc: z.array(z.string().email()).max(50).optional(),
    bcc: z.array(z.string().email()).max(50).optional(),
    subject: z.string().min(1).max(500),
    body: z.string().min(1).max(MAX_COMPOSE_HTML_BODY_CHARS),
    bodyFormat: z.enum(['text', 'html']).default('html'),
    visibility: z.enum(['private', 'shared']).default('private'),
    inReplyTo: z.string().max(500).optional(),
    references: z.array(z.string().max(500)).max(50).optional(),
    parentMessageId: z.string().uuid().optional(),
    scheduledAt: z.coerce.date().optional(),
  })
  .strict()
  .superRefine((data, ctx) => {
    if (data.bodyFormat === 'text' && data.body.length > MAX_COMPOSE_PLAIN_BODY_CHARS) {
      ctx.addIssue({
        code: 'custom',
        path: ['body'],
        message: `Plain-text email body must contain at most ${MAX_COMPOSE_PLAIN_BODY_CHARS} characters`,
      })
    }
  })

const retrySchema = z.object({
  userChannelId: z.string().uuid(),
  retryMessageId: z.string().uuid(),
  deliveryFailureId: z.string().uuid(),
}).strict()
const emailRequestSchema = z.union([composeSchema, retrySchema])
const reviewFields = { stopOnReplySince: z.string().datetime().optional() }
const approvedEmailRequestSchema = z.union([
  composeSchema.safeExtend({ ...reviewFields, dealId: z.string().uuid().optional() }),
  retrySchema.extend(reviewFields),
])

type RbacService = {
  userHasAllFeatures: (
    userId: string,
    required: string[],
    scope: { tenantId: string | null; organizationId: string | null },
  ) => Promise<boolean>
}

async function callerHasFeature(
  container: { resolve: (name: string) => unknown },
  userId: string,
  feature: string,
  scope: { tenantId: string; organizationId: string | null },
): Promise<boolean> {
  try {
    const rbac = container.resolve('rbacService') as RbacService | undefined
    if (typeof rbac?.userHasAllFeatures !== 'function') return false
    return await rbac.userHasAllFeatures(userId, [feature], scope)
  } catch {
    return false
  }
}

type RouteContext = {
  params: Promise<{ id: string }> | { id: string }
}

export async function POST(req: Request, context: RouteContext): Promise<Response> {
  const { id: personId } = await context.params
  if (!z.string().uuid().safeParse(personId).success) {
    return NextResponse.json({ error: 'Invalid person id' }, { status: 400 })
  }

  const auth = await getAuthFromRequest(req)
  if (!auth?.sub || !auth?.tenantId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const approved = isApprovedAiMutation(req)
  const requestSchema = approved ? approvedEmailRequestSchema : emailRequestSchema
  let body: z.infer<typeof approvedEmailRequestSchema>
  try {
    body = requestSchema.parse(await readJsonSafe(req, null))
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Invalid request body' },
      { status: 422 },
    )
  }

  const container = await createRequestContainer()
  const userId = resolveAuthActorId(auth)
  const scope = await resolveOrganizationScopeForRequest({ container, auth, request: req })

  const em = (container.resolve('em') as EntityManager).fork()

  // 1. Verify the Person exists in the caller's tenant, then fail-closed on the
  //    record's own organization — same pattern as the [id]/route.ts GET handler.
  //    Loading by tenant + id (not a hand-rolled selected org) keeps this working
  //    under the "All organizations" scope; the record's own org then becomes the
  //    concrete org the guard and the outbound message are attributed to.
  const person = await findOneWithDecryption(
    em,
    CustomerEntity,
    {
      id: personId,
      kind: 'person',
      tenantId: auth.tenantId,
      deletedAt: null,
    } as never,
    undefined,
    { tenantId: auth.tenantId as string, organizationId: resolveSingleOrganizationIdOrDeny(scope, auth) ?? null },
  )
  if (!person) {
    return NextResponse.json({ error: 'Person not found' }, { status: 404 })
  }
  const organizationId = (person as { organizationId?: string | null }).organizationId ?? null
  if (!isOrganizationReadAccessAllowed({ scope, auth, organizationId })) {
    return NextResponse.json({ error: 'Person not found' }, { status: 404 })
  }

  // A reply parent decides which thread the sent email joins, so it must be an
  // email this caller could see on this Person's Emails tab — the same feature,
  // anchor and visibility rule as `GET .../email-threads`, including conversation
  // shares and shared team mailboxes. Anything else answers like an unknown id.
  const validateParent = async (parentMessageId: string | undefined): Promise<Response | null> => {
    if (parentMessageId) {
      const viewerUserId = auth.isApiKey ? null : auth.sub ?? null
      const shareScope = { tenantId: auth.tenantId as string, organizationId }
      const canViewPeople = await callerHasFeature(container, userId, 'customers.people.view', shareScope)
      const [sharedConversations, sharedChannelIds] = canViewPeople
        ? await Promise.all([
            listGrantsForViewerOnPerson(em, shareScope, viewerUserId, personId),
            listSharedChannelIds(em, shareScope, viewerUserId),
          ])
        : [[], []]
      const parentVisible =
        canViewPeople &&
        (await isMessageOnPersonEmailHistory(em, {
          personId,
          tenantId: auth.tenantId as string,
          organizationId,
          viewerUserId,
          userFeatures: undefined,
          sharedConversations,
          sharedChannelIds,
          messageId: parentMessageId,
        }))
      if (!parentVisible) {
        const { translate } = await resolveTranslations()
        return NextResponse.json(
          {
            error: translate(
              'customers.email.errors.parentMessageNotFound',
              'The email you are replying to was not found',
            ),
          },
          { status: 404 },
        )
      }
    }
    return null
  }
  const originalParentMessageId = 'parentMessageId' in body ? body.parentMessageId : undefined
  const parentError = await validateParent(originalParentMessageId)
  if (parentError) return parentError

  const approvedBody = approved ? approvedEmailRequestSchema.parse(body) : null
  const guardResult = await runRouteMutationGuards({
    container,
    req,
    auth: { tenantId: auth.tenantId, organizationId, userId },
    input: {
      resourceKind: 'customers.person',
      resourceId: personId,
      operation: 'custom',
      mutationPayload: body,
    },
    legacyOperation: 'custom',
  })
  if (!guardResult.ok) {
    return guardResult.response
  }
  if (guardResult.modifiedPayload) {
    const guarded = requestSchema.safeParse(guardResult.modifiedPayload)
    if (!guarded.success) {
      return NextResponse.json({ error: guarded.error.message }, { status: 422 })
    }
    body = guarded.data
  }
  if (approvedBody) {
    if (!isDeepStrictEqual(approvedBody, body)) {
      const { translate } = await resolveTranslations()
      return NextResponse.json({
        code: 'stale_version',
        error: translate('ai_assistant.errors.pendingSingleRecordStale', 'Record version changed since preview; re-propose the mutation.'),
      }, { status: 409 })
    }
    body = approvedBody
  }
  if ('parentMessageId' in body && body.parentMessageId !== originalParentMessageId) {
    const rewrittenParentError = await validateParent(body.parentMessageId)
    if (rewrittenParentError) return rewrittenParentError
  }

  // 2. Call the hub's send-as-user facade in-process (resolved via DI) so the
  //    customers module makes no HTTP self-call. `crmVisibility` and `crmPersonId`
  //    are injected as channelMetadata so the link-channel-message subscriber can
  //    anchor the sent message back to this Person on the
  //    `communication_channels.message.sent` event.
  const sendAsUserService = container.resolve(
    'communicationChannelsSendAsUser',
  ) as SendAsUserService

  const replyCheck = approvedBody ? { stopOnReplySince: approvedBody.stopOnReplySince ?? new Date().toISOString() } : {}
  const sendResult = await sendAsUserService(
    container,
    { userId: auth.sub as string, tenantId: auth.tenantId as string, organizationId, auth },
    'retryMessageId' in body ? {
      userChannelId: body.userChannelId,
      messageId: body.retryMessageId,
      retryFailed: {
        personId,
        requiredPolicyId: CRM_OUTREACH_POLICY_ID,
        deliveryFailureId: body.deliveryFailureId,
        ...replyCheck,
      },
    } : {
      userChannelId: body.userChannelId,
      to: body.to,
      cc: body.cc,
      bcc: body.bcc,
      subject: body.subject,
      body: body.bodyFormat === 'html' ? { html: body.body } : { plain: body.body },
      inReplyTo: body.inReplyTo,
      references: body.references,
      parentMessageId: body.parentMessageId,
      scheduledAt: body.scheduledAt,
      channelMetadata: {
        crmVisibility: body.visibility,
        crmPersonId: personId,
      },
      requiredPolicyIds: [CRM_OUTREACH_POLICY_ID],
      policyContext: {
        version: 1,
        channel: 'email',
        personId,
        ...replyCheck,
        ...(body.dealId ? { objects: [{ entityModule: 'customers', entityType: 'deal', entityId: body.dealId }] } : {}),
      },
    },
  )

  if (!sendResult.ok) {
    return NextResponse.json(
      {
        error: sendResult.error,
        ...(sendResult.code ? { code: sendResult.code } : {}),
        ...(sendResult.reasonCode ? { reasonCode: sendResult.reasonCode } : {}),
        ...(sendResult.recipients ? { recipients: sendResult.recipients } : {}),
        ...(sendResult.fieldErrors ? { fieldErrors: sendResult.fieldErrors } : {}),
      },
      { status: sendResult.status, headers: sendResult.headers },
    )
  }

  await guardResult.runAfterSuccess()

  if (sendResult.scheduledAt) {
    return NextResponse.json({
      messageId: sendResult.messageId,
      threadId: sendResult.threadId,
      scheduledAt: sendResult.scheduledAt,
    })
  }

  // Delivery is async (handled by the outbound queue worker), so this is the
  // enqueue time — not the provider send time — and the provider's external
  // message id is not known yet (the worker assigns it on successful delivery).
  return NextResponse.json({
    messageId: sendResult.messageId,
    threadId: sendResult.threadId,
    queuedAt: new Date().toISOString(),
  })
}

export const openApi = {
  tags: ['Customers', 'Email'],
  methods: {
    POST: {
      summary: 'Compose an email for a Person or retry failed recipients of a previous send',
      description: 'To retry, send only userChannelId, retryMessageId and the current deliveryFailureId. The original outreach policy and recipients are preserved.',
      tags: ['Customers', 'Email'],
      responses: [
        { status: 200, description: 'Email queued for send, or scheduled when `scheduledAt` is set (response carries `scheduledAt` instead of `queuedAt`)' },
        { status: 400, description: 'Invalid person id, or `scheduledAt` is in the past, too far ahead or not a whole minute (`fieldErrors.scheduledAt`)' },
        { status: 401, description: 'Unauthorized' },
        { status: 403, description: 'Missing customers.email.compose feature or mutation guard rejection' },
        { status: 404, description: 'Person or channel not found, or the reply parent is not an email the caller can see on this Person' },
        { status: 409, description: 'Channel not connected, CRM outreach suppressed, or delivery no longer eligible for retry' },
        { status: 422, description: 'Invalid request body, or `scheduledAt` set while scheduled sending is unavailable' },
        { status: 500, description: 'Send failed' },
      ],
    },
  },
}
export default POST
