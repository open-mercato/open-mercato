import type { EntityManager } from '@mikro-orm/postgresql'
import { LockMode, type FilterQuery } from '@mikro-orm/core'
import type { CommandBus, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { CrudHttpError, notFound } from '@open-mercato/shared/lib/crud/errors'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { sendEmail } from '@open-mercato/shared/lib/email/send'
import { createLogger } from '@open-mercato/shared/lib/logger'
import type { CustomerAuthContext } from '@open-mercato/core/modules/customer_accounts/lib/customerAuth'
import { SalesOrder, SalesQuote } from '../data/entities'
import type { QuoteAcceptanceSource } from '../data/validators'
import { QuoteAcceptedAdminEmail } from '../emails/QuoteAcceptedAdminEmail'
import { resolveStatusEntryIdByValue } from './statusHelpers'
import { buildPortalQuoteFilter, resolvePortalQuoteViewer, type PortalQuoteViewer } from './portalQuoteVisibility'

const logger = createLogger('sales')

export type QuoteLocator =
  | { kind: 'token'; tokenHash: string }
  | { kind: 'portal'; quoteId: string; auth: CustomerAuthContext; viewer?: PortalQuoteViewer }

export type AcceptScope = { tenantId: string | null; organizationId?: string }

export type AcceptSentQuoteDeps = {
  commandBus: CommandBus
  container: AppContainer
  request: Request
}

export type AcceptedQuote = { quote: SalesQuote; orderId: string }

type ConvertToOrderResult = {
  result?: { orderId?: string } | null
  orderId?: string
}

async function quoteNotFound(): Promise<CrudHttpError> {
  const { translate } = await resolveTranslations()
  return notFound(translate('sales.quotes.accept.notFound', 'Quote not found.'))
}

async function buildLocatorWhere(
  trx: EntityManager,
  locator: QuoteLocator,
  scope: AcceptScope,
  container: AppContainer,
): Promise<FilterQuery<SalesQuote> | null> {
  if (locator.kind === 'token') {
    return {
      acceptanceToken: locator.tokenHash,
      ...(scope.tenantId ? { tenantId: scope.tenantId } : {}),
      deletedAt: null,
    }
  }
  if (!scope.tenantId) {
    throw new Error('[internal] Portal quote acceptance requires the customer tenant scope')
  }
  const viewer = locator.viewer ?? (await resolvePortalQuoteViewer(container, locator.auth))
  const visibility = await buildPortalQuoteFilter(trx, viewer, container)
  if (!visibility) return null
  return {
    $and: [
      {
        id: locator.quoteId,
        tenantId: scope.tenantId,
        ...(scope.organizationId ? { organizationId: scope.organizationId } : {}),
        deletedAt: null,
        sentAt: { $ne: null },
      },
      visibility,
    ],
  }
}

function acceptanceSource(locator: QuoteLocator): QuoteAcceptanceSource {
  return locator.kind === 'portal'
    ? { via: 'portal', customerUserId: locator.auth.sub }
    : { via: 'public_link' }
}

/**
 * Locks a sent quote, flips it to `confirmed` and converts it to an order inside the
 * caller's transaction, so a failed conversion rolls the status flip back.
 */
export async function acceptSentQuote(
  trx: EntityManager,
  locator: QuoteLocator,
  scope: AcceptScope,
  deps: AcceptSentQuoteDeps,
): Promise<AcceptedQuote> {
  const where = await buildLocatorWhere(trx, locator, scope, deps.container)
  if (!where) throw await quoteNotFound()
  const decryptionScope = scope.tenantId
    ? { tenantId: scope.tenantId, ...(scope.organizationId ? { organizationId: scope.organizationId } : {}) }
    : undefined
  const quote = await findOneWithDecryption(
    trx,
    SalesQuote,
    where,
    { lockMode: LockMode.PESSIMISTIC_WRITE },
    decryptionScope,
  )
  if (!quote) throw await quoteNotFound()

  const { translate } = await resolveTranslations()
  const now = new Date()
  if (quote.validUntil && quote.validUntil.getTime() < now.getTime()) {
    throw new CrudHttpError(400, { error: translate('sales.quotes.accept.expired', 'This quote has expired.') })
  }
  if ((quote.status ?? null) !== 'sent') {
    throw new CrudHttpError(400, {
      error: translate('sales.quotes.accept.invalidStatus', 'This quote cannot be accepted in its current status.'),
    })
  }

  quote.status = 'confirmed'
  quote.statusEntryId = await resolveStatusEntryIdByValue(trx, {
    tenantId: quote.tenantId,
    organizationId: quote.organizationId,
    value: 'confirmed',
  })
  quote.updatedAt = now
  trx.persist(quote)
  await trx.flush()

  const ctx: CommandRuntimeContext = {
    container: deps.container,
    auth: null,
    tenantId: quote.tenantId,
    organizationScope: null,
    selectedOrganizationId: quote.organizationId,
    organizationIds: [quote.organizationId],
    request: deps.request,
    transactionalEm: trx,
  }
  const result = (await deps.commandBus.execute('sales.quotes.convert_to_order', {
    input: { quoteId: quote.id, acceptance: acceptanceSource(locator) },
    ctx,
  })) as ConvertToOrderResult | null
  const orderId = result?.result?.orderId ?? result?.orderId ?? quote.id
  return { quote, orderId }
}

async function notifyAdminOfAcceptance(quote: SalesQuote, orderId: string, orderNumber: string): Promise<void> {
  const adminEmail = process.env.ADMIN_EMAIL || ''
  if (!adminEmail) return
  try {
    const { translate } = await resolveTranslations()
    const appUrl = process.env.APP_URL || ''
    const orderUrl = appUrl ? `${appUrl.replace(/\/$/, '')}/backend/sales/orders/${orderId}` : `/backend/sales/orders/${orderId}`
    const copy = {
      preview: translate('sales.quotes.accept.adminEmail.preview', 'Quote {quoteNumber} accepted', { quoteNumber: quote.quoteNumber }),
      heading: translate('sales.quotes.accept.adminEmail.heading', 'Quote {quoteNumber} accepted', { quoteNumber: quote.quoteNumber }),
      body: translate('sales.quotes.accept.adminEmail.body', 'The customer accepted quote {quoteNumber}. An order has been created: {orderNumber}.', {
        quoteNumber: quote.quoteNumber,
        orderNumber,
      }),
      cta: translate('sales.quotes.accept.adminEmail.cta', 'View order'),
      footer: translate('sales.quotes.accept.adminEmail.footer', 'Open Mercato'),
    }
    await sendEmail({
      to: adminEmail,
      subject: translate('sales.quotes.accept.adminSubject', 'Quote {quoteNumber} accepted → Order {orderNumber}', {
        quoteNumber: quote.quoteNumber,
        orderNumber,
      }),
      react: QuoteAcceptedAdminEmail({ orderUrl, copy }),
      tenantId: quote.tenantId,
      organizationId: quote.organizationId,
    })
  } catch (err) {
    logger.error('sales.quotes.accept.adminEmail failed', { err })
  }
}

/** Post-commit work of an acceptance: the order number and the admin notification. */
export async function finishQuoteAcceptance(
  container: AppContainer,
  accepted: AcceptedQuote,
): Promise<{ orderId: string; orderNumber: string }> {
  const { quote, orderId } = accepted
  const em = (container.resolve('em') as EntityManager).fork()
  const order = await findOneWithDecryption(
    em,
    SalesOrder,
    { id: orderId, tenantId: quote.tenantId, deletedAt: null },
    {},
    { tenantId: quote.tenantId, organizationId: quote.organizationId },
  )
  const orderNumber = order?.orderNumber ?? orderId
  await notifyAdminOfAcceptance(quote, orderId, orderNumber)
  return { orderId, orderNumber }
}
