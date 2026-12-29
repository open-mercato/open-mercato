import { createHash, createHmac } from 'node:crypto'
import { isIP } from 'node:net'
import type {
  TelemetryRateLimitClientKindHint,
  TelemetryRateLimitEvent,
  TelemetryRateLimitSource,
} from '@open-mercato/shared/lib/telemetry/runtime'
import type { ApmConfig, ApmRlClientHintMode, ApmTenantAttributionMode } from './config'
import {
  addStringToHll,
  createEmptyHll,
  HLL_REGISTERS,
  mergeHllInPlace,
  sipHash24_128Hex,
} from './hll'
import type { ResolvedRateLimitHashKey } from './rateLimitHashKey'
import type {
  ApmRlBucketInput,
  ApmRlClientKind,
  ApmRlOffenderInput,
} from './storage/types'

export const RL_UNSCOPED_SENTINEL = '__unscoped__'
export const RL_OTHER_BUCKET_SENTINEL = '__other__'
export const RL_TAIL_OFFENDER_SENTINEL = '__tail__'
export const RL_SHED_BUCKET_SENTINEL = '__shed__'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const TRAILING_SHA256_RE = /:([0-9a-f]{64})$/i
const LEADING_UUID_PREFIX_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:(.*)$/i
const TRAILING_UUID_SUFFIX_RE = /^(.*):[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const API_KEY_PREFIX_RE = /^omk_[0-9a-f]{8}/i
const LEADING_PROVIDER_PREFIX_RE = /^[a-z0-9][a-z0-9_.-]{0,63}:(.+)$/i
const MAX_RAW_CLIENT_KEY_LEN = 256
const MAX_ROUTE_KEY_LEN = 256
const MAX_POLICY_KEY_LEN = 128
const MAX_MODULE_ID_LEN = 64

const ZERO_SIPHASH_KEY = new Uint8Array(16)

export type NormalizedClientKey = {
  canonicalKey: string
  clientKind: ApmRlClientKind
  normalizedIp: string | null
  ipVersion?: 4 | 6
}

export function sanitizeRlScopeUuid(
  raw: string | null | undefined,
  tenantAttribution: ApmTenantAttributionMode,
): string {
  if (tenantAttribution === 'off') return RL_UNSCOPED_SENTINEL
  if (typeof raw !== 'string') return RL_UNSCOPED_SENTINEL
  const trimmed = raw.trim().toLowerCase()
  return UUID_RE.test(trimmed) ? trimmed : RL_UNSCOPED_SENTINEL
}

export function formatRlRouteKey(method: string | undefined, route: string | undefined): string {
  const normMethod = (typeof method === 'string' && method.trim().length > 0 ? method.trim() : 'UNKNOWN').toUpperCase()
  const normRoute = typeof route === 'string' && route.trim().length > 0 ? route.trim() : '/'
  return `${normMethod} ${normRoute}`.slice(0, MAX_ROUTE_KEY_LEN)
}

export function sanitizeRlPolicyKey(policyKey: string | undefined): string {
  const trimmed = typeof policyKey === 'string' ? policyKey.trim() : ''
  return (trimmed.length > 0 ? trimmed : 'default').slice(0, MAX_POLICY_KEY_LEN)
}

export function sanitizeRlModuleId(moduleId: string | undefined): string {
  const trimmed = typeof moduleId === 'string' ? moduleId.trim() : ''
  return trimmed.slice(0, MAX_MODULE_ID_LEN)
}

export function computeRlBucketKey(
  routeKey: string,
  policyKey: string,
  source: TelemetryRateLimitSource,
  tenantId: string,
  orgId: string,
): string {
  return createHash('sha256')
    .update(`${routeKey}\0${policyKey}\0${source}\0${tenantId}\0${orgId}`)
    .digest('hex')
    .slice(0, 16)
}

function normalizeIpCandidate(raw: string): { ip: string; version: 4 | 6 } | null {
  let candidate = raw.trim()
  if (!candidate) return null
  if (candidate.startsWith('[') && candidate.endsWith(']')) {
    candidate = candidate.slice(1, -1)
  }
  // Strip IPv6 zone index if present (e.g. fe80::1%eth0)
  const pctIdx = candidate.indexOf('%')
  if (pctIdx > 0) {
    candidate = candidate.slice(0, pctIdx)
  }
  const lower = candidate.toLowerCase()
  if (lower.startsWith('::ffff:')) {
    const mapped = lower.slice(7)
    if (isIP(mapped) === 4) {
      return { ip: mapped, version: 4 }
    }
  }
  const version = isIP(lower)
  if (version === 4) {
    return { ip: lower, version: 4 }
  }
  if (version === 6) {
    const hextets = expandIpv6ToHextets(lower)
    return { ip: hextets ? compressIpv6Hextets(hextets) : lower, version: 6 }
  }
  return null
}

function compressIpv6Hextets(hextets: string[]): string {
  // RFC 5952 longest run of >=2 zero hextets
  let bestStart = -1
  let bestLen = 0
  let curStart = -1
  let curLen = 0
  for (let i = 0; i < hextets.length; i += 1) {
    if (hextets[i] === '0') {
      if (curStart === -1) curStart = i
      curLen += 1
      if (curLen > bestLen) {
        bestStart = curStart
        bestLen = curLen
      }
    } else {
      curStart = -1
      curLen = 0
    }
  }
  if (bestLen < 2) {
    return hextets.join(':')
  }
  const left = hextets.slice(0, bestStart).join(':')
  const right = hextets.slice(bestStart + bestLen).join(':')
  return `${left}::${right}`
}

function tryExtractIpFromStructuredKey(raw: string): { ip: string; version: 4 | 6 } | null {
  const direct = normalizeIpCandidate(raw)
  if (direct) return direct

  // Strip trailing :64-hex SHA-256 email hash first (IPv6-safe)
  let work = raw.replace(TRAILING_SHA256_RE, '')
  const afterSha = normalizeIpCandidate(work)
  if (afterSha) return afterSha

  // Strip leading structural prefixes
  let stripped = true
  while (stripped) {
    stripped = false
    const lower = work.toLowerCase()
    for (const prefix of ['identifier:', 'client:', 'ip:', 'discovery:']) {
      if (lower.startsWith(prefix)) {
        work = work.slice(prefix.length)
        stripped = true
        break
      }
    }
    if (stripped) continue

    const ipMarkerIdx = lower.indexOf(':ip:')
    if (ipMarkerIdx > 0) {
      work = work.slice(ipMarkerIdx + 4)
      stripped = true
      continue
    }
    const clientMarkerIdx = lower.indexOf(':client:')
    if (clientMarkerIdx > 0) {
      work = work.slice(clientMarkerIdx + 8)
      stripped = true
      continue
    }
    const uuidPrefix = LEADING_UUID_PREFIX_RE.exec(work)
    if (uuidPrefix && uuidPrefix[1]) {
      work = uuidPrefix[1]
      stripped = true
      continue
    }
  }

  const afterPrefix = normalizeIpCandidate(work)
  if (afterPrefix) return afterPrefix

  // Strip trailing :<uuid> suffix (e.g. ecommerce <ip>:<storeUuid>)
  const trailingUuid = TRAILING_UUID_SUFFIX_RE.exec(work)
  if (trailingUuid && trailingUuid[1]) {
    const parsed = normalizeIpCandidate(trailingUuid[1])
    if (parsed) return parsed
  }

  // Strip single trailing :<storeId> / :<suffix> when leading segment is an IP
  // (must run BEFORE provider-prefix stripping so compressed IPv6 + :suffix like 2001:db8::1:store-1
  // does not lose its leading 2001: hextet as a bogus provider prefix).
  const lastColon = work.lastIndexOf(':')
  if (lastColon > 0) {
    const head = work.slice(0, lastColon)
    const headParsed = normalizeIpCandidate(head)
    if (headParsed) return headParsed
  }

  // Strip leading <provider>: prefix (e.g. stripe:203.0.113.5 or autopay:2001:db8::1)
  const providerMatch = LEADING_PROVIDER_PREFIX_RE.exec(work)
  if (providerMatch && providerMatch[1]) {
    const parsed = normalizeIpCandidate(providerMatch[1])
    if (parsed) return parsed
    // Handle <provider>:<ip>:<storeId>
    const inner = providerMatch[1]
    const innerLastColon = inner.lastIndexOf(':')
    if (innerLastColon > 0) {
      const headParsed = normalizeIpCandidate(inner.slice(0, innerLastColon))
      if (headParsed) return headParsed
    }
  }

  // Bracketed IPv6 with trailing suffix: [2001:db8::1]:store-1
  if (work.startsWith('[')) {
    const closeIdx = work.indexOf(']')
    if (closeIdx > 1) {
      const bracketed = normalizeIpCandidate(work.slice(0, closeIdx + 1))
      if (bracketed) return bracketed
    }
  }

  return null
}

function expandIpv6ToHextets(ip: string): string[] | null {
  const lower = ip.toLowerCase()
  const doubleColonParts = lower.split('::')
  if (doubleColonParts.length > 2) return null

  const left = doubleColonParts[0] ? doubleColonParts[0].split(':') : []
  const right = doubleColonParts[1] ? doubleColonParts[1].split(':') : []

  // Handle IPv4-embedded suffix if any
  const expandPart = (parts: string[]): string[] => {
    const out: string[] = []
    for (const part of parts) {
      if (part.includes('.')) {
        const octets = part.split('.').map((o) => Number(o))
        if (octets.length === 4 && octets.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) {
          out.push((((octets[0] ?? 0) << 8) | (octets[1] ?? 0)).toString(16))
          out.push((((octets[2] ?? 0) << 8) | (octets[3] ?? 0)).toString(16))
        }
      } else if (part.length > 0) {
        const parsedHex = Number.parseInt(part, 16)
        out.push(Number.isFinite(parsedHex) ? parsedHex.toString(16) : part)
      }
    }
    return out
  }

  const leftHex = expandPart(left)
  const rightHex = expandPart(right)
  const missing = 8 - (leftHex.length + rightHex.length)
  if (doubleColonParts.length === 2) {
    if (missing < 0) return null
    return [...leftHex, ...Array.from({ length: missing }, () => '0'), ...rightHex]
  }
  return leftHex.length === 8 ? leftHex : null
}

export function formatClientHint(
  clientKind: ApmRlClientKind,
  normalizedIp: string | null,
  ipVersion: 4 | 6 | undefined,
  mode: ApmRlClientHintMode,
): string | null {
  if (mode === 'off') {
    return null
  }
  switch (clientKind) {
    case 'ip': {
      if (!normalizedIp) return null
      if (ipVersion === 4) {
        const parts = normalizedIp.split('.')
        if (parts.length === 4) {
          return `${parts[0]}.${parts[1]}.${parts[2]}.0/24`
        }
        return null
      }
      if (ipVersion === 6) {
        const hextets = expandIpv6ToHextets(normalizedIp)
        if (!hextets || hextets.length < 3) return null
        return `${hextets[0]}:${hextets[1]}:${hextets[2]}::/48`
      }
      return null
    }
    case 'user':
      return 'actor:user'
    case 'api_key':
      return 'actor:api_key'
    case 'tenant':
      return 'scope:tenant'
    case 'fallback':
      return 'anonymous:fallback'
    case 'other':
    default:
      return 'custom:opaque'
  }
}

export function normalizeClientKey(
  rawKey: string | null | undefined,
  clientKindHint?: TelemetryRateLimitClientKindHint,
  sipHashKey?: Uint8Array | null,
): NormalizedClientKey {
  if (typeof rawKey !== 'string') {
    return { canonicalKey: 'fallback:global', clientKind: 'fallback', normalizedIp: null }
  }
  const trimmed = rawKey.trim()
  if (trimmed.length === 0) {
    return { canonicalKey: 'fallback:global', clientKind: 'fallback', normalizedIp: null }
  }

  // Fast path: emitter already passed a known IP
  if (clientKindHint === 'ip' && trimmed.length <= MAX_RAW_CLIENT_KEY_LEN) {
    const directIp = normalizeIpCandidate(trimmed)
    if (directIp) {
      return {
        canonicalKey: `ip:${directIp.ip}`,
        clientKind: 'ip',
        normalizedIp: directIp.ip,
        ipVersion: directIp.version,
      }
    }
  }

  // Hard length guard: fold > 256 chars via pure-JS keyed SipHash-2-4-128 before any regex/parsing
  if (trimmed.length > MAX_RAW_CLIENT_KEY_LEN) {
    const folded = sipHash24_128Hex(sipHashKey ?? ZERO_SIPHASH_KEY, trimmed)
    return {
      canonicalKey: `opaque:${folded}`,
      clientKind: 'other',
      normalizedIp: null,
    }
  }

  const lower = trimmed.toLowerCase()

  // Explicit non-IP classes first
  if (lower === 'global' || lower === 'fallback' || lower === 'unknown') {
    return { canonicalKey: 'fallback:global', clientKind: 'fallback', normalizedIp: null }
  }
  if (lower.startsWith('actor:')) {
    return { canonicalKey: lower, clientKind: 'user', normalizedIp: null }
  }
  if (lower.startsWith('api_key:')) {
    return { canonicalKey: lower, clientKind: 'api_key', normalizedIp: null }
  }
  if (API_KEY_PREFIX_RE.test(lower)) {
    return { canonicalKey: `api_key:${lower.slice(0, 12)}`, clientKind: 'api_key', normalizedIp: null }
  }
  if (lower.startsWith('tenant:')) {
    return { canonicalKey: lower, clientKind: 'tenant', normalizedIp: null }
  }

  // Extract IP from all repo key grammars
  const extractedIp = tryExtractIpFromStructuredKey(trimmed)
  if (extractedIp) {
    return {
      canonicalKey: `ip:${extractedIp.ip}`,
      clientKind: 'ip',
      normalizedIp: extractedIp.ip,
      ipVersion: extractedIp.version,
    }
  }

  if (clientKindHint === 'user') {
    return { canonicalKey: `user:${lower}`, clientKind: 'user', normalizedIp: null }
  }
  if (clientKindHint === 'api_key') {
    return { canonicalKey: `api_key:${lower}`, clientKind: 'api_key', normalizedIp: null }
  }
  if (clientKindHint === 'tenant') {
    return { canonicalKey: `tenant:${lower}`, clientKind: 'tenant', normalizedIp: null }
  }
  if (clientKindHint === 'fallback') {
    return { canonicalKey: 'fallback:global', clientKind: 'fallback', normalizedIp: null }
  }

  return {
    canonicalKey: `other:${lower}`,
    clientKind: 'other',
    normalizedIp: null,
  }
}

export function hashSurvivingOffender(secret: Uint8Array, canonicalKey: string): string {
  return createHmac('sha256', secret).update(canonicalKey).digest('hex').slice(0, 16)
}

// ---------------------------------------------------------------------------
// O(1) Space-Saving Stream-Summary (Metwally, Agrawal & El Abbadi, 2005)
// ---------------------------------------------------------------------------

type FrequencyBucket = {
  count: number
  prev: FrequencyBucket | null
  next: FrequencyBucket | null
  head: OffenderSlot | null
  tail: OffenderSlot | null
}

type OffenderSlot = {
  canonicalKey: string
  clientKind: ApmRlClientKind
  normalizedIp: string | null
  ipVersion?: 4 | 6
  limited429Count: number
  failClosed503Count: number
  totalCount: number
  estError: number
  // Boyer-Moore majority dominant tuple
  topRouteKey: string
  topPolicyKey: string
  topSource: TelemetryRateLimitSource
  tenantId: string
  orgId: string
  dominantCount: number
  // Doubly-linked list pointers inside FrequencyBucket
  bucket: FrequencyBucket
  prevInBucket: OffenderSlot | null
  nextInBucket: OffenderSlot | null
}

class SpaceSavingStreamSummary {
  readonly maxSlots: number
  private readonly slotByKey = new Map<string, OffenderSlot>()
  private minBucket: FrequencyBucket | null = null

  constructor(maxSlots: number) {
    this.maxSlots = Math.max(1, maxSlots)
  }

  get size(): number {
    return this.slotByKey.size
  }

  private detachSlotFromBucket(slot: OffenderSlot): FrequencyBucket {
    const bucket = slot.bucket
    if (slot.prevInBucket) {
      slot.prevInBucket.nextInBucket = slot.nextInBucket
    } else {
      bucket.head = slot.nextInBucket
    }
    if (slot.nextInBucket) {
      slot.nextInBucket.prevInBucket = slot.prevInBucket
    } else {
      bucket.tail = slot.prevInBucket
    }
    slot.prevInBucket = null
    slot.nextInBucket = null
    return bucket
  }

  private attachSlotToBucket(slot: OffenderSlot, bucket: FrequencyBucket): void {
    slot.bucket = bucket
    slot.prevInBucket = bucket.tail
    slot.nextInBucket = null
    if (bucket.tail) {
      bucket.tail.nextInBucket = slot
    } else {
      bucket.head = slot
    }
    bucket.tail = slot
  }

  private removeBucketIfEmpty(bucket: FrequencyBucket): void {
    if (bucket.head !== null) return
    if (bucket.prev) {
      bucket.prev.next = bucket.next
    } else {
      this.minBucket = bucket.next
    }
    if (bucket.next) {
      bucket.next.prev = bucket.prev
    }
    bucket.prev = null
    bucket.next = null
  }

  private insertBucketAfter(prev: FrequencyBucket, count: number): FrequencyBucket {
    const created: FrequencyBucket = {
      count,
      prev,
      next: prev.next,
      head: null,
      tail: null,
    }
    if (prev.next) {
      prev.next.prev = created
    }
    prev.next = created
    return created
  }

  private getOrCreateCountOneBucket(): FrequencyBucket {
    if (this.minBucket && this.minBucket.count === 1) {
      return this.minBucket
    }
    const created: FrequencyBucket = {
      count: 1,
      prev: null,
      next: this.minBucket,
      head: null,
      tail: null,
    }
    if (this.minBucket) {
      this.minBucket.prev = created
    }
    this.minBucket = created
    return created
  }

  private advanceSlotToNextCount(slot: OffenderSlot): void {
    const oldBucket = this.detachSlotFromBucket(slot)
    const nextCount = oldBucket.count + 1
    let targetBucket: FrequencyBucket
    if (oldBucket.next && oldBucket.next.count === nextCount) {
      targetBucket = oldBucket.next
    } else {
      targetBucket = this.insertBucketAfter(oldBucket, nextCount)
    }
    this.attachSlotToBucket(slot, targetBucket)
    this.removeBucketIfEmpty(oldBucket)
  }

  record(
    norm: NormalizedClientKey,
    outcome: 'limited_429' | 'fail_closed_503',
    routeKey: string,
    policyKey: string,
    source: TelemetryRateLimitSource,
    tenantId: string,
    orgId: string,
  ): void {
    const existing = this.slotByKey.get(norm.canonicalKey)
    if (existing) {
      if (outcome === 'limited_429') {
        existing.limited429Count += 1
      } else {
        existing.failClosed503Count += 1
      }
      existing.totalCount += 1

      // O(1) Boyer-Moore majority tuple update
      if (
        existing.topRouteKey === routeKey
        && existing.topPolicyKey === policyKey
        && existing.topSource === source
        && existing.tenantId === tenantId
        && existing.orgId === orgId
      ) {
        existing.dominantCount += 1
      } else if (existing.dominantCount <= 1) {
        existing.topRouteKey = routeKey
        existing.topPolicyKey = policyKey
        existing.topSource = source
        existing.tenantId = tenantId
        existing.orgId = orgId
        existing.dominantCount = 1
      } else {
        existing.dominantCount -= 1
      }

      this.advanceSlotToNextCount(existing)
      return
    }

    if (this.slotByKey.size < this.maxSlots) {
      const bucket1 = this.getOrCreateCountOneBucket()
      const slot: OffenderSlot = {
        canonicalKey: norm.canonicalKey,
        clientKind: norm.clientKind,
        normalizedIp: norm.normalizedIp,
        ipVersion: norm.ipVersion,
        limited429Count: outcome === 'limited_429' ? 1 : 0,
        failClosed503Count: outcome === 'fail_closed_503' ? 1 : 0,
        totalCount: 1,
        estError: 0,
        topRouteKey: routeKey,
        topPolicyKey: policyKey,
        topSource: source,
        tenantId,
        orgId,
        dominantCount: 1,
        bucket: bucket1,
        prevInBucket: null,
        nextInBucket: null,
      }
      this.attachSlotToBucket(slot, bucket1)
      this.slotByKey.set(norm.canonicalKey, slot)
      return
    }

    // Evict minimum slot (head of minBucket) with outcome-preserving count conservation
    const minBucket = this.minBucket
    const victim = minBucket?.head
    if (!victim) return

    this.slotByKey.delete(victim.canonicalKey)
    const minTotal = victim.totalCount
    victim.canonicalKey = norm.canonicalKey
    victim.clientKind = norm.clientKind
    victim.normalizedIp = norm.normalizedIp
    victim.ipVersion = norm.ipVersion
    victim.estError = minTotal
    if (outcome === 'limited_429') {
      victim.limited429Count += 1
    } else {
      victim.failClosed503Count += 1
    }
    victim.totalCount = minTotal + 1
    victim.topRouteKey = routeKey
    victim.topPolicyKey = policyKey
    victim.topSource = source
    victim.tenantId = tenantId
    victim.orgId = orgId
    victim.dominantCount = 1

    this.slotByKey.set(norm.canonicalKey, victim)
    this.advanceSlotToNextCount(victim)
  }

  getAllSlotsDescending(): OffenderSlot[] {
    const result: OffenderSlot[] = Array.from(this.slotByKey.values())
    result.sort((a, b) => {
      if (b.totalCount !== a.totalCount) return b.totalCount - a.totalCount
      if (b.limited429Count !== a.limited429Count) return b.limited429Count - a.limited429Count
      return a.canonicalKey < b.canonicalKey ? -1 : a.canonicalKey > b.canonicalKey ? 1 : 0
    })
    return result
  }

  clear(): void {
    this.slotByKey.clear()
    this.minBucket = null
  }
}

// ---------------------------------------------------------------------------
// Rate-Limit Overrun Window & Aggregator
// ---------------------------------------------------------------------------

type BucketAccumulator = {
  routeKey: string
  moduleId: string
  policyKey: string
  source: TelemetryRateLimitSource
  tenantId: string
  orgId: string
  limited429Count: number
  failClosed503Count: number
  failOpenDegradedCount: number
  maxRetryAfterSec: number
  clientHll: Uint8Array
}

export type ActiveRlWindow = {
  buckets: Map<string, BucketAccumulator>
  overflowBucket: BucketAccumulator | null
  offenders: SpaceSavingStreamSummary
  windowKey: ResolvedRateLimitHashKey | null
  overflowHits: number
}

export type SerializedRlWindow = {
  rlBuckets: ApmRlBucketInput[]
  rlOffenders: ApmRlOffenderInput[]
  rlOverflowHits: number
  rlShedRows: number
}

export class RateLimitOverrunAggregator {
  private readonly config: ApmConfig
  private currentKey: ResolvedRateLimitHashKey | null = null
  private activeWindow: ActiveRlWindow

  constructor(config: ApmConfig, initialKey: ResolvedRateLimitHashKey | null = null) {
    this.config = config
    this.currentKey = initialKey
    this.activeWindow = this.createWindow()
  }

  private createWindow(): ActiveRlWindow {
    return {
      buckets: new Map(),
      overflowBucket: null,
      offenders: new SpaceSavingStreamSummary(4 * this.config.rlTopOffenders),
      windowKey: this.currentKey,
      overflowHits: 0,
    }
  }

  /**
   * Updates the resolved installation hash key for subsequent windows.
   * If the current active window has recorded zero events so far, it adopts
   * the key immediately so startup race doesn't wait a full minute; otherwise
   * the open window keeps its snapshotted key until `rotate()`.
   */
  setResolvedKey(key: ResolvedRateLimitHashKey | null): void {
    this.currentKey = key
    if (
      key !== null
      && this.activeWindow.windowKey === null
      && this.activeWindow.buckets.size === 0
      && this.activeWindow.overflowBucket === null
      && this.activeWindow.offenders.size === 0
    ) {
      this.activeWindow.windowKey = key
    }
  }

  hasResolvedKey(): boolean {
    return this.currentKey !== null
  }

  record(event: TelemetryRateLimitEvent): void {
    if (!this.config.rlEnabled) return

    const routeKey = formatRlRouteKey(event.method, event.route)
    const moduleId = sanitizeRlModuleId(event.moduleId)
    const policyKey = sanitizeRlPolicyKey(event.policyKey)
    const source: TelemetryRateLimitSource = event.source
    const tenantId = sanitizeRlScopeUuid(event.tenantId, this.config.tenantAttribution)
    const orgId = sanitizeRlScopeUuid(event.organizationId, this.config.tenantAttribution)
    const retryAfterSec =
      typeof event.retryAfterSec === 'number' && Number.isFinite(event.retryAfterSec) && event.retryAfterSec > 0
        ? Math.min(86_400, Math.floor(event.retryAfterSec))
        : 0

    const compositeKey = `${routeKey}\0${policyKey}\0${source}\0${tenantId}\0${orgId}`
    let bucket = this.activeWindow.buckets.get(compositeKey)
    if (!bucket) {
      if (this.activeWindow.buckets.size < this.config.rlMaxBuckets) {
        bucket = {
          routeKey,
          moduleId,
          policyKey,
          source,
          tenantId,
          orgId,
          limited429Count: 0,
          failClosed503Count: 0,
          failOpenDegradedCount: 0,
          maxRetryAfterSec: 0,
          clientHll: createEmptyHll(),
        }
        this.activeWindow.buckets.set(compositeKey, bucket)
      } else {
        this.activeWindow.overflowHits += 1
        if (!this.activeWindow.overflowBucket) {
          this.activeWindow.overflowBucket = {
            routeKey: RL_OTHER_BUCKET_SENTINEL,
            moduleId: '',
            policyKey: RL_OTHER_BUCKET_SENTINEL,
            source: 'store',
            tenantId: RL_UNSCOPED_SENTINEL,
            orgId: RL_UNSCOPED_SENTINEL,
            limited429Count: 0,
            failClosed503Count: 0,
            failOpenDegradedCount: 0,
            maxRetryAfterSec: 0,
            clientHll: createEmptyHll(),
          }
        }
        bucket = this.activeWindow.overflowBucket
      }
    }

    if (event.outcome === 'limited_429') {
      bucket.limited429Count += 1
    } else if (event.outcome === 'fail_closed_503') {
      bucket.failClosed503Count += 1
    } else if (event.outcome === 'fail_open_degraded') {
      bucket.failOpenDegradedCount += 1
    }
    if (retryAfterSec > bucket.maxRetryAfterSec) {
      bucket.maxRetryAfterSec = retryAfterSec
    }

    // While hash key is unresolved (main DB unavailable at startup without env key),
    // skip HLL updates (keeping zero 64-byte HLL) and skip offender tracking.
    const windowKey = this.activeWindow.windowKey
    if (!windowKey) return

    const norm = normalizeClientKey(event.clientKey, event.clientKindHint, windowKey.sipHashSubkey)
    addStringToHll(bucket.clientHll, windowKey.sipHashSubkey, norm.canonicalKey)

    // Only rejecting outcomes (limited_429, fail_closed_503) enter Space-Saving offender tracking
    if (
      this.config.rlOffendersEnabled
      && (event.outcome === 'limited_429' || event.outcome === 'fail_closed_503')
    ) {
      this.activeWindow.offenders.record(
        norm,
        event.outcome,
        routeKey,
        policyKey,
        source,
        tenantId,
        orgId,
      )
    }
  }

  rotate(): ActiveRlWindow {
    const sealed = this.activeWindow
    this.activeWindow = this.createWindow()
    return sealed
  }

  serializeSealedWindow(
    sealed: ActiveRlWindow,
    bucketIso: string,
    instanceId: string,
    partial: boolean,
  ): SerializedRlWindow {
    const rlBuckets: ApmRlBucketInput[] = []
    let overflowHits = sealed.overflowHits

    const regularBuckets: BucketAccumulator[] = Array.from(sealed.buckets.values())
    const allBucketsCount = regularBuckets.length + (sealed.overflowBucket ? 1 : 0)

    const maxRows = this.config.rlMaxRowsPerFlush
    const pushBucket = (acc: BucketAccumulator) => {
      rlBuckets.push({
        bucketTs: bucketIso,
        instanceId,
        bucketKey: computeRlBucketKey(acc.routeKey, acc.policyKey, acc.source, acc.tenantId, acc.orgId),
        routeKey: acc.routeKey,
        moduleId: acc.moduleId,
        policyKey: acc.policyKey,
        source: acc.source,
        tenantId: acc.tenantId,
        orgId: acc.orgId,
        limited429Count: acc.limited429Count,
        failClosed503Count: acc.failClosed503Count,
        failOpenDegradedCount: acc.failOpenDegradedCount,
        maxRetryAfterSec: acc.maxRetryAfterSec,
        clientHll: acc.clientHll,
        partial,
      })
    }

    if (allBucketsCount <= maxRows) {
      for (const acc of regularBuckets) {
        pushBucket(acc)
      }
      if (sealed.overflowBucket) {
        pushBucket(sealed.overflowBucket)
      }
    } else {
      // Sort regular buckets descending by total volume and fold excess + existing overflow into one sentinel row
      regularBuckets.sort((a, b) => {
        const aTotal = a.limited429Count + a.failClosed503Count + a.failOpenDegradedCount
        const bTotal = b.limited429Count + b.failClosed503Count + b.failOpenDegradedCount
        return bTotal - aTotal
      })
      const keepCount = Math.max(1, maxRows - 1)
      for (let i = 0; i < keepCount && i < regularBuckets.length; i += 1) {
        const acc = regularBuckets[i]
        if (acc) pushBucket(acc)
      }
      const folded: BucketAccumulator = sealed.overflowBucket
        ? {
            ...sealed.overflowBucket,
            clientHll: new Uint8Array(sealed.overflowBucket.clientHll),
          }
        : {
            routeKey: RL_OTHER_BUCKET_SENTINEL,
            moduleId: '',
            policyKey: RL_OTHER_BUCKET_SENTINEL,
            source: 'store',
            tenantId: RL_UNSCOPED_SENTINEL,
            orgId: RL_UNSCOPED_SENTINEL,
            limited429Count: 0,
            failClosed503Count: 0,
            failOpenDegradedCount: 0,
            maxRetryAfterSec: 0,
            clientHll: createEmptyHll(),
          }
      for (let i = keepCount; i < regularBuckets.length; i += 1) {
        const acc = regularBuckets[i]
        if (!acc) continue
        folded.limited429Count += acc.limited429Count
        folded.failClosed503Count += acc.failClosed503Count
        folded.failOpenDegradedCount += acc.failOpenDegradedCount
        if (acc.maxRetryAfterSec > folded.maxRetryAfterSec) {
          folded.maxRetryAfterSec = acc.maxRetryAfterSec
        }
        mergeHllInPlace(folded.clientHll, acc.clientHll)
        overflowHits += 1
      }
      pushBucket(folded)
    }

    const rlOffenders: ApmRlOffenderInput[] = []
    let rlShedRows = 0
    const windowKey = sealed.windowKey
    const remainingBudget = Math.max(0, maxRows - rlBuckets.length)

    if (windowKey && this.config.rlOffendersEnabled && sealed.offenders.size > 0) {
      const sorted = sealed.offenders.getAllSlotsDescending()
      if (remainingBudget === 0) {
        // Bucket budget consumed all maxRows; account for shed offender rows explicitly
        rlShedRows += Math.min(sorted.length, this.config.rlTopOffenders + 1)
      } else {
        const needsTail = sorted.length > remainingBudget || sorted.length > this.config.rlTopOffenders
        const keepLimit = needsTail
          ? Math.min(this.config.rlTopOffenders, Math.max(0, remainingBudget - 1))
          : sorted.length

        for (let i = 0; i < keepLimit; i += 1) {
          const slot = sorted[i]
          if (!slot) continue
          const clientHash = hashSurvivingOffender(windowKey.secret, slot.canonicalKey)
          const clientHint = formatClientHint(
            slot.clientKind,
            slot.normalizedIp,
            slot.ipVersion,
            this.config.rlClientHint,
          )
          rlOffenders.push({
            bucketTs: bucketIso,
            instanceId,
            clientHash,
            clientKind: slot.clientKind,
            clientHint,
            topRouteKey: slot.topRouteKey,
            topPolicyKey: slot.topPolicyKey,
            topSource: slot.topSource,
            tenantId: slot.tenantId,
            orgId: slot.orgId,
            limited429Count: slot.limited429Count,
            failClosed503Count: slot.failClosed503Count,
            estError: slot.estError,
            partial,
          })
        }

        // Fold all remaining S - K (or budget-truncated) slots into '__tail__' with exact count conservation
        let tail429 = 0
        let tail503 = 0
        for (let i = keepLimit; i < sorted.length; i += 1) {
          const slot = sorted[i]
          if (!slot) continue
          tail429 += slot.limited429Count
          tail503 += slot.failClosed503Count
        }
        if ((tail429 > 0 || tail503 > 0) && rlBuckets.length + rlOffenders.length < maxRows) {
          rlOffenders.push({
            bucketTs: bucketIso,
            instanceId,
            clientHash: RL_TAIL_OFFENDER_SENTINEL,
            clientKind: 'other',
            clientHint: null,
            topRouteKey: RL_TAIL_OFFENDER_SENTINEL,
            topPolicyKey: RL_TAIL_OFFENDER_SENTINEL,
            topSource: 'store',
            tenantId: RL_UNSCOPED_SENTINEL,
            orgId: RL_UNSCOPED_SENTINEL,
            limited429Count: tail429,
            failClosed503Count: tail503,
            estError: 0,
            partial,
          })
        }
      }
    }

    // Immediately drop all in-memory canonical keys after flush serialization
    sealed.offenders.clear()
    sealed.buckets.clear()
    sealed.overflowBucket = null

    return {
      rlBuckets,
      rlOffenders,
      rlOverflowHits: overflowHits,
      rlShedRows,
    }
  }

  estimateActiveMemoryBytes(): number {
    const bucketCount = this.activeWindow.buckets.size + (this.activeWindow.overflowBucket ? 1 : 0)
    const bucketBytes = bucketCount * (256 + HLL_REGISTERS)
    const offenderBytes = this.activeWindow.offenders.size * 320
    return bucketBytes + offenderBytes
  }
}
