import type { NextResponse } from 'next/server'
import type { VerifiedRateLimitClient } from '@open-mercato/core/modules/auth/lib/rateLimitClientCookie'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { readRateLimitEnabled } from '@open-mercato/shared/lib/ratelimit/config'
import {
  checkRateLimit,
  rateLimitUnavailableResponse,
  resolveRateLimiterService,
  shouldBypassRateLimitInTestMode,
  RATE_LIMIT_ERROR_FALLBACK,
  RATE_LIMIT_ERROR_KEY,
  RATE_LIMIT_UNAVAILABLE_FALLBACK,
  RATE_LIMIT_UNAVAILABLE_KEY,
} from '@open-mercato/shared/lib/ratelimit/helpers'
import type { RateLimitConfig } from '@open-mercato/shared/lib/ratelimit/types'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'

export class AccountAttemptLimitUnavailableError extends Error {
  constructor(readonly response: NextResponse) {
    super('[internal] Account attempt limiter unavailable')
    this.name = 'AccountAttemptLimitUnavailableError'
  }
}

export interface AccountAttemptLimitOptions {
  req: Request
  emailHash: string
  returningClient: VerifiedRateLimitClient | null
  /** `null` for a padding check that has no account behind it. */
  accountId: string | null
  accountConfig: RateLimitConfig
  requireShared?: boolean
  verify: () => Promise<boolean>
  onLimited?: () => void
}

/**
 * A browser that signed in to this account before has a counter of its own, so guesses from
 * elsewhere cannot lock it out.
 */
export function resolveAccountAttemptKey(accountId: string, returningClient: VerifiedRateLimitClient | null): string {
  return returningClient?.accountIds.includes(accountId) ? `${accountId}:${returningClient.clientId}` : accountId
}

/**
 * Runs a password check against the attempt counter of one account.
 *
 * The attempt is charged before the check, so parallel requests cannot exceed the limit, and
 * given back only when this account's password matches or could not be checked at all. Accounts
 * that share an address therefore never reset each other's attempts. A limited account still runs
 * the check and reports a plain mismatch, and a padding check charges a counter that is never
 * enforced, so the caller's response and timing reveal neither.
 */
export async function verifyWithinAccountAttemptLimit(options: AccountAttemptLimitOptions): Promise<boolean> {
  const attempt = await chargeAccountAttempt(options)
  let matched: boolean
  try {
    matched = await options.verify()
  } catch (error) {
    await attempt.giveBack?.()
    throw error
  }
  if (attempt.limited) {
    options.onLimited?.()
    return false
  }
  if (matched) await attempt.giveBack?.()
  return matched
}

type AccountAttempt = { limited: boolean; giveBack?: () => Promise<void> }

const UNLIMITED_ATTEMPT: AccountAttempt = { limited: false }

async function chargeAccountAttempt(options: AccountAttemptLimitOptions): Promise<AccountAttempt> {
  const { req, emailHash, returningClient, accountId } = options
  const failClosed = options.requireShared === true
  if (failClosed && !readRateLimitEnabled()) return UNLIMITED_ATTEMPT
  if (shouldBypassRateLimitInTestMode(req, process.env, 'OM_TEST_AUTH_RATE_LIMIT_MODE')) return UNLIMITED_ATTEMPT

  const { translate } = await resolveTranslations()
  const unavailableMessage = translate(RATE_LIMIT_UNAVAILABLE_KEY, RATE_LIMIT_UNAVAILABLE_FALLBACK)
  const accountConfig = failClosed ? { ...options.accountConfig, requireShared: true } : options.accountConfig
  try {
    const service = resolveRateLimiterService()
    if (!service) {
      if (failClosed) throw new AccountAttemptLimitUnavailableError(rateLimitUnavailableResponse(unavailableMessage))
      return UNLIMITED_ATTEMPT
    }
    if (accountId === null) {
      const paddingAttempt = await service.consume(`padding:${emailHash}`, accountConfig)
      if (failClosed && paddingAttempt.degraded) {
        throw new AccountAttemptLimitUnavailableError(rateLimitUnavailableResponse(unavailableMessage))
      }
      return UNLIMITED_ATTEMPT
    }

    const attemptKey = resolveAccountAttemptKey(accountId, returningClient)
    const refusal = await checkRateLimit(
      service,
      accountConfig,
      attemptKey,
      translate(RATE_LIMIT_ERROR_KEY, RATE_LIMIT_ERROR_FALLBACK),
      { failClosed, unavailableMessage },
    )
    if (refusal?.status === 503) throw new AccountAttemptLimitUnavailableError(refusal)
    if (refusal) return { limited: true }
    return {
      limited: false,
      giveBack: async () => {
        await service.reward(attemptKey, 1, accountConfig).catch((error: unknown) => {
          reportTelemetryError(error, { module: 'auth', code: 'auth.account_attempt_give_back_failed' })
        })
      },
    }
  } catch (error) {
    if (!failClosed) {
      reportTelemetryError(error, { module: 'auth', code: 'auth.account_attempt_limit_failed' })
      return UNLIMITED_ATTEMPT
    }
    reportTelemetryError(new Error('[internal] Staff sign-in rate limiter unavailable'), {
      module: 'auth',
      code: 'auth.staff_login_rate_limit_unavailable',
    })
    throw error instanceof AccountAttemptLimitUnavailableError
      ? error
      : new AccountAttemptLimitUnavailableError(rateLimitUnavailableResponse(unavailableMessage))
  }
}
