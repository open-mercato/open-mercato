import type { EntityManager } from '@mikro-orm/postgresql'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { hasEnabledModulesRegistry, isModuleEnabled } from '@open-mercato/shared/security/enabledModulesRegistry'
import type { CustomerUser } from '@open-mercato/core/modules/customer_accounts/data/entities'
import type { CustomerUserService } from '@open-mercato/core/modules/customer_accounts/services/customerUserService'
import type { CustomerRbacService } from '@open-mercato/core/modules/customer_accounts/services/customerRbacService'
import type { FeatureTogglesService } from '@open-mercato/core/modules/feature_toggles/lib/feature-flag-check'
import { SalesQuote } from '../data/entities'
import { buildPortalQuoteFilter, type PortalQuoteViewer } from './portalQuoteVisibility'
import { loadQuoteCustomerSettings } from './quoteViewTracking'

const logger = createLogger('sales').child({ component: 'quote-portal-link' })

export const QUOTE_PORTAL_LINK_FEATURES = ['portal.quotes.view', 'portal.quotes.accept'] as const

export const PORTAL_ENABLED_TOGGLE = 'portal_enabled'

export type QuotePortalLinkQuote = Pick<SalesQuote, 'id' | 'tenantId' | 'organizationId'>

export type ResolveQuotePortalLinkInput = {
  container: AppContainer
  quote: QuotePortalLinkQuote
  recipientEmail: string
}

type PortalLinkFallbackReason =
  | 'customer_accounts_disabled'
  | 'portal_base_url_missing'
  | 'service_unavailable'
  | 'portal_disabled'
  | 'no_portal_user'
  | 'portal_user_inactive'
  | 'portal_user_other_organization'
  | 'portal_user_cannot_sign_in'
  | 'missing_portal_features'
  | 'not_addressed'
  | 'portal_root_unresolved'
  | 'resolution_failed'

function fallback(reason: PortalLinkFallbackReason, quote: QuotePortalLinkQuote, err?: unknown): null {
  logger.info('sales.quotes.send.portal_link_fallback', {
    reason,
    quoteId: quote.id,
    organizationId: quote.organizationId,
    ...(err ? { err } : {}),
  })
  return null
}

export function customerUserCanSignIn(user: Pick<CustomerUser, 'passwordHash' | 'emailVerifiedAt' | 'lockedUntil'>, now: Date): boolean {
  if (!user.passwordHash) return false
  if (!user.emailVerifiedAt) return false
  if (user.lockedUntil && user.lockedUntil.getTime() > now.getTime()) return false
  return true
}

function portalBaseUrlMissingInProduction(): boolean {
  if (process.env.NODE_ENV !== 'production') return false
  return !process.env.PLATFORM_PORTAL_BASE_URL?.trim()
}

function viewerFromCustomerUser(user: CustomerUser): PortalQuoteViewer {
  const email = typeof user.email === 'string' && user.email.trim() ? user.email.trim() : null
  const displayName = typeof user.displayName === 'string' && user.displayName.trim() ? user.displayName.trim() : null
  return {
    tenantId: user.tenantId,
    orgId: user.organizationId,
    customerUserId: user.id,
    personEntityId: user.personEntityId ?? null,
    customerEntityId: user.customerEntityId ?? null,
    email,
    displayName,
  }
}

async function quoteIsAddressedTo(
  em: EntityManager,
  container: AppContainer,
  quote: QuotePortalLinkQuote,
  viewer: PortalQuoteViewer,
): Promise<boolean> {
  const visibility = await buildPortalQuoteFilter(em, viewer, container)
  if (!visibility) return false
  const match = await findOneWithDecryption(
    em,
    SalesQuote,
    {
      $and: [
        {
          id: quote.id,
          tenantId: quote.tenantId,
          organizationId: quote.organizationId,
          deletedAt: null,
          sentAt: { $ne: null },
        },
        visibility,
      ],
    },
    { fields: ['id'] },
    { tenantId: quote.tenantId, organizationId: quote.organizationId },
  )
  return match !== null
}

async function resolveLink(input: ResolveQuotePortalLinkInput): Promise<{ url: string } | null> {
  const { container, quote, recipientEmail } = input
  const em = (container.resolve('em') as EntityManager).fork()
  const scope = { tenantId: quote.tenantId, organizationId: quote.organizationId }
  const settings = await loadQuoteCustomerSettings(em, scope)
  if (!settings.portalLinksEnabled) return null

  if (hasEnabledModulesRegistry() && !isModuleEnabled('customer_accounts')) {
    return fallback('customer_accounts_disabled', quote)
  }
  if (portalBaseUrlMissingInProduction()) return fallback('portal_base_url_missing', quote)

  const featureToggles = tryResolve<Pick<FeatureTogglesService, 'getBoolConfig'>>(container, 'featureTogglesService')
  const customerUserService = tryResolve<Pick<CustomerUserService, 'findByEmail'>>(container, 'customerUserService')
  const customerRbacService = tryResolve<Pick<CustomerRbacService, 'userHasAllFeatures'>>(container, 'customerRbacService')
  if (!featureToggles || !customerUserService || !customerRbacService) {
    return fallback('service_unavailable', quote)
  }

  const portalToggle = await featureToggles.getBoolConfig(PORTAL_ENABLED_TOGGLE, quote.tenantId)
  if (!portalToggle.ok || portalToggle.value !== true) return fallback('portal_disabled', quote)

  const user = await customerUserService.findByEmail(recipientEmail, quote.tenantId)
  if (!user) return fallback('no_portal_user', quote)
  if (!user.isActive || user.deletedAt) return fallback('portal_user_inactive', quote)
  if (user.organizationId !== quote.organizationId) return fallback('portal_user_other_organization', quote)
  if (!customerUserCanSignIn(user, new Date())) return fallback('portal_user_cannot_sign_in', quote)

  const hasFeatures = await customerRbacService.userHasAllFeatures(user.id, [...QUOTE_PORTAL_LINK_FEATURES], scope)
  if (!hasFeatures) return fallback('missing_portal_features', quote)

  if (!(await quoteIsAddressedTo(em, container, quote, viewerFromCustomerUser(user)))) {
    return fallback('not_addressed', quote)
  }

  const { resolveCustomerPortalRoot, urlForCustomerOrg } = await import(
    '@open-mercato/core/modules/customer_accounts/lib/customerUrl'
  )
  const root = await resolveCustomerPortalRoot(quote.organizationId, { container })
  if (!root) return fallback('portal_root_unresolved', quote)
  const url = await urlForCustomerOrg(quote.organizationId, `/quotes/${quote.id}`, { container })
  return { url }
}

/**
 * Decides whether a quote email links to the customer portal (Q6). Every miss, an absent
 * service or a failure returns `null`, so the caller sends today's public token link.
 */
export async function resolveQuotePortalLink(input: ResolveQuotePortalLinkInput): Promise<{ url: string } | null> {
  try {
    return await resolveLink(input)
  } catch (err) {
    getTelemetryRuntime()?.reportError(err, { module: 'sales', code: 'sales.quote_portal_link_resolution_failed' })
    return fallback('resolution_failed', input.quote, err)
  }
}
