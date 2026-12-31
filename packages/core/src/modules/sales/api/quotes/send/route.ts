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
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import {
  bridgeLegacyGuard,
  runMutationGuards,
  type MutationGuard,
  type MutationGuardInput,
} from '@open-mercato/shared/lib/crud/mutation-guard-registry'
import type { EntityManager } from '@mikro-orm/postgresql'
import crypto from 'node:crypto'
import { withScopedPayload } from '../../utils'
import { hashAuthToken } from '../../../../auth/lib/tokenHash'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { parseDecryptedFieldValue } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { SalesQuote } from '../../../data/entities'
import { quoteSendSchema } from '../../../data/validators'
import { sendEmail } from '@open-mercato/shared/lib/email/send'
import { resolveStatusEntryIdByValue } from '../../../lib/statusHelpers'
import { QuoteSentEmail } from '../../../emails/QuoteSentEmail'
import { createLogger } from '@open-mercato/shared/lib/logger'

const logger = createLogger('sales')
const budgetSubjectSchema = z.string().uuid()

<<<<<<< HEAD
=======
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

>>>>>>> 524f05d14c (fix(forms,sales): enforce external email budget on form invitations and quote emails (#14991))
export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['sales.quotes.manage'] },
}

type RequestContext = {
  ctx: CommandRuntimeContext
}

function resolveUserFeatures(auth: unknown): string[] {
  const features = (auth as { features?: unknown })?.features
  if (!Array.isArray(features)) return []
  return features.filter((value): value is string => typeof value === 'string')
}

async function runGuards(
  ctx: CommandRuntimeContext,
  input: MutationGuardInput,
): Promise<{
  ok: boolean
  errorBody?: Record<string, unknown>
  errorStatus?: number
  afterSuccessCallbacks: Array<{ guard: MutationGuard; metadata: Record<string, unknown> | null }>
}> {
  const legacyGuard = bridgeLegacyGuard(ctx.container)
  if (!legacyGuard) {
    return { ok: true, afterSuccessCallbacks: [] }
  }

  return runMutationGuards([legacyGuard], input, {
    userFeatures: resolveUserFeatures(ctx.auth),
  })
}

async function runGuardAfterSuccessCallbacks(
  callbacks: Array<{ guard: MutationGuard; metadata: Record<string, unknown> | null }>,
  input: {
    tenantId: string
    organizationId: string | null
    userId: string
    resourceKind: string
    resourceId: string
    operation: 'create' | 'update' | 'delete'
    requestMethod: string
    requestHeaders: Headers
  },
): Promise<void> {
  for (const callback of callbacks) {
    if (!callback.guard.afterSuccess) continue
    await callback.guard.afterSuccess({
      ...input,
      metadata: callback.metadata ?? null,
    })
  }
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

function resolveQuoteEmail(quote: SalesQuote): string | null {
  const normalizeRecord = (value: unknown): Record<string, unknown> | null => {
    if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>
    if (typeof value !== 'string') return null
    const parsed = parseDecryptedFieldValue(value)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null
  }
  const snapshot = normalizeRecord(quote.customerSnapshot)
  const metadata = normalizeRecord(quote.metadata)
  const contact = snapshot?.contact as Record<string, unknown> | undefined
  const customer = snapshot?.customer as Record<string, unknown> | undefined
  const candidate =
    (typeof contact?.email === 'string' && contact.email.trim()) ||
    (typeof customer?.primaryEmail === 'string' && customer.primaryEmail.trim()) ||
    (typeof metadata?.customerEmail === 'string' && metadata.customerEmail.trim()) ||
    null
  if (!candidate) return null
  const parsed = z.string().email().safeParse(candidate)
  return parsed.success ? parsed.data : null
}

export async function POST(req: Request) {
  try {
    const { ctx } = await resolveRequestContext(req)
    const { translate } = await resolveTranslations()
    const payload = await req.json().catch(() => ({}))
    const scoped = withScopedPayload(payload ?? {}, ctx, translate)
    const input = quoteSendSchema.parse(scoped)
    const guardResult = await runGuards(ctx, {
      tenantId: ctx.auth?.tenantId ?? '',
      organizationId: ctx.selectedOrganizationId ?? ctx.auth?.orgId ?? null,
      userId: ctx.auth?.sub ?? '',
      resourceKind: 'sales.quote',
      resourceId: input.quoteId,
      operation: 'update',
      requestMethod: req.method,
      requestHeaders: req.headers,
    })
    if (!guardResult.ok) {
      return NextResponse.json(guardResult.errorBody ?? { error: 'Operation blocked by guard' }, { status: guardResult.errorStatus ?? 422 })
    }

    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const tenantScope = ctx.auth?.tenantId
      ? { tenantId: ctx.auth.tenantId, organizationId: ctx.selectedOrganizationId ?? ctx.auth.orgId ?? null }
      : undefined
    const quote = await findOneWithDecryption(em, SalesQuote, { id: input.quoteId, deletedAt: null }, {}, tenantScope)
    if (!quote) {
      throw notFound(translate('sales.documents.detail.error', 'Document not found or inaccessible.'))
    }
    if (quote.tenantId !== ctx.auth?.tenantId || quote.organizationId !== ctx.selectedOrganizationId) {
      throw new CrudHttpError(403, { error: translate('sales.documents.errors.forbidden', 'Forbidden') })
    }

    if ((quote.status ?? null) === 'canceled') {
      throw new CrudHttpError(400, { error: translate('sales.quotes.send.canceled', 'Canceled quotes cannot be sent.') })
    }

    const email = resolveQuoteEmail(quote)
    if (!email) {
      throw new CrudHttpError(400, { error: translate('sales.quotes.send.missingEmail', 'Customer email is required to send a quote.') })
    }

    const now = new Date()
    const validUntil = new Date(now)
    validUntil.setUTCDate(validUntil.getUTCDate() + input.validForDays)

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

<<<<<<< HEAD
    // Persist the send state (status/token/sentAt) atomically and commit it
    // BEFORE the email goes out, so a customer never receives a link whose
    // acceptance token was not durably stored.
    await em.transactional(async (tx) => {
      quote.validUntil = validUntil
      quote.acceptanceToken = hashAuthToken(rawAcceptanceToken)
      quote.sentAt = now
      quote.status = 'sent'
      quote.statusEntryId = await resolveStatusEntryIdByValue(tx, {
        tenantId: quote.tenantId,
        organizationId: quote.organizationId,
        value: 'sent',
      })
      quote.updatedAt = now
      tx.persist(quote)
    })
=======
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
        quote.metadata = { ...(normalizeRecord(quote.metadata) ?? {}), recipients: { cc } }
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
>>>>>>> 524f05d14c (fix(forms,sales): enforce external email budget on form invitations and quote emails (#14991))

    const totalAmount = quote.grandTotalGrossAmount ?? quote.grandTotalNetAmount ?? '0'
    const appUrl = process.env.APP_URL || ''
    const url = appUrl ? `${appUrl.replace(/\/$/, '')}/quote/${rawAcceptanceToken}` : `/quote/${rawAcceptanceToken}`

    const locale = await detectLocale()
    const validUntilFormatted = validUntil.toLocaleDateString(locale, {
      year: 'numeric',
      month: 'long',
      day: 'numeric',
    })

    const copy = {
      preview: translate('sales.quotes.email.preview', 'Quote {quoteNumber} is ready for review', { quoteNumber: quote.quoteNumber }),
      heading: translate('sales.quotes.email.heading', 'Quote {quoteNumber}', { quoteNumber: quote.quoteNumber }),
      total: translate('sales.quotes.email.total', 'Total: {amount} {currency}', {
        amount: new Intl.NumberFormat(locale, { maximumFractionDigits: 4 }).format(totalAmount as `${number}`),
        currency: quote.currencyCode,
      }),
      validUntil: translate('sales.quotes.email.validUntil', 'Valid until: {date}', { date: validUntilFormatted }),
      cta: translate('sales.quotes.email.cta', 'View quote'),
      footer: translate('sales.quotes.email.footer', 'Open Mercato'),
    }

    // Side effect after commit: an email failure must not roll back the send state.
    await sendEmail({
      to: email,
      subject: translate('sales.quotes.email.subject', 'Quote {quoteNumber}', { quoteNumber: quote.quoteNumber }),
      react: QuoteSentEmail({ url, copy }),
      tenantId: quote.tenantId,
      organizationId: quote.organizationId,
    })

    if (guardResult.afterSuccessCallbacks.length) {
      await runGuardAfterSuccessCallbacks(guardResult.afterSuccessCallbacks, {
        tenantId: ctx.auth?.tenantId ?? '',
        organizationId: ctx.selectedOrganizationId ?? ctx.auth?.orgId ?? null,
        userId: ctx.auth?.sub ?? '',
        resourceKind: 'sales.quote',
        resourceId: input.quoteId,
        operation: 'update',
        requestMethod: req.method,
        requestHeaders: req.headers,
      })
    }

    return NextResponse.json({ ok: true })
  } catch (err) {
    if (isCrudHttpError(err)) {
      return NextResponse.json(err.body, { status: err.status })
    }
    const { translate } = await resolveTranslations()
    logger.error('sales.quotes.send failed', { err })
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
        { status: 400, description: 'Invalid payload', schema: z.object({ error: z.string() }) },
        { status: 401, description: 'Unauthorized', schema: z.object({ error: z.string() }) },
        { status: 403, description: 'Forbidden', schema: z.object({ error: z.string() }) },
        { status: 404, description: 'Not found', schema: z.object({ error: z.string() }) },
        { status: 409, description: 'Conflict detected', schema: z.object({ error: z.string(), code: z.string().optional() }) },
        { status: 423, description: 'Record locked', schema: z.object({ error: z.string(), code: z.string().optional() }) },
        { status: 429, description: 'External email budget exhausted', schema: z.object({ error: z.string() }) },
        { status: 503, description: 'External email budget unavailable', schema: z.object({ error: z.string() }) },
      ],
    },
  },
}
