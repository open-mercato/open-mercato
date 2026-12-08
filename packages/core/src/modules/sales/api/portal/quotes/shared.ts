import type { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import { sql } from 'kysely'
import { createRequestContainer, type AppContainer } from '@open-mercato/shared/lib/di/container'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { runWithDatabaseExecutionContext } from '@open-mercato/shared/lib/db/runtime'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { hasEnabledModulesRegistry, isModuleEnabled } from '@open-mercato/shared/security/enabledModulesRegistry'
import {
  requireCustomerFeature,
  resolveCustomerAuthFromRequestDetailed,
  type CustomerAuthContext,
} from '@open-mercato/core/modules/customer_accounts/lib/customerAuth'
import type { CustomerRbacService } from '@open-mercato/core/modules/customer_accounts/services/customerRbacService'
import { SalesQuote } from '../../../data/entities'
import { buildPortalQuoteFilter, resolvePortalQuoteViewer, type PortalQuoteViewer } from '../../../lib/portalQuoteVisibility'
import { quoteViewError, type QuoteViewTranslate } from '../../../lib/quoteViewRoutes'
import {
  normalizeTrackingMode,
  QUOTE_VIEW_DEFAULT_RETENTION_DAYS,
  type PublicViewTrackingBlock,
} from '../../../lib/quoteViewTracking'

const logger = createLogger('sales').child({ component: 'portal-quotes' })

export const PORTAL_QUOTES_VIEW_FEATURE = 'portal.quotes.view'
export const PORTAL_QUOTES_ACCEPT_FEATURE = 'portal.quotes.accept'

export type PortalQuoteRouteContext = { params?: Promise<{ id?: string }> | { id?: string } }

export type PortalQuoteRequestContext = {
  auth: CustomerAuthContext
  container: AppContainer
  em: EntityManager
  rbac: CustomerRbacService
  translate: QuoteViewTranslate
}

export type PortalQuoteRequestResolution =
  | { ok: true; context: PortalQuoteRequestContext }
  | { ok: false; response: NextResponse }

const quoteIdSchema = z.string().uuid()

export function reportPortalQuoteFailure(error: unknown, code: string): void {
  getTelemetryRuntime()?.reportError(error, { module: 'sales', code })
}

export function portalQuoteNotFound(translate: QuoteViewTranslate): NextResponse {
  return quoteViewError(translate, 404, 'sales.portal.quotes.errors.notFound', 'Quote not found.')
}

export function portalQuoteServiceUnavailable(translate: QuoteViewTranslate): NextResponse {
  return quoteViewError(
    translate,
    503,
    'sales.portal.quotes.errors.unavailable',
    'The customer portal is temporarily unavailable. Please try again.',
  )
}

export function portalQuotesModuleDisabled(): boolean {
  return hasEnabledModulesRegistry() && !isModuleEnabled('customer_accounts')
}

/**
 * Customer authentication and feature check shared by every portal quote route:
 * 404 when `customer_accounts` is disabled, 401 without a session, 503 when the
 * session could not be validated and 403 without the features.
 */
export async function resolvePortalQuoteRequest(
  req: Request,
  features: string[],
  translate: QuoteViewTranslate,
): Promise<PortalQuoteRequestResolution> {
  if (portalQuotesModuleDisabled()) return { ok: false, response: portalQuoteNotFound(translate) }
  const resolution = await resolveCustomerAuthFromRequestDetailed(req)
  if (resolution.status === 'error') return { ok: false, response: portalQuoteServiceUnavailable(translate) }
  if (!resolution.auth) {
    return {
      ok: false,
      response: quoteViewError(translate, 401, 'sales.portal.quotes.errors.unauthorized', 'Sign in to the customer portal to continue.'),
    }
  }
  const auth = resolution.auth
  const container = await createRequestContainer()
  const rbac = tryResolve<CustomerRbacService>(container, 'customerRbacService')
  if (!rbac) return { ok: false, response: portalQuoteServiceUnavailable(translate) }
  try {
    await requireCustomerFeature(auth, features, rbac)
  } catch (rejection) {
    if (rejection instanceof Response) {
      return {
        ok: false,
        response: quoteViewError(
          translate,
          403,
          'sales.portal.quotes.errors.forbidden',
          'You do not have permission to do this in the customer portal.',
        ),
      }
    }
    throw rejection
  }
  return {
    ok: true,
    context: { auth, container, em: container.resolve('em') as EntityManager, rbac, translate },
  }
}

export function runPortalQuoteOperation<T>(auth: CustomerAuthContext, operation: string, work: () => Promise<T>): Promise<T> {
  return runWithDatabaseExecutionContext(
    { kind: 'tenant', source: 'portal', tenantId: auth.tenantId, operation },
    work,
  )
}

export async function resolvePortalQuoteId(routeContext: PortalQuoteRouteContext | undefined): Promise<string | null> {
  try {
    const params = await routeContext?.params
    const raw = typeof params?.id === 'string' ? params.id.trim() : params?.id
    const parsed = quoteIdSchema.safeParse(raw)
    return parsed.success ? parsed.data : null
  } catch (error) {
    logger.debug('sales.portal_quotes.params_unreadable', { err: error })
    return null
  }
}

export async function findPortalQuote(
  context: PortalQuoteRequestContext,
  viewer: PortalQuoteViewer,
  quoteId: string,
): Promise<SalesQuote | null> {
  const visibility = await buildPortalQuoteFilter(context.em, viewer, context.container)
  if (!visibility) return null
  return findOneWithDecryption(
    context.em,
    SalesQuote,
    {
      $and: [
        {
          id: quoteId,
          tenantId: context.auth.tenantId,
          organizationId: context.auth.orgId,
          deletedAt: null,
          sentAt: { $ne: null },
        },
        visibility,
      ],
    },
    {},
    { tenantId: context.auth.tenantId, organizationId: context.auth.orgId },
  )
}

export async function loadPortalViewer(context: PortalQuoteRequestContext): Promise<PortalQuoteViewer> {
  return resolvePortalQuoteViewer(context.container, context.auth)
}

type PortalTrackingRow = {
  tracking_mode: string | null
  retention_days: number | null
  privacy_policy_url: string | null
  objected: boolean
}

export async function loadPortalViewTracking(params: {
  em: EntityManager
  quote: { id: string; tenantId: string; organizationId: string }
  customerUserId: string
  controllerName: string
}): Promise<PublicViewTrackingBlock> {
  const { em, quote, customerUserId, controllerName } = params
  const result = await sql<PortalTrackingRow>`
    select
      s.tracking_mode,
      s.retention_days,
      s.privacy_policy_url,
      exists (
        select 1 from sales_quote_view_objections as o
        where o.tenant_id = ${quote.tenantId}::uuid
          and o.organization_id = ${quote.organizationId}::uuid
          and o.quote_id = ${quote.id}::uuid
          and (
            (o.channel = 'public_link' and o.customer_user_id is null)
            or (o.channel = 'portal' and o.customer_user_id = ${customerUserId}::uuid)
          )
      ) as objected
    from (select 1) as anchor
    left join sales_quote_customer_settings as s
      on s.tenant_id = ${quote.tenantId}::uuid
      and s.organization_id = ${quote.organizationId}::uuid
  `.execute(em.getKysely<Record<string, never>>())
  const row = result.rows[0]
  return {
    mode: controllerName ? normalizeTrackingMode(row?.tracking_mode ?? null) : 'off',
    controllerName,
    privacyPolicyUrl: row?.privacy_policy_url ?? null,
    retentionDays: row?.retention_days ?? QUOTE_VIEW_DEFAULT_RETENTION_DAYS,
    objected: row?.objected === true,
  }
}
