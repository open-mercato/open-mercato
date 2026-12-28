import { AsyncLocalStorage } from 'node:async_hooks'
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { runWithCacheTenant, type CacheStrategy } from '@open-mercato/cache'
import { createLogger } from '@open-mercato/shared/lib/logger'

const logger = createLogger('business_rules').child({ component: 'trigger-guard' })

export const MAX_RULE_TRIGGER_DEPTH = 3

export const RULE_TRIGGER_DEPTH_HEADER = 'X-Business-Rule-Trigger-Depth'
export const RULE_TRIGGER_CHAIN_HEADER = 'X-Business-Rule-Trigger-Chain'
export const RULE_TRIGGER_SIGNATURE_HEADER = 'X-Business-Rule-Trigger-Signature'

const MAX_LOCAL_RATE_LIMITS = 5_000
const MAX_CHAIN_ENTRIES = 32
const MAX_RULE_ID_LENGTH = 100

const DEFAULT_RATE_LIMIT_MAX = 60
const DEFAULT_RATE_LIMIT_WINDOW_MS = 60_000

export type RuleTriggerChainState = {
  depth: number
  chain: string[]
}

export type RuleTriggerGuardResult =
  | { allowed: true; nextState: RuleTriggerChainState }
  | { allowed: false; reason: 'depth_exceeded' | 'cycle_detected'; message: string }

export type RuleCallRateLimitResult = {
  allowed: boolean
  count: number
  limit: number
  windowMs: number
}

export type TriggerGuardCache = Pick<CacheStrategy, 'get' | 'set'>

const EMPTY_CHAIN: RuleTriggerChainState = Object.freeze({ depth: 0, chain: [] })

const ruleTriggerChainStorage = new AsyncLocalStorage<RuleTriggerChainState>()

const processFallbackSecret = randomBytes(32).toString('hex')

function resolveTriggerSigningSecret(): string {
  const configured =
    process.env.AUTH_SECRET?.trim()
    || process.env.NEXTAUTH_SECRET?.trim()
    || process.env.OM_ENCRYPTION_SECRET?.trim()
  return configured && configured.length > 0 ? configured : processFallbackSecret
}

function normalizeRuleIdToken(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > MAX_RULE_ID_LENGTH) return null
  return trimmed
}

export function normalizeRuleTriggerChainState(
  input?: Partial<RuleTriggerChainState> | null,
): RuleTriggerChainState {
  if (!input) return { depth: 0, chain: [] }
  const chain: string[] = []
  const seen = new Set<string>()
  if (Array.isArray(input.chain)) {
    for (const raw of input.chain) {
      const normalized = normalizeRuleIdToken(raw)
      if (!normalized || seen.has(normalized)) continue
      seen.add(normalized)
      chain.push(normalized)
      if (chain.length >= MAX_CHAIN_ENTRIES) break
    }
  }
  const rawDepth = typeof input.depth === 'number' && Number.isFinite(input.depth) && input.depth >= 0
    ? Math.floor(input.depth)
    : 0
  return {
    depth: Math.max(rawDepth, chain.length),
    chain,
  }
}

export function mergeRuleTriggerChainStates(
  ...states: Array<Partial<RuleTriggerChainState> | null | undefined>
): RuleTriggerChainState {
  let maxDepth = 0
  const chain: string[] = []
  const seen = new Set<string>()
  for (const state of states) {
    if (!state) continue
    const normalized = normalizeRuleTriggerChainState(state)
    if (normalized.depth > maxDepth) maxDepth = normalized.depth
    for (const ruleId of normalized.chain) {
      if (seen.has(ruleId)) continue
      seen.add(ruleId)
      chain.push(ruleId)
      if (chain.length >= MAX_CHAIN_ENTRIES) break
    }
  }
  return {
    depth: Math.max(maxDepth, chain.length),
    chain,
  }
}

export function getCurrentRuleTriggerChain(): RuleTriggerChainState {
  const current = ruleTriggerChainStorage.getStore()
  return current ? normalizeRuleTriggerChainState(current) : { ...EMPTY_CHAIN, chain: [] }
}

export function runWithRuleTriggerChain<T>(
  state: RuleTriggerChainState,
  fn: () => T,
): T {
  return ruleTriggerChainStorage.run(normalizeRuleTriggerChainState(state), fn)
}

export function validateRuleTriggerGuard(
  state: RuleTriggerChainState,
  ruleId: string,
  maxDepth: number = MAX_RULE_TRIGGER_DEPTH,
): RuleTriggerGuardResult {
  const normalized = normalizeRuleTriggerChainState(state)
  const trimmedRuleId = normalizeRuleIdToken(ruleId) ?? 'unknown'

  if (normalized.depth >= maxDepth) {
    return {
      allowed: false,
      reason: 'depth_exceeded',
      message: `Business rule trigger depth limit (${maxDepth}) exceeded for rule ${trimmedRuleId} (depth=${normalized.depth})`,
    }
  }

  if (normalized.chain.includes(trimmedRuleId)) {
    return {
      allowed: false,
      reason: 'cycle_detected',
      message: `Business rule trigger cycle detected: rule ${trimmedRuleId} is already in active trigger chain [${normalized.chain.join(' -> ')}]`,
    }
  }

  return {
    allowed: true,
    nextState: {
      depth: normalized.depth + 1,
      chain: [...normalized.chain, trimmedRuleId],
    },
  }
}

export function signRuleTriggerChain(
  state: RuleTriggerChainState,
  scope: { tenantId: string; organizationId?: string | null },
): string {
  const normalized = normalizeRuleTriggerChainState(state)
  const payload = `${scope.tenantId}:${scope.organizationId ?? ''}:${normalized.depth}:${normalized.chain.join(',')}`
  return createHmac('sha256', resolveTriggerSigningSecret()).update(payload).digest('hex')
}

export function buildRuleTriggerHeaders(
  state: RuleTriggerChainState,
  scope: { tenantId: string; organizationId?: string | null },
): Record<string, string> {
  const normalized = normalizeRuleTriggerChainState(state)
  const encodedChain = normalized.chain.map((id) => encodeURIComponent(id)).join(',')
  return {
    [RULE_TRIGGER_DEPTH_HEADER]: String(normalized.depth),
    [RULE_TRIGGER_CHAIN_HEADER]: encodedChain,
    [RULE_TRIGGER_SIGNATURE_HEADER]: signRuleTriggerChain(normalized, scope),
  }
}

function readHeaderCaseInsensitive(
  headers: Record<string, string> | Headers | undefined,
  name: string,
): string | null {
  if (!headers) return null
  if (typeof (headers as Headers).get === 'function') {
    return (headers as Headers).get(name)
  }
  const target = name.toLowerCase()
  for (const [key, value] of Object.entries(headers as Record<string, string>)) {
    if (key.toLowerCase() === target && typeof value === 'string') {
      return value
    }
  }
  return null
}

export function verifyRuleTriggerChainHeaders(
  headers: Record<string, string> | Headers | undefined,
  scope: { tenantId: string; organizationId?: string | null },
): RuleTriggerChainState | null {
  const rawDepth = readHeaderCaseInsensitive(headers, RULE_TRIGGER_DEPTH_HEADER)
  const rawChain = readHeaderCaseInsensitive(headers, RULE_TRIGGER_CHAIN_HEADER)
  const rawSignature = readHeaderCaseInsensitive(headers, RULE_TRIGGER_SIGNATURE_HEADER)
  if (!rawDepth && !rawChain) return null

  const parsedDepth = rawDepth !== null ? Number.parseInt(rawDepth, 10) : Number.NaN
  if (!Number.isInteger(parsedDepth) || parsedDepth < 0) return null

  const chain: string[] = []
  if (rawChain && rawChain.trim().length > 0) {
    for (const part of rawChain.split(',')) {
      const trimmed = part.trim()
      if (!trimmed) continue
      try {
        const decoded = decodeURIComponent(trimmed)
        const normalized = normalizeRuleIdToken(decoded)
        if (normalized) chain.push(normalized)
      } catch {
        return null
      }
    }
  }

  const state = normalizeRuleTriggerChainState({ depth: parsedDepth, chain })
  if (!rawSignature || !/^[0-9a-f]{64}$/i.test(rawSignature.trim())) {
    return null
  }

  const expected = signRuleTriggerChain(state, scope)
  const actualBuf = Buffer.from(rawSignature.trim().toLowerCase(), 'hex')
  const expectedBuf = Buffer.from(expected.toLowerCase(), 'hex')
  if (actualBuf.length !== expectedBuf.length || !timingSafeEqual(actualBuf, expectedBuf)) {
    return null
  }

  return state
}

type RateLimitBucket = {
  count: number
  resetAt: number
}

const localRateLimits = new Map<string, RateLimitBucket>()

function readPositiveIntEnv(name: string, fallback: number): number {
  const raw = process.env[name]
  if (!raw) return fallback
  const parsed = Number.parseInt(raw, 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

export async function checkAndRecordOpenMercatoCallRateLimit(
  cache: TriggerGuardCache | null | undefined,
  input: {
    tenantId: string
    organizationId: string
    ruleId: string
    maxCalls?: number
    windowMs?: number
  },
): Promise<RuleCallRateLimitResult> {
  const limit = input.maxCalls ?? readPositiveIntEnv('OM_BUSINESS_RULES_CALL_RATE_LIMIT_MAX', DEFAULT_RATE_LIMIT_MAX)
  const windowMs = input.windowMs ?? readPositiveIntEnv('OM_BUSINESS_RULES_CALL_RATE_LIMIT_WINDOW_MS', DEFAULT_RATE_LIMIT_WINDOW_MS)
  const now = Date.now()
  const windowBucket = Math.floor(now / windowMs)
  const key = `business_rules:call_rate:${input.tenantId}:${input.organizationId}:${input.ruleId}:${windowBucket}`

  let count = 0
  if (cache) {
    try {
      const existing = await runWithCacheTenant(input.tenantId, () => cache.get(key))
      if (typeof existing === 'number' && Number.isFinite(existing) && existing >= 0) {
        count = existing
      }
    } catch (error) {
      logger.warn('Failed to read rule rate limit from cache', { err: error })
    }
  }

  const localBucket = localRateLimits.get(key)
  if (localBucket && localBucket.resetAt > now && localBucket.count > count) {
    count = localBucket.count
  }

  // Prune expired local buckets lazily
  if (localRateLimits.size > MAX_LOCAL_RATE_LIMITS) {
    for (const [bucketKey, bucket] of localRateLimits.entries()) {
      if (bucket.resetAt <= now) localRateLimits.delete(bucketKey)
    }
  }

  const nextCount = count + 1
  if (nextCount > limit) {
    return { allowed: false, count: nextCount, limit, windowMs }
  }

  const resetAt = (windowBucket + 1) * windowMs
  localRateLimits.set(key, { count: nextCount, resetAt })

  if (cache) {
    try {
      await runWithCacheTenant(input.tenantId, () =>
        cache.set(key, nextCount, { ttl: windowMs, tags: ['business_rules:rate_limit'] }),
      )
    } catch (error) {
      logger.warn('Failed to write rule rate limit to cache', { err: error })
    }
  }

  return { allowed: true, count: nextCount, limit, windowMs }
}

export function __resetRuleTriggerGuardsForTests(): void {
  localRateLimits.clear()
}
