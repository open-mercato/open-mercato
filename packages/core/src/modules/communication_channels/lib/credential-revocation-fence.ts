import { randomUUID } from 'node:crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { withAdvisoryXactLock } from '@open-mercato/shared/lib/db/advisoryLock'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import type { ChannelAdapter } from './adapter'
import { getChannelAdapter } from './adapter-registry-singleton'

const logger = createLogger('communication_channels').child({ component: 'credential-revocation-fence' })

export const CREDENTIAL_REVOCATION_LEASE_KEY = 'credentialRevocationLease'
export const CREDENTIAL_RECONNECT_LEASES_KEY = 'credentialReconnectLeases'
/** Legacy single-slot key kept readable/preserved for rolling upgrades. */
export const CREDENTIAL_RECONNECT_LEASE_KEY = 'credentialReconnectLease'

export const DEFAULT_CREDENTIAL_REVOCATION_LEASE_TTL_MS = 20_000
export const DEFAULT_CREDENTIAL_RECONNECT_LEASE_TTL_MS = 30_000
export const DEFAULT_REVOCATION_FENCE_WAIT_MS = 12_000
export const DEFAULT_REVOCATION_FENCE_POLL_MS = 50

export type ChannelFenceLeaseKind = 'revocation' | 'reconnect'

export interface CredentialFenceLease {
  leaseId: string
  providerKey: string
  providerFamilyKeys: string[]
  externalIdentifier: string | null
  credentialsRef?: string | null
  startedAt: string
  expiresAt: string
}

/**
 * Thrown when a connect, reconnect, undo/restore, or duplicate cleanup job waits
 * out its bounded deadline while a provider-side credential revocation for the
 * same owner, OAuth provider family, and account is still durably marked in progress.
 *
 * Extends `CrudHttpError` (409) so undo and CRUD routes surface HTTP 409 cleanly.
 */
export class ChannelRevocationInProgressError extends CrudHttpError {
  readonly code = 'channel_revocation_in_progress'

  constructor(message = 'Channel credential revocation is in progress; retry shortly') {
    super(409, { error: message, code: 'channel_revocation_in_progress' })
    this.name = 'ChannelRevocationInProgressError'
  }
}

export function isCredentialCleanupLeaseKey(key: string): boolean {
  return (
    key === CREDENTIAL_REVOCATION_LEASE_KEY
    || key === CREDENTIAL_RECONNECT_LEASES_KEY
    || key === CREDENTIAL_RECONNECT_LEASE_KEY
  )
}

/**
 * Advisory lock key shared by connect (`createConnectedChannelRow`), restore,
 * disconnect undo, and credential cleanup fencing so concurrent lifecycle
 * operations for one owner serialize cleanly.
 */
export function channelConnectionLockKey(tenantId: string, userId: string | null): string {
  return `communication_channels:connection:${tenantId}:${userId ?? 'tenant'}`
}

export function providerFamilyKeys(providerKey: string, adapter: ChannelAdapter | undefined): Set<string> {
  const keys = new Set<string>([providerKey])
  for (const fallback of adapter?.oauthClientFallbackProviderKeys ?? []) {
    if (fallback) keys.add(fallback)
  }
  return keys
}

export function sharesProviderOAuthFamily(
  candidateProviderKey: string,
  candidateAdapter: ChannelAdapter | undefined,
  otherProviderKey: string,
  otherAdapter: ChannelAdapter | undefined,
): boolean {
  if (candidateProviderKey === otherProviderKey) return true
  const left = providerFamilyKeys(candidateProviderKey, candidateAdapter)
  const right = providerFamilyKeys(otherProviderKey, otherAdapter)
  for (const key of left) {
    if (right.has(key)) return true
  }
  return false
}

export function sameAccountForRevocation(
  candidateIdentifier: string | null | undefined,
  otherIdentifier: string | null | undefined,
): boolean {
  const a = typeof candidateIdentifier === 'string' ? candidateIdentifier.trim().toLowerCase() : ''
  const b = typeof otherIdentifier === 'string' ? otherIdentifier.trim().toLowerCase() : ''
  // Conservative: when either identifier is absent we cannot prove the two channels
  // belong to distinct upstream accounts, so treat them as potentially sharing a grant.
  if (!a || !b) return true
  return a === b
}

function parseChannelStateObject(raw: unknown): Record<string, unknown> | null {
  if (!raw) return null
  if (typeof raw === 'object' && !Array.isArray(raw)) return raw as Record<string, unknown>
  if (typeof raw === 'string') {
    try {
      const parsed: unknown = JSON.parse(raw)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>
      }
    } catch {
      return null
    }
  }
  return null
}

function parseActiveFenceLease(raw: unknown, nowMs: number): CredentialFenceLease | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  const leaseId = typeof obj.leaseId === 'string' && obj.leaseId.length > 0 ? obj.leaseId : null
  const providerKey = typeof obj.providerKey === 'string' && obj.providerKey.length > 0 ? obj.providerKey : null
  const startedAt = typeof obj.startedAt === 'string' ? obj.startedAt : null
  const expiresAt = typeof obj.expiresAt === 'string' ? obj.expiresAt : null
  if (!leaseId || !providerKey || !startedAt || !expiresAt) return null
  const expiresAtMs = Date.parse(expiresAt)
  if (!Number.isFinite(expiresAtMs) || expiresAtMs <= nowMs) return null
  const familyKeys = Array.isArray(obj.providerFamilyKeys)
    ? obj.providerFamilyKeys.filter((k): k is string => typeof k === 'string' && k.length > 0)
    : []
  const externalIdentifier = typeof obj.externalIdentifier === 'string' && obj.externalIdentifier.length > 0
    ? obj.externalIdentifier
    : null
  const credentialsRef = typeof obj.credentialsRef === 'string' && obj.credentialsRef.length > 0
    ? obj.credentialsRef
    : null
  return {
    leaseId,
    providerKey,
    providerFamilyKeys: familyKeys.length > 0 ? familyKeys : [providerKey],
    externalIdentifier,
    ...(credentialsRef ? { credentialsRef } : {}),
    startedAt,
    expiresAt,
  }
}

function extractActiveLeasesFromState(
  state: Record<string, unknown>,
  leaseKind: ChannelFenceLeaseKind,
  nowMs: number,
): CredentialFenceLease[] {
  const results: CredentialFenceLease[] = []
  if (leaseKind === 'revocation') {
    const single = parseActiveFenceLease(state[CREDENTIAL_REVOCATION_LEASE_KEY], nowMs)
    if (single) results.push(single)
    return results
  }
  const mapRaw = state[CREDENTIAL_RECONNECT_LEASES_KEY]
  if (mapRaw && typeof mapRaw === 'object' && !Array.isArray(mapRaw)) {
    for (const entry of Object.values(mapRaw as Record<string, unknown>)) {
      const parsed = parseActiveFenceLease(entry, nowMs)
      if (parsed) results.push(parsed)
    }
  }
  const legacySingle = parseActiveFenceLease(state[CREDENTIAL_RECONNECT_LEASE_KEY], nowMs)
  if (legacySingle) results.push(legacySingle)
  return results
}

function leaseMatchesTarget(
  lease: CredentialFenceLease,
  target: {
    providerKey?: string | null
    externalIdentifier?: string | null
    getAdapter: (providerKey: string) => ChannelAdapter | undefined
  },
): boolean {
  if (!target.providerKey) return true
  const targetAdapter = target.getAdapter(target.providerKey)
  const targetFamily = providerFamilyKeys(target.providerKey, targetAdapter)
  const leaseAdapter = target.getAdapter(lease.providerKey)
  const leaseFamily = new Set<string>([
    lease.providerKey,
    ...lease.providerFamilyKeys,
    ...providerFamilyKeys(lease.providerKey, leaseAdapter),
  ])
  let familyOverlaps = false
  for (const key of targetFamily) {
    if (leaseFamily.has(key)) {
      familyOverlaps = true
      break
    }
  }
  if (!familyOverlaps) return false
  return sameAccountForRevocation(lease.externalIdentifier, target.externalIdentifier)
}

interface OwnerChannelLeaseRow {
  id: string
  provider_key: string
  external_identifier: string | null
  channel_state: unknown
}

/**
 * Inspects all channels owned by `(tenantId, userId)` — including active,
 * disconnected, and soft-deleted rows — and returns the first unexpired
 * conflicting lease for `leaseKind`, or `null`.
 */
export async function findConflictingFenceLease(
  txEm: EntityManager,
  input: {
    tenantId: string
    userId: string
    providerKey?: string | null
    externalIdentifier?: string | null
    leaseKind: ChannelFenceLeaseKind
    nowMs: number
    excludeLeaseId?: string
    getAdapter?: (providerKey: string) => ChannelAdapter | undefined
  },
): Promise<{ channelId: string; lease: CredentialFenceLease; expiresAtMs: number } | null> {
  if (typeof txEm.execute !== 'function') return null
  const resolveAdapter = input.getAdapter ?? getChannelAdapter
  const rows = await txEm.execute<OwnerChannelLeaseRow[]>(
    `select id, provider_key, external_identifier, channel_state
     from communication_channels
     where tenant_id = ?
       and user_id = ?
       and channel_state is not null
     order by id asc`,
    [input.tenantId, input.userId],
  )
  if (!Array.isArray(rows)) return null
  for (const row of rows) {
    const state = parseChannelStateObject(row.channel_state)
    if (!state) continue
    const activeLeases = extractActiveLeasesFromState(state, input.leaseKind, input.nowMs)
    for (const lease of activeLeases) {
      if (input.excludeLeaseId && lease.leaseId === input.excludeLeaseId) continue
      if (leaseMatchesTarget(lease, {
        providerKey: input.providerKey,
        externalIdentifier: input.externalIdentifier,
        getAdapter: resolveAdapter,
      })) {
        return {
          channelId: row.id,
          lease,
          expiresAtMs: Date.parse(lease.expiresAt),
        }
      }
    }
  }
  return null
}

export function buildFenceLease(input: {
  providerKey: string
  externalIdentifier: string | null
  credentialsRef?: string | null
  ttlMs: number
  nowMs: number
  getAdapter?: (providerKey: string) => ChannelAdapter | undefined
}): CredentialFenceLease {
  const resolveAdapter = input.getAdapter ?? getChannelAdapter
  const adapter = resolveAdapter(input.providerKey)
  return {
    leaseId: randomUUID(),
    providerKey: input.providerKey,
    providerFamilyKeys: Array.from(providerFamilyKeys(input.providerKey, adapter)),
    externalIdentifier: input.externalIdentifier,
    ...(input.credentialsRef ? { credentialsRef: input.credentialsRef } : {}),
    startedAt: new Date(input.nowMs).toISOString(),
    expiresAt: new Date(input.nowMs + Math.max(1, input.ttlMs)).toISOString(),
  }
}

const SAFE_STATE_JSONB_EXPR =
  `case when channel_state is not null and jsonb_typeof(channel_state::jsonb) = 'object' then channel_state::jsonb else '{}'::jsonb end`

export async function writeChannelRevocationLease(
  txEm: EntityManager,
  input: {
    channelId: string
    tenantId: string
    lease: CredentialFenceLease
  },
): Promise<void> {
  if (typeof txEm.execute !== 'function') return
  await txEm.execute(
    `update communication_channels
     set channel_state = ((${SAFE_STATE_JSONB_EXPR}) || ?::jsonb)::json
     where id = ? and tenant_id = ?`,
    [JSON.stringify({ [CREDENTIAL_REVOCATION_LEASE_KEY]: input.lease }), input.channelId, input.tenantId],
    'run',
  )
}

export async function clearChannelRevocationLease(
  txEm: EntityManager,
  input: {
    channelId: string
    tenantId: string
    leaseId: string
  },
): Promise<void> {
  if (typeof txEm.execute !== 'function') return
  await txEm.execute(
    `update communication_channels
     set channel_state = ((${SAFE_STATE_JSONB_EXPR}) - ?)::json
     where id = ?
       and tenant_id = ?
       and channel_state is not null
       and jsonb_typeof(channel_state::jsonb) = 'object'
       and channel_state::jsonb -> ? ->> 'leaseId' = ?`,
    [
      CREDENTIAL_REVOCATION_LEASE_KEY,
      input.channelId,
      input.tenantId,
      CREDENTIAL_REVOCATION_LEASE_KEY,
      input.leaseId,
    ],
    'run',
  )
}

/**
 * Adds a reconnect lease entry into the `credentialReconnectLeases` map on
 * `channel_state` (merging into any existing live entries so concurrent OAuth
 * callbacks never overwrite each other's fence) while pruning expired entries.
 * Caller MUST hold `channelConnectionLockKey`.
 */
export async function addChannelReconnectLease(
  txEm: EntityManager,
  input: {
    channelId: string
    tenantId: string
    lease: CredentialFenceLease
    nowMs: number
  },
): Promise<void> {
  if (typeof txEm.execute !== 'function') return
  const rows = await txEm.execute<Array<{ channel_state: unknown }>>(
    `select channel_state from communication_channels where id = ? and tenant_id = ?`,
    [input.channelId, input.tenantId],
  )
  const state = Array.isArray(rows) ? parseChannelStateObject(rows[0]?.channel_state) : null
  const existingMap: Record<string, CredentialFenceLease> = {}
  const rawMap = state?.[CREDENTIAL_RECONNECT_LEASES_KEY]
  if (rawMap && typeof rawMap === 'object' && !Array.isArray(rawMap)) {
    for (const [id, value] of Object.entries(rawMap as Record<string, unknown>)) {
      const parsed = parseActiveFenceLease(value, input.nowMs)
      if (parsed) existingMap[id] = parsed
    }
  }
  existingMap[input.lease.leaseId] = input.lease
  await txEm.execute(
    `update communication_channels
     set channel_state = ((${SAFE_STATE_JSONB_EXPR}) || ?::jsonb)::json
     where id = ? and tenant_id = ?`,
    [JSON.stringify({ [CREDENTIAL_RECONNECT_LEASES_KEY]: existingMap }), input.channelId, input.tenantId],
    'run',
  )
}

/**
 * Removes only `leaseId` from `channel_state.credentialReconnectLeases` (and drops
 * the map key when empty) so concurrent OAuth callbacks keep their own fences.
 * Caller MUST hold `channelConnectionLockKey`.
 */
export async function removeChannelReconnectLease(
  txEm: EntityManager,
  input: {
    channelId: string
    tenantId: string
    leaseId: string
    nowMs: number
  },
): Promise<void> {
  if (typeof txEm.execute !== 'function') return
  const rows = await txEm.execute<Array<{ channel_state: unknown }>>(
    `select channel_state from communication_channels where id = ? and tenant_id = ?`,
    [input.channelId, input.tenantId],
  )
  const state = Array.isArray(rows) ? parseChannelStateObject(rows[0]?.channel_state) : null
  const rawMap = state?.[CREDENTIAL_RECONNECT_LEASES_KEY]
  if (!rawMap || typeof rawMap !== 'object' || Array.isArray(rawMap)) return
  const remaining: Record<string, CredentialFenceLease> = {}
  let changed = false
  for (const [id, value] of Object.entries(rawMap as Record<string, unknown>)) {
    if (id === input.leaseId) {
      changed = true
      continue
    }
    const parsed = parseActiveFenceLease(value, input.nowMs)
    if (parsed) {
      remaining[id] = parsed
    } else {
      changed = true
    }
  }
  if (!changed) return
  if (Object.keys(remaining).length === 0) {
    await txEm.execute(
      `update communication_channels
       set channel_state = ((${SAFE_STATE_JSONB_EXPR}) - ?)::json
       where id = ? and tenant_id = ?`,
      [CREDENTIAL_RECONNECT_LEASES_KEY, input.channelId, input.tenantId],
      'run',
    )
    return
  }
  await txEm.execute(
    `update communication_channels
     set channel_state = ((${SAFE_STATE_JSONB_EXPR}) || ?::jsonb)::json
     where id = ? and tenant_id = ?`,
    [JSON.stringify({ [CREDENTIAL_RECONNECT_LEASES_KEY]: remaining }), input.channelId, input.tenantId],
    'run',
  )
}

/**
 * Finds the best existing channel row owned by `(tenantId, userId)` in the same
 * OAuth provider family (including soft-deleted/disconnected rows) to anchor a
 * revocation lease when a legacy/orphaned credential row has no direct `channel_id`.
 */
export async function findAnchorChannelIdForOwnerFamily(
  txEm: EntityManager,
  input: {
    tenantId: string
    userId: string
    providerKey: string
    getAdapter?: (providerKey: string) => ChannelAdapter | undefined
  },
): Promise<string | null> {
  if (typeof txEm.execute !== 'function') return null
  const resolveAdapter = input.getAdapter ?? getChannelAdapter
  const targetAdapter = resolveAdapter(input.providerKey)
  const rows = await txEm.execute<Array<{ id: string; provider_key: string }>>(
    `select id, provider_key
     from communication_channels
     where tenant_id = ?
       and user_id = ?
     order by updated_at desc, id asc`,
    [input.tenantId, input.userId],
  )
  if (!Array.isArray(rows)) return null
  const match = rows.find((row) =>
    sharesProviderOAuthFamily(
      input.providerKey,
      targetAdapter,
      row.provider_key,
      resolveAdapter(row.provider_key),
    ),
  )
  return match?.id ?? null
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Serializes a channel connect, reconnect, or restore mutation under the owner's
 * advisory lock (`channelConnectionLockKey`) AND fences it against any durable
 * `credentialRevocationLease` currently held for a conflicting provider family
 * and external account.
 *
 * When a revocation lease is active, the transaction and advisory lock are
 * released immediately before sleeping so the cleanup worker's Phase 3 can
 * acquire the lock, delete the old credential row, and clear its lease.
 */
export async function withChannelConnectionLockFenced<T>(
  em: EntityManager,
  scope: {
    tenantId: string
    userId: string | null
    providerKey?: string | null
    externalIdentifier?: string | null
    waitDeadlineMs?: number
    pollIntervalMs?: number
    clock?: () => number
    getAdapter?: (providerKey: string) => ChannelAdapter | undefined
  },
  fn: (txEm: EntityManager) => Promise<T>,
): Promise<T> {
  const lockKey = channelConnectionLockKey(scope.tenantId, scope.userId)
  if (!scope.userId) {
    return withAdvisoryXactLock(em, lockKey, fn)
  }

  const clock = scope.clock ?? (() => Date.now())
  const usesWallClock = scope.clock === undefined
  const waitDeadlineMs = scope.waitDeadlineMs ?? DEFAULT_REVOCATION_FENCE_WAIT_MS
  const pollIntervalMs = Math.max(1, scope.pollIntervalMs ?? DEFAULT_REVOCATION_FENCE_POLL_MS)
  const deadlineAt = clock() + Math.max(0, waitDeadlineMs)

  for (;;) {
    const remainingBeforeLock = deadlineAt - clock()
    const lockOptions = usesWallClock && scope.waitDeadlineMs !== undefined
      ? { waitDeadlineMs: Math.max(1, remainingBeforeLock) }
      : undefined

    const runLocked = async (txEm: EntityManager): Promise<{ blocked: true; expiresAtMs: number } | { blocked: false; value: T }> => {
      const conflict = await findConflictingFenceLease(txEm, {
        tenantId: scope.tenantId,
        userId: scope.userId!,
        providerKey: scope.providerKey,
        externalIdentifier: scope.externalIdentifier,
        leaseKind: 'revocation',
        nowMs: clock(),
        getAdapter: scope.getAdapter,
      })
      if (conflict) {
        return { blocked: true, expiresAtMs: conflict.expiresAtMs }
      }
      const value = await fn(txEm)
      return { blocked: false, value }
    }

    const attempt = lockOptions
      ? await withAdvisoryXactLock(em, lockKey, runLocked, lockOptions)
      : await withAdvisoryXactLock(em, lockKey, runLocked)
    if (!attempt.blocked) return attempt.value

    const remainingMs = deadlineAt - clock()
    if (remainingMs <= 0) {
      throw new ChannelRevocationInProgressError()
    }
    const leaseRemainingMs = Math.max(1, attempt.expiresAtMs - clock())
    await sleep(Math.min(pollIntervalMs, remainingMs, leaseRemainingMs))
  }
}

/**
 * Wraps an OAuth callback's token-exchange + channel-activation sequence with a
 * durable multi-holder `credentialReconnectLeases` entry so:
 *  1. If a provider revocation for the same owner + OAuth family is already in
 *     flight, the callback waits for it to finish BEFORE calling `exchangeOAuthCode`
 *     (preventing the in-flight revocation from killing the newly minted grant).
 *  2. While `exchangeOAuthCode` and `createConnectedChannelRow` are running, any
 *     concurrent cleanup worker observes this callback's reconnect lease entry
 *     (attached to all same-OAuth-family channels of this owner, including active
 *     channels that could be disconnected mid-OAuth) and waits until the new
 *     active channel is committed — then skips provider revocation.
 *  3. Multiple concurrent OAuth callbacks each hold their own `leaseId` entry in
 *     the map and remove only their own entry on completion/failure.
 *
 * The network call (`fn`) runs strictly OUTSIDE any database transaction or
 * advisory lock.
 */
export async function withOAuthReconnectFence<T>(
  em: EntityManager | null | undefined,
  scope: {
    tenantId: string
    userId: string
    providerKey: string
    externalIdentifier?: string | null
    leaseTtlMs?: number
    waitDeadlineMs?: number
    pollIntervalMs?: number
    clock?: () => number
    getAdapter?: (providerKey: string) => ChannelAdapter | undefined
  },
  fn: () => Promise<T>,
): Promise<T> {
  if (!em || typeof em.execute !== 'function') {
    return fn()
  }

  const clock = scope.clock ?? (() => Date.now())
  const resolveAdapter = scope.getAdapter ?? getChannelAdapter
  const leaseTtlMs = scope.leaseTtlMs ?? DEFAULT_CREDENTIAL_RECONNECT_LEASE_TTL_MS

  const acquired = await withChannelConnectionLockFenced(
    em,
    {
      tenantId: scope.tenantId,
      userId: scope.userId,
      providerKey: scope.providerKey,
      externalIdentifier: scope.externalIdentifier ?? null,
      waitDeadlineMs: scope.waitDeadlineMs,
      pollIntervalMs: scope.pollIntervalMs,
      clock,
      getAdapter: resolveAdapter,
    },
    async (txEm) => {
      const candidateRows = await txEm.execute<Array<{ id: string; provider_key: string }>>(
        `select id, provider_key
         from communication_channels
         where tenant_id = ?
           and user_id = ?
         order by id asc`,
        [scope.tenantId, scope.userId],
      )
      if (!Array.isArray(candidateRows) || candidateRows.length === 0) {
        return null
      }
      const targetAdapter = resolveAdapter(scope.providerKey)
      const matchingIds = candidateRows
        .filter((row) =>
          sharesProviderOAuthFamily(
            scope.providerKey,
            targetAdapter,
            row.provider_key,
            resolveAdapter(row.provider_key),
          ),
        )
        .map((row) => row.id)
      if (matchingIds.length === 0) {
        return null
      }
      const nowMs = clock()
      const lease = buildFenceLease({
        providerKey: scope.providerKey,
        externalIdentifier: scope.externalIdentifier ?? null,
        ttlMs: leaseTtlMs,
        nowMs,
        getAdapter: resolveAdapter,
      })
      for (const channelId of matchingIds) {
        await addChannelReconnectLease(txEm, {
          channelId,
          tenantId: scope.tenantId,
          lease,
          nowMs,
        })
      }
      return { leaseId: lease.leaseId, channelIds: matchingIds }
    },
  )

  try {
    return await fn()
  } finally {
    if (acquired) {
      try {
        await withAdvisoryXactLock(
          em,
          channelConnectionLockKey(scope.tenantId, scope.userId),
          async (txEm) => {
            const nowMs = clock()
            for (const channelId of acquired.channelIds) {
              await removeChannelReconnectLease(txEm, {
                channelId,
                tenantId: scope.tenantId,
                leaseId: acquired.leaseId,
                nowMs,
              })
            }
          },
        )
      } catch (err) {
        logger.warn('Failed to clear OAuth reconnect fence lease; lease will expire via TTL', {
          tenantId: scope.tenantId,
          providerKey: scope.providerKey,
          err,
        })
        try {
          reportTelemetryError(err, {
            module: 'communication_channels',
            code: 'communication_channels.reconnect_fence_clear_failed',
            attributes: { providerKey: scope.providerKey },
          })
        } catch {
          // Telemetry must never mask the primary outcome.
        }
      }
    }
  }
}
