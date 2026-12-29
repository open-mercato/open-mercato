import type { NextResponse } from 'next/server'
import { getCachedRateLimiterService } from '@open-mercato/core/bootstrap'
import { readEndpointRateLimitConfig } from '@open-mercato/shared/lib/ratelimit/config'
import {
  checkRateLimit,
  RATE_LIMIT_ERROR_FALLBACK,
  RATE_LIMIT_ERROR_KEY,
} from '@open-mercato/shared/lib/ratelimit/helpers'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'

export const sudoVerifyRateLimitConfig = readEndpointRateLimitConfig('SUDO_VERIFY', {
  points: 10,
  duration: 60,
  blockDuration: 300,
  keyPrefix: 'sudo-verify',
})

export type SudoVerifyRateLimitPrincipal = {
  tenantId: string | null | undefined
  userId: string
}

export function sudoVerifyRateLimitKey(principal: SudoVerifyRateLimitPrincipal): string {
  return `${principal.tenantId ?? 'global'}:${principal.userId}`
}

export async function checkSudoVerifyRateLimit(
  principal: SudoVerifyRateLimitPrincipal,
): Promise<NextResponse | null> {
  try {
    const rateLimiterService = getCachedRateLimiterService()
    if (!rateLimiterService) return null
    const { translate } = await resolveTranslations()
    return await checkRateLimit(
      rateLimiterService,
      sudoVerifyRateLimitConfig,
      sudoVerifyRateLimitKey(principal),
      translate(RATE_LIMIT_ERROR_KEY, RATE_LIMIT_ERROR_FALLBACK),
    )
  } catch (error) {
    reportTelemetryError(error, { module: 'security', code: 'security.sudo_verify_rate_limit_failed' })
    return null
  }
}

export async function resetSudoVerifyRateLimit(principal: SudoVerifyRateLimitPrincipal): Promise<void> {
  try {
    const rateLimiterService = getCachedRateLimiterService()
    if (!rateLimiterService) return
    await rateLimiterService.delete(sudoVerifyRateLimitKey(principal), sudoVerifyRateLimitConfig)
  } catch (error) {
    reportTelemetryError(error, { module: 'security', code: 'security.sudo_verify_rate_limit_reset_failed' })
  }
}
