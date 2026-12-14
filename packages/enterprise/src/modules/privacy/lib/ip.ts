import { isIP } from 'node:net'
import type { PrivacyIpAttribution } from './constants'

export type CapturedSourceIp = {
  sourceIp: string | null
  attribution: PrivacyIpAttribution
}

function normalizeValidatedIp(raw: string | null | undefined): string | null {
  if (!raw) return null
  const trimmed = raw.trim()
  if (!trimmed || trimmed === 'unknown') return null
  // Strip IPv6 bracket notation or IPv4:port if a trusted proxy appended a port.
  let candidate = trimmed
  if (candidate.startsWith('[')) {
    const closing = candidate.indexOf(']')
    if (closing > 1) candidate = candidate.slice(1, closing)
  } else if (/^\d{1,3}(?:\.\d{1,3}){3}:\d+$/.test(candidate)) {
    candidate = candidate.slice(0, candidate.lastIndexOf(':'))
  }
  return isIP(candidate) ? candidate : null
}

export function resolveTrustedProxyDepth(): number {
  const raw = process.env.RATE_LIMIT_TRUST_PROXY_DEPTH ?? '0'
  const parsed = Number.parseInt(raw, 10)
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0
}

/**
 * Pure mirror of `@open-mercato/shared/lib/ratelimit/helpers`'s `getClientIp`
 * without pulling in `next/server` (so CLI and Node-only module loaders remain
 * isomorphic and never fail with ERR_MODULE_NOT_FOUND on `next/server`).
 */
function extractTrustedClientIp(req: Request, trustProxyDepth: number): string | null {
  if (!Number.isInteger(trustProxyDepth) || trustProxyDepth <= 0) {
    return null
  }
  const forwarded = req.headers.get('x-forwarded-for')
  if (forwarded) {
    const ips = forwarded.split(',').map((ip) => ip.trim())
    const clientIndex = ips.length - trustProxyDepth
    return clientIndex >= 0 ? ips[clientIndex] || null : null
  }
  return trustProxyDepth === 1 ? req.headers.get('x-real-ip')?.trim() || null : null
}

/**
 * Captures transport IP strictly using trusted-proxy depth semantics
 * and validates it as IPv4 or IPv6. Never reads request bodies or untrusted headers.
 */
export function captureTrustedRequestIp(
  req: Request,
  channel: 'portal' | 'staff' | 'cli',
  trustProxyDepth: number = resolveTrustedProxyDepth(),
): CapturedSourceIp {
  if (channel === 'cli') {
    return { sourceIp: null, attribution: 'unavailable_cli' }
  }
  const safeDepth = Number.isFinite(trustProxyDepth) && trustProxyDepth >= 0 ? trustProxyDepth : 0
  const raw = extractTrustedClientIp(req, safeDepth)
  const validated = normalizeValidatedIp(raw)
  if (!validated) {
    return { sourceIp: null, attribution: 'unavailable_no_proxy' }
  }
  return {
    sourceIp: validated,
    attribution: channel === 'portal' ? 'portal_transport' : 'recorder_transport',
  }
}

export function captureMcpOriginIp(
  trustedRemoteIp: string | null | undefined,
  transport: 'stdio' | 'http' | 'unknown',
): CapturedSourceIp {
  if (transport === 'stdio') {
    return { sourceIp: null, attribution: 'unavailable_mcp_stdio' }
  }
  const validated = normalizeValidatedIp(trustedRemoteIp)
  if (!validated) {
    return { sourceIp: null, attribution: 'unavailable_mcp_unverified' }
  }
  return { sourceIp: validated, attribution: 'mcp_remote_transport' }
}
