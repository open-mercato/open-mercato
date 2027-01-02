import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { formatCurrency } from '@open-mercato/ui/utils/format'
import { loadSalesSettings } from '../../../commands/settings'
import { normalizeQuoteValidityDays } from '../../../lib/quoteValidity'
import { NextResponse } from 'next/server'
import { z } from 'zod'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import {
  EXTERNAL_EMAIL_BUDGET_SERVICE,
  type ExternalEmailBudgetService,
} from '@open-mercato/core/helpers/email/externalEmailBudget'
import {
  RATE_LIMIT_UNAVAILABLE_FALLBACK,
  RATE_LIMIT_UNAVAILABLE_KEY,
} from '@open-mercato/shared/lib/ratelimit/helpers'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { resolveSingleOrganizationIdOrDeny } from '@open-mercato/core/modules/directory/utils/organizationScopeFilter'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { resolveTranslations, detectLocale } from '@open-mercato/shared/lib/i18n/server'
import { CrudHttpError, isCrudHttpError, notFound } from '@open-mercato/shared/lib/crud/errors'
import { invalidateCrudCache } from '@open-mercato/shared/lib/crud/cache'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import type { EntityManager } from '@mikro-orm/postgresql'
import crypto from 'node:crypto'
import { recurringQuoteConversionErrorSchema } from '../../openapi'
import { withScopedPayload } from '../../utils'
import { hashAuthToken } from '../../../../auth/lib/tokenHash'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { parseDecryptedFieldValue } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { SalesQuote, SalesQuoteLine } from '../../../data/entities'
import { loadQuoteRecurrenceSnapshot } from '../../../lib/recurrenceStore'
import { lockSalesDocumentRow } from '../../../commands/shared'
import { assertRecurringQuoteConvertible } from '../../../lib/recurringOrderGuard'
import { formatRecurrenceSchedule, formatRecurringTotalLabel } from '../../../lib/recurrenceLabel'
import { quoteSendSchema } from '../../../data/validators'
import { sendEmail } from '@open-mercato/shared/lib/email/send'
import { resolveStatusEntryIdByValue } from '../../../lib/statusHelpers'
import { QuoteSentEmail, type QuoteSentEmailCopy } from '../../../emails/QuoteSentEmail'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { resolveDateLocaleSettingsForScope } from '@open-mercato/shared/lib/date-locale/registry'
import { formatQuoteValidUntil } from '../../../lib/quoteEmailDates'
import { resolveQuoteSenderUserId } from '../../../lib/quoteAcceptanceRecipient'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'

const logger = createLogger('sales')
const budgetSubjectSchema = z.string().uuid()

function reportQuoteSendError(error: unknown, code: 'sales.quote_email_failed' | 'sales.quote_send_failed' | 'sales.quote_email_budget_failed'): void {
  try {
    getTelemetryRuntime()?.reportError(error, { module: 'sales', code })
  } catch (reportFailure) {
    logger.warn('sales.quotes.send.reportFailed', { err: reportFailure })
  }
}

async function reserveQuoteExternalEmailBudget(
  container: CommandRuntimeContext['container'],
  auth: CommandRuntimeContext['auth'],
  tenantId: string,
  recipients: readonly string[],
): Promise<Response | null> {
  const rawSubject = auth?.isApiKey ? (auth.userId ?? auth.keyId) : auth?.sub
  const parsedSubject = budgetSubjectSchema.safeParse(rawSubject)
  if (!parsedSubject.success) {
    const { translate } = await resolveTranslations()
    return NextResponse.json(
      { error: translate(RATE_LIMIT_UNAVAILABLE_KEY, RATE_LIMIT_UNAVAILABLE_FALLBACK) },
      { status: 503 },
    )
  }

  try {
    const budget = tryResolve<ExternalEmailBudgetService>(container, EXTERNAL_EMAIL_BUDGET_SERVICE)
    if (!budget) {
      const { translate } = await resolveTranslations()
      return NextResponse.json(
        { error: translate(RATE_LIMIT_UNAVAILABLE_KEY, RATE_LIMIT_UNAVAILABLE_FALLBACK) },
        { status: 503 },
      )
    }
    return await budget.reserve(
      { tenantId, userId: parsedSubject.data },
      recipients,
      { windowCost: recipients.length },
    )
  } catch (err) {
    logger.error('sales.quotes.send external email budget check failed', { err, tenantId })
    reportQuoteSendError(err, 'sales.quote_email_budget_failed')
    const { translate } = await resolveTranslations()
    return NextResponse.json(
      { error: translate(RATE_LIMIT_UNAVAILABLE_KEY, RATE_LIMIT_UNAVAILABLE_FALLBACK) },
      { status: 503 },
    )
  }
}

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['sales.quotes.manage'] },
}

type RequestContext = {
  ctx: CommandRuntimeContext
}

async function resolveRequestContext(req: Request): Promise<RequestContext> {
  const container = await createRequestContainer()
  const auth = await getAuthFromRequest(req)
  const { translate } = await resolveTranslations()

  if (!auth || !auth.tenantId) {
    throw new CrudHttpError(401, { error: translate('sales.documents.errors.unauthorized', 'Unauthorized') })
  }

  const scope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
  const organizationId = resolveSingleOrganizationIdOrDeny(scope, auth) ?? null
  if (!organizationId) {
    throw new CrudHttpError(400, {
      error: translate('sales.documents.errors.organization_required', 'Organization context is required'),
    })
  }

  const ctx: CommandRuntimeContext = {
    container,
    auth,
    organizationScope: scope,
    selectedOrganizationId: organizationId,
    organizationIds: scope?.filterIds ?? (auth.orgId ? [auth.orgId] : null),
    request: req,
  }

  return { ctx }
}

function normalizeRecord(value: unknown): Record<string, unknown> | null {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>
  if (typeof value !== 'string') return null
  const parsed = parseDecryptedFieldValue(value)
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
    ? parsed as Record<string, unknown>
    : null
}

/** Lower-cased, de-duplicated CC list without the primary recipient (#8460). */
function resolveCcRecipients(requested: string[], primary: string): string[] {
  const primaryKey = primary.trim().toLowerCase()
  const seen = new Set<string>()
  const result: string[] = []
  for (const entry of requested) {
    const key = entry.trim().toLowerCase()
    if (!key || key === primaryKey || seen.has(key)) continue
    seen.add(key)
    result.push(entry.trim())
  }
  return result
}

/**
 * Mails each CC recipient their own copy of the quote details. The acceptance link is a
 * bearer capability reserved for the main recipient, so these copies never carry it, and
 * a copy that fails must not turn a delivered quote into a reported failure.
 */
async function sendCcCopies(
  quote: SalesQuote,
  recipients: string[],
  subject: string,
  copy: QuoteSentEmailCopy,
): Promise<void> {
  for (const recipient of recipients) {
    try {
      await sendEmail({
        to: recipient,
        subject,
        react: QuoteSentEmail({ copy }),
        tenantId: quote.tenantId,
        organizationId: quote.organizationId,
      })
    } catch (err) {
      logger.error('sales.quotes.send CC copy failed', { err, quoteId: quote.id })
      try {
        getTelemetryRuntime()?.reportError(err, {
          module: 'sales',
          code: 'sales.quote_cc_copy_failed',
          attributes: { quoteId: quote.id },
        })
      } catch (reportingErr) {
        logger.warn('sales.quotes.send CC copy failure could not be reported', { err: reportingErr, quoteId: quote.id })
      }
    }
  }
}

const QUOTE_LIST_CACHE_FLUSH_TIMEOUT_MS = 2000

type QuoteListCacheFlushOutcome =
  | { kind: 'flushed' }
  | { kind: 'failed'; err: unknown }
  | { kind: 'timed_out' }

function reportQuoteListCacheFlushProblem(quote: SalesQuote, err: unknown, code: string): void {
  logger.error('sales.quotes.send cache invalidation did not complete', { err, code, quoteId: quote.id })
  try {
    getTelemetryRuntime()?.reportError(err, {
      module: 'sales',
      code,
      attributes: { quoteId: quote.id },
    })
  } catch (reportingErr) {
    logger.warn('sales.quotes.send cache invalidation problem could not be reported', { err: reportingErr, quoteId: quote.id })
  }
}

async function invalidateQuoteListCache(
  container: Parameters<typeof invalidateCrudCache>[0],
  quote: SalesQuote,
): Promise<void> {
  await invalidateCrudCache(
    container,
    'sales.quote',
    { id: quote.id, tenantId: quote.tenantId, organizationId: quote.organizationId },
    quote.tenantId ?? null,
    'updated',
  )
}

/**
 * The quotes list is served from the CRUD GET cache, so a custom route flushes it itself
 * or the list keeps reporting the quote as unsent until the entry expires. The send state
 * is already committed when this runs, so the flush is optional work: it never rejects and
 * it gives up after a deadline, because a cache backend that rejects or stalls must not
 * stop the quote from being mailed. Either problem is reported and the stale entry is left
 * to expire.
 */
async function flushQuoteListCache(
  container: Parameters<typeof invalidateCrudCache>[0],
  quote: SalesQuote,
): Promise<void> {
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<QuoteListCacheFlushOutcome>((resolve) => {
    deadlineTimer = setTimeout(() => resolve({ kind: 'timed_out' }), QUOTE_LIST_CACHE_FLUSH_TIMEOUT_MS)
  })
  const invalidation = invalidateQuoteListCache(container, quote).then(
    (): QuoteListCacheFlushOutcome => ({ kind: 'flushed' }),
    (err: unknown): QuoteListCacheFlushOutcome => ({ kind: 'failed', err }),
  )
  const outcome = await Promise.race([invalidation, deadline])
  clearTimeout(deadlineTimer)
  if (outcome.kind === 'failed') {
    reportQuoteListCacheFlushProblem(quote, outcome.err, 'sales.quote_send_cache_invalidation_failed')
  }
  if (outcome.kind === 'timed_out') {
    reportQuoteListCacheFlushProblem(
      quote,
      new Error(`[internal] quote list cache invalidation exceeded ${QUOTE_LIST_CACHE_FLUSH_TIMEOUT_MS}ms`),
      'sales.quote_send_cache_invalidation_timed_out',
    )
  }
}

function resolveQuoteEmail(quote: SalesQuote): string | null {
  const snapshot = normalizeRecord(quote.customerSnapshot)
  const metadata = normalizeRecord(quote.metadata)
  const contact = snapshot?.contact as Record<string, unknown> | undefined
  const customer = snapshot?.customer as Record<string, unknown> | undefined
  // The document's own "Send to" address is the user's explicit choice (#8459); the
  // snapshot contact and the customer's primary e-mail are fallbacks for documents
  // saved without one.
  const candidate =
    (typeof metadata?.customerEmail === 'string' && metadata.customerEmail.trim()) ||
    (typeof contact?.email === 'string' && contact.email.trim()) ||
    (typeof customer?.primaryEmail === 'string' && customer.primaryEmail.trim()) ||
    null
  if (!candidate) return null
  const parsed = z.string().email().safeParse(candidate)
  return parsed.success ? parsed.data : null
}

export async function POST(req: Request) {
  try {
    const { ctx } = await resolveRequestContext(req)
    const { translate } = await resolveTranslations()
    const payload = await readJsonSafe<Record<string, unknown>>(req, {})
    const scoped = withScopedPayload(payload ?? {}, ctx, translate)
    const parsedInput = quoteSendSchema.parse(scoped)
    let input = scoped.validForDays === undefined
      ? {
          ...parsedInput,
          validForDays: normalizeQuoteValidityDays((await loadSalesSettings(ctx.container.resolve('em') as EntityManager, {
            tenantId: ctx.auth!.tenantId!,
            organizationId: ctx.selectedOrganizationId!,
          }))?.defaultQuoteValidityDays),
        }
      : parsedInput
    const guardResult = await runRouteMutationGuards({
      container: ctx.container,
      req,
      auth: {
        tenantId: ctx.auth?.tenantId ?? '',
        organizationId: ctx.selectedOrganizationId ?? ctx.auth?.orgId ?? null,
        userId: ctx.auth?.sub ?? '',
      },
      input: {
        resourceKind: 'sales.quote',
        resourceId: input.quoteId,
        operation: 'update',
        mutationPayload: input,
      },
    })
    if (!guardResult.ok) {
      return guardResult.response
    }
    if (guardResult.modifiedPayload) {
      input = quoteSendSchema.parse({ ...input, ...guardResult.modifiedPayload })
    }

    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const tenantScope = ctx.auth?.tenantId
      ? { tenantId: ctx.auth.tenantId, organizationId: ctx.selectedOrganizationId ?? ctx.auth.orgId ?? null }
      : undefined
    const initialQuote = await findOneWithDecryption(em, SalesQuote, { id: input.quoteId, deletedAt: null }, {}, tenantScope)
    if (!initialQuote) {
      throw notFound(translate('sales.documents.detail.error', 'Document not found or inaccessible.'))
    }
    if (initialQuote.tenantId !== ctx.auth?.tenantId || initialQuote.organizationId !== ctx.selectedOrganizationId) {
      throw new CrudHttpError(403, { error: translate('sales.documents.errors.forbidden', 'Forbidden') })
    }

    const rawAcceptanceToken = crypto.randomUUID()
    const reservedRecipients = new Set<string>()
    let budgetReserved = false

    // Reserve the external email budget OUTSIDE the row-lock transaction so the
    // advisory-lock transaction never nests inside an outer DB transaction.
    if ((initialQuote.status ?? null) !== 'canceled') {
      const initialEmail = resolveQuoteEmail(initialQuote)
      if (initialEmail) {
        const initialRecurrence = await loadQuoteRecurrenceSnapshot(em, initialQuote)
        if (initialRecurrence) {
          const initialLineCount = await em.count(SalesQuoteLine, {
            quote: initialQuote.id,
            tenantId: initialQuote.tenantId,
            organizationId: initialQuote.organizationId,
            deletedAt: null,
          })
          await assertRecurringQuoteConvertible(initialRecurrence, initialLineCount)
        }
        const initialRecipients = [initialEmail, ...resolveCcRecipients(input.cc, initialEmail)]
        const budgetResponse = await reserveQuoteExternalEmailBudget(
          ctx.container,
          ctx.auth,
          initialQuote.tenantId,
          initialRecipients,
        )
        if (budgetResponse) {
          return budgetResponse
        }
        budgetReserved = true
        for (const recipient of initialRecipients) {
          reservedRecipients.add(recipient.trim().toLowerCase())
        }
      }
    }

    // Persist send state before delivering a link to the recipients of the committed quote.
    let committed: {
      quote: SalesQuote
      email: string
      cc: string[]
      recurrence: Awaited<ReturnType<typeof loadQuoteRecurrenceSnapshot>>
      validUntil: Date
    } | null = null

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const outcome = await em.transactional(async (tx) => {
        const scope = { tenantId: initialQuote.tenantId, organizationId: initialQuote.organizationId }
        if (!(await lockSalesDocumentRow(tx, 'sales_quotes', initialQuote.id, scope))) {
          throw notFound(translate('sales.documents.detail.error', 'Document not found or inaccessible.'))
        }
        const quote = await findOneWithDecryption(tx, SalesQuote, {
          id: initialQuote.id, ...scope, deletedAt: null,
        }, { refresh: true }, scope)
        if (!quote) {
          throw notFound(translate('sales.documents.detail.error', 'Document not found or inaccessible.'))
        }
        if ((quote.status ?? null) === 'canceled') {
          throw new CrudHttpError(400, { error: translate('sales.quotes.send.canceled', 'Canceled quotes cannot be sent.') })
        }
        const email = resolveQuoteEmail(quote)
        if (!email) {
          throw new CrudHttpError(400, { error: translate('sales.quotes.send.missingEmail', 'Customer email is required to send a quote.') })
        }
        const cc = resolveCcRecipients(input.cc, email)
        const now = new Date()
        const validUntil = new Date(now)
        validUntil.setUTCDate(validUntil.getUTCDate() + input.validForDays)
        const recurrence = await loadQuoteRecurrenceSnapshot(tx, quote)
        if (recurrence) {
          const lineCount = await tx.count(SalesQuoteLine, { quote: quote.id, ...scope, deletedAt: null })
          await assertRecurringQuoteConvertible(recurrence, lineCount)
        }
        const lockedRecipients = [email, ...cc]
        const unreservedRecipients = lockedRecipients.filter(
          (recipient) => !reservedRecipients.has(recipient.trim().toLowerCase()),
        )
        if (!budgetReserved || unreservedRecipients.length > 0) {
          return {
            kind: 'needsBudget' as const,
            tenantId: quote.tenantId,
            recipients: unreservedRecipients.length > 0 ? unreservedRecipients : lockedRecipients,
          }
        }
        quote.validUntil = validUntil
        quote.acceptanceToken = hashAuthToken(rawAcceptanceToken)
        quote.sentAt = now
        quote.status = 'sent'
        quote.statusEntryId = await resolveStatusEntryIdByValue(tx, {
          tenantId: quote.tenantId,
          organizationId: quote.organizationId,
          value: 'sent',
        })
        const existingMetadata = { ...(normalizeRecord(quote.metadata) ?? {}) }
        delete existingMetadata.sentByUserId
        const senderUserId = resolveQuoteSenderUserId(ctx.auth)
        quote.metadata = {
          ...existingMetadata,
          recipients: { cc },
          ...(senderUserId ? { sentByUserId: senderUserId } : {}),
        }
        quote.updatedAt = now
        tx.persist(quote)
        return { kind: 'committed' as const, quote, email, cc, recurrence, validUntil }
      })

      if (outcome.kind === 'committed') {
        committed = outcome
        break
      }

      if (attempt + 1 >= 2) {
        break
      }

      const budgetResponse = await reserveQuoteExternalEmailBudget(
        ctx.container,
        ctx.auth,
        outcome.tenantId,
        outcome.recipients,
      )
      if (budgetResponse) {
        return budgetResponse
      }
      budgetReserved = true
      for (const recipient of outcome.recipients) {
        reservedRecipients.add(recipient.trim().toLowerCase())
      }
    }

    if (!committed) {
      throw new CrudHttpError(409, {
        error: translate('sales.quotes.send.failed', 'Failed to send quote.'),
        code: 'quote_recipients_changed',
      })
    }
    const { quote, email, cc, recurrence, validUntil } = committed

    // Started alongside delivery instead of ahead of it: the primary e-mail never waits on
    // the cache backend, and a failed delivery still leaves the list flush under way.
    const listCacheFlush = flushQuoteListCache(ctx.container, quote)

    const totalAmount = quote.grandTotalGrossAmount ?? quote.grandTotalNetAmount ?? '0'
    const appUrl = process.env.APP_URL || ''
    const url = appUrl ? `${appUrl.replace(/\/$/, '')}/quote/${rawAcceptanceToken}` : `/quote/${rawAcceptanceToken}`

    const locale = await detectLocale()
    const dateLocaleSettings = await resolveDateLocaleSettingsForScope(ctx.container, { tenantId: quote.tenantId })
    const validUntilFormatted = formatQuoteValidUntil(validUntil, locale, dateLocaleSettings)

    const copy: QuoteSentEmailCopy = {
      preview: translate('sales.quotes.email.preview', 'Quote {quoteNumber} is ready for review', { quoteNumber: quote.quoteNumber }),
      heading: translate('sales.quotes.email.heading', 'Quote {quoteNumber}', { quoteNumber: quote.quoteNumber }),
      total: formatRecurringTotalLabel(
        translate('sales.quotes.email.total', 'Total: {amount} {currency}', {
          amount: formatCurrency(totalAmount, undefined, locale, undefined, { showAllDigits: true }) ?? totalAmount,
          currency: quote.currencyCode,
        }),
        recurrence?.frequency,
        translate,
      ),
      validUntil: translate('sales.quotes.email.validUntil', 'Valid until: {date}', { date: validUntilFormatted }),
      schedule: recurrence
        ? translate('sales.quotes.email.schedule', 'Billing: {schedule}', {
            schedule: formatRecurrenceSchedule(recurrence, translate, locale),
          })
        : null,
      cta: translate('sales.quotes.email.cta', 'View quote'),
      footer: translate('sales.quotes.email.footer', 'Open Mercato'),
    }

    const subject = translate('sales.quotes.email.subject', 'Quote {quoteNumber}', { quoteNumber: quote.quoteNumber })

    // Side effect after commit: an email failure must not roll back the send state.
    try {
      await sendEmail({
        to: email,
        subject,
        react: QuoteSentEmail({ url, copy }),
        tenantId: quote.tenantId,
        organizationId: quote.organizationId,
        delivery: 'sync',
      })
    } catch (err) {
      logger.error('sales.quotes.send email failed', { err })
      reportQuoteSendError(err, 'sales.quote_email_failed')
      await listCacheFlush
      // The send state is committed, so guard bookkeeping must still run even though delivery failed.
      await guardResult.runAfterSuccess()
      return NextResponse.json({
        error: translate('sales.quotes.send.emailFailed', 'Quote marked as sent, but the email could not be delivered.'),
        quoteSent: true,
      }, { status: 400 })
    }

    await listCacheFlush

    const ccNotice = translate(
      'sales.quotes.email.ccNotice',
      'You are receiving this copy for your information. The main recipient can review and accept the quote.',
    )
    await sendCcCopies(quote, cc, subject, { ...copy, preview: ccNotice, notice: ccNotice })

    await guardResult.runAfterSuccess()

    return NextResponse.json({ ok: true })
  } catch (err) {
    if (isCrudHttpError(err)) {
      return NextResponse.json(err.body, { status: err.status })
    }
    const { translate } = await resolveTranslations()
    logger.error('sales.quotes.send failed', { err })
    reportQuoteSendError(err, 'sales.quote_send_failed')
    return NextResponse.json(
      { error: translate('sales.quotes.send.failed', 'Failed to send quote.') },
      { status: 400 }
    )
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Sales',
  summary: 'Send quote to customer',
  methods: {
    POST: {
      summary: 'Send quote',
      requestBody: {
        contentType: 'application/json',
        schema: quoteSendSchema,
      },
      responses: [
        { status: 200, description: 'Email queued', schema: z.object({ ok: z.literal(true) }) },
        { status: 400, description: 'Invalid send request or email delivery failed after saving the quote', schema: z.object({ error: z.string(), quoteSent: z.literal(true).optional() }) },
        { status: 401, description: 'Unauthorized', schema: z.object({ error: z.string() }) },
        { status: 403, description: 'Forbidden', schema: z.object({ error: z.string() }) },
        { status: 404, description: 'Not found', schema: z.object({ error: z.string() }) },
        { status: 409, description: 'Conflict detected', schema: z.object({ error: z.string(), code: z.string().optional() }) },
        {
          status: 422,
          description: 'Recurring quote has no lines or its start date has passed',
          schema: recurringQuoteConversionErrorSchema,
        },
        { status: 423, description: 'Record locked', schema: z.object({ error: z.string(), code: z.string().optional() }) },
        { status: 429, description: 'External email budget exhausted', schema: z.object({ error: z.string() }) },
        { status: 503, description: 'External email budget unavailable', schema: z.object({ error: z.string() }) },
      ],
    },
  },
}
