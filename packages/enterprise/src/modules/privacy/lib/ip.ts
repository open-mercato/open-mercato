import { isIP } from 'node:net'
import { getClientIp } from '@open-mercato/shared/lib/ratelimit/helpers'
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

/**
 * Captures transport IP strictly through the platform trusted-proxy `getClientIp`
 * helper and validates it as IPv4 or IPv6. Never reads request bodies or untrusted headers.
 */
export function captureTrustedRequestIp(
  req: Request,
  channel: 'portal' | 'staff' | 'cli',
): CapturedSourceIp {
  if (channel === 'cli') {
    return { sourceIp: null, attribution: 'unavailable_cli' }
  }
  const trustProxyDepth = Number.parseInt(process.env.OM_TRUST_PROXY_DEPTH ?? '1', 10)
  const raw = getClientIp(req, Number.isFinite(trustProxyDepth) && trustProxyDepth >= 0 ? trustProxyDepth : 1)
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
