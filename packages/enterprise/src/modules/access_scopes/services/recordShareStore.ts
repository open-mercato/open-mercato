import type { AwilixContainer } from 'awilix'
import type { EntityManager, FilterQuery } from '@mikro-orm/postgresql'
import { withAtomicFlush } from '@open-mercato/shared/lib/commands/flush'
import { emitCrudSideEffects, emitCrudUndoSideEffects } from '@open-mercato/shared/lib/commands/helpers'
import type { CrudEventsConfig } from '@open-mercato/shared/lib/crud/types'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { parseBooleanToken } from '@open-mercato/shared/lib/boolean'
import {
  AccessScopeRecordShare,
  type AccessScopeRecordShareAccess,
  type AccessScopeRecordShareGranteeKind,
  type AccessScopeRecordShareSource,
} from '../data/entities'
import type { AccessScopeRecordShareItem } from '../data/validators'
import type { AccessScopeRelationshipBinding } from '../lib/declarations'
import { invalidateRecordCrudCaches } from '../lib/crudCacheResources'
import { compareCodeUnits } from '../lib/resolution'
import { invalidateGrantCaches } from './grantAdministration'
import { createOwnerChangeEnvironment, type OwnerColumnChange, type StoredOwnerRow } from './ownerChange'
import { KEEP_SHARES_HEADER } from '../lib/recordShareContract'

export { KEEP_SHARES_HEADER } from '../lib/recordShareContract'

export const ACCESS_SCOPE_RECORD_SHARE_RESOURCE_KIND = 'access_scopes.record_share'

export type RecordShareEventPayload = {
  id: string
  tenantId: string
  organizationId: string | null
  entityId: string
  recordId: string
  granteeKind: AccessScopeRecordShareGranteeKind
  granteeId: string
  access: AccessScopeRecordShareAccess
  sharedByUserId: string | null
  source: AccessScopeRecordShareSource
}

export const accessScopeRecordShareCrudEvents: CrudEventsConfig<AccessScopeRecordShare> = {
  module: 'access_scopes',
  entity: 'record_share',
  persistent: true,
  buildPayload: (ctx): RecordShareEventPayload => ({
    id: ctx.entity.id,
    tenantId: ctx.entity.tenantId,
    organizationId: ctx.entity.organizationId,
    entityId: ctx.entity.entityId,
    recordId: ctx.entity.recordId,
    granteeKind: ctx.entity.granteeKind,
    granteeId: ctx.entity.granteeId,
    access: ctx.entity.access,
    sharedByUserId: ctx.entity.sharedByUserId,
    source: ctx.entity.source,
  }),
}

export type RecordShareGrantee = { granteeKind: AccessScopeRecordShareGranteeKind; granteeId: string }

export function emitRecordShareChange(
  container: AwilixContainer,
  row: AccessScopeRecordShare,
  action: 'created' | 'updated' | 'deleted',
  undo = false,
): Promise<void> {
  const dataEngine = tryResolve<DataEngine>(container, 'dataEngine')
  if (!dataEngine) return Promise.resolve()
  const options = {
    dataEngine,
    action,
    entity: row,
    identifiers: { id: row.id, tenantId: row.tenantId, organizationId: row.organizationId },
    events: accessScopeRecordShareCrudEvents,
  }
  return undo ? emitCrudUndoSideEffects(options) : emitCrudSideEffects(options)
}

export function serializeRecordShare(row: AccessScopeRecordShare): AccessScopeRecordShareItem {
  return {
    id: row.id,
    entityId: row.entityId,
    recordId: row.recordId,
    organizationId: row.organizationId,
    granteeKind: row.granteeKind,
    granteeId: row.granteeId,
    access: row.access,
    sharedByUserId: row.sharedByUserId,
    source: row.source,
    note: row.note,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  }
}

export async function loadRecordShareById(em: EntityManager, tenantId: string, id: string): Promise<AccessScopeRecordShare | null> {
  return findOneWithDecryption(em, AccessScopeRecordShare, { id, tenantId }, undefined, { tenantId, organizationId: null })
}

export async function findLiveRecordShares(
  em: EntityManager,
  tenantId: string,
  entityId: string,
  recordIds: readonly string[],
  filter: { source?: AccessScopeRecordShareSource; grantee?: RecordShareGrantee } = {},
): Promise<AccessScopeRecordShare[]> {
  const ids = Array.from(new Set(recordIds)).sort(compareCodeUnits)
  if (ids.length === 0) return []
  const where = {
    tenantId,
    entityId,
    recordId: ids.length === 1 ? ids[0] : { $in: ids },
    deletedAt: null,
    ...(filter.source ? { source: filter.source } : {}),
    ...(filter.grantee ? { granteeKind: filter.grantee.granteeKind, granteeId: filter.grantee.granteeId } : {}),
  } as FilterQuery<AccessScopeRecordShare>
  return findWithDecryption(
    em,
    AccessScopeRecordShare,
    where,
    { orderBy: { createdAt: 'asc', id: 'asc' } },
    { tenantId, organizationId: null },
  )
}

export async function invalidateRecordShareCaches(
  container: AwilixContainer,
  input: {
    tenantId: string
    organizationId: string | null
    entityId: string
    recordId: string
    grantees: readonly RecordShareGrantee[]
  },
): Promise<void> {
  const userIds = Array.from(new Set(
    input.grantees.filter((grantee) => grantee.granteeKind === 'user').map((grantee) => grantee.granteeId),
  )).sort(compareCodeUnits)
  for (const userId of userIds) {
    await invalidateGrantCaches(container, { tenantId: input.tenantId, userId })
  }
  if (input.grantees.some((grantee) => grantee.granteeKind !== 'user')) {
    await invalidateGrantCaches(container, { tenantId: input.tenantId, userId: null })
  }
  await invalidateRecordCrudCaches(container, input, ACCESS_SCOPE_RECORD_SHARE_RESOURCE_KIND)
}

export function readKeepSharesFlag(request: Request | null | undefined): boolean {
  const value = request?.headers?.get?.(KEEP_SHARES_HEADER) ?? null
  return parseBooleanToken(value) === true
}

function normalizeOwner(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value : null
}

export function isOwnershipTransfer(changes: readonly OwnerColumnChange[], stored: StoredOwnerRow | null): boolean {
  if (!stored) return false
  return changes.some((change) => {
    const previous = normalizeOwner(stored.values[change.column] ?? null)
    return previous !== null && previous !== normalizeOwner(change.value)
  })
}

export type ShareCleanupPlan = {
  entityId: string
  tenantId: string
  recordIds: string[]
  shareIds?: string[]
}

export type ShareCleanupQuery = {
  entityId: string
  binding: AccessScopeRelationshipBinding
  changes: readonly OwnerColumnChange[]
  recordIds: readonly string[]
  tenantId: string | null
  keepShares: boolean
}

export type ShareCleanupPlanner = (container: AwilixContainer, query: ShareCleanupQuery) => Promise<ShareCleanupPlan | null>

export type ShareCleanupEnvironment = {
  recordsWithManualShares(entityId: string, recordIds: readonly string[], tenantId: string): Promise<string[]>
  listManualShares?(entityId: string, recordIds: readonly string[], tenantId: string): Promise<Array<{ id: string; recordId: string }>>
  loadStored(entityId: string, recordId: string, columns: readonly string[], tenantId: string): Promise<StoredOwnerRow | null>
}

export async function planShareCleanup(env: ShareCleanupEnvironment, query: ShareCleanupQuery): Promise<ShareCleanupPlan | null> {
  if (!query.binding.sharing || query.keepShares || !query.tenantId) return null
  if (query.recordIds.length === 0 || query.changes.length === 0) return null
  const manualShares = typeof env.listManualShares === 'function'
    ? await env.listManualShares(query.entityId, query.recordIds, query.tenantId)
    : null
  const candidates = manualShares
    ? Array.from(new Set(manualShares.map((share) => share.recordId))).sort(compareCodeUnits)
    : await env.recordsWithManualShares(query.entityId, query.recordIds, query.tenantId)
  if (candidates.length === 0) return null
  const columns = query.changes.map((change) => change.column)
  const transferred: string[] = []
  for (const recordId of candidates) {
    const stored = await env.loadStored(query.entityId, recordId, columns, query.tenantId)
    if (isOwnershipTransfer(query.changes, stored)) transferred.push(recordId)
  }
  if (transferred.length === 0) return null
  if (!manualShares) return { entityId: query.entityId, tenantId: query.tenantId, recordIds: transferred }
  const transferredSet = new Set(transferred)
  const shareIds = Array.from(new Set(
    manualShares.filter((share) => transferredSet.has(share.recordId)).map((share) => share.id),
  )).sort(compareCodeUnits)
  return { entityId: query.entityId, tenantId: query.tenantId, recordIds: transferred, shareIds }
}

function requireEm(container: AwilixContainer): EntityManager {
  const em = tryResolve<EntityManager>(container, 'em')
  if (!em) throw new Error('[internal] access_scopes record shares require an EntityManager')
  return em
}

export function createShareCleanupEnvironment(container: AwilixContainer): ShareCleanupEnvironment {
  const owners = createOwnerChangeEnvironment(container)
  return {
    async recordsWithManualShares(entityId, recordIds, tenantId) {
      const rows = await findLiveRecordShares(requireEm(container).fork(), tenantId, entityId, recordIds, { source: 'manual' })
      return Array.from(new Set(rows.map((row) => row.recordId))).sort(compareCodeUnits)
    },
    async listManualShares(entityId, recordIds, tenantId) {
      const rows = await findLiveRecordShares(requireEm(container).fork(), tenantId, entityId, recordIds, { source: 'manual' })
      return rows.map((row) => ({ id: row.id, recordId: row.recordId }))
    },
    loadStored: (entityId, recordId, columns, tenantId) => owners.loadStored(entityId, recordId, columns, tenantId),
  }
}

export const defaultPlanShareCleanup: ShareCleanupPlanner = (container, query) =>
  planShareCleanup(createShareCleanupEnvironment(container), query)

export function isShareCleanupPlan(value: unknown): value is ShareCleanupPlan {
  if (!value || typeof value !== 'object') return false
  const candidate = value as Partial<ShareCleanupPlan>
  return typeof candidate.entityId === 'string' && typeof candidate.tenantId === 'string'
    && Array.isArray(candidate.recordIds) && candidate.recordIds.every((id) => typeof id === 'string')
    && (candidate.shareIds === undefined
      || (Array.isArray(candidate.shareIds) && candidate.shareIds.every((id) => typeof id === 'string')))
}

export type ShareCleanupRunner = (container: AwilixContainer, plan: ShareCleanupPlan) => Promise<string[]>

/** Soft-deletes the planned manual shares on the caller's EntityManager; the caller flushes and commits. */
export async function markManualSharesRevoked(em: EntityManager, plan: ShareCleanupPlan): Promise<AccessScopeRecordShare[]> {
  const plannedIds = plan.shareIds ? new Set(plan.shareIds) : null
  const rows = (await findLiveRecordShares(em, plan.tenantId, plan.entityId, plan.recordIds, { source: 'manual' }))
    .filter((row) => !plannedIds || plannedIds.has(row.id))
  const now = new Date()
  for (const row of rows) row.deletedAt = now
  return rows
}

/** Post-commit events and cache invalidation of shares revoked by `markManualSharesRevoked`. */
export async function announceRevokedShares(
  container: AwilixContainer,
  plan: Pick<ShareCleanupPlan, 'tenantId' | 'entityId'>,
  revoked: readonly AccessScopeRecordShare[],
): Promise<void> {
  for (const row of revoked) await emitRecordShareChange(container, row, 'deleted')
  const byRecord = new Map<string, AccessScopeRecordShare[]>()
  for (const row of revoked) byRecord.set(row.recordId, [...(byRecord.get(row.recordId) ?? []), row])
  for (const recordId of Array.from(byRecord.keys()).sort(compareCodeUnits)) {
    const rows = byRecord.get(recordId) ?? []
    await invalidateRecordShareCaches(container, {
      tenantId: plan.tenantId,
      organizationId: rows[0]?.organizationId ?? null,
      entityId: plan.entityId,
      recordId,
      grantees: rows,
    })
  }
}

export const revokeManualShares: ShareCleanupRunner = async (container, plan) => {
  const em = requireEm(container).fork()
  let revoked: AccessScopeRecordShare[] = []
  await withAtomicFlush(em, [
    async () => {
      revoked = await markManualSharesRevoked(em, plan)
    },
  ], { transaction: true, label: 'access_scopes.record_shares.owner_transfer' })
  await announceRevokedShares(container, plan, revoked)
  return revoked.map((row) => row.id)
}

/** Restores soft-deleted shares on the caller's EntityManager; the caller flushes and commits. */
export async function markSharesRestored(
  em: EntityManager,
  tenantId: string,
  ids: readonly string[],
): Promise<AccessScopeRecordShare[]> {
  const candidates: AccessScopeRecordShare[] = []
  const seenGrantees = new Set<string>()
  for (const id of ids) {
    const row = await loadRecordShareById(em, tenantId, id)
    if (!row || !row.deletedAt) continue
    const key = `${row.entityId}:${row.recordId}:${row.granteeKind}:${row.granteeId}`
    if (seenGrantees.has(key)) continue
    const live = await findLiveRecordShares(em, tenantId, row.entityId, [row.recordId], {
      grantee: { granteeKind: row.granteeKind, granteeId: row.granteeId },
    })
    if (live.length > 0) continue
    seenGrantees.add(key)
    candidates.push(row)
  }
  for (const row of candidates) row.deletedAt = null
  return candidates
}

/** Post-commit events and cache invalidation of shares restored by `markSharesRestored`. */
export async function announceRestoredShares(
  container: AwilixContainer,
  tenantId: string,
  restored: readonly AccessScopeRecordShare[],
): Promise<void> {
  for (const row of restored) {
    await emitRecordShareChange(container, row, 'created', true)
    await invalidateRecordShareCaches(container, {
      tenantId,
      organizationId: row.organizationId,
      entityId: row.entityId,
      recordId: row.recordId,
      grantees: [row],
    })
  }
}

export async function restoreRecordShares(container: AwilixContainer, tenantId: string, ids: readonly string[]): Promise<void> {
  if (ids.length === 0) return
  const em = requireEm(container).fork()
  let restored: AccessScopeRecordShare[] = []
  await withAtomicFlush(em, [
    async () => {
      restored = await markSharesRestored(em, tenantId, ids)
    },
  ], { transaction: true, label: 'access_scopes.record_shares.restore' })
  await announceRestoredShares(container, tenantId, restored)
}
