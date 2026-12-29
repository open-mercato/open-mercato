import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { tryNormalizeHostname } from '@open-mercato/core/modules/customer_accounts/lib/hostname'
import { secretEqual } from '@open-mercato/core/modules/customer_accounts/lib/secretCompare'
import { DomainMappingService } from '@open-mercato/core/modules/customer_accounts/services/domainMappingService'
import {
  DOMAIN_CHECK_NONCE_HEADER,
  computeDomainOriginProof,
  isValidDomainCheckNonce,
  resolveOriginHeaderName,
  resolveOriginProofHeaderName,
} from '../lib/domainOriginProof'

export const metadata = {
  GET: { requireAuth: false },
}

function withOriginHeader(response: NextResponse, originHeaderName = resolveOriginHeaderName()): NextResponse {
  response.headers.set(originHeaderName, '1')
  return response
}

function unauthorized(message: string, originHeaderName: string): NextResponse {
  return withOriginHeader(NextResponse.json({ ok: false, error: message }, { status: 403 }), originHeaderName)
}

function notFound(originHeaderName: string): NextResponse {
  return withOriginHeader(NextResponse.json({ ok: false, error: 'Not found' }, { status: 404 }), originHeaderName)
}

function ok(originHeaderName: string): NextResponse {
  return withOriginHeader(NextResponse.json({ ok: true }), originHeaderName)
}

export async function GET(req: Request) {
  const originHeaderName = resolveOriginHeaderName()
  const expected = process.env.DOMAIN_CHECK_SECRET
  if (!expected) {
    // Fail closed when the gating secret is not configured on the server.
    return withOriginHeader(
      NextResponse.json(
        { ok: false, error: 'DOMAIN_CHECK_SECRET is not configured on the server' },
        { status: 503 },
      ),
      originHeaderName,
    )
  }
  const supplied = req.headers.get('x-domain-check-secret')
  if (!secretEqual(supplied, expected)) return unauthorized('Forbidden', originHeaderName)

  const url = new URL(req.url)
  // Traefik's ForwardAuth middleware cannot template the auth URL with the
  // original Host, so it forwards the original request via X-Forwarded-Host.
  // Manual / direct callers can still pass `?host=` explicitly.
  const forwardedHostHeader = req.headers.get('x-forwarded-host')
  const rawHost =
    url.searchParams.get('host') ?? forwardedHostHeader
  if (!rawHost) return notFound(originHeaderName)
  const hostname = tryNormalizeHostname(rawHost)
  if (!hostname) return notFound(originHeaderName)

  const container = await createRequestContainer()
  const service = container.resolve('domainMappingService') as DomainMappingService
  const result = await service.isAllowedForTls(hostname)
  if (!result) return notFound(originHeaderName)

  const response = ok(originHeaderName)
  const nonce = req.headers.get(DOMAIN_CHECK_NONCE_HEADER)
  if (isValidDomainCheckNonce(nonce)) {
    const forwardedHost = forwardedHostHeader ? tryNormalizeHostname(forwardedHostHeader) : null
    if (!forwardedHostHeader || (forwardedHost !== null && forwardedHost === hostname)) {
      response.headers.set(
        resolveOriginProofHeaderName(originHeaderName),
        computeDomainOriginProof(expected, hostname, nonce),
      )
      response.headers.set('Cache-Control', 'no-store')
    }
  }
  return response
}

const errorSchema = z.object({ ok: z.literal(false), error: z.string() })

export const openApi: OpenApiRouteDoc = {
  tag: 'CustomerAccounts',
  summary: 'Traefik domain-check gate',
  methods: {
    GET: {
      summary: 'Verify a hostname is allowed for TLS provisioning',
      description:
        'Called by Traefik before issuing a Let\'s Encrypt certificate. Requires the X-Domain-Check-Secret header to match DOMAIN_CHECK_SECRET. When an allowed request includes a valid X-Domain-Check-Nonce header matching the forwarded host, returns an HMAC origin proof in the <origin-header>-Proof response header with Cache-Control: no-store.',
      responses: [
        { status: 200, description: 'Hostname allowed', schema: z.object({ ok: z.literal(true) }) },
      ],
      errors: [
        { status: 403, description: 'Forbidden', schema: errorSchema },
        { status: 404, description: 'Hostname not registered or not yet verified', schema: errorSchema },
        { status: 503, description: 'Server misconfiguration', schema: errorSchema },
      ],
    },
  },
}
