import type { NextRequest } from 'next/server'
import { bootstrap } from '@/bootstrap-api'
import { POST as loginPost } from '@open-mercato/core/modules/auth/api/login'
import { readRateLimitTrustProxyDepth } from '@open-mercato/shared/lib/ratelimit/config'
import { getClientIp, RATE_LIMIT_FALLBACK_KEY } from '@open-mercato/shared/lib/ratelimit/helpers'
import { runInOwnedRequestScope } from '@open-mercato/shared/lib/di/request-scope'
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
      try {
        const trustProxyDepth = typeof readRateLimitTrustProxyDepth === 'function'
          ? readRateLimitTrustProxyDepth()
          : 0
        const clientIp = getClientIp(req, trustProxyDepth)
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
      } catch {
        // Attribution failures must never disrupt or replace the admission rejection response.
      }
    }
    return admission.response
  }
  try {
    return await runInOwnedRequestScope(() => loginPost(req))
  } finally {
    admission.release()
  }
}
