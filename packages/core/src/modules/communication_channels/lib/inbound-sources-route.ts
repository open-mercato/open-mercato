import type { AwilixContainer } from 'awilix'
import { getCachedRateLimiterService } from '@open-mercato/core/bootstrap'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { readEndpointRateLimitConfig } from '@open-mercato/shared/lib/ratelimit/config'
import {
  RATE_LIMIT_ERROR_FALLBACK,
  RATE_LIMIT_ERROR_KEY,
  checkRateLimit,
} from '@open-mercato/shared/lib/ratelimit/helpers'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'

const logger = createLogger('communication_channels').child({ component: 'inbound-sources-route' })

type RbacServiceLike = {
  loadAcl: (
    userId: string,
    scope: { tenantId: string | null; organizationId: string | null },
  ) => Promise<{ isSuperAdmin: boolean; features: string[]; organizations: string[] | null }>
}

/**
 * Granted features of the caller, for the shared-channel branch of
 * `assertCanManageChannel`. A super-admin is passed as `['*']`.
 */
export async function loadInboundSourcesUserFeatures(
  container: AwilixContainer,
  userId: string,
  tenantId: string,
  organizationId: string | null,
): Promise<string[]> {
  try {
    const rbac = container.resolve('rbacService') as RbacServiceLike
    const acl = await rbac.loadAcl(userId, { tenantId, organizationId })
    if (acl?.isSuperAdmin) return ['*']
    return Array.isArray(acl?.features) ? acl.features : []
  } catch (error) {
    logger.warn('could not load the caller ACL for inbound sources; denying shared-channel access', { err: error })
    try {
      getTelemetryRuntime()?.reportError(error, {
        module: 'communication_channels',
        code: 'communication_channels.inbound_sources_acl_load_failed',
      })
    } catch {
      logger.warn('could not report an inbound sources ACL load failure')
    }
    return []
  }
}

const inboundSourcesRateLimitConfig = readEndpointRateLimitConfig('COMMUNICATION_CHANNELS_INBOUND_SOURCES', {
  points: 30,
  duration: 60,
  keyPrefix: 'communication_channels_inbound_sources',
})

/**
 * Both inbound-sources routes log in to the mail provider (IMAP LIST/STATUS,
 * Gmail labels.list), so they are rate limited per tenant, user and channel to
 * keep a client from hammering the mailbox and tripping provider lockouts.
 */
export async function checkInboundSourcesRateLimit(input: {
  tenantId: string
  userId: string
  channelId: string
}): Promise<Response | null> {
  const rateLimiterService = getCachedRateLimiterService()
  if (!rateLimiterService) return null
  const { translate } = await resolveTranslations()
  return checkRateLimit(
    rateLimiterService,
    inboundSourcesRateLimitConfig,
    `${input.tenantId}:${input.userId}:${input.channelId}`,
    translate(RATE_LIMIT_ERROR_KEY, RATE_LIMIT_ERROR_FALLBACK),
  )
}
