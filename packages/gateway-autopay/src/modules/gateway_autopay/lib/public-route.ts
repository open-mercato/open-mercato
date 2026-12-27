import { createHash } from 'node:crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { enforceIpRateLimit, RATE_LIMIT_ERROR_FALLBACK } from '@open-mercato/shared/lib/ratelimit/helpers'
import {
  acquireUntrustedAdmission,
  buildPublicRequestFingerprint,
  chargeUnverifiedFailure,
  rewardUntrustedAdmission,
  type UntrustedAdmissionResult,
  type UntrustedAdmissionScope,
} from '@open-mercato/core/modules/integrations/lib/untrusted-webhook-admission'
import { GatewayTransaction } from '@open-mercato/core/modules/payment_gateways/data/entities'
import type { AutopayErrorCode } from './error-reporting'
import {
  LAUNCH_PAGE_CONTENT_SECURITY_POLICY,
  type MessagePageLink,
  NO_STORE_HEADERS,
  renderMessagePage,
} from './launch'

const PROVIDER_KEY = 'autopay'
const MAX_CANDIDATES = 10
const PUBLIC_RATE_LIMIT_ERROR_CODE: AutopayErrorCode = 'gateway_autopay.public_rate_limit_failed'

const publicRouteRateLimit = {
  points: 60,
  duration: 60,
  keyPrefix: 'gateway_autopay:public',
}

const publicRouteUnverifiedRateLimit = {
  points: 60,
  duration: 60,
  keyPrefix: 'gateway_autopay:public:unverified',
}

const publicRouteUntrustedAdmissionRateLimit = {
  points: 10,
  duration: 10,
  keyPrefix: 'gateway_autopay:public:admission',
}

const publicRouteVerifiedRateLimit = {
  points: 60,
  duration: 60,
  keyPrefix: 'gateway_autopay:public:verified',
}

function buildPublicAdmissionScope(route: PublicRouteKind): UntrustedAdmissionScope {
  return {
    namespace: 'gateway_autopay',
    scopeKey: route,
    unverifiedConfig: publicRouteUnverifiedRateLimit,
    admissionConfig: publicRouteUntrustedAdmissionRateLimit,
    telemetryModule: 'gateway_autopay',
    telemetryCode: PUBLIC_RATE_LIMIT_ERROR_CODE,
  }
}

type Resolver = { resolve: (name: string) => unknown }
type PublicRouteKind = 'launch' | 'return'
type PublicRouteTransactionScope = {
  id: string
  tenantId: string
  organizationId: string
}

function buildVerifiedPublicBucketKey(
  route: PublicRouteKind,
  transaction: PublicRouteTransactionScope,
): string {
  const digest = createHash('sha256')
    .update(JSON.stringify([transaction.tenantId, transaction.organizationId, transaction.id]))
    .digest('hex')
  return `${route}:${digest}`
}

export async function limitPublicRequest(
  container: Resolver,
  req: Request,
  route: PublicRouteKind,
): Promise<Response | null> {
  return enforceIpRateLimit(req, publicRouteRateLimit, {
    container,
    key: (clientIp) => (clientIp ? `${route}:${clientIp}` : null),
    errorMessage: RATE_LIMIT_ERROR_FALLBACK,
    telemetryModule: 'gateway_autopay',
    telemetryCode: PUBLIC_RATE_LIMIT_ERROR_CODE,
  })
}

export type PublicUntrustedAdmission = Extract<UntrustedAdmissionResult, { allowed: true }>

export async function acquireUntrustedPublicAdmission(
  container: Resolver,
  req: Request,
  route: PublicRouteKind,
  fingerprintParts: readonly string[],
): Promise<UntrustedAdmissionResult> {
  return acquireUntrustedAdmission(
    container,
    req,
    buildPublicAdmissionScope(route),
    buildPublicRequestFingerprint(route, fingerprintParts),
  )
}

export async function rewardUntrustedPublicAdmission(
  container: Resolver,
  route: PublicRouteKind,
  admission: PublicUntrustedAdmission,
): Promise<void> {
  await rewardUntrustedAdmission(container, buildPublicAdmissionScope(route), admission)
}

export async function limitUnverifiedPublicRequest(
  container: Resolver,
  req: Request,
  route: PublicRouteKind,
  fingerprintParts?: readonly string[],
): Promise<Response | null> {
  return chargeUnverifiedFailure(
    container,
    req,
    buildPublicAdmissionScope(route),
    fingerprintParts ? buildPublicRequestFingerprint(route, fingerprintParts) : null,
  )
}

export async function limitVerifiedPublicRequest(
  container: Resolver,
  req: Request,
  route: PublicRouteKind,
  transaction: PublicRouteTransactionScope,
): Promise<Response | null> {
  return enforceIpRateLimit(req, publicRouteVerifiedRateLimit, {
    container,
    key: (clientIp) => (clientIp ? null : buildVerifiedPublicBucketKey(route, transaction)),
    errorMessage: RATE_LIMIT_ERROR_FALLBACK,
    telemetryModule: 'gateway_autopay',
    telemetryCode: PUBLIC_RATE_LIMIT_ERROR_CODE,
  })
}

/**
 * The launch and return routes are unauthenticated, so tenant scope can only
 * come from the stored transaction the request resolves to — never from the
 * request itself. Callers must still prove possession of a secret (launch
 * token) or a valid signature (return hash) before acting on a candidate.
 */
export async function findAutopayCandidates(em: EntityManager, orderId: string): Promise<GatewayTransaction[]> {
  return findWithDecryption(
    em,
    GatewayTransaction,
    { providerKey: PROVIDER_KEY, providerSessionId: orderId, deletedAt: null },
    { limit: MAX_CANDIDATES, orderBy: { createdAt: 'desc' } },
  )
}

export function readTransactionMetadata(transaction: GatewayTransaction): Record<string, unknown> {
  const metadata = transaction.gatewayMetadata
  return typeof metadata === 'object' && metadata !== null && !Array.isArray(metadata)
    ? (metadata as Record<string, unknown>)
    : {}
}

export function htmlResponse(html: string, status: number, contentSecurityPolicy?: string): Response {
  return new Response(html, {
    status,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      ...NO_STORE_HEADERS,
      ...(contentSecurityPolicy ? { 'Content-Security-Policy': contentSecurityPolicy } : {}),
    },
  })
}

export function messageResponse(
  copy: { title: string; message: string },
  status: number,
  link?: MessagePageLink | null,
): Response {
  return htmlResponse(renderMessagePage(copy, link), status, LAUNCH_PAGE_CONTENT_SECURITY_POLICY)
}

export function redirectResponse(location: string): Response {
  return new Response(null, { status: 302, headers: { Location: location, ...NO_STORE_HEADERS } })
}
