import type { NextRequest } from 'next/server'
import { bootstrap } from '@/bootstrap-api'
import { getCachedRateLimiterService } from '@open-mercato/core/bootstrap'
import { POST as loginPost } from '@open-mercato/core/modules/auth/api/login'
import { getClientIp, RATE_LIMIT_FALLBACK_KEY } from '@open-mercato/shared/lib/ratelimit/helpers'
import { admitRequest } from '@open-mercato/shared/lib/runtime/request-gate'
import {
  hasTelemetryMetricConsumer,
  hasTelemetryRateLimitObserver,
  recordTelemetryRateLimitEvent,
} from '@open-mercato/shared/lib/telemetry/runtime'
export { metadata, openApi } from '@open-mercato/core/modules/auth/api/login'

bootstrap()

export async function POST(req: NextRequest): Promise<Response> {
  const admission = await admitRequest({
    surface: 'api',
    method: 'POST',
    pathname: req.nextUrl.pathname,
    headers: req.headers,
    cookies: { get: (name: string) => req.cookies.get(name)?.value },
  })
  if (!admission.admitted) {
    if (
      admission.response.status === 429
      && (
        (typeof hasTelemetryRateLimitObserver === 'function' && hasTelemetryRateLimitObserver())
        || (typeof hasTelemetryMetricConsumer === 'function' && hasTelemetryMetricConsumer())
      )
      && typeof recordTelemetryRateLimitEvent === 'function'
    ) {
      const cachedLimiter = getCachedRateLimiterService()
      const clientIp = cachedLimiter ? getClientIp(req, cachedLimiter.trustProxyDepth) : null
      recordTelemetryRateLimitEvent({
        outcome: 'limited_429',
        source: 'http_fallback',
        policyKey: 'login_request_gate',
        route: '/auth/login',
        method: 'POST',
        moduleId: 'auth',
        tenantId: null,
        organizationId: null,
        clientKey: clientIp ?? RATE_LIMIT_FALLBACK_KEY,
        clientKindHint: clientIp ? 'ip' : 'fallback',
      })
    }
    return admission.response
  }
  try {
    return await loginPost(req)
  } finally {
    admission.release()
  }
}
