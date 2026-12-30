import type { NextRequest } from 'next/server'
import { NextResponse } from 'next/server'
import { evaluateRequestGates } from '@open-mercato/shared/lib/runtime/request-gate'
import {
  ensureWarmUp,
  getSharedCustomDomainRouter,
  isPlatformHost,
  type CustomDomainRouter,
} from './lib/customDomainResolver'
import { tryNormalizeHostname } from '@open-mercato/core/modules/customer_accounts/lib/hostname'
import { secretEqual } from '@open-mercato/core/modules/customer_accounts/lib/secretCompare'
import {
  createContentSecurityPolicyRequestHeaders,
  devServerLoopbackFrameAncestorOrigins,
} from '@open-mercato/shared/lib/security/contentSecurityPolicy'
import { resolveGuidedTourFrameAncestors } from '@open-mercato/shared/lib/guided-tours/frame-ancestors'
import {
  EMBEDDED_MODE_COOKIE,
  EMBEDDED_MODE_QUERY_PARAM,
  buildEmbeddedModeCookieOptions,
  parseEmbeddedModeToggle,
  rewriteCookieHeader,
} from '@open-mercato/shared/lib/embedded/mode'
import { stripeContentSecurityPolicy } from '@open-mercato/gateway-stripe/contentSecurityPolicy'
import { resolveDocumentsCollaborationCspOrigins } from '@open-mercato/documents/contentSecurityPolicy'

const FORCE_HOST_HEADER = 'x-force-host'
const FORCE_HOST_SECRET_HEADER = 'x-force-host-secret'

function readForcedHost(req: NextRequest): string | null {
  if (process.env.NODE_ENV !== 'test') return null
  const expected = process.env.FORCE_HOST_SECRET
  if (!expected) return null
  if (!secretEqual(req.headers.get(FORCE_HOST_SECRET_HEADER), expected)) return null
  return req.headers.get(FORCE_HOST_HEADER)
}

function pickHostname(req: NextRequest): string | null {
  const forced = readForcedHost(req)
  if (forced) return forced
  return req.headers.get('host')
}

function buildRewrittenPath(orgSlug: string, originalPathname: string): string {
  const trimmed = originalPathname.startsWith('/') ? originalPathname : `/${originalPathname}`
  if (trimmed === '/') return `/${orgSlug}/portal`
  // Avoid double-prefix if a request already targets /{orgSlug}/portal/* on a custom host.
  if (trimmed.startsWith(`/${orgSlug}/portal`)) return trimmed
  return `/${orgSlug}/portal${trimmed}`
}

async function resolveForCustomHost(
  router: CustomDomainRouter,
  hostname: string,
): Promise<{ kind: 'resolved'; orgSlug: string } | { kind: 'unknown' } | { kind: 'error' }> {
  try {
    const resolution = await router.resolve(hostname)
    if (!resolution) return { kind: 'unknown' }
    if (!resolution.orgSlug) return { kind: 'unknown' }
    return { kind: 'resolved', orgSlug: resolution.orgSlug }
  } catch (err) {
    console.warn(`[proxy] custom-domain resolve failed for ${hostname}`, err)
    return { kind: 'error' }
  }
}

export async function proxy(req: NextRequest) {
  // Kick off a one-shot warm-up the first time the proxy runs. Failures are
  // logged and ignored — per-request fetches keep working with an empty cache.
  void ensureWarmUp().catch(() => {})

  const rawHost = pickHostname(req)
  const normalizedHost = rawHost ? tryNormalizeHostname(rawHost) : null
  const platform = !normalizedHost || isPlatformHost(normalizedHost)
  const pathname = req.nextUrl.pathname

  const { requestHeaders, contentSecurityPolicy } = createContentSecurityPolicyRequestHeaders(req.headers, {
    env: process.env,
    ...stripeContentSecurityPolicy,
    connectOrigins: [...stripeContentSecurityPolicy.connectOrigins, ...resolveDocumentsCollaborationCspOrigins()],
    frameAncestorOrigins: [
      ...(process.env.OM_DEV_SERVER_LOOPBACK_FRAMING === '1' ? devServerLoopbackFrameAncestorOrigins : []),
      ...resolveGuidedTourFrameAncestors(process.env),
    ],
  })
  // `?embed=1` / `?embed=0` toggles the per-browser-session embedded layout mode
  // (see @open-mercato/shared/lib/embedded/mode). Only navigation GET/HEAD requests
  // (not Next.js RSC prefetches) may mutate the cookie. The request cookie header is
  // rewritten too so the requested page already renders in the new mode.
  const isPrefetch =
    req.headers.get('next-router-prefetch') !== null
    || (req.headers.get('purpose') ?? '').toLowerCase().includes('prefetch')
    || (req.headers.get('sec-purpose') ?? '').toLowerCase().includes('prefetch')
  const embedToggle =
    (req.method === 'GET' || req.method === 'HEAD') && !isPrefetch
      ? parseEmbeddedModeToggle(req.nextUrl.searchParams.get(EMBEDDED_MODE_QUERY_PARAM))
      : null
  if (embedToggle !== null) {
    const rewrittenCookie = rewriteCookieHeader(requestHeaders.get('cookie'), EMBEDDED_MODE_COOKIE, embedToggle ? '1' : null)
    if (rewrittenCookie) requestHeaders.set('cookie', rewrittenCookie)
    else requestHeaders.delete('cookie')
  }
  function withContentSecurityPolicy(response: NextResponse) {
    response.headers.set('Content-Security-Policy', contentSecurityPolicy)
    return response
  }
  function withEmbeddedModeCookie(response: NextResponse) {
    if (embedToggle === true) response.cookies.set(EMBEDDED_MODE_COOKIE, '1', buildEmbeddedModeCookieOptions())
    else if (embedToggle === false) response.cookies.set(EMBEDDED_MODE_COOKIE, '', { ...buildEmbeddedModeCookieOptions(), maxAge: 0 })
    return response
  }

  const gateResponse = await evaluateRequestGates({
    surface: 'page',
    method: req.method,
    pathname,
    headers: req.headers,
    cookies: { get: (name: string) => req.cookies.get(name)?.value },
    request: req,
  })
  if (gateResponse) {
    const gated = new NextResponse(gateResponse.body, {
      status: gateResponse.status,
      statusText: gateResponse.statusText,
      headers: gateResponse.headers,
    })
    return gated.headers.has('Content-Security-Policy') ? gated : withContentSecurityPolicy(gated)
  }

  if (platform) {
    // Existing behavior preserved: expose the request pathname to layouts
    // sitting above dynamic segments (issue #1083).
    requestHeaders.set('x-next-url', pathname)
    return withEmbeddedModeCookie(withContentSecurityPolicy(NextResponse.next({ request: { headers: requestHeaders } })))
  }

  // Custom domain. The matcher already excludes /api/* so the proxy never sees
  // API requests — they hit the route handlers directly, which resolve the
  // tenant from the Host header (see customer_accounts/lib/resolveTenantContext).
  const router = getSharedCustomDomainRouter()
  const result = await resolveForCustomHost(router, normalizedHost!)

  if (result.kind === 'error') {
    // Cold-miss fetch failed and no stale entry was available. Tell the client
    // to retry shortly while the platform recovers.
    return withContentSecurityPolicy(new NextResponse('Domain temporarily unavailable', {
      status: 503,
      headers: { 'retry-after': '5' },
    }))
  }

  if (result.kind === 'unknown') {
    // Hostname is not mapped (or no longer active). Pass through so Next.js
    // surfaces its standard 404, rather than rewriting to a non-existent org.
    requestHeaders.set('x-next-url', pathname)
    return withEmbeddedModeCookie(withContentSecurityPolicy(NextResponse.next({ request: { headers: requestHeaders } })))
  }

  const rewrittenPath = buildRewrittenPath(result.orgSlug, pathname)
  const rewrittenUrl = req.nextUrl.clone()
  rewrittenUrl.pathname = rewrittenPath

  // The (frontend) layout reads `x-next-url` to extract the orgSlug — set it
  // to the rewritten path so the existing pathname-matching logic works.
  requestHeaders.set('x-next-url', rewrittenPath)
  requestHeaders.set('x-custom-domain', '1')

  const response = NextResponse.rewrite(rewrittenUrl, { request: { headers: requestHeaders } })
  response.headers.set('x-custom-domain', '1')
  return withEmbeddedModeCookie(withContentSecurityPolicy(response))
}

// Match app routes while skipping Next internals, API routes, and static assets.
// The x-next-url header lets server layouts above dynamic segments resolve the
// request pathname without receiving params, preventing full client-tree
// remounts on navigation (see issue #1083).
//
// Next.js 16 renamed middleware.ts → proxy.ts and pinned proxy to the Node
// runtime; the `runtime` field is no longer accepted in the config object.
// Custom-domain routing relies on Node so the proxy can call our own
// /api/customer_accounts/domain-resolve endpoint to populate its in-memory
// cache (per spec 2026-04-08-portal-custom-domain-routing.md, Phase 2).
export const config = {
  matcher: [
    '/((?!api/|_next/|favicon.ico|.*\\.(?:png|jpg|jpeg|gif|svg|webp|ico|css|js|map|txt|xml|json|woff|woff2|ttf|eot)$).*)',
  ],
}
