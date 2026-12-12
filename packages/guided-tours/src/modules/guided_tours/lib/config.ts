import { parseBooleanWithDefault } from '@open-mercato/shared/lib/boolean'
import {
  parseOriginList,
  resolveGuidedTourFrameAncestors,
  type GuidedTourEnv,
} from '@open-mercato/shared/lib/guided-tours/frame-ancestors'
import { createLogger } from '@open-mercato/shared/lib/logger'

export const DEFAULT_ANCHOR_TIMEOUT_MS = 5000
export const MIN_ANCHOR_TIMEOUT_MS = 500
export const MAX_ANCHOR_TIMEOUT_MS = 30000

export type GuidedTourConfig = {
  enabled: boolean
  embeddedFlag: boolean
  embeddedEnabled: boolean
  allowedOrigins: string[]
  frameAncestors: string[]
  navAllowlist: string[]
  anchorTimeoutMs: number
}

const logger = createLogger('guided_tours')

let memoised: GuidedTourConfig | null = null

function parseNavAllowlist(raw: string | undefined): string[] {
  if (!raw) return []
  const patterns: string[] = []
  for (const entry of raw.split(',')) {
    const value = entry.trim()
    if (!value) continue
    if (!value.startsWith('/')) {
      throw new Error(`[internal] GUIDED_TOUR_NAV_ALLOWLIST patterns must start with "/": ${value}`)
    }
    if (!patterns.includes(value)) patterns.push(value)
  }
  return patterns
}

function parseAnchorTimeout(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return DEFAULT_ANCHOR_TIMEOUT_MS
  const parsed = Number(raw)
  if (!Number.isFinite(parsed)) {
    throw new Error(`[internal] GUIDED_TOUR_ANCHOR_TIMEOUT_MS must be a number: ${raw}`)
  }
  return Math.min(MAX_ANCHOR_TIMEOUT_MS, Math.max(MIN_ANCHOR_TIMEOUT_MS, Math.round(parsed)))
}

export function parseGuidedTourConfig(env: GuidedTourEnv): GuidedTourConfig {
  const enabled = parseBooleanWithDefault(env.GUIDED_TOUR_ENABLED, false)
  const embeddedFlag = parseBooleanWithDefault(env.GUIDED_TOUR_EMBEDDED_ENABLED, false)
  const allowedOrigins = parseOriginList(env.GUIDED_TOUR_ALLOWED_ORIGINS, env)
  const navAllowlist = parseNavAllowlist(env.GUIDED_TOUR_NAV_ALLOWLIST)
  const anchorTimeoutMs = parseAnchorTimeout(env.GUIDED_TOUR_ANCHOR_TIMEOUT_MS)
  const frameAncestors = resolveGuidedTourFrameAncestors(env)
  const embeddedEnabled = enabled && embeddedFlag && allowedOrigins.length > 0
  return { enabled, embeddedFlag, embeddedEnabled, allowedOrigins, frameAncestors, navAllowlist, anchorTimeoutMs }
}

export function getGuidedTourConfig(env?: GuidedTourEnv): GuidedTourConfig {
  if (env) return parseGuidedTourConfig(env)
  if (memoised) return memoised
  const config = parseGuidedTourConfig(process.env)
  memoised = config
  if (config.embeddedEnabled) {
    logger.info('Guided tours embedded mode enabled', { frameAncestors: config.frameAncestors })
  }
  return config
}

export function resetGuidedTourConfigForTests(): void {
  memoised = null
}
