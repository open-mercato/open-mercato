import { getCachedRateLimiterService } from '@open-mercato/core/bootstrap'
import type { RateLimiterService } from '@open-mercato/shared/lib/ratelimit/service'
import type { RateLimitConfig } from '@open-mercato/shared/lib/ratelimit/types'

export const PORTAL_MFA_FAILURE_LIMITER_KEY_PREFIX = 'portal-mfa'
export const DEFAULT_PORTAL_MFA_FAILURE_LIMIT = 10
export const DEFAULT_PORTAL_MFA_FAILURE_WINDOW_SECONDS = 15 * 60

export type PortalMfaFailurePrincipal = {
  tenantId: string
  customerUserId: string
}

export type PortalMfaFailureLimiterStore = Pick<RateLimiterService, 'consume' | 'get' | 'delete'>

export type PortalMfaFailureLimiter = {
  recordFailure(principal: PortalMfaFailurePrincipal): Promise<void>
  isExhausted(principal: PortalMfaFailurePrincipal): Promise<boolean>
  reset(principal: PortalMfaFailurePrincipal): Promise<void>
}

export type PortalMfaFailureLimiterOptions = {
  store?: PortalMfaFailureLimiterStore | null
  config?: RateLimitConfig
}

function parsePositiveInteger(value: string | undefined): number | undefined {
  if (!value) return undefined
  const parsed = Number(value.trim())
  if (!Number.isFinite(parsed) || parsed < 1) return undefined
  return Math.trunc(parsed)
}

export function readPortalMfaFailureLimitConfig(env: NodeJS.ProcessEnv = process.env): RateLimitConfig {
  const points = parsePositiveInteger(env.OM_SECURITY_PORTAL_MFA_FAILURE_LIMIT) ?? DEFAULT_PORTAL_MFA_FAILURE_LIMIT
  const duration = parsePositiveInteger(env.OM_SECURITY_PORTAL_MFA_FAILURE_WINDOW_SECONDS)
    ?? DEFAULT_PORTAL_MFA_FAILURE_WINDOW_SECONDS
  return {
    points,
    duration,
    blockDuration: 0,
    keyPrefix: PORTAL_MFA_FAILURE_LIMITER_KEY_PREFIX,
  }
}

export function portalMfaFailureLimiterKey(principal: PortalMfaFailurePrincipal): string {
  return `${principal.tenantId}:${principal.customerUserId}`
}

export function portalMfaFailureLimiterFullKey(principal: PortalMfaFailurePrincipal): string {
  return `${PORTAL_MFA_FAILURE_LIMITER_KEY_PREFIX}:${portalMfaFailureLimiterKey(principal)}`
}

export function createPortalMfaFailureLimiter(options: PortalMfaFailureLimiterOptions = {}): PortalMfaFailureLimiter {
  const config = options.config ?? readPortalMfaFailureLimitConfig()
  const resolveStore = (): PortalMfaFailureLimiterStore | null =>
    options.store !== undefined ? options.store : getCachedRateLimiterService()

  return {
    async recordFailure(principal) {
      const store = resolveStore()
      if (!store) return
      await store.consume(portalMfaFailureLimiterKey(principal), config)
    },
    async isExhausted(principal) {
      const store = resolveStore()
      if (!store) return false
      const state = await store.get(portalMfaFailureLimiterKey(principal), config)
      if (!state) return false
      return state.consumedPoints >= config.points
    },
    async reset(principal) {
      const store = resolveStore()
      if (!store) return
      await store.delete(portalMfaFailureLimiterKey(principal), config)
    },
  }
}
