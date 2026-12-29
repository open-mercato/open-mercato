import type { NextRequest } from 'next/server'
import { NextResponse } from 'next/server'
import { evaluateRequestGates, hasRequestGates } from '@open-mercato/shared/lib/runtime/request-gate'
import {
  createContentSecurityPolicyRequestHeaders,
  devServerLoopbackFrameAncestorOrigins,
} from '@open-mercato/shared/lib/security/contentSecurityPolicy'
import { resolveGuidedTourFrameAncestors } from '@open-mercato/shared/lib/guided-tours/frame-ancestors'
import { stripeContentSecurityPolicy } from '@open-mercato/gateway-stripe/contentSecurityPolicy'
import { resolveDocumentsCollaborationCspOrigins } from '@open-mercato/documents/contentSecurityPolicy'

export function proxy(req: NextRequest): NextResponse | Promise<NextResponse> {
  const { requestHeaders, contentSecurityPolicy } = createContentSecurityPolicyRequestHeaders(req.headers, {
    env: process.env,
    ...stripeContentSecurityPolicy,
    connectOrigins: [...stripeContentSecurityPolicy.connectOrigins, ...resolveDocumentsCollaborationCspOrigins()],
    frameAncestorOrigins: [
      ...(process.env.OM_DEV_SERVER_LOOPBACK_FRAMING === '1' ? devServerLoopbackFrameAncestorOrigins : []),
      ...resolveGuidedTourFrameAncestors(process.env),
    ],
  })
  const passThrough = () => {
    requestHeaders.set('x-next-url', req.nextUrl.pathname)
    const response = NextResponse.next({ request: { headers: requestHeaders } })
    response.headers.set('Content-Security-Policy', contentSecurityPolicy)
    return response
  }
  if (!hasRequestGates()) return passThrough()
  return evaluateRequestGates({
    surface: 'page',
    method: req.method,
    pathname: req.nextUrl.pathname,
    headers: req.headers,
    cookies: { get: (name: string) => req.cookies.get(name)?.value },
    request: req,
  }).then((gateResponse) => {
    if (!gateResponse) return passThrough()
    const gated = new NextResponse(gateResponse.body, {
      status: gateResponse.status,
      statusText: gateResponse.statusText,
      headers: gateResponse.headers,
    })
    if (!gated.headers.has('Content-Security-Policy')) gated.headers.set('Content-Security-Policy', contentSecurityPolicy)
    return gated
  })
}

// Match app routes while skipping Next internals, API routes, and static assets.
// The x-next-url header lets server layouts above dynamic segments resolve the
// request pathname without receiving params, preventing full client-tree
// remounts on navigation (see issue #1083).
export const config = {
  matcher: ['/((?!api/|_next/|favicon.ico|.*\\.(?:png|jpg|jpeg|gif|svg|webp|ico|css|js|map|txt|xml|json|woff|woff2|ttf|eot)$).*)'],
}
