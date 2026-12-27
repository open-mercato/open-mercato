import { z } from 'zod'
import { parseBooleanToken } from '@open-mercato/shared/lib/boolean'

export const ELEVENLABS_REGIONS = ['default', 'us', 'eu', 'in', 'sg'] as const
export type ElevenLabsRegion = (typeof ELEVENLABS_REGIONS)[number]

export const elevenLabsRegionSchema = z.enum(ELEVENLABS_REGIONS)

export const ELEVENLABS_REGION_BASE_URLS: Readonly<Record<ElevenLabsRegion, string>> = Object.freeze({
  default: 'https://api.elevenlabs.io',
  us: 'https://api.us.elevenlabs.io',
  eu: 'https://api.eu.residency.elevenlabs.io',
  in: 'https://api.in.residency.elevenlabs.io',
  sg: 'https://api.sg.residency.elevenlabs.io',
})

export function normalizeElevenLabsRegion(value: unknown): ElevenLabsRegion {
  const parsed = elevenLabsRegionSchema.safeParse(typeof value === 'string' ? value.trim().toLowerCase() : value)
  return parsed.success ? parsed.data : 'default'
}

export function resolveElevenLabsBaseUrl(region: unknown): string {
  return ELEVENLABS_REGION_BASE_URLS[normalizeElevenLabsRegion(region)]
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])

/**
 * Integration-test escape hatch: a credential set may carry `testApiBaseUrl` pointing at a local
 * fake ElevenLabs server. It is honoured only while the app runs under the integration test runner
 * (`OM_INTEGRATION_TEST=true` and `OM_TEST_MODE=1`) and only for loopback hosts, so it can never
 * redirect API keys to a third-party host in a real deployment.
 */
export function resolveTestApiBaseUrlOverride(
  value: unknown,
  env: Record<string, string | undefined> = process.env,
): string | null {
  if (typeof value !== 'string' || !value.trim()) return null
  if (parseBooleanToken(env.OM_INTEGRATION_TEST ?? '') !== true) return null
  if (parseBooleanToken(env.OM_TEST_MODE ?? '') !== true) return null
  try {
    const url = new URL(value.trim())
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
    if (!LOOPBACK_HOSTS.has(url.hostname)) return null
    return url.origin
  } catch {
    return null
  }
}
