import type { EntityManager } from '@mikro-orm/postgresql'
import { z } from 'zod'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { parseDecryptedFieldValue } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { tryGetModules } from '@open-mercato/shared/lib/modules/registry'
import { authorizeFeatures } from '@open-mercato/shared/security/featurePolicy'
import { getTelemetryRuntime, reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { ActionLog } from '@open-mercato/core/modules/audit_logs/data/entities'
import { SalesChannel, type SalesQuote } from '../data/entities'

const logger = createLogger('sales')

const uuidSchema = z.string().uuid()
const emailSchema = z.string().email()

const QUOTE_ACCEPTANCE_RECIPIENT_FEATURES = [
  'sales.quotes.manage',
  'sales.quotes.view',
  'sales.orders.view',
] as const

type QuoteAcceptanceRecipientQuote = Pick<
  SalesQuote,
  'id' | 'tenantId' | 'organizationId' | 'channelId' | 'metadata'
>

type RecipientResolverContainer = {
  resolve: (name: string) => unknown
}

function reportRecipientError(
  error: unknown,
  code: string,
  attributes?: Record<string, string>,
): void {
  try {
    const context = { module: 'sales', code, ...(attributes ? { attributes } : {}) }
    if (typeof reportTelemetryError === 'function') {
      reportTelemetryError(error, context)
    } else if (typeof getTelemetryRuntime === 'function') {
      getTelemetryRuntime()?.reportError(error, context)
    }
  } catch {
    // Telemetry must never disrupt quote acceptance responses.
  }
}

function normalizeRecord(value: unknown): Record<string, unknown> | null {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>
  if (typeof value !== 'string') return null
  const parsed = parseDecryptedFieldValue(value)
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : null
}

function normalizeUuid(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed) return null
  const parsed = uuidSchema.safeParse(trimmed)
  return parsed.success ? parsed.data : null
}

function normalizeEmail(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed) return null
  const parsed = emailSchema.safeParse(trimmed)
  return parsed.success ? parsed.data : null
}

/**
 * Extracts the authenticated human staff user id when sending a quote so acceptance
 * notices can be routed back to the quote's tenant-scoped owner.
 */
export function resolveQuoteSenderUserId(
  auth: { sub?: unknown; isApiKey?: boolean } | null | undefined,
): string | null {
  if (!auth || auth.isApiKey === true) return null
  return normalizeUuid(auth.sub)
}

function resolveRbacService(
  container: RecipientResolverContainer,
  quoteId: string,
): Pick<RbacService, 'loadAcl'> | null {
  if (!container || typeof container.resolve !== 'function') {
    const err = new Error('[internal] RBAC service container unavailable for quote acceptance recipient check')
    logger.warn('sales.quotes.accept rbacService container unavailable', { quoteId })
    reportRecipientError(err, 'sales.quote_accept_recipient_rbac_unavailable', { quoteId })
    return null
  }
  try {
    const candidate = container.resolve('rbacService') as Partial<RbacService> | null | undefined
    if (candidate && typeof candidate.loadAcl === 'function') {
      return candidate as Pick<RbacService, 'loadAcl'>
    }
    const err = new Error('[internal] rbacService is unavailable for quote acceptance recipient check')
    logger.warn('sales.quotes.accept rbacService unavailable', { quoteId })
    reportRecipientError(err, 'sales.quote_accept_recipient_rbac_unavailable', { quoteId })
    return null
  } catch (err) {
    logger.warn('sales.quotes.accept rbacService resolution failed', { err, quoteId })
    reportRecipientError(err, 'sales.quote_accept_recipient_rbac_unavailable', { quoteId })
    return null
  }
}

function aclAllowsQuoteOrganization(
  acl: { isSuperAdmin: boolean; organizations: string[] | null },
  organizationId: string,
): boolean {
  if (acl.isSuperAdmin || !acl.organizations) return true
  return acl.organizations.includes('__all__') || acl.organizations.includes(organizationId)
}

function isAuditLogsModuleEnabled(): boolean {
  const modules = tryGetModules()
  if (!modules || modules.length === 0) return true
  return modules.some((mod) => mod.id === 'audit_logs')
}

async function resolveAuthorizedUserEmail(input: {
  em: EntityManager
  container: RecipientResolverContainer
  quote: QuoteAcceptanceRecipientQuote
  userId: string
}): Promise<string | null> {
  const { em, container, quote, userId } = input
  const scope = { tenantId: quote.tenantId, organizationId: quote.organizationId }

  const user = await findOneWithDecryption(
    em,
    User,
    {
      id: userId,
      tenantId: quote.tenantId,
      kind: 'human',
      isConfirmed: true,
      deletedAt: null,
      anonymizedAt: null,
    },
    undefined,
    scope,
  )
  if (!user) return null

  const email = normalizeEmail(user.email)
  if (!email) return null

  const rbacService = resolveRbacService(container, quote.id)
  if (!rbacService) return null

  try {
    const acl = await rbacService.loadAcl(user.id, scope)
    const scopeAllowed = aclAllowsQuoteOrganization(acl, quote.organizationId)
    const authorized = QUOTE_ACCEPTANCE_RECIPIENT_FEATURES.some((feature) =>
      authorizeFeatures([feature], {
        grantedFeatures: acl.features,
        unrestricted: acl.isSuperAdmin,
        scopeAllowed,
      }),
    )
    return authorized ? email : null
  } catch (err) {
    logger.warn('sales.quotes.accept recipient authorization check failed', {
      err,
      quoteId: quote.id,
      userId: user.id,
    })
    reportRecipientError(err, 'sales.quote_accept_recipient_auth_failed', { quoteId: quote.id })
    return null
  }
}

async function resolveQuoteCreatorUserId(
  em: EntityManager,
  quote: QuoteAcceptanceRecipientQuote,
): Promise<string | null> {
  if (!isAuditLogsModuleEnabled()) return null
  if (!em || typeof em.find !== 'function') return null
  if (typeof em.getMetadata === 'function' && !em.getMetadata()?.find?.(ActionLog)) return null
  try {
    const scope = { tenantId: quote.tenantId, organizationId: quote.organizationId }
    const logs = await findWithDecryption(
      em,
      ActionLog,
      {
        tenantId: quote.tenantId,
        organizationId: quote.organizationId,
        resourceKind: 'sales.quote',
        resourceId: quote.id,
        executionState: { $in: ['done', 'redone'] },
        deletedAt: null,
        $or: [{ actionType: 'create' }, { actionType: null }],
      },
      {
        orderBy: { createdAt: 'desc' },
        limit: 20,
        fields: ['id', 'tenantId', 'organizationId', 'commandId', 'actorUserId', 'onBehalfOfUserId'],
      },
      scope,
    )
    const creationLog = logs.find((entry) => entry.commandId === 'sales.quotes.create')
    return normalizeUuid(creationLog?.onBehalfOfUserId) ?? normalizeUuid(creationLog?.actorUserId)
  } catch (err) {
    logger.warn('sales.quotes.accept creator lookup failed', { err, quoteId: quote.id })
    reportRecipientError(err, 'sales.quote_accept_creator_lookup_failed', { quoteId: quote.id })
    return null
  }
}

async function resolveSalesChannelContactEmail(
  em: EntityManager,
  quote: QuoteAcceptanceRecipientQuote,
): Promise<string | null> {
  if (!quote.channelId) return null
  const scope = { tenantId: quote.tenantId, organizationId: quote.organizationId }
  const channel = await findOneWithDecryption(
    em,
    SalesChannel,
    {
      id: quote.channelId,
      tenantId: quote.tenantId,
      organizationId: quote.organizationId,
      isActive: true,
      deletedAt: null,
    },
    undefined,
    scope,
  )
  return normalizeEmail(channel?.contactEmail)
}

/**
 * Resolves a strictly tenant- and organization-scoped seller email for a quote-accepted notice.
 * Precedence:
 *   1. Active, authorized staff user who sent the quote (`metadata.sentByUserId`)
 *   2. Active, authorized staff user who created the quote (`ActionLog` for `sales.quotes.create`)
 *   3. Active `SalesChannel.contactEmail` within the same tenant & organization
 * Never falls back to instance-wide `process.env.ADMIN_EMAIL`.
 */
export async function resolveQuoteAcceptanceRecipientEmail(input: {
  em: EntityManager
  container: RecipientResolverContainer
  quote: QuoteAcceptanceRecipientQuote
}): Promise<string | null> {
  const { em, container, quote } = input
  if (!quote.tenantId || !quote.organizationId) return null

  const metadata = normalizeRecord(quote.metadata)
  const sentByUserId = normalizeUuid(metadata?.sentByUserId)
  if (sentByUserId) {
    const senderEmail = await resolveAuthorizedUserEmail({ em, container, quote, userId: sentByUserId })
    if (senderEmail) return senderEmail
  }

  const creatorUserId = await resolveQuoteCreatorUserId(em, quote)
  if (creatorUserId && creatorUserId !== sentByUserId) {
    const creatorEmail = await resolveAuthorizedUserEmail({ em, container, quote, userId: creatorUserId })
    if (creatorEmail) return creatorEmail
  }

  return resolveSalesChannelContactEmail(em, quote)
}
