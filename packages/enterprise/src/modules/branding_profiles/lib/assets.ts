import type { EntityManager } from '@mikro-orm/postgresql'
import type { ActionLogService } from '@open-mercato/core/modules/audit_logs/services/actionLogService'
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
const ENCRYPTED_VALUE_REGEX = /^(?:[^:]+:[^:]*:[^:]+:v1|[A-Za-z0-9._-]{1,32}:[^:]+:[^:]*:[^:]+:v2)$/
const CLEANUP_BATCH_SIZE = 32
const MAX_CLEANUP_BATCHES = 4
const CLEANUP_BUDGET_MS = 250
const KNOWN_BRANDING_COMMAND_IDS = new Set<string>(BRANDING_COMMAND_IDS)

export type BrandingReplayHistory = Pick<ActionLogService, 'listReplayableResourceLogPage'>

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
  waitDeadlineMs?: number,
): Promise<T> {
  if (typeof (em as { fork?: unknown }).fork === 'function') {
    return withAdvisoryXactLock(em, brandingAssetLockKey(tenantId), fn, { waitDeadlineMs })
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
 * - `redoing` → redo in progress
 * - `redone`, `failed`, soft-deleted, or `done` without `undoToken` → not replayable
 */
export function isActionLogReplayEligible(entry: ReplayLogLike): boolean {
  if (entry.deletedAt != null) return false
  if (entry.executionState === 'done') {
    return typeof entry.undoToken === 'string' && entry.undoToken.length > 0
  }
  return entry.executionState === 'undoing' || entry.executionState === 'undone' || entry.executionState === 'redoing'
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

async function prepareCleanupQuery(em: EntityManager, deadline: number): Promise<boolean> {
  const remainingMs = Math.floor(deadline - performance.now())
  if (remainingMs <= 0) return false
  if (typeof em.isInTransaction === 'function' && em.isInTransaction()) {
    await em.execute("select set_config('statement_timeout', ?, true)", [`${remainingMs}ms`])
  }
  return true
}

async function collectProfileAssetReferences(
  em: EntityManager,
  tenantId: string,
  protectedIds: Set<string>,
  deadline: number,
): Promise<boolean> {
  let afterId: string | undefined
  for (let batchIndex = 0; batchIndex < MAX_CLEANUP_BATCHES; batchIndex += 1) {
    if (!(await prepareCleanupQuery(em, deadline))) return false
    const profiles = await findWithDecryption(
      em,
      BrandingProfile,
      { tenantId, ...(afterId ? { id: { $gt: afterId } } : {}) },
      {
        fields: ['id', 'logoLightAssetId', 'logoDarkAssetId'],
        limit: CLEANUP_BATCH_SIZE,
        orderBy: { id: 'asc' },
        disableIdentityMap: true,
      },
      { tenantId },
    )
    for (const profile of profiles) {
      for (const id of [profile.logoLightAssetId, profile.logoDarkAssetId]) {
        if (id == null) continue
        if (!UUID_REGEX.test(id)) return false
        protectedIds.add(id)
      }
    }

    if (profiles.length < CLEANUP_BATCH_SIZE) return true
    afterId = profiles[profiles.length - 1]?.id
    if (!afterId) return false
  }
  return false
}

async function collectReplayAssetReferences(
  em: EntityManager,
  history: BrandingReplayHistory,
  tenantId: string,
  protectedIds: Set<string>,
  deadline: number,
): Promise<boolean> {
  let afterId: string | undefined
  for (let batchIndex = 0; batchIndex < MAX_CLEANUP_BATCHES; batchIndex += 1) {
    if (!(await prepareCleanupQuery(em, deadline))) return false
    const logs = await history.listReplayableResourceLogPage(em, {
      tenantId,
      resourceKind: 'branding_profiles.profile',
      afterId,
      limit: CLEANUP_BATCH_SIZE,
    })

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

    if (logs.length < CLEANUP_BATCH_SIZE) return true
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
 * 4. All profile and replay references could be inspected within the cleanup budget.
 *
 * Candidates beyond the batch limit are left for a later cleanup.
 *
 * Serializes with undo/redo via `withBrandingAssetLock`.
 */
export async function cleanupOrphanedBrandingAssets({
  em,
  history,
  tenantId,
  now = new Date(),
  retentionMs = ASSET_RETENTION_MS,
  protectAssetIds = [],
}: {
  em: EntityManager
  history?: BrandingReplayHistory
  tenantId: string
  now?: Date
  retentionMs?: number
  /** Asset IDs still needed by the just-committed command's pending ActionLog snapshot. */
  protectAssetIds?: readonly (string | null | undefined)[]
}): Promise<BrandingAssetCleanupResult> {
  return withBrandingAssetLock(em, tenantId, async (txEm) => {
    const deadline = performance.now() + CLEANUP_BUDGET_MS
    const candidateIds: string[] = []
    const cutoff = new Date(now.getTime() - retentionMs)
    const retainCandidates = () => ({ deletedIds: [], retainedIds: candidateIds, uncertain: true })
    for (let batchIndex = 0; batchIndex < MAX_CLEANUP_BATCHES; batchIndex += 1) {
      if (!(await prepareCleanupQuery(txEm, deadline))) return retainCandidates()
      const afterId = candidateIds.at(-1)
      const candidates = await findWithDecryption(
        txEm,
        BrandingLogoAsset,
        { tenantId, createdAt: { $lt: cutoff }, ...(afterId ? { id: { $gt: afterId } } : {}) },
        { fields: ['id'], limit: CLEANUP_BATCH_SIZE, orderBy: { id: 'asc' }, disableIdentityMap: true },
        { tenantId },
      )
      candidateIds.push(...candidates.map((asset) => asset.id))
      if (candidates.length < CLEANUP_BATCH_SIZE) break
    }

    if (candidateIds.length === 0) return { deletedIds: [], retainedIds: [], uncertain: false }
    if (!history) return retainCandidates()
    const protectedIds = new Set<string>()
    for (const id of protectAssetIds) {
      if (typeof id === 'string' && id.length > 0) protectedIds.add(id)
    }

    try {
      if (!(await collectProfileAssetReferences(txEm, tenantId, protectedIds, deadline))) return retainCandidates()
      if (!(await collectReplayAssetReferences(txEm, history, tenantId, protectedIds, deadline))) return retainCandidates()
    } catch (error) {
      // Reference checks failed, so retain every candidate.
      try {
        getTelemetryRuntime()?.reportError(error, {
          module: 'branding_profiles',
          code: 'branding_profiles.asset_cleanup_history_failed',
        })
      } catch {
        // Non-fatal telemetry failure
      }
      return retainCandidates()
    }

    let deletableIds = candidateIds.filter((id) => !protectedIds.has(id))
    const retainedIds = candidateIds.filter((id) => protectedIds.has(id))

    if (deletableIds.length === 0 && candidateIds.length === MAX_CLEANUP_BATCHES * CLEANUP_BATCH_SIZE) {
      if (!(await prepareCleanupQuery(txEm, deadline))) return retainCandidates()
      const laterCandidates = await findWithDecryption(
        txEm,
        BrandingLogoAsset,
        { tenantId, createdAt: { $lt: cutoff }, id: { $gt: candidateIds[candidateIds.length - 1], $nin: [...protectedIds] } },
        { fields: ['id'], limit: CLEANUP_BATCH_SIZE, orderBy: { id: 'asc' }, disableIdentityMap: true },
        { tenantId },
      )
      deletableIds = laterCandidates.map((asset) => asset.id)
    }

    if (deletableIds.length > 0) {
      if (!(await prepareCleanupQuery(txEm, deadline))) return retainCandidates()
      await txEm.nativeDelete(BrandingLogoAsset, {
        tenantId,
        id: { $in: deletableIds },
      })
    }

    return { deletedIds: deletableIds, retainedIds, uncertain: false }
  }, CLEANUP_BUDGET_MS)
}
