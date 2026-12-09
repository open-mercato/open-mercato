import { raw, type EntityManager } from '@mikro-orm/postgresql'
import { looksLikeEncryptedPayload, lookupHashCandidates } from '@open-mercato/shared/lib/encryption/aes'
import { resolveTenantEncryptionService } from '@open-mercato/shared/lib/encryption/customFieldValues'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { normalizeColumnName } from '@open-mercato/shared/lib/query/ciphertext-search-warning'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'

export const MATCH_CANDIDATE_LIMIT = 500

const logger = createLogger('customers').child({ component: 'blind-index-lookup' })
const LOOKUP_TRIM_CHARACTERS =
  '\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff'
const WARNING_INTERVAL_MS = 60_000
const WARNING_CACHE_LIMIT = 5_000
const lastWarnings = new Map<string, number>()

export type LookupScope = { tenantId: string; organizationId: string }
export type LookupField = { entityId: string; column: string }

export type BlindIndexMatchOptions = {
  /**
   * `'skip'` disables the bounded recent scan (arm 4). Callers that run their own fallback
   * scan report its outcome through `reportFallbackScanOutcome`.
   */
  fallback?: 'scan' | 'skip'
  /**
   * Keeps every verified match per value instead of the first one. The hash and plaintext arms
   * both run for every value; their matches are merged by id, ordered by the `createdAt`
   * accessor ascending (then id), and capped by `limitPerValue`. The bounded recent scan still
   * runs only for values neither indexed arm resolved. Callers cap each indexed arm at
   * `MATCH_CANDIDATE_LIMIT` rows, oldest first; hitting the cap logs a rate-limited warning.
   */
  allMatches?: boolean
  limitPerValue?: number
}

export type FallbackScanOutcome = {
  fallbackMatches: number
  exhausted: boolean
  unresolved: number
  undecryptable?: number
}

const DEFAULT_MATCHES_PER_VALUE = 5

type MatchEntry = { id: string; createdAt: number }

function toTimestamp(value: Date | string | null | undefined): number {
  if (value == null) return Number.POSITIVE_INFINITY
  const time = value instanceof Date ? value.getTime() : Date.parse(value)
  return Number.isFinite(time) ? time : Number.POSITIVE_INFINITY
}

function compareMatchEntries(left: MatchEntry, right: MatchEntry): number {
  if (left.createdAt !== right.createdAt) return left.createdAt < right.createdAt ? -1 : 1
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0
}

type Candidates<Row> = {
  byHash: (hashes: string[]) => Promise<Row[]>
  byPlaintext: (values: string[]) => Promise<Row[]>
  recent: () => Promise<Row[]>
  id: (row: Row) => string
  createdAt?: (row: Row) => Date | string | null | undefined
  value: (row: Row) => string | null | undefined
  normalize: (value: string) => string | null
  variants?: (value: string) => string[]
}

const warningMessages = {
  undecryptable: 'CRM blind index candidates could not be decrypted',
  fallbackMatch: 'CRM encrypted lookup matched through the fallback. Run mercato customers lookup-hashes:backfill.',
  fallbackLimit: 'CRM encrypted lookup exhausted the fallback scan with unresolved inputs',
  matchLimit: 'CRM lookup hit the per-arm candidate cap; older matches beyond it are not listed',
}

function warn(
  reason: keyof typeof warningMessages,
  field: LookupField,
  scope: LookupScope,
  count: number,
): void {
  const key = JSON.stringify([reason, field.entityId, field.column, scope.tenantId, scope.organizationId])
  const now = Date.now()
  const previous = lastWarnings.get(key)
  if (previous !== undefined && now - previous < WARNING_INTERVAL_MS) return
  lastWarnings.delete(key)
  if (lastWarnings.size >= WARNING_CACHE_LIMIT) {
    const oldest = lastWarnings.keys().next().value
    if (oldest !== undefined) lastWarnings.delete(oldest)
  }
  lastWarnings.set(key, now)
  logger.warn(warningMessages[reason], { ...scope, ...field, reason, count })
}

export async function isEncryptedField(
  em: EntityManager,
  field: LookupField,
  scope: LookupScope,
  options?: { onError?: boolean },
): Promise<boolean> {
  try {
    const service = resolveTenantEncryptionService(em)
    const fields = await service?.getEncryptedFieldNames(
      field.entityId,
      scope.tenantId,
      scope.organizationId,
      { ignoreRuntimeHealth: true, em },
    )
    return fields?.some((name) => normalizeColumnName(name) === field.column) ?? false
  } catch (error) {
    reportTelemetryError(error, { module: 'customers', code: 'customers.lookup_policy_check_failed' })
    return options?.onError ?? false
  }
}

export function normalizedPlaintextFilter(column: 'primary_email' | 'domain', values: string[]) {
  const normalizedColumn = raw((alias) => `lower(btrim(${alias}."${column}", ?))`, [LOOKUP_TRIM_CHARACTERS])
  return { [normalizedColumn]: { $in: values } }
}

export async function reportFallbackScanOutcome(
  em: EntityManager,
  scope: LookupScope,
  field: LookupField,
  outcome: FallbackScanOutcome,
): Promise<void> {
  const { fallbackMatches, exhausted, unresolved } = outcome
  if ((fallbackMatches > 0 || exhausted) && await isEncryptedField(em, field, scope)) {
    if (fallbackMatches > 0) warn('fallbackMatch', field, scope, fallbackMatches)
    if (exhausted) warn('fallbackLimit', field, scope, unresolved)
  }
  if (outcome.undecryptable && outcome.undecryptable > 0) warn('undecryptable', field, scope, outcome.undecryptable)
}

export async function findBlindIndexMatches<Row>(
  em: EntityManager,
  scope: LookupScope,
  field: LookupField,
  values: string[],
  candidates: Candidates<Row>,
  options?: BlindIndexMatchOptions,
): Promise<Array<{ id: string; value: string }>> {
  const allMatches = options?.allMatches === true
  const limitPerValue = Math.max(1, options?.limitPerValue ?? DEFAULT_MATCHES_PER_VALUE)
  const unresolved = new Set(values)
  const matches = new Map<string, MatchEntry[]>()
  const undecryptable = new Set<string>()
  const variants = (input: Iterable<string>) => Array.from(new Set(
    Array.from(input).flatMap((value) => candidates.variants?.(value) ?? [value]),
  ))

  function verify(rows: Row[], accepted: ReadonlySet<string>): void {
    for (const row of rows) {
      const value = candidates.value(row)
      if (value == null) continue
      if (looksLikeEncryptedPayload(value)) {
        undecryptable.add(candidates.id(row))
        continue
      }
      const normalized = candidates.normalize(value)
      if (normalized === null || !accepted.has(normalized)) continue
      const id = candidates.id(row)
      const entries = matches.get(normalized) ?? []
      if (!allMatches && entries.length > 0) continue
      if (!entries.some((entry) => entry.id === id)) {
        entries.push({ id, createdAt: toTimestamp(candidates.createdAt?.(row)) })
      }
      matches.set(normalized, entries)
      unresolved.delete(normalized)
    }
  }

  const hashes = Array.from(new Set(variants(unresolved).flatMap((value) => lookupHashCandidates(value))))
  const hashRows = await candidates.byHash(hashes)
  verify(hashRows, allMatches ? new Set(values) : new Set(unresolved))
  if (allMatches) {
    const plaintextRows = await candidates.byPlaintext(variants(values))
    verify(plaintextRows, new Set(values))
    const capped = [hashRows, plaintextRows].filter((rows) => rows.length >= MATCH_CANDIDATE_LIMIT).length
    if (capped > 0) warn('matchLimit', field, scope, capped)
  } else if (unresolved.size > 0) verify(await candidates.byPlaintext(variants(unresolved)), new Set(unresolved))

  if (unresolved.size > 0 && options?.fallback !== 'skip') {
    const beforeScan = unresolved.size
    const rows = await candidates.recent()
    verify(rows, new Set(unresolved))
    await reportFallbackScanOutcome(em, scope, field, {
      fallbackMatches: beforeScan - unresolved.size,
      exhausted: rows.length === MATCH_CANDIDATE_LIMIT && unresolved.size > 0,
      unresolved: unresolved.size,
    })
  }
  if (undecryptable.size > 0) warn('undecryptable', field, scope, undecryptable.size)

  const seen = new Set<string>()
  const results: Array<{ id: string; value: string }> = []
  for (const value of values) {
    const entries = [...(matches.get(value) ?? [])]
    if (allMatches && candidates.createdAt) entries.sort(compareMatchEntries)
    for (const { id } of entries.slice(0, allMatches ? limitPerValue : 1)) {
      if (seen.has(id)) continue
      seen.add(id)
      results.push({ id, value })
    }
  }
  return results
}
