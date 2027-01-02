/**
 * Phase 2d — invitation email dispatch.
 *
 * The `forms.invitation.send` command stamps `sent_at`/`send_count` and emits
 * `forms.invitation.sent`. This subscriber reacts to that event and performs a
 * best-effort email delivery for the recipient.
 *
 * IMPORTANT — token recoverability: a personal invitation's raw token is shown
 * exactly once at create time (only its SHA-256 hash is persisted). The hash is
 * one-way, so a fresh personal-link cannot be derived here. Therefore:
 *
 *   - The PRIMARY personal-link email is enqueued inline by the
 *     `forms.invitation.create` command via `enqueueInvitationEmail(...)` while
 *     the raw token is still in hand (link = `<APP_URL>/i/<rawToken>`).
 *     That emit is marked `source: 'create'` and skipped here, so the
 *     recipient gets exactly one e-mail at create time.
 *   - This subscriber handles the RESEND path: it sends a generic
 *     "you have a form to complete" reminder WITHOUT a token link (since the
 *     raw token is unrecoverable). Operators re-issue a personal link by
 *     creating a fresh invitation when a working link must be re-delivered.
 *
 * Every email path is fail-soft: failures are recorded on
 * `invitation.last_error` and swallowed — invitation validity never depends on
 * email delivery (R-2d-7).
 */

import * as React from 'react'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import {
  EXTERNAL_EMAIL_BUDGET_SERVICE,
  type ExternalEmailBudgetService,
} from '@open-mercato/core/helpers/email/externalEmailBudget'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { sendEmail } from '@open-mercato/shared/lib/email/send'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { FormInvitation } from '../data/entities'

const logger = createLogger('forms').child({ component: 'invitation-email' })
const budgetSubjectSchema = z.string().uuid()

export const metadata = {
  event: 'forms.invitation.sent',
  persistent: true,
  id: 'forms.invitation-email',
}

type ResolveContainer = {
  resolve: <T = unknown>(key: string) => T
  hasRegistration?: (key: string) => boolean
}

type SubscriberContext = {
  tenantId?: string | null
  organizationId?: string | null
  container: ResolveContainer
}

type InvitationSentPayload = {
  invitationId: string
  distributionId: string
  source?: 'create' | 'send'
  budgetReserved?: boolean
}

type InvitationEmailCopy = {
  subject: string
  heading: string
  greeting: string
  body: string
  cta: string | null
  link: string | null
  footer: string
}

function resolveAppUrl(): string | null {
  const raw = process.env.APP_URL?.trim()
  if (!raw) return null
  return raw.replace(/\/$/, '')
}

function buildInvitationEmailElement(copy: InvitationEmailCopy): React.ReactElement {
  const children: React.ReactNode[] = [
    React.createElement('h1', { key: 'heading' }, copy.heading),
    React.createElement('p', { key: 'greeting' }, copy.greeting),
    React.createElement('p', { key: 'body' }, copy.body),
  ]
  if (copy.cta && copy.link) {
    children.push(React.createElement('a', { key: 'cta', href: copy.link }, copy.cta))
  }
  children.push(React.createElement('p', { key: 'footer' }, copy.footer))
  return React.createElement('div', null, children)
}

/**
 * Persist a delivery error on the invitation row. Best-effort: never throws.
 */
async function recordInvitationError(
  em: EntityManager,
  invitation: FormInvitation,
  message: string,
): Promise<void> {
  try {
    invitation.lastError = message.slice(0, 1000)
    invitation.updatedAt = new Date()
    await em.flush()
  } catch {
    // Swallow — error recording must never escalate a soft failure.
  }
}

/**
 * Best-effort invitation email delivery. Called inline from
 * `forms.invitation.create` (with a fresh personal link) and from this
 * subscriber on resend (without a link). The supplied `em` MUST already be
 * scoped to the invitation; the caller owns the unit of work.
 *
 * Returns `true` when an email was dispatched, `false` when skipped or failed.
 */
export async function enqueueInvitationEmail(args: {
  em: EntityManager
  invitation: FormInvitation
  recipientEmail: string | null
  link: string | null
}): Promise<boolean> {
  const { em, invitation, recipientEmail, link } = args
  const email = recipientEmail?.trim() ?? null
  if (!email) {
    await recordInvitationError(em, invitation, 'no recipient email')
    return false
  }

  try {
    const { translate } = await resolveTranslations()
    const name = invitation.recipientName?.trim() || email
    const copy: InvitationEmailCopy = {
      subject: translate('forms.invitation.email.subject', 'You have a form to complete'),
      heading: translate('forms.invitation.email.heading', 'A form is waiting for you'),
      greeting: translate('forms.invitation.email.greeting', 'Hi {name},', { name }),
      body: link
        ? translate(
            'forms.invitation.email.body',
            'You have been invited to complete a form. Use the secure link below to begin.',
          )
        : translate(
            'forms.invitation.email.body_reminder',
            'This is a reminder that you have a form to complete. Please use the link previously sent to you to continue.',
          ),
      cta: link ? translate('forms.invitation.email.cta', 'Open form') : null,
      link,
      footer: translate('forms.invitation.email.footer', 'Open Mercato Forms'),
    }

    await sendEmail({
      to: email,
      subject: copy.subject,
      react: buildInvitationEmailElement(copy),
      tenantId: invitation.tenantId,
      organizationId: invitation.organizationId,
    })
    return true
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    await recordInvitationError(em, invitation, message)
    return false
  }
}

export default async function handleInvitationSent(
  payload: InvitationSentPayload,
  ctx: SubscriberContext,
): Promise<void> {
  // The create command already delivered the personal-link e-mail inline.
  const { tenantId, organizationId } = ctx
  if (payload.source === 'create' || !tenantId || !organizationId) return

  let em: EntityManager
  try {
    em = (ctx.container.resolve('em') as EntityManager).fork()
  } catch {
    return
  }

  const invitation = await findOneWithDecryption(
    em,
    FormInvitation,
    { id: payload.invitationId, distributionId: payload.distributionId, tenantId, organizationId, deletedAt: null },
    undefined,
    { tenantId, organizationId },
  )
  if (!invitation || invitation.status === 'revoked' || invitation.status === 'submitted') return

  const recipientEmail = invitation.recipientEmail?.trim() ?? null
  if (recipientEmail && payload.budgetReserved !== true) {
    const parsedSubject = budgetSubjectSchema.safeParse(invitation.createdBy ?? tenantId)
    const fallbackSubject = parsedSubject.success ? parsedSubject : budgetSubjectSchema.safeParse(tenantId)
    if (!fallbackSubject.success) {
      await recordInvitationError(em, invitation, 'external email budget unavailable')
      return
    }
    let budgetResponse: Response | null
    try {
      const budget = tryResolve<ExternalEmailBudgetService>(ctx.container, EXTERNAL_EMAIL_BUDGET_SERVICE)
      if (!budget) {
        await recordInvitationError(em, invitation, 'external email budget unavailable')
        return
      }
      budgetResponse = await budget.reserve(
        { tenantId, userId: fallbackSubject.data },
        recipientEmail,
        { windowCost: 1 },
      )
    } catch (error) {
      logger.error('forms.invitation.sent external email budget check failed', { err: error, invitationId: invitation.id })
      try {
        getTelemetryRuntime()?.reportError(error, {
          module: 'forms',
          code: 'forms.invitation_email_budget_failed',
          attributes: { invitationId: invitation.id },
        })
      } catch (reportFailure) {
        logger.warn('forms.invitation.sent budget error report failed', { err: reportFailure })
      }
      await recordInvitationError(em, invitation, 'external email budget unavailable')
      return
    }
    if (budgetResponse) {
      const body = await readJsonSafe<{ error?: unknown }>(budgetResponse.clone(), {})
      const message = typeof body?.error === 'string' && body.error.trim().length > 0
        ? body.error.trim()
        : budgetResponse.status === 429
          ? 'external email budget exceeded'
          : 'external email budget unavailable'
      await recordInvitationError(em, invitation, message)
      return
    }
  }

  // Resend path: the raw token is unrecoverable, so no fresh link is built.
  await enqueueInvitationEmail({
    em,
    invitation,
    recipientEmail,
    link: null,
  })
}
