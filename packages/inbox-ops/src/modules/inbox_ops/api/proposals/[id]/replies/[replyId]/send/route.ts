import { guardInboxMutation } from '../../../../../mutation'
import { createHash, randomUUID } from 'node:crypto'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { organizationEventScope } from '@open-mercato/shared/lib/events/organization-scope'
import { NextResponse } from 'next/server'
import { raw } from '@mikro-orm/core'
import { z } from 'zod'
import { Resend } from 'resend'
import { parseBooleanWithDefault } from '@open-mercato/shared/lib/boolean'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { EXTERNAL_EMAIL_BUDGET_SERVICE, type ExternalEmailBudgetService } from '@open-mercato/core/helpers/email/externalEmailBudget'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { RATE_LIMIT_UNAVAILABLE_FALLBACK, RATE_LIMIT_UNAVAILABLE_KEY } from '@open-mercato/shared/lib/ratelimit/helpers'
import { resolveDefaultEmailFromAddress } from '@open-mercato/shared/lib/email/config'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { InboxProposalAction, InboxEmail } from '../../../../../../data/entities'
import { draftReplyPayloadSchema } from '../../../../../../data/validators'
import { emitInboxOpsEvent } from '../../../../../../events'
import { createMessageRecordForReply } from '../../../../../../lib/messagesIntegration'
import {
  resolveRequestContext,
  resolveProposal,
  extractPathSegment,
  handleRouteError,
  isErrorResponse,
} from '../../../../../routeHelpers'
import { createLogger } from '@open-mercato/shared/lib/logger'

const logger = createLogger('inbox_ops').child({ component: 'reply-send' })
const budgetSubjectSchema = z.uuid()

function normalizeReplyHeader(value: string): string {
  return value.replace(/[\r\n]+[ \t]*/g, ' ').trim()
}

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['inbox_ops.replies.send'] },
}

export async function POST(req: Request) {
  try {
    const ctx = await resolveRequestContext(req)
    const url = new URL(req.url)
    const proposal = await resolveProposal(url, ctx)
    if (isErrorResponse(proposal)) return proposal

    const replyId = extractPathSegment(url, 'replies')
    if (!replyId) {
      return NextResponse.json({ error: 'Missing reply ID' }, { status: 400 })
    }

    const action = await findOneWithDecryption(
      ctx.em,
      InboxProposalAction,
      {
        id: replyId,
        proposalId: proposal.id,
        actionType: 'draft_reply',
        organizationId: ctx.organizationId,
        tenantId: ctx.tenantId,
        deletedAt: null,
      },
      undefined,
      ctx.scope,
    )

    if (!action) {
      return NextResponse.json({ error: 'Reply action not found' }, { status: 404 })
    }

    if (action.status !== 'executed') {
      return NextResponse.json(
        { error: `Cannot send reply — action must be accepted first (current status: "${action.status}")` },
        { status: 409 },
      )
    }

    const existingMetadata =
      action.metadata && typeof action.metadata === 'object' ? action.metadata : {}
    if ((existingMetadata as Record<string, unknown>).replySentAt) {
      return NextResponse.json(
        { error: 'Reply has already been sent for this action' },
        { status: 409 },
      )
    }

    const email = await findOneWithDecryption(
      ctx.em,
      InboxEmail,
      { id: proposal.inboxEmailId, ...ctx.scope, deletedAt: null },
      undefined,
      ctx.scope,
    )

    if (!email) {
      const { t } = await resolveTranslations()
      return NextResponse.json({ error: t('inbox_ops.errors.emailNotFound', 'Email not found') }, { status: 404 })
    }
    const payloadResult = draftReplyPayloadSchema.safeParse(action.payload)
    if (!payloadResult.success) {
      return NextResponse.json({ error: 'Reply payload missing required fields (to, subject, body)' }, { status: 400 })
    }
    const { to: toAddress, toName, subject: draftSubject, body } = payloadResult.data

    const apiKey = process.env.RESEND_API_KEY
    if (!apiKey) {
      return NextResponse.json({ error: 'Email service not configured' }, { status: 503 })
    }

    const emailDisabled =
      parseBooleanWithDefault(process.env.OM_DISABLE_EMAIL_DELIVERY, false) ||
      parseBooleanWithDefault(process.env.OM_TEST_MODE, false)
    if (emailDisabled) {
      return NextResponse.json({ error: 'Email delivery is disabled' }, { status: 503 })
    }

    const { inReplyToMessageId, references: payloadReferences } = payloadResult.data
    const fromAddress = resolveDefaultEmailFromAddress()
    if (!fromAddress) {
      return NextResponse.json({
        error: 'Email sender is not configured. Set NOTIFICATIONS_EMAIL_FROM, EMAIL_FROM, or ADMIN_EMAIL.',
      }, { status: 503 })
    }

    const budget = tryResolve<ExternalEmailBudgetService>(ctx.container, EXTERNAL_EMAIL_BUDGET_SERVICE)
    const apiKeyBudgetSubject = ctx.auth?.isApiKey
      ? budgetSubjectSchema.safeParse(ctx.auth.userId ?? ctx.auth.keyId)
      : null
    if (!budget || apiKeyBudgetSubject?.success === false) {
      const { t } = await resolveTranslations()
      return NextResponse.json({ error: t(RATE_LIMIT_UNAVAILABLE_KEY, RATE_LIMIT_UNAVAILABLE_FALLBACK) }, { status: 503 })
    }

    const subject = normalizeReplyHeader(draftSubject)
    const headers: Record<string, string> = {}
    const inReplyTo = normalizeReplyHeader(inReplyToMessageId || email?.messageId || '')
    if (inReplyTo) {
      headers['In-Reply-To'] = inReplyTo
    }
    const references = (payloadReferences ?? email?.emailReferences ?? [])
      .map(normalizeReplyHeader)
      .filter(Boolean)
      .join(' ')
    if (references) {
      headers['References'] = references
    }

    const message = {
      to: toAddress,
      from: fromAddress,
      subject,
      text: body,
      ...(Object.keys(headers).length > 0 ? { headers } : {}),
    }
    const key = 'inbox-reply/' + createHash('sha256')
      .update(JSON.stringify([ctx.tenantId, ctx.organizationId, action.id, message])).digest('hex')
    const previous = existingMetadata.replySendClaimedAt
    const now = Date.now()
    const claimedAt = new Date(now).toISOString()
    const startedAt = previous ? String(existingMetadata.replySendStartedAt) : claimedAt
    if (previous) {
      // Resend returns the original acceptance for an identical request for
      // 24 hours. Never restart that window or replay a legacy unkeyed send.
      const age = now - Date.parse(startedAt)
      if (existingMetadata.replySendKey !== key || !Number.isFinite(age) || age < 0 || age >= 23 * 60 * 60_000) {
        return NextResponse.json({ error: 'Verify the previous delivery with the email provider' }, { status: 409 })
      }
      if (!existingMetadata.replySendUncertainAt && now - Date.parse(String(previous)) < 5 * 60_000) {
        return NextResponse.json({ error: 'Reply send is already in progress' }, { status: 409 })
      }
    }

    const guard = await guardInboxMutation(req, ctx, 'inbox_proposal_action', action.id)
    if (!guard.ok) return guard.response
    const target = {
      id: action.id, proposalId: proposal.id, actionType: 'draft_reply' as const,
      ...ctx.scope, deletedAt: null, status: 'executed' as const,
    }
    const attempt = {
      replySendKey: key, replySendStartedAt: startedAt, replySendClaimedAt: claimedAt, replySendAttemptId: randomUUID(),
    }
    const claimed = await ctx.em.nativeUpdate(InboxProposalAction, {
      ...target,
      [raw(`coalesce("metadata"->>'replySentAt', '')`)]: '',
      [raw(`coalesce("metadata"->>'replySendClaimedAt', '')`)]: previous ?? '',
      [raw(`coalesce("metadata"->>'replySendAttemptId', '')`)]: existingMetadata.replySendAttemptId ?? '',
    }, {
      metadata: raw(`(coalesce("metadata", '{}'::jsonb) - 'replySendUncertainAt') || ?::jsonb`, [JSON.stringify(attempt)]),
    })
    if (!claimed) {
      return NextResponse.json({ error: 'Reply send is already in progress or has been sent for this action' }, { status: 409 })
    }

    const finish = (patch: Record<string, unknown>) => ctx.em.nativeUpdate(InboxProposalAction, {
      ...target, [raw(`("metadata"->>'replySendAttemptId')`)]: attempt.replySendAttemptId,
    }, {
      metadata: raw(`("metadata" - 'replySendAttemptId' - 'replySendClaimedAt' - 'replySendStartedAt'
        - 'replySendKey' - 'replySendUncertainAt') || ?::jsonb`, [JSON.stringify(patch)]),
    })
    // A refusal of a retry cannot disprove acceptance of the original attempt.
    const recordFailure = (definite: boolean) => finish(definite && !previous ? {} : {
      ...attempt, replySendUncertainAt: new Date().toISOString(),
    })

    let budgetResponse: Response | null
    try {
      budgetResponse = await budget.reserve({ tenantId: ctx.tenantId, userId: apiKeyBudgetSubject?.data ?? ctx.userId }, toAddress)
    } catch (error) {
      await recordFailure(true)
      throw error
    }
    if (budgetResponse) {
      await recordFailure(true)
      return budgetResponse
    }

    let result
    try {
      result = await new Resend(apiKey).emails.send(message, { idempotencyKey: key })
    } catch (error) {
      await recordFailure(false)
      reportTelemetryError(error, { module: 'inbox_ops', code: 'inbox_ops.reply_delivery_uncertain' })
      return NextResponse.json({ error: 'Reply delivery could not be confirmed' }, { status: 502 })
    }
    if (result.error || !result.data?.id) {
      const status = result.error?.statusCode
      await recordFailure(status != null && [400, 401, 403, 404, 422, 429].includes(status))
      return NextResponse.json({ error: 'Failed to send email' }, { status: 502 })
    }

    const sentMessageId = result.data.id
    // Commit acceptance before any optional side effects. If this write fails,
    // a stale claim can be reconciled using the original key.
    if (!await finish({ replySentAt: new Date().toISOString(), sentMessageId, replySendKey: key })) {
      return NextResponse.json({ error: 'Reply delivery is being reconciled' }, { status: 409 })
    }
    const messagesResult = await createMessageRecordForReply(
      { to: toAddress, toName, subject, body },
      proposal.inboxEmailId,
      {
        container: ctx.container,
        scope: {
          tenantId: ctx.tenantId,
          organizationId: ctx.organizationId,
          userId: ctx.userId,
        },
      },
    )

    if (messagesResult) {
      await ctx.em.nativeUpdate(InboxProposalAction, {
        ...target, [raw(`("metadata"->>'sentMessageId')`)]: sentMessageId,
      }, { metadata: raw(`"metadata" || jsonb_build_object('messageRecordId', ?::text)`, [messagesResult.messageId]) })
    }

    try {
      await emitInboxOpsEvent('inbox_ops.reply.sent', {
        proposalId: proposal.id,
        actionId: replyId,
        tenantId: ctx.tenantId,
        organizationId: ctx.organizationId,
        toAddress,
        sentMessageId,
        messageRecordId: messagesResult?.messageId ?? null,
      }, organizationEventScope(ctx))
    } catch (eventError) {
      logger.error('Failed to emit event', { err: eventError })
    }

    await guard.runAfterSuccess()
    return NextResponse.json({
      ok: true,
      sentMessageId,
      ...(messagesResult ? { messageRecordId: messagesResult.messageId } : {}),
    })
  } catch (err) {
    return handleRouteError(err, 'send reply')
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'InboxOps',
  summary: 'Send draft reply',
  methods: {
    POST: {
      summary: 'Send a draft reply email and register it in messages when available',
      description: 'Sends the draft_reply action payload via the configured email provider. When the messages module is available, also records the sent reply as an internal message record. Sets In-Reply-To and References headers for threading.',
      responses: [
        { status: 200, description: 'Reply sent successfully' },
        { status: 400, description: 'Missing required payload fields' },
        { status: 404, description: 'Reply action not found' },
        { status: 409, description: 'Action in invalid state for sending, or a send is already in progress / completed for this reply' },
        { status: 429, description: 'External email budget exhausted' },
        { status: 502, description: 'Email delivery failed' },
        { status: 503, description: 'Email delivery or external email budget unavailable' },
      ],
    },
  },
}
