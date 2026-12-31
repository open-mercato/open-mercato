import type { EntityManager } from '@mikro-orm/postgresql'
import { DEFAULT_NOTIFICATION_DELIVERY_CONFIG, resolveNotificationDeliveryConfig } from '@open-mercato/core/modules/notifications/lib/deliveryConfig'
import type { JobContext, QueuedJob, WorkerMeta } from '@open-mercato/queue'
import { sendEmail } from '@open-mercato/shared/lib/email/send'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveCurrencyDecimalPlaces } from '@open-mercato/shared/lib/currencyPrecision'
import { padDecimalPlaces, parseDecimal } from '@open-mercato/shared/lib/decimal'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { CheckoutTransaction, CheckoutLink } from '../data/entities'
import PaymentStartEmail from '../emails/PaymentStartEmail'
import PaymentSuccessEmail from '../emails/PaymentSuccessEmail'
import PaymentErrorEmail from '../emails/PaymentErrorEmail'
import { consumeCustomEmailTextBudget } from '../lib/customEmailTextBudget'
import { consumeStartEmailBudget } from '../lib/startEmailBudget'

export const CHECKOUT_EMAIL_QUEUE = 'checkout-email'

export type CheckoutEmailJob =
  | { type: 'start'; transactionId: string; tenantId: string; organizationId: string }
  | { type: 'success'; transactionId: string; tenantId: string; organizationId: string }
  | { type: 'error'; transactionId: string; tenantId: string; organizationId: string; errorMessage?: string | null }

export const metadata: WorkerMeta = {
  queue: CHECKOUT_EMAIL_QUEUE,
  id: 'checkout:send-email',
  concurrency: 5,
}

type HandlerContext = JobContext & {
  resolve: <T = unknown>(name: string) => T
}

function interpolateVariables(template: string, variables: Record<string, string>): string {
  return template.replace(/\{\{(\w+)\}\}/g, (match, key: string) => (
    Object.hasOwn(variables, key) ? variables[key] : match
  ))
}

function normalizeVariable(value: string): string {
  return value.replace(/[\r\n\u2028\u2029]+/g, ' ').trim()
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function renderInlineMarkdown(value: string): string {
  let rendered = escapeHtml(value)
  rendered = rendered.replace(/`([^`]+)`/g, '<code>$1</code>')
  rendered = rendered.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2">$1</a>')
  rendered = rendered.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
  rendered = rendered.replace(/__([^_]+)__/g, '<strong>$1</strong>')
  rendered = rendered.replace(/(^|[\s(])\*([^*]+)\*(?=$|[\s).,!?:;])/g, '$1<em>$2</em>')
  rendered = rendered.replace(/(^|[\s(])_([^_]+)_(?=$|[\s).,!?:;])/g, '$1<em>$2</em>')
  return rendered
}

function renderParagraph(lines: string[]): string {
  return `<p>${renderInlineMarkdown(lines.join(' '))}</p>`
}

function renderMarkdownBody(markdown: string): string {
  const normalized = markdown.replace(/\r\n/g, '\n').trim()
  if (!normalized) return ''

  const blocks: string[] = []
  const lines = normalized.split('\n')
  let paragraph: string[] = []
  let listItems: string[] = []

  const flushParagraph = () => {
    if (paragraph.length === 0) return
    blocks.push(renderParagraph(paragraph))
    paragraph = []
  }

  const flushList = () => {
    if (listItems.length === 0) return
    blocks.push(`<ul>${listItems.map((item) => `<li>${renderInlineMarkdown(item)}</li>`).join('')}</ul>`)
    listItems = []
  }

  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (!line) {
      flushParagraph()
      flushList()
      continue
    }

    const headingMatch = /^(#{1,6})\s+(.+)$/.exec(line)
    if (headingMatch) {
      flushParagraph()
      flushList()
      const level = headingMatch[1].length
      blocks.push(`<h${level}>${renderInlineMarkdown(headingMatch[2])}</h${level}>`)
      continue
    }

    const listMatch = /^[-*]\s+(.+)$/.exec(line)
    if (listMatch) {
      flushParagraph()
      listItems.push(listMatch[1])
      continue
    }

    flushList()
    paragraph.push(line)
  }

  flushParagraph()
  flushList()

  return blocks.join('')
}

export default async function handle(job: QueuedJob<CheckoutEmailJob>, ctx: HandlerContext): Promise<void> {
  const { payload } = job
  const em = (ctx.resolve('em') as EntityManager).fork()
  const { t } = await resolveTranslations()

  const transaction = await findOneWithDecryption<CheckoutTransaction>(em, CheckoutTransaction, {
    id: payload.transactionId,
    organizationId: payload.organizationId,
    tenantId: payload.tenantId,
  })
  if (!transaction) return

  const email = transaction.email
  if (!email) return

  const link = await findOneWithDecryption(em, CheckoutLink, {
    id: transaction.linkId,
    organizationId: payload.organizationId,
    tenantId: payload.tenantId,
    deletedAt: null,
  }, undefined, { organizationId: payload.organizationId, tenantId: payload.tenantId })

  const transactionId = transaction.id
  const defaultFirstName = normalizeVariable(t('checkout.systemEmails.common.customerFallback'))
  const customFirstName = typeof transaction.firstName === 'string'
    ? normalizeVariable(transaction.firstName) || null
    : null
  const defaultLinkTitle = normalizeVariable(t('checkout.systemEmails.common.linkTitleFallback'))
  const customLinkTitle = [link?.title, link?.name]
    .map((value) => (typeof value === 'string' ? normalizeVariable(value) : ''))
    .find((value) => value.length > 0) ?? null
  const currencyCode = normalizeVariable(transaction.currencyCode ?? '')
  const currencyDecimalPlaces = await resolveCurrencyDecimalPlaces(ctx, {
    code: currencyCode,
    tenantId: payload.tenantId,
    organizationId: payload.organizationId,
  })
  const amount = padDecimalPlaces(parseDecimal(transaction.amount) ?? 0, currencyDecimalPlaces ?? 2)
  const errorMessage = payload.type === 'error' && payload.errorMessage
    ? normalizeVariable(payload.errorMessage)
    : null

  const deliveryConfig = await resolveNotificationDeliveryConfig(ctx, {
    defaultValue: DEFAULT_NOTIFICATION_DELIVERY_CONFIG,
    tenantId: transaction.tenantId,
  })
  const from = deliveryConfig.strategies.email.from
  const replyTo = deliveryConfig.strategies.email.replyTo

  async function resolveEmailContent(
    subjectField: string | null | undefined,
    bodyField: string | null | undefined,
    buildDefaultSubject: (resolvedLinkTitle: string) => string,
  ): Promise<{ subject: string; bodyHtml: string | null; firstName: string; linkTitle: string }> {
    const normalizedSubjectField = typeof subjectField === 'string' && subjectField.trim().length > 0
      ? subjectField
      : null
    const normalizedBodyField = typeof bodyField === 'string' && bodyField.trim().length > 0
      ? bodyField
      : null
    const hasCustomText = Boolean(normalizedSubjectField || normalizedBodyField || customLinkTitle || customFirstName)
    const allowCustomText = hasCustomText
      ? await consumeCustomEmailTextBudget(ctx, { tenantId: payload.tenantId })
      : false

    const resolvedFirstName = allowCustomText && customFirstName ? customFirstName : defaultFirstName
    const resolvedLinkTitle = allowCustomText && customLinkTitle ? customLinkTitle : defaultLinkTitle
    const variables: Record<string, string> = {
      firstName: resolvedFirstName,
      amount,
      currencyCode,
      linkTitle: resolvedLinkTitle,
      transactionId,
      errorMessage: errorMessage ?? '',
    }

    const effectiveSubjectField = allowCustomText ? normalizedSubjectField : null
    const effectiveBodyField = allowCustomText ? normalizedBodyField : null
    const subject = normalizeVariable(effectiveSubjectField
      ? interpolateVariables(effectiveSubjectField, variables)
      : buildDefaultSubject(resolvedLinkTitle))
    const escapedVariables = Object.fromEntries(
      Object.entries(variables).map(([key, value]) => [key, escapeHtml(normalizeVariable(value))]),
    )
    const bodyHtml = effectiveBodyField
      ? renderMarkdownBody(effectiveBodyField)
        .split(/(<(?:"[^"]*"|[^">])*>)/g)
        .map((part) => part.startsWith('<') ? part : interpolateVariables(part, escapedVariables))
        .join('')
      : null
    return { subject, bodyHtml, firstName: resolvedFirstName, linkTitle: resolvedLinkTitle }
  }

  if (payload.type === 'start') {
    if (link?.sendStartEmail === false) return
    if (!await consumeStartEmailBudget(ctx, {
      email,
      linkId: transaction.linkId,
      tenantId: payload.tenantId,
      organizationId: payload.organizationId,
    })) return
    const { subject, bodyHtml, firstName, linkTitle } = await resolveEmailContent(
      link?.startEmailSubject,
      link?.startEmailBody,
      (resolvedLinkTitle) => t('checkout.systemEmails.start.subject', 'Payment initiated - {linkTitle}', { linkTitle: resolvedLinkTitle }),
    )
    await sendEmail({
      to: email,
      subject,
      from,
      replyTo,
      tenantId: payload.tenantId,
      organizationId: payload.organizationId,
      react: PaymentStartEmail({
        firstName,
        amount,
        currencyCode,
        linkTitle,
        bodyHtml,
        copy: {
          title: t('checkout.systemEmails.start.title'),
          preview: t('checkout.systemEmails.start.preview', { amount, currencyCode }),
          greeting: t('checkout.systemEmails.start.greeting', { firstName, linkTitle }),
          message: t('checkout.systemEmails.start.message'),
          hint: t('checkout.systemEmails.start.hint'),
        },
      }),
    })
  } else if (payload.type === 'success') {
    if (link?.sendSuccessEmail === false) return
    const { subject, bodyHtml, firstName, linkTitle } = await resolveEmailContent(
      link?.successEmailSubject,
      link?.successEmailBody,
      (resolvedLinkTitle) => t('checkout.systemEmails.success.subject', 'Payment successful - {linkTitle}', { linkTitle: resolvedLinkTitle }),
    )
    await sendEmail({
      to: email,
      subject,
      from,
      replyTo,
      tenantId: payload.tenantId,
      organizationId: payload.organizationId,
      react: PaymentSuccessEmail({
        firstName,
        amount,
        currencyCode,
        linkTitle,
        transactionId: transaction.id,
        bodyHtml,
        copy: {
          title: t('checkout.systemEmails.success.title'),
          preview: t('checkout.systemEmails.success.preview', { amount, currencyCode }),
          greeting: t('checkout.systemEmails.success.greeting', { firstName, linkTitle }),
          receipt: t('checkout.systemEmails.success.receipt'),
          hint: t('checkout.systemEmails.success.hint'),
          transactionLabel: t('checkout.systemEmails.success.transactionLabel'),
        },
      }),
    })
  } else if (payload.type === 'error') {
    if (link?.sendErrorEmail === false) return
<<<<<<< HEAD
    const { subject, bodyHtml } = await resolveEmailContent(
=======
    if (!await consumeErrorEmailBudget(ctx, {
      email,
      linkId: transaction.linkId,
      tenantId: payload.tenantId,
      organizationId: payload.organizationId,
    })) return
    const { subject, bodyHtml, firstName, linkTitle } = await resolveEmailContent(
>>>>>>> 8daf128d01 (fix(checkout): enforce daily tenant custom-text budget on pay-link emails (#14635) (#14702))
      link?.errorEmailSubject,
      link?.errorEmailBody,
      (resolvedLinkTitle) => t('checkout.systemEmails.error.subject', 'Payment failed - {linkTitle}', { linkTitle: resolvedLinkTitle }),
    )
    await sendEmail({
      to: email,
      subject,
      from,
      replyTo,
      tenantId: payload.tenantId,
      organizationId: payload.organizationId,
      react: PaymentErrorEmail({
        firstName,
        linkTitle,
        errorMessage,
        bodyHtml,
        copy: {
          title: t('checkout.systemEmails.error.title'),
          preview: t('checkout.systemEmails.error.preview', { linkTitle }),
          greeting: t('checkout.systemEmails.error.greeting', { firstName, linkTitle }),
          retry: t('checkout.systemEmails.error.retry'),
          hint: t('checkout.systemEmails.error.hint'),
        },
      }),
    })
  }
}
