import { NextResponse } from 'next/server'
import { readEndpointRateLimitConfig, readRateLimitEnabled } from '@open-mercato/shared/lib/ratelimit/config'
import {
  checkRateLimit,
  getClientIp,
  RATE_LIMIT_ERROR_FALLBACK,
  RATE_LIMIT_ERROR_KEY,
  RATE_LIMIT_UNAVAILABLE_FALLBACK,
  RATE_LIMIT_UNAVAILABLE_KEY,
} from '@open-mercato/shared/lib/ratelimit/helpers'
import type { RateLimitConfig } from '@open-mercato/shared/lib/ratelimit/types'
import type { RateLimiterService } from '@open-mercato/shared/lib/ratelimit/service'

export type QuoteViewRateLimitRule = {
  config: RateLimitConfig
  key: string
  failClosed: boolean
}

export function quoteViewRateLimitConfigs() {
  return {
    start: readEndpointRateLimitConfig('SALES_QUOTE_VIEW_START', {
      points: 10,
      duration: 60,
      blockDuration: 60,
      keyPrefix: 'sales_quote_view_start',
    }),
    startIp: readEndpointRateLimitConfig('SALES_QUOTE_VIEW_START_IP', {
      points: 30,
      duration: 60,
      keyPrefix: 'sales_quote_view_start_ip',
    }),
    unknownTokenIp: readEndpointRateLimitConfig('SALES_QUOTE_VIEW_UNKNOWN_TOKEN_IP', {
      points: 20,
      duration: 60,
      keyPrefix: 'sales_quote_view_unknown_token_ip',
    }),
    objection: readEndpointRateLimitConfig('SALES_QUOTE_VIEW_OBJECTION', {
      points: 20,
      duration: 60,
      keyPrefix: 'sales_quote_view_objection',
    }),
    pulse: readEndpointRateLimitConfig('SALES_QUOTE_VIEW_PULSE', {
      points: 12,
      duration: 60,
      keyPrefix: 'sales_quote_view_pulse',
    }),
    pulseIp: readEndpointRateLimitConfig('SALES_QUOTE_VIEW_PULSE_IP', {
      points: 600,
      duration: 60,
      keyPrefix: 'sales_quote_view_pulse_ip',
    }),
    portalUser: readEndpointRateLimitConfig('SALES_QUOTE_VIEW_PORTAL_USER', {
      points: 60,
      duration: 60,
      keyPrefix: 'sales_quote_view_portal_user',
    }),
  }
}

export function portalUserRateLimitRules(input: { customerUserId: string }): QuoteViewRateLimitRule[] {
  const configs = quoteViewRateLimitConfigs()
  return [{ config: configs.portalUser, key: input.customerUserId, failClosed: false }]
}

export function startRateLimitRules(input: { quoteId: string | null; clientIp: string | null }): QuoteViewRateLimitRule[] {
  const configs = quoteViewRateLimitConfigs()
  if (!input.quoteId) {
    return input.clientIp ? [{ config: configs.unknownTokenIp, key: input.clientIp, failClosed: true }] : []
  }
  const rules: QuoteViewRateLimitRule[] = [{ config: configs.start, key: input.quoteId, failClosed: true }]
  if (input.clientIp) rules.push({ config: configs.startIp, key: input.clientIp, failClosed: true })
  return rules
}

export function objectionRateLimitRules(input: { quoteId: string | null; clientIp: string | null }): QuoteViewRateLimitRule[] {
  const configs = quoteViewRateLimitConfigs()
  if (!input.quoteId) {
    return input.clientIp ? [{ config: configs.unknownTokenIp, key: input.clientIp, failClosed: true }] : []
  }
  return [{ config: configs.objection, key: input.quoteId, failClosed: true }]
}

export function discardRateLimitRules(input: { quoteId: string | null; clientIp: string | null }): QuoteViewRateLimitRule[] {
  const configs = quoteViewRateLimitConfigs()
  if (!input.quoteId) {
    return input.clientIp ? [{ config: configs.pulseIp, key: input.clientIp, failClosed: false }] : []
  }
  return [{ config: configs.objection, key: input.quoteId, failClosed: true }]
}

export function pulseRateLimitRules(input: { viewId: string; clientIp: string | null }): QuoteViewRateLimitRule[] {
  const configs = quoteViewRateLimitConfigs()
  const rules: QuoteViewRateLimitRule[] = [{ config: configs.pulse, key: input.viewId, failClosed: false }]
  if (input.clientIp) rules.push({ config: configs.pulseIp, key: input.clientIp, failClosed: false })
  return rules
}

export function resolveQuoteViewClientIp(req: Request, service: RateLimiterService | null): string | null {
  if (!service) return null
  return getClientIp(req, service.trustProxyDepth)
}

export async function enforceQuoteViewRateLimits(
  service: RateLimiterService | null,
  rules: QuoteViewRateLimitRule[],
  translate: (key: string, fallback?: string) => string,
): Promise<NextResponse | null> {
  if (!service) {
    if (!rules.some((rule) => rule.failClosed) || !readRateLimitEnabled()) return null
    return NextResponse.json(
      { error: translate(RATE_LIMIT_UNAVAILABLE_KEY, RATE_LIMIT_UNAVAILABLE_FALLBACK) },
      { status: 503, headers: { 'Cache-Control': 'no-store' } },
    )
  }
  for (const rule of rules) {
    const response = await checkRateLimit(
      service,
      rule.config,
      rule.key,
      translate(RATE_LIMIT_ERROR_KEY, RATE_LIMIT_ERROR_FALLBACK),
      rule.failClosed
        ? {
            failClosed: true,
            unavailableMessage: translate(RATE_LIMIT_UNAVAILABLE_KEY, RATE_LIMIT_UNAVAILABLE_FALLBACK),
          }
        : {},
    )
    if (response) {
      response.headers.set('Cache-Control', 'no-store')
      return response
    }
  }
  return null
}
