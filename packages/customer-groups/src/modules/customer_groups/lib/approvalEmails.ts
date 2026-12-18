import type { EntityManager } from '@mikro-orm/postgresql'
import type { ModuleConfigService } from '@open-mercato/core/modules/configs/lib/module-config-service'
import type { CustomerRbacService } from '@open-mercato/core/modules/customer_accounts/services/customerRbacService'
import { parseBooleanToken } from '@open-mercato/shared/lib/boolean'
import { isUniqueViolation } from '@open-mercato/shared/lib/crud/errors'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { tryResolve, type SoftResolver } from '@open-mercato/shared/lib/di/tryResolve'
import { sendEmail } from '@open-mercato/shared/lib/email/send'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveSupportedLocale } from '@open-mercato/shared/lib/i18n/locale'
import { loadDictionary, resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createFallbackTranslator, type TranslateWithFallbackFn } from '@open-mercato/shared/lib/i18n/translate'
import { createLogger } from '@open-mercato/shared/lib/logger'
import type { MoneySnapshot } from '@open-mercato/shared/lib/money'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { isModuleEnabled } from '@open-mercato/shared/security/enabledModulesRegistry'
import {
  CustomerPurchaseApprovalEmailDelivery,
  type CustomerGroupApprovalPolicy,
  type CustomerPurchaseApprovalActorType,
  type CustomerPurchaseApprovalEmailKind,
} from '../data/entities'
import ApprovalEmail, { type ApprovalEmailCopy } from '../emails/ApprovalEmail'
import {
  listBuyerDeciderCandidates,
  resolveRequesterEmail,
  type ApprovalEmailContext,
  type ApprovalEmailRecipient,
} from './approvalEmailRecipients'
import { PORTAL_APPROVAL_DECIDE_FEATURE } from './approvalPortalAudience'

// Buyer-side approval e-mails through the shared `sendEmail` pipeline (spec §10.2). The
// delivery ledger (§5.6a) is the only gate against a second send: a recipient with a row is
// skipped, and the row is written only after `sendEmail` resolved for that recipient.

export const APPROVAL_EMAILS_ENABLED_CONFIG_MODULE_ID = 'customer_groups'
export const APPROVAL_EMAILS_ENABLED_CONFIG_NAME = 'approval_emails_enabled'
export const APPROVAL_EMAIL_LOCALE_CONFIG_NAME = 'approval_email_locale'
export const DEFAULT_APPROVAL_EMAILS_ENABLED = true

const RECIPIENT_UNIQUE_CONSTRAINT = 'customer_purchase_approval_email_deliveries_recipient_unique'

const logger = createLogger('customer_groups').child({ component: 'approval-emails' })

export type ApprovalEmailScope = { tenantId: string; organizationId: string }

export type ApprovalEmailFacts = ApprovalEmailScope & {
  approvalId: string
  customerId: string
  amountGross: MoneySnapshot
  approvalPolicy: CustomerGroupApprovalPolicy
  requestedBy: { actorType: CustomerPurchaseApprovalActorType; actorId: string }
}

export type ApprovalDecidedEmailStatus = 'approved' | 'rejected' | 'expired'

type PortalRbac = Pick<CustomerRbacService, 'userHasAllFeatures'>

// The stored amount exactly as written, never a float and never rounded: the in-app
// notification and both e-mails render `{amount} {currencyCode}` from these variables.
export function approvalAmountVariables(snapshot: MoneySnapshot): { amount: string; currencyCode: string } {
  return { amount: snapshot.amount, currencyCode: snapshot.currencyCode }
}

export function formatApprovalAmount(snapshot: MoneySnapshot): string {
  const { amount, currencyCode } = approvalAmountVariables(snapshot)
  return `${amount} ${currencyCode}`
}

export async function resolveApprovalEmailsEnabled(
  moduleConfigService: ModuleConfigService | null | undefined,
  scope: { tenantId: string },
): Promise<boolean> {
  if (!moduleConfigService) return DEFAULT_APPROVAL_EMAILS_ENABLED
  const raw = await moduleConfigService.getValue<unknown>(
    APPROVAL_EMAILS_ENABLED_CONFIG_MODULE_ID,
    APPROVAL_EMAILS_ENABLED_CONFIG_NAME,
    { defaultValue: DEFAULT_APPROVAL_EMAILS_ENABLED, scope: { tenantId: scope.tenantId } },
  )
  if (typeof raw === 'boolean') return raw
  return (typeof raw === 'string' ? parseBooleanToken(raw) : null) ?? DEFAULT_APPROVAL_EMAILS_ENABLED
}

export async function resolveApprovalEmailTranslator(
  container: SoftResolver,
  scope: { tenantId: string },
): Promise<TranslateWithFallbackFn> {
  const moduleConfigService = tryResolve<ModuleConfigService>(container, 'moduleConfigService')
  const raw = moduleConfigService
    ? await moduleConfigService.getValue<unknown>(APPROVAL_EMAILS_ENABLED_CONFIG_MODULE_ID, APPROVAL_EMAIL_LOCALE_CONFIG_NAME, {
      scope: { tenantId: scope.tenantId },
    })
    : null
  const locale = typeof raw === 'string' ? resolveSupportedLocale(raw) : null
  if (locale) return createFallbackTranslator(await loadDictionary(locale))
  return (await resolveTranslations()).translate
}

function reportEmailFailure(error: unknown, code: string, context: ApprovalEmailContext): void {
  const attributes = {
    tenantId: context.tenantId,
    organizationId: context.organizationId,
    approvalId: context.approvalId,
    kind: context.kind,
  }
  // A transport error message can quote the recipient address, so only its name is logged.
  const errorName = error instanceof Error ? error.name : typeof error
  logger.warn('Approval e-mail failed', { code, ...attributes, errorName })
  reportTelemetryError(error, { module: 'customer_groups', code, attributes })
}

async function loadDeliveredRecipientKeys(em: EntityManager, context: ApprovalEmailContext): Promise<Set<string>> {
  const scope = { tenantId: context.tenantId, organizationId: context.organizationId }
  const rows = await findWithDecryption(
    em,
    CustomerPurchaseApprovalEmailDelivery,
    { ...scope, approvalId: context.approvalId, kind: context.kind },
    undefined,
    scope,
  )
  return new Set(rows.map((row) => row.recipientKey))
}

async function recordEmailDelivery(em: EntityManager, context: ApprovalEmailContext, recipientKey: string): Promise<void> {
  const recipientEm = em
  recipientEm.persist(recipientEm.create(CustomerPurchaseApprovalEmailDelivery, {
    tenantId: context.tenantId,
    organizationId: context.organizationId,
    approvalId: context.approvalId,
    kind: context.kind,
    recipientKey,
  }))
  try {
    await recipientEm.flush()
  } catch (error) {
    if (!isUniqueViolation(error, RECIPIENT_UNIQUE_CONSTRAINT)) throw error
  }
}

async function deliverApprovalEmail(
  em: EntityManager,
  context: ApprovalEmailContext,
  recipient: ApprovalEmailRecipient,
  message: { subject: string; portalUrl: string; copy: ApprovalEmailCopy },
): Promise<void> {
  await em.fork().transactional(async (deliveryEm) => {
    const deliveryKey = JSON.stringify([context.tenantId, context.organizationId, context.approvalId, context.kind, recipient.id])
    await deliveryEm.execute('select pg_advisory_xact_lock(hashtextextended(?, 0))', [
      `customer_groups_approval_email:${deliveryKey}`,
    ])
    const delivered = await loadDeliveredRecipientKeys(deliveryEm, context)
    if (delivered.has(recipient.id)) return
    await sendEmail({
      to: recipient.email,
      subject: message.subject,
      react: ApprovalEmail({ portalUrl: message.portalUrl, copy: message.copy }),
      tenantId: context.tenantId,
      organizationId: context.organizationId,
    })
    await recordEmailDelivery(deliveryEm, context, recipient.id)
  })
}

async function resolvePortalUrl(container: SoftResolver, organizationId: string): Promise<string> {
  const { urlForCustomerOrg } = await import('@open-mercato/core/modules/customer_accounts/lib/customerUrl')
  return urlForCustomerOrg(organizationId, '/', { container: container as unknown as AppContainer })
}

async function deliverToAll(
  em: EntityManager,
  context: ApprovalEmailContext,
  recipients: ApprovalEmailRecipient[],
  message: { subject: string; portalUrl: string; copy: ApprovalEmailCopy },
): Promise<void> {
  const outcomes = await Promise.allSettled(
    recipients.map((recipient) => deliverApprovalEmail(em, context, recipient, message)),
  )
  const failures = outcomes
    .filter((outcome): outcome is PromiseRejectedResult => outcome.status === 'rejected')
    .map((outcome) => outcome.reason)
  for (const failure of failures) reportEmailFailure(failure, 'customer_groups.approval_email_failed', context)
  if (failures.length) {
    throw new AggregateError(failures, '[internal] customer_groups approval e-mail delivery failed for one or more recipients')
  }
}

async function eligibleBuyerDeciders(
  em: EntityManager,
  container: SoftResolver,
  rbac: PortalRbac,
  context: ApprovalEmailContext,
  facts: ApprovalEmailFacts,
): Promise<ApprovalEmailRecipient[]> {
  const scope = { tenantId: facts.tenantId, organizationId: facts.organizationId }
  const candidates = await listBuyerDeciderCandidates(em, container, context, facts.customerId)
  const eligible: ApprovalEmailRecipient[] = []
  for (const candidate of candidates) {
    // The requester never receives the `requested` e-mail of their own request.
    if (facts.requestedBy.actorType === 'customer_user' && facts.requestedBy.actorId === candidate.id) continue
    if (await rbac.userHasAllFeatures(candidate.id, [PORTAL_APPROVAL_DECIDE_FEATURE], scope)) eligible.push(candidate)
  }
  return eligible
}

export async function sendApprovalRequestedBuyerEmails(
  em: EntityManager,
  container: SoftResolver,
  facts: ApprovalEmailFacts,
): Promise<void> {
  if (facts.approvalPolicy !== 'buyer' && facts.approvalPolicy !== 'both') return
  if (!isModuleEnabled('customer_accounts')) return
  if (!(await resolveApprovalEmailsEnabled(tryResolve<ModuleConfigService>(container, 'moduleConfigService'), facts))) return
  const rbac = tryResolve<PortalRbac>(container, 'customerRbacService')
  if (!rbac) return

  const context: ApprovalEmailContext = {
    tenantId: facts.tenantId,
    organizationId: facts.organizationId,
    approvalId: facts.approvalId,
    kind: 'requested',
  }
  let pending: ApprovalEmailRecipient[]
  try {
    const eligible = await eligibleBuyerDeciders(em, container, rbac, context, facts)
    const delivered = await loadDeliveredRecipientKeys(em, context)
    pending = eligible.filter((recipient) => !delivered.has(recipient.id))
  } catch (error) {
    reportEmailFailure(error, 'customer_groups.approval_email_recipients_failed', context)
    throw error
  }
  if (!pending.length) return

  let message: { subject: string; portalUrl: string; copy: ApprovalEmailCopy }
  try {
    const translate = await resolveApprovalEmailTranslator(container, facts)
    const vars = approvalAmountVariables(facts.amountGross)
    message = {
      subject: translate('customer_groups.approvalEmail.requested.subject', 'A purchase needs your approval'),
      portalUrl: await resolvePortalUrl(container, facts.organizationId),
      copy: {
        preview: translate('customer_groups.approvalEmail.requested.preview', 'A purchase is waiting for your decision.'),
        title: translate('customer_groups.approvalEmail.requested.title', 'A purchase needs your approval'),
        body: translate(
          'customer_groups.approvalEmail.requested.body',
          'A purchase of {amount} {currencyCode} needs your approval before it can proceed.',
          vars,
        ),
        cta: translate('customer_groups.approvalEmail.requested.cta', 'Review in your account'),
        hint: translate(
          'customer_groups.approvalEmail.requested.hint',
          'This request was sent to every approver authorized for your company account.',
        ),
      },
    }
  } catch (error) {
    reportEmailFailure(error, 'customer_groups.approval_email_failed', context)
    throw error
  }

  await deliverToAll(em, context, pending, message)
}

function decidedCopy(translate: TranslateWithFallbackFn, status: ApprovalDecidedEmailStatus, vars: Record<string, string>) {
  const preview = translate('customer_groups.approvalEmail.decided.preview', 'There is an update on your purchase approval request.')
  const cta = translate('customer_groups.approvalEmail.decided.cta', 'View in your account')
  if (status === 'approved') {
    return {
      preview,
      cta,
      title: translate('customer_groups.approvalEmail.decided.approved.title', 'Your purchase request was approved'),
      body: translate(
        'customer_groups.approvalEmail.decided.approved.body',
        'Your purchase request for {amount} {currencyCode} has been approved.',
        vars,
      ),
    }
  }
  if (status === 'rejected') {
    return {
      preview,
      cta,
      title: translate('customer_groups.approvalEmail.decided.rejected.title', 'Your purchase request was rejected'),
      body: translate(
        'customer_groups.approvalEmail.decided.rejected.body',
        'Your purchase request for {amount} {currencyCode} has been rejected.',
        vars,
      ),
    }
  }
  return {
    preview,
    cta,
    title: translate('customer_groups.approvalEmail.decided.expired.title', 'Your purchase request expired'),
    body: translate(
      'customer_groups.approvalEmail.decided.expired.body',
      'Your purchase request for {amount} {currencyCode} expired without a decision.',
      vars,
    ),
  }
}

export async function sendApprovalDecidedRequesterEmail(
  em: EntityManager,
  container: SoftResolver,
  facts: ApprovalEmailFacts,
  status: ApprovalDecidedEmailStatus,
): Promise<void> {
  if (facts.requestedBy.actorType !== 'customer_user') return
  if (!isModuleEnabled('customer_accounts')) return
  if (!(await resolveApprovalEmailsEnabled(tryResolve<ModuleConfigService>(container, 'moduleConfigService'), facts))) return

  const context: ApprovalEmailContext = {
    tenantId: facts.tenantId,
    organizationId: facts.organizationId,
    approvalId: facts.approvalId,
    kind: status,
  }
  let email: string | null
  try {
    const delivered = await loadDeliveredRecipientKeys(em, context)
    if (delivered.has(facts.requestedBy.actorId)) return
    email = await resolveRequesterEmail(em, container, context, facts.requestedBy.actorId)
  } catch (error) {
    reportEmailFailure(error, 'customer_groups.approval_email_recipients_failed', context)
    throw error
  }
  if (!email) return

  let message: { subject: string; portalUrl: string; copy: ApprovalEmailCopy }
  try {
    const translate = await resolveApprovalEmailTranslator(container, facts)
    const vars = approvalAmountVariables(facts.amountGross)
    message = {
      subject: translate('customer_groups.approvalEmail.decided.subject', 'Update on your purchase approval request'),
      portalUrl: await resolvePortalUrl(container, facts.organizationId),
      copy: decidedCopy(translate, status, vars),
    }
  } catch (error) {
    reportEmailFailure(error, 'customer_groups.approval_email_failed', context)
    throw error
  }

  await deliverToAll(em, context, [{ id: facts.requestedBy.actorId, email }], message)
}
