import type { EntityManager } from '@mikro-orm/postgresql'
import { ActionLog } from '@open-mercato/core/modules/audit_logs/data/entities'
import { withAdvisoryXactLock } from '@open-mercato/shared/lib/db/advisoryLock'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { BrandingLogoAsset, BrandingProfile } from '../data/entities'

export const BRANDING_ASSET_LOCK_NAMESPACE = 'branding_profiles_assets'
export const ASSET_RETENTION_MS = 30 * 24 * 60 * 60 * 1000
export const BRANDING_COMMAND_IDS = [
  'branding_profiles.profile.save',
  'branding_profiles.profile.reset',
] as const

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const ENCRYPTED_VALUE_REGEX = /^[^:]+:[^:]+:[^:]+:v1$/
const REPLAY_HISTORY_BATCH_SIZE = 32
const MAX_REPLAY_HISTORY_BATCHES = 4
const MAX_REPLAY_HISTORY_SCAN_MS = 250
const KNOWN_BRANDING_COMMAND_IDS = new Set<string>(BRANDING_COMMAND_IDS)

export function brandingAssetLockKey(tenantId: string): string {
  return `${BRANDING_ASSET_LOCK_NAMESPACE}:${tenantId}`
}

/**
 * Serialize branding profile writes, undo/redo replays, and asset cleanup per tenant
 * under a transaction-scoped Postgres advisory lock.
 *
 * Falls back gracefully when given a lightweight mock EntityManager in unit tests
 * that does not implement `fork` / `transactional`.
 */
export async function withBrandingAssetLock<T>(
  em: EntityManager,
  tenantId: string,
  fn: (txEm: EntityManager) => Promise<T>,
): Promise<T> {
  if (typeof (em as { fork?: unknown }).fork === 'function') {
    return withAdvisoryXactLock(em, brandingAssetLockKey(tenantId), fn)
  }
  return fn(em)
}

export type ReplayLogLike = {
  id?: string
  executionState?: string | null
  undoToken?: string | null
  deletedAt?: Date | string | null
  snapshotBefore?: unknown
  snapshotAfter?: unknown
  commandPayload?: unknown
}

/**
 * Matches `ActionLogService`'s real replay eligibility rules:
 * - `done` with non-null `undoToken` → undoable
 * - `undoing` → undo in progress
 * - `undone` → redoable
 * - `redone`, `failed`, soft-deleted, or `done` without `undoToken` → not replayable
 */
export function isActionLogReplayEligible(entry: ReplayLogLike): boolean {
  if (entry.deletedAt != null) return false
  if (entry.executionState === 'done') {
    return typeof entry.undoToken === 'string' && entry.undoToken.length > 0
  }
  if (entry.executionState === 'undoing') return true
  if (entry.executionState === 'undone') return true
  return false
}

function collectAssetIdsFromValue(value: unknown, out: Set<string>): { uncertain: boolean } {
  if (value == null) return { uncertain: false }
  if (typeof value === 'string') {
    // An encrypted string payload cannot be inspected to rule out asset references — retain conservatively.
    if (ENCRYPTED_VALUE_REGEX.test(value)) return { uncertain: true }
    return { uncertain: false }
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const sub = collectAssetIdsFromValue(item, out)
      if (sub.uncertain) return { uncertain: true }
    }
    return { uncertain: false }
  }
  if (typeof value === 'object') {
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (
        (key === 'logoLightAssetId' || key === 'logoDarkAssetId')
        && typeof entry === 'string'
        && UUID_REGEX.test(entry)
      ) {
        out.add(entry)
        continue
      }
      const sub = collectAssetIdsFromValue(entry, out)
      if (sub.uncertain) return { uncertain: true }
    }
  }
  return { uncertain: false }
}

async function collectReplayAssetReferences(
  em: EntityManager,
  tenantId: string,
  protectedIds: Set<string>,
): Promise<boolean> {
  const deadline = performance.now() + MAX_REPLAY_HISTORY_SCAN_MS
  if (typeof em.isInTransaction === 'function' && em.isInTransaction()) {
    await em.execute("select set_config('statement_timeout', ?, true)", [`${MAX_REPLAY_HISTORY_SCAN_MS}ms`])
  }
  let afterId: string | undefined
  for (
    let batchIndex = 0;
    batchIndex < MAX_REPLAY_HISTORY_BATCHES && performance.now() < deadline;
    batchIndex += 1
  ) {
    const logs = await findWithDecryption(
      em,
      ActionLog,
      {
        tenantId,
        resourceKind: 'branding_profiles.profile',
        deletedAt: null,
        $or: [
          { executionState: { $in: ['undoing', 'undone'] } },
          { executionState: 'done', undoToken: { $ne: null } },
        ],
        ...(afterId ? { id: { $gt: afterId } } : {}),
      },
      {
        fields: ['id', 'commandId', 'executionState', 'undoToken', 'deletedAt', 'snapshotBefore', 'snapshotAfter', 'commandPayload'],
        limit: REPLAY_HISTORY_BATCH_SIZE,
        orderBy: { id: 'asc' },
        disableIdentityMap: true,
      },
      { tenantId },
    )

    for (const log of logs) {
      if (!isActionLogReplayEligible(log)) continue
      if (typeof log.commandId === 'string') {
        if (ENCRYPTED_VALUE_REGEX.test(log.commandId)) return false
        if (!KNOWN_BRANDING_COMMAND_IDS.has(log.commandId)) continue
      }
      for (const value of [log.snapshotBefore, log.snapshotAfter, log.commandPayload]) {
        if (collectAssetIdsFromValue(value, protectedIds).uncertain) return false
      }
    }

    if (logs.length < REPLAY_HISTORY_BATCH_SIZE) return performance.now() < deadline
    afterId = logs[logs.length - 1]?.id
    if (!afterId) return false
  }
  return false
}

export type BrandingAssetCleanupResult = {
  deletedIds: string[]
  retainedIds: string[]
  uncertain: boolean
}

/**
 * Tenant-scoped, post-commit, replay-safe cleanup of orphaned `branding_logo_assets`.
 *
 * Deletes an asset ONLY when ALL hold:
 * 1. Asset belongs to `tenantId` and is older than `retentionMs` (default 30 days).
 * 2. No `branding_profiles` row for `tenantId` (including soft-deleted rows) references it.
 * 3. No still-replayable undo/redo `action_logs` entry for `tenantId` references it.
 * 4. Replay eligibility could be established with certainty (if history cannot be read or is
 *    uninspectable, all assets are retained conservatively).
 *
 * Serializes with undo/redo via `withBrandingAssetLock`.
 */
export async function cleanupOrphanedBrandingAssets({
  em,
  tenantId,
  now = new Date(),
  retentionMs = ASSET_RETENTION_MS,
  protectAssetIds = [],
}: {
  em: EntityManager
  tenantId: string
  now?: Date
  retentionMs?: number
  /** Asset IDs still needed by the just-committed command's pending ActionLog snapshot. */
  protectAssetIds?: readonly (string | null | undefined)[]
}): Promise<BrandingAssetCleanupResult> {
  return withBrandingAssetLock(em, tenantId, async (txEm) => {
    const cutoff = new Date(now.getTime() - retentionMs)
    const candidates = await txEm.find(
      BrandingLogoAsset,
      { tenantId, createdAt: { $lt: cutoff } },
      { fields: ['id'] },
    )
    if (candidates.length === 0) {
      return { deletedIds: [], retainedIds: [], uncertain: false }
    }

    const candidateIds = candidates.map((asset) => String(asset.id))
    const protectedIds = new Set<string>()
    for (const id of protectAssetIds) {
      if (typeof id === 'string' && id.length > 0) protectedIds.add(id)
    }

    // 1. Live and soft-deleted profile rows
    const profiles = await txEm.find(
      BrandingProfile,
      { tenantId },
      { fields: ['logoLightAssetId', 'logoDarkAssetId'] },
    )
    for (const profile of profiles) {
      if (profile.logoLightAssetId) protectedIds.add(String(profile.logoLightAssetId))
      if (profile.logoDarkAssetId) protectedIds.add(String(profile.logoDarkAssetId))
    }

    // 2. Replay-eligible command history snapshots (fail-closed if unreadable/uncertain).
    // Query by unencrypted indexed `resourceKind` (never encrypted `commandId` in SQL)
    // and decrypt via `findWithDecryption` so tenant data encryption never hides snapshots.
    try {
      if (!(await collectReplayAssetReferences(txEm, tenantId, protectedIds))) {
        return { deletedIds: [], retainedIds: candidateIds, uncertain: true }
      }
    } catch (error) {
      // Cannot establish replay eligibility → report and retain all assets conservatively.
      try {
        getTelemetryRuntime()?.reportError(error, {
          module: 'branding_profiles',
          code: 'branding_profiles.asset_cleanup_history_failed',
        })
      } catch {
        // Non-fatal telemetry failure
      }
      return { deletedIds: [], retainedIds: candidateIds, uncertain: true }
    }

    const deletableIds = candidateIds.filter((id) => !protectedIds.has(id))
    const retainedIds = candidateIds.filter((id) => protectedIds.has(id))

    if (deletableIds.length > 0) {
      await txEm.nativeDelete(BrandingLogoAsset, {
        tenantId,
        id: { $in: deletableIds },
      })
    }

    return { deletedIds: deletableIds, retainedIds, uncertain: false }
  })
}
