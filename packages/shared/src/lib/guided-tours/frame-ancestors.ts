import { parseBooleanWithDefault } from '../boolean'

export type GuidedTourEnv = Record<string, string | undefined>

const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]', '::1'])

export function parseOriginList(raw: string | null | undefined, env: GuidedTourEnv = {}): string[] {
  if (typeof raw !== 'string') return []
  const origins: string[] = []
  for (const entry of raw.split(',')) {
    const value = entry.trim()
    if (!value) continue
    if (value.includes('*')) {
      throw new Error(`[internal] Wildcard origins are not allowed in GUIDED_TOUR_ALLOWED_ORIGINS: ${value}`)
    }
    let url: URL
    try {
      url = new URL(value)
    } catch {
      throw new Error(`[internal] Invalid origin in GUIDED_TOUR_ALLOWED_ORIGINS: ${value}`)
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
      throw new Error(`[internal] Unsupported origin protocol in GUIDED_TOUR_ALLOWED_ORIGINS: ${value}`)
    }
    if (url.origin === 'null') {
      throw new Error(`[internal] Invalid origin in GUIDED_TOUR_ALLOWED_ORIGINS: ${value}`)
    }
    if (url.protocol === 'http:') {
      const allowInsecure = env.NODE_ENV === 'development' || LOOPBACK_HOSTNAMES.has(url.hostname)
      if (!allowInsecure) {
        throw new Error(`[internal] https is required for GUIDED_TOUR_ALLOWED_ORIGINS outside development: ${value}`)
      }
    }
    if (!origins.includes(url.origin)) origins.push(url.origin)
  }
  return origins
}

export function resolveGuidedTourFrameAncestors(env: GuidedTourEnv): string[] {
  if (!parseBooleanWithDefault(env.GUIDED_TOUR_ENABLED, false)) return []
  if (!parseBooleanWithDefault(env.GUIDED_TOUR_EMBEDDED_ENABLED, false)) return []
  return parseOriginList(env.GUIDED_TOUR_ALLOWED_ORIGINS, env)
}
