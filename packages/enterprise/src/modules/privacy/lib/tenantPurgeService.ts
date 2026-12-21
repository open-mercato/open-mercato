import { hasEnabledModulesRegistry, isModuleEnabled } from '@open-mercato/shared/security/enabledModulesRegistry'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import { createModuleQueue, type Queue } from '@open-mercato/queue'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { getEntityIds } from '@open-mercato/shared/lib/encryption/entityIds'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { authorizeFeatures } from '@open-mercato/shared/security/featurePolicy'
import type { PrivacyHandler } from '@open-mercato/shared/modules/privacy'
import { acquireTenantLifecycleLock } from '@open-mercato/core/modules/directory/lib/tenantLifecycleLock'
import type { DataExitSubjectActor } from '../../../lib/data-exit-subject-contract'
import { emitPrivacyEvent } from '../events'
import { isValidUuid, resolvePrivacyTenantPurgeAccess, type RbacLike } from './access'
import {
  PRIVACY_OPERATION_LEASE_MS,
  PRIVACY_OPERATION_PLAN_TTL_MS,
  PRIVACY_RETENTION_BATCH_LIMIT,
  PRIVACY_TENANT_PURGE_BATCH_LIMIT,
  PRIVACY_TENANT_PURGE_FEATURE,
  PRIVACY_TENANT_PURGE_OPERATION_RESOURCE_KIND,
  PRIVACY_TENANT_PURGE_QUEUE,
  type PrivacyOperationStatus,
  type PrivacyOperationTriggerSource,
} from './constants'
import { PrivacyRequestError } from './errors'
import {
  claimOperationLease,
  computePlanDigest,
  consumePlanAndCreateOperation,
  expireStalePlans,
  finalizeOperation,
  issueGovernancePlan,
  listReclaimableOperations,
  renewOperationLease,
  type PrivacyUnresolvedStore,
} from './operationLedger'
import { matchesConfirmationPhrase } from './phrases'
import {
  buildTenantPurgeStaticInventory,
  buildTenantScopedPredicate,
  discoverExternalStoreInventory,
  inspectLiveDatabaseInventory,
  quoteSqlIdent,
  type ExternalStoreDiscoverySource,
  type ExternalStoreInventoryEntry,
  type LiveDatabaseInventoryInspection,
  type TenantPurgeStaticInventory,
  type TenantPurgeTableRule,
} from './tenantPurgeInventory'

const logger = createLogger('enterprise:privacy').child({ component: 'tenant-purge-service' })

const DATA_EXIT_STORAGE_PARTITION = 'data_exit'
const ATTACHMENT_SCAN_BATCH_SIZE = 200

export type PrivacyTenantPurgeJobPayload =
  | { mode: 'operation'; operationId: string; tenantId?: string }
  | { mode: 'reconcile' }

type StorageDriverLike = {
  deleteStrict?: (partitionCode: string, storagePath: string) => Promise<void>
  delete: (partitionCode: string, storagePath: string) => Promise<void>
}

export type StorageDriverFactoryLike = {
  resolveForPartition: (
    partitionCode: string,
    scope?: { tenantId: string; organizationId: string },
  ) => Promise<StorageDriverLike>
  resolveForAttachment?: (
    storageDriver: string,
    configJson?: Record<string, unknown> | null,
  ) => StorageDriverLike
}

type FulltextStrategyLike = {
  clearIndex?: (tenantId: string) => Promise<void>
  isAvailable?: () => Promise<boolean>
}

export type SearchServiceLike = {
  purge: (entityId: string, tenantId: string, organizationId?: string | null) => Promise<void>
  getRegisteredStrategies?: () => string[]
  isStrategyAvailable?: (strategyId: string) => Promise<boolean>
  getStrategy?: (strategyId: string) => FulltextStrategyLike | undefined
}

type SearchIndexerLike = {
  getAllEntityConfigs?: () => Array<{ entityId: string; enabled?: boolean }>
}

type ActionLogServiceLike = {
  log: (input: {
    tenantId?: string | null
    organizationId?: string | null
    actorUserId?: string | null
    commandId: string
    actionLabel?: string | null
    resourceKind?: string | null
    resourceId?: string | null
    contextJson?: Record<string, unknown> | null
    context?: Record<string, unknown> | null
  }) => Promise<unknown>
}

export type TenantPurgePreviewCounts = {
  tables: Record<string, number>
  outsideInventory: Record<string, number>
  files: {
    attachments: number
    dataExitParts: number
    externalClasses: Record<string, number>
  }
  search: {
    strategies: string[]
    entityCount: number
  }
  totalRows: number
  totalFiles: number
}

export type TenantPurgePreviewResult = {
  tenantId: string
  counts: TenantPurgePreviewCounts
  unresolvedStores: PrivacyUnresolvedStore[]
  canApply: boolean
  planHash: string
  planDigest: string
  expiresAt: string
  confirmationPhrase: string
}

export type TenantPurgeApplyResult = {
  operationId: string
  status: PrivacyOperationStatus
}

export type TenantPurgeExecutionCounts = {
  tables: Record<string, number>
  outsideInventory: Record<string, number>
  files: {
    attachmentsDeleted: number
    attachmentsFailed: number
    dataExitPartsDeleted: number
    dataExitPartsFailed: number
    externalClassesDeleted: Record<string, number>
  }
  search: {
    entitiesPurged: number
    fulltextCleared: boolean
  }
  totals: {
    rowsDeleted: number
    outsideInventoryRowsDeleted: number
    filesDeleted: number
    filesFailed: number
  }
}

export type ExecuteTenantPurgeResult = {
  executed: boolean
  operationId: string
  status: PrivacyOperationStatus | null
  leaseLost?: boolean
  counts?: TenantPurgeExecutionCounts
  unresolvedStores?: PrivacyUnresolvedStore[]
}

export type ReconcileTenantPurgeResult = {
  reclaimedOperations: number
  operations: Array<{ tenantId: string; operationId: string; status: PrivacyOperationStatus | null }>
}

export type PrivacyTenantPurgeService = {
  previewTenantPurge(input: {
    actor: DataExitSubjectActor
    tenantId: string
  }): Promise<TenantPurgePreviewResult>
  applyTenantPurge(input: {
    actor: DataExitSubjectActor
    tenantId: string
    planHash: string
    confirmationText: string
    triggerSource?: PrivacyOperationTriggerSource
  }): Promise<TenantPurgeApplyResult>
  executePurgeOperation(
    operationId: string,
    options?: {
      batchLimit?: number
      leaseMs?: number
    },
  ): Promise<ExecuteTenantPurgeResult>
  reconcilePurgeOperations(options?: {
    batchLimit?: number
    leaseMs?: number
  }): Promise<ReconcileTenantPurgeResult>
}

export type CreatePrivacyTenantPurgeServiceDeps = {
  container: AwilixContainer
  em: EntityManager
  enqueueJob?: (payload: PrivacyTenantPurgeJobPayload) => Promise<void>
  now?: () => Date
  batchLimit?: number
  leaseMs?: number
  planTtlMs?: number
  snapshotRoots?: readonly string[]
  getModules?: () => ReadonlyArray<ExternalStoreDiscoverySource>
  loadStaticInventory?: () => TenantPurgeStaticInventory
  inspectLiveInventory?: (
    em: EntityManager,
    staticInventory: TenantPurgeStaticInventory,
  ) => Promise<LiveDatabaseInventoryInspection>
  clearThumbnailCache?: (partitionCode: string, attachmentId: string) => Promise<void>
}

let tenantPurgeQueue: Queue<PrivacyTenantPurgeJobPayload> | null = null

export function getPrivacyTenantPurgeQueue(): Queue<PrivacyTenantPurgeJobPayload> {
  tenantPurgeQueue ??= createModuleQueue<PrivacyTenantPurgeJobPayload>(PRIVACY_TENANT_PURGE_QUEUE, {
    concurrency: 1,
  })
  return tenantPurgeQueue
}

function reportOperationalError(error: unknown, code: string): void {
  try {
    getTelemetryRuntime()?.reportError(error, { module: 'privacy', code })
  } catch {
    // Telemetry failures must not break tenant purge execution
  }
}

export async function enqueuePrivacyTenantPurgeJob(payload: PrivacyTenantPurgeJobPayload): Promise<void> {
  try {
    await getPrivacyTenantPurgeQueue().enqueue(payload, { jobType: 'privacy.tenant_purge' })
  } catch (error) {
    logger.warn('Failed to enqueue privacy tenant purge job; reconciliation can reclaim it', {
      err: error,
      payload,
    })
    reportOperationalError(error, 'privacy.tenant_purge_enqueue_failed')
  }
}

export function buildTenantPurgeConfirmationPhrase(tenantId: string): string {
  return `PURGE TENANT ${tenantId.trim()}`
}

type TenantMarker = {
  id: string
  deletedAt: Date | null
}

function parseTimestamp(raw: unknown): Date | null {
  if (raw === null || raw === undefined) return null
  if (raw instanceof Date) return Number.isNaN(raw.getTime()) ? null : raw
  if (typeof raw === 'string' && raw.trim().length > 0) {
    const parsed = new Date(raw)
    return Number.isNaN(parsed.getTime()) ? null : parsed
  }
  return null
}

function forkIsolatedEm(em: EntityManager): EntityManager {
  if (typeof (em as { fork?: unknown }).fork === 'function') {
    return em.fork({ clear: true, freshEventManager: true, useContext: false })
  }
  return em
}

async function executeRawSql<T = Record<string, unknown>>(
  runner: EntityManager,
  sql: string,
  params: unknown[] = [],
  options: { inTransaction?: boolean } = {},
): Promise<T[]> {
  if (options.inTransaction && typeof (runner as { execute?: unknown }).execute === 'function') {
    return (await (runner as unknown as { execute: (q: string, p?: unknown[]) => Promise<T[]> }).execute(sql, params))
  }
  const target = options.inTransaction ? runner : forkIsolatedEm(runner)
  return (await target.getConnection().execute(sql, params)) as T[]
}

async function loadTenantMarker(
  em: EntityManager,
  tenantId: string,
  options: { forUpdate?: boolean } = {},
): Promise<TenantMarker | null> {
  const sql = options.forUpdate
    ? 'select id, deleted_at as "deletedAt" from only public.tenants where id = ? for update'
    : 'select id, deleted_at as "deletedAt" from only public.tenants where id = ?'
  const rows = await executeRawSql<{
    id?: string
    deletedAt?: Date | string | null
  }>(em, sql, [tenantId], { inTransaction: options.forUpdate === true })
  if (rows.length === 0) return null
  return {
    id: String(rows[0].id ?? tenantId),
    deletedAt: parseTimestamp(rows[0].deletedAt),
  }
}

async function loadAllTenantOrganizationIds(em: EntityManager, tenantId: string): Promise<string[]> {
  try {
    const rows = await executeRawSql<{ id?: string }>(
      em,
      'select id from only public.organizations where tenant_id = ? order by id asc',
      [tenantId],
    )
    return rows
      .map((row) => (typeof row.id === 'string' ? row.id.trim() : ''))
      .filter((id) => isValidUuid(id))
  } catch {
    return []
  }
}

function resolveContainerOptional<T>(container: AwilixContainer, name: string): T | undefined {
  const registry = container as AwilixContainer & { hasRegistration?: (token: string) => boolean }
  if (typeof registry.hasRegistration === 'function') {
    if (!registry.hasRegistration(name)) return undefined
    return tryResolve<T>(container, name)
  }
  try {
    return tryResolve<T>(container, name)
  } catch {
    return undefined
  }
}

async function assertTenantPurgeActorAuthorized(
  container: AwilixContainer,
  actor: DataExitSubjectActor,
  tenantId: string,
): Promise<void> {
  if (!isValidUuid(tenantId)) {
    throw new PrivacyRequestError('validation_failed', undefined, 422, {
      fieldErrors: { tenantId: ['Invalid tenant identifier.'] },
    })
  }
  if (!actor.userId) {
    throw new PrivacyRequestError('unauthorized')
  }
  if (actor.isApiKey) {
    throw new PrivacyRequestError('scope_forbidden')
  }
  if (!actor.isSuperAdmin || actor.allowedOrganizationIds !== null) {
    throw new PrivacyRequestError('forbidden')
  }
  if (
    !authorizeFeatures([PRIVACY_TENANT_PURGE_FEATURE], {
      grantedFeatures: actor.features,
      unrestricted: false,
    })
  ) {
    throw new PrivacyRequestError('forbidden', undefined, 403, {
      missingFeature: PRIVACY_TENANT_PURGE_FEATURE,
    })
  }

  // Fresh RBAC verification against current grants and all organizations (including archived).
  const rbac = resolveContainerOptional<RbacLike>(container, 'rbacService')
  if (rbac && typeof rbac.loadAcl === 'function') {
    const resolved = await resolvePrivacyTenantPurgeAccess(
      {
        sub: actor.userId,
        tenantId: actor.tenantId,
        orgId: actor.organizationId,
        isApiKey: actor.isApiKey,
      },
      { container, targetTenantId: tenantId },
    )
    if (!resolved.ok) {
      throw new PrivacyRequestError(resolved.code, undefined, resolved.status, resolved.extra)
    }
  }
}

async function countTableRows(
  em: EntityManager,
  rule: TenantPurgeTableRule,
  allRules: ReadonlyMap<string, TenantPurgeTableRule>,
  context: {
    tenantId: string
    organizationIds: readonly string[]
    liveTableSet: ReadonlySet<string>
  },
): Promise<number> {
  if (!context.liveTableSet.has(rule.table)) return 0
  const predicate = buildTenantScopedPredicate(rule, allRules, context)
  if (predicate.empty) return 0
  const rows = (await em
    .fork()
    .getConnection()
    .execute(
      `select count(*)::int as cnt from only public.${quoteSqlIdent(rule.table)} where ${predicate.sql}`,
      predicate.params,
    )) as Array<{ cnt?: number | string }>
  const parsed = Number(rows[0]?.cnt ?? 0)
  return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : 0
}

function collectSearchEntityIds(container: AwilixContainer): string[] {
  const ids = new Set<string>()
  const searchIndexer = resolveContainerOptional<SearchIndexerLike>(container, 'searchIndexer')
  if (searchIndexer && typeof searchIndexer.getAllEntityConfigs === 'function') {
    for (const cfg of searchIndexer.getAllEntityConfigs()) {
      if (cfg && typeof cfg.entityId === 'string' && cfg.entityId.trim().length > 0) {
        ids.add(cfg.entityId.trim())
      }
    }
  }
  const registry = getEntityIds(false)
  for (const modEntries of Object.values(registry ?? {})) {
    for (const entityId of Object.values(modEntries ?? {})) {
      if (typeof entityId === 'string' && entityId.trim().length > 0) {
        ids.add(entityId.trim())
      }
    }
  }
  return Array.from(ids).sort((a, b) => a.localeCompare(b, 'en'))
}

function emptyExecutionCounts(): TenantPurgeExecutionCounts {
  return {
    tables: {},
    outsideInventory: {},
    files: {
      attachmentsDeleted: 0,
      attachmentsFailed: 0,
      dataExitPartsDeleted: 0,
      dataExitPartsFailed: 0,
      externalClassesDeleted: {},
    },
    search: {
      entitiesPurged: 0,
      fulltextCleared: false,
    },
    totals: {
      rowsDeleted: 0,
      outsideInventoryRowsDeleted: 0,
      filesDeleted: 0,
      filesFailed: 0,
    },
  }
}

function hydrateExecutionCounts(raw: Record<string, unknown> | null | undefined): TenantPurgeExecutionCounts {
  const base = emptyExecutionCounts()
  if (!raw || typeof raw !== 'object') return base
  const obj = raw as Partial<TenantPurgeExecutionCounts>
  if (obj.tables && typeof obj.tables === 'object') {
    base.tables = { ...obj.tables }
  }
  if (obj.outsideInventory && typeof obj.outsideInventory === 'object') {
    base.outsideInventory = { ...obj.outsideInventory }
  }
  if (obj.files && typeof obj.files === 'object') {
    base.files = {
      attachmentsDeleted: Number(obj.files.attachmentsDeleted ?? 0),
      attachmentsFailed: Number(obj.files.attachmentsFailed ?? 0),
      dataExitPartsDeleted: Number(obj.files.dataExitPartsDeleted ?? 0),
      dataExitPartsFailed: Number(obj.files.dataExitPartsFailed ?? 0),
      externalClassesDeleted: { ...(obj.files.externalClassesDeleted ?? {}) },
    }
  }
  if (obj.search && typeof obj.search === 'object') {
    base.search = {
      entitiesPurged: Number(obj.search.entitiesPurged ?? 0),
      fulltextCleared: Boolean(obj.search.fulltextCleared),
    }
  }
  recomputeExecutionTotals(base)
  return base
}

function recomputeExecutionTotals(counts: TenantPurgeExecutionCounts): void {
  const rowsDeleted = Object.values(counts.tables).reduce((sum, value) => sum + Math.max(0, Number(value) || 0), 0)
  const outsideInventoryRowsDeleted = Object.values(counts.outsideInventory).reduce(
    (sum, value) => sum + Math.max(0, Number(value) || 0),
    0,
  )
  const externalDeleted = Object.values(counts.files.externalClassesDeleted).reduce(
    (sum, value) => sum + Math.max(0, Number(value) || 0),
    0,
  )
  counts.totals = {
    rowsDeleted,
    outsideInventoryRowsDeleted,
    filesDeleted: counts.files.attachmentsDeleted + counts.files.dataExitPartsDeleted + externalDeleted,
    filesFailed: counts.files.attachmentsFailed + counts.files.dataExitPartsFailed,
  }
}

type StoredTenantPurgePolicySnapshot = {
  tenantId: string
  targetDeletedAt: string
  organizationIds: string[]
  tableNames: string[]
  outsideInventoryTables: string[]
  externalStoreKeys: string[]
}

async function recordTenantPurgeAuditLog(
  container: AwilixContainer,
  input: {
    purgedTenantId: string
    actorUserId: string | null
    operationId: string
    triggerSource: PrivacyOperationTriggerSource
    status: PrivacyOperationStatus
    counts: TenantPurgeExecutionCounts
    unresolvedStores: PrivacyUnresolvedStore[]
  },
): Promise<void> {
  const actionLogService = resolveContainerOptional<ActionLogServiceLike>(container, 'actionLogService')
  if (!actionLogService || typeof actionLogService.log !== 'function') return

  const safeContext: Record<string, unknown> = {
    operationId: input.operationId,
    purgedTenantId: input.purgedTenantId,
    triggerSource: input.triggerSource,
    status: input.status,
    tables: input.counts.tables,
    outsideInventory: input.counts.outsideInventory,
    files: input.counts.files,
    search: input.counts.search,
    totals: input.counts.totals,
    unresolvedStoreCodes: input.unresolvedStores.map((item) => item.code),
  }

  try {
    await actionLogService.log({
      tenantId: null,
      organizationId: null,
      actorUserId: input.actorUserId,
      commandId: 'privacy.tenant.purge',
      actionLabel: 'Purge soft-deleted tenant',
      resourceKind: PRIVACY_TENANT_PURGE_OPERATION_RESOURCE_KIND,
      resourceId: input.operationId,
      context: safeContext,
      contextJson: safeContext,
    })
  } catch (error) {
    logger.warn('Failed to write privacy.tenant.purge instance audit log entry', {
      err: error,
      purgedTenantId: input.purgedTenantId,
      operationId: input.operationId,
    })
    reportOperationalError(error, 'privacy.tenant_purge_audit_failed')
  }
}

async function defaultClearThumbnailCache(partitionCode: string, attachmentId: string): Promise<void> {
  if (hasEnabledModulesRegistry() && !isModuleEnabled('attachments')) return
  try {
    const mod = await import('@open-mercato/core/modules/attachments/lib/thumbnailCache')
    if (typeof mod.clearAttachmentThumbnailCache === 'function') {
      await mod.clearAttachmentThumbnailCache(partitionCode, attachmentId, { throwOnFailure: true })
    }
  } catch (error) {
    logger.warn('Failed to clear attachment thumbnail cache during tenant purge', {
      partitionCode,
      attachmentId,
      err: error,
    })
    throw error
  }
}

type EvaluatedPurgePlan = {
  staticInventory: TenantPurgeStaticInventory
  liveInventory: LiveDatabaseInventoryInspection
  externalStores: ExternalStoreInventoryEntry[]
  organizationIds: string[]
  counts: TenantPurgePreviewCounts
  unresolvedStores: PrivacyUnresolvedStore[]
  canApply: boolean
  planDigest: string
  policySnapshot: StoredTenantPurgePolicySnapshot
}

export function createPrivacyTenantPurgeService(
  deps: CreatePrivacyTenantPurgeServiceDeps,
): PrivacyTenantPurgeService {
  const { container, em } = deps
  const getNow = deps.now ?? (() => new Date())
  const enqueueJob = deps.enqueueJob ?? enqueuePrivacyTenantPurgeJob
  const defaultBatchLimit = deps.batchLimit ?? PRIVACY_TENANT_PURGE_BATCH_LIMIT
  const defaultLeaseMs = deps.leaseMs ?? PRIVACY_OPERATION_LEASE_MS
  const planTtlMs = deps.planTtlMs ?? PRIVACY_OPERATION_PLAN_TTL_MS
  const clearThumbnailCache = deps.clearThumbnailCache ?? defaultClearThumbnailCache

  const getStaticInventory = (): TenantPurgeStaticInventory =>
    deps.loadStaticInventory
      ? deps.loadStaticInventory()
      : buildTenantPurgeStaticInventory({ snapshotRoots: deps.snapshotRoots })

  const getLiveInventory = async (
    staticInventory: TenantPurgeStaticInventory,
  ): Promise<LiveDatabaseInventoryInspection> =>
    deps.inspectLiveInventory
      ? deps.inspectLiveInventory(em, staticInventory)
      : inspectLiveDatabaseInventory(em, staticInventory)

  const evaluateTenantPurgePlan = async (
    tenantId: string,
    targetDeletedAt: Date,
    options: { includeCounts?: boolean } = {},
  ): Promise<EvaluatedPurgePlan> => {
    const includeCounts = options.includeCounts ?? true
    const now = getNow()
    const staticInventory = getStaticInventory()
    const liveInventory = await getLiveInventory(staticInventory)
    const externalStores = discoverExternalStoreInventory(deps.getModules ? deps.getModules() : undefined)
    const organizationIds = await loadAllTenantOrganizationIds(em, tenantId)

    const unresolvedStores: PrivacyUnresolvedStore[] = []
    const pushUnresolved = (entry: PrivacyUnresolvedStore) => {
      unresolvedStores.push(entry)
    }

    for (const unmapped of staticInventory.unmappedTables) {
      pushUnresolved({
        code: 'unmapped_table',
        moduleId: unmapped.moduleId,
        classId: unmapped.table,
        reason: unmapped.reason,
      })
    }

    for (const unmappedLive of liveInventory.unmappedLiveTables) {
      pushUnresolved({
        code: 'unmapped_live_table',
        classId: unmappedLive.table,
        reason: unmappedLive.reason,
      })
    }

    const tableCounts: Record<string, number> = {}
    const outsideInventoryCounts: Record<string, number> = {}
    let totalRows = 0

    const countCtx = {
      tenantId,
      organizationIds,
      liveTableSet: liveInventory.liveTableSet,
    }

    if (includeCounts) {
      for (const rule of staticInventory.deletionOrder) {
        if (!liveInventory.liveTableSet.has(rule.table)) continue
        const count = await countTableRows(em, rule, staticInventory.tables, countCtx)
        tableCounts[rule.table] = count
        totalRows += count
      }
      for (const rule of liveInventory.outsideInventoryTables) {
        const count = await countTableRows(em, rule, staticInventory.tables, countCtx)
        outsideInventoryCounts[rule.table] = count
        totalRows += count
      }
    }

    // Check attachment files & partition readiness
    let attachmentFileCount = 0
    if (liveInventory.liveTableSet.has('attachments')) {
      const attRows = (await em
        .fork()
        .getConnection()
        .execute(
          `select partition_code as "partitionCode", organization_id as "organizationId",
                  storage_driver as "storageDriver", count(*)::int as cnt
           from only public.attachments
           where tenant_id = ?
           group by partition_code, organization_id, storage_driver`,
          [tenantId],
        )) as Array<{
        partitionCode?: string | null
        organizationId?: string | null
        storageDriver?: string | null
        cnt?: number | string
      }>

      for (const row of attRows) {
        attachmentFileCount += Math.max(0, Math.trunc(Number(row.cnt ?? 0)))
      }

      if (attachmentFileCount > 0) {
        const driverFactory = resolveContainerOptional<StorageDriverFactoryLike>(container, 'storageDriverFactory')
        if (!driverFactory || typeof driverFactory.resolveForPartition !== 'function') {
          pushUnresolved({
            code: 'attachment_storage_unavailable',
            moduleId: 'attachments',
            reason: 'Attachment storageDriverFactory is not registered in this deployment.',
          })
        } else {
          const verifiedPartitions = new Set<string>()
          for (const row of attRows) {
            const partitionCode = typeof row.partitionCode === 'string' ? row.partitionCode.trim() : ''
            const orgId = typeof row.organizationId === 'string' && row.organizationId.trim() ? row.organizationId.trim() : null
            const storageDriver = typeof row.storageDriver === 'string' ? row.storageDriver.trim() : ''
            const key = `${storageDriver}\0${partitionCode}\0${orgId ?? ''}`
            if (verifiedPartitions.has(key)) continue
            verifiedPartitions.add(key)
            try {
              if (storageDriver === 'legacyPublic' && typeof driverFactory.resolveForAttachment === 'function') {
                driverFactory.resolveForAttachment('legacyPublic')
              } else {
                await driverFactory.resolveForPartition(
                  partitionCode,
                  orgId ? { tenantId, organizationId: orgId } : undefined,
                )
              }
            } catch (error) {
              logger.warn('Attachment storage partition unavailable during tenant purge preview', {
                tenantId,
                partitionCode,
                err: error,
              })
              pushUnresolved({
                code: 'attachment_storage_unavailable',
                moduleId: 'attachments',
                classId: partitionCode || 'attachments',
                reason: 'Attachment storage driver or partition is unavailable for deletion.',
              })
            }
          }
        }
      }
    }

    // Check Data Exit archive parts stored outside PostgreSQL
    let dataExitPartCount = 0
    if (liveInventory.liveTableSet.has('data_exit_parts') && liveInventory.liveTableSet.has('data_exit_runs')) {
      const partRows = (await em
        .fork()
        .getConnection()
        .execute(
          `select r.organization_id as "organizationId", count(*)::int as cnt
           from only public.data_exit_parts p
           join only public.data_exit_runs r on r.id = p.run_id
           where r.tenant_id = ? and p.storage_key is not null and length(trim(p.storage_key)) > 0
           group by r.organization_id`,
          [tenantId],
        )) as Array<{ organizationId?: string | null; cnt?: number | string }>

      for (const row of partRows) {
        dataExitPartCount += Math.max(0, Math.trunc(Number(row.cnt ?? 0)))
      }

      if (dataExitPartCount > 0) {
        const driverFactory = resolveContainerOptional<StorageDriverFactoryLike>(container, 'storageDriverFactory')
        if (!driverFactory || typeof driverFactory.resolveForPartition !== 'function') {
          pushUnresolved({
            code: 'data_exit_storage_unavailable',
            moduleId: 'data_exit',
            reason: 'Storage driver factory unavailable to remove Data Exit archive parts.',
          })
        } else {
          for (const row of partRows) {
            const orgId = typeof row.organizationId === 'string' && row.organizationId.trim() ? row.organizationId.trim() : null
            try {
              await driverFactory.resolveForPartition(
                DATA_EXIT_STORAGE_PARTITION,
                orgId ? { tenantId, organizationId: orgId } : undefined,
              )
            } catch {
              pushUnresolved({
                code: 'data_exit_storage_unavailable',
                moduleId: 'data_exit',
                reason: 'Data Exit archive partition driver is unavailable.',
              })
              break
            }
          }
        }
      }
    }

    // Check module-declared derivedStores (external objects)
    const externalClassesCounts: Record<string, number> = {}
    let totalExternalClassObjects = 0

    for (const store of externalStores) {
      if (store.kind === 'unmapped') {
        pushUnresolved({
          code: 'unmapped_external_store',
          moduleId: store.moduleId,
          classId: store.classId,
          reason: store.reason,
        })
        continue
      }

      if (store.kind === 'owner_prune_expired' && store.classId && store.handler) {
        const handler = resolveContainerOptional<PrivacyHandler>(container, store.handler)
        if (!handler || typeof handler.pruneExpired !== 'function') {
          pushUnresolved({
            code: 'external_owner_unavailable',
            moduleId: store.moduleId,
            classId: store.classId,
            reason: 'Owning module external-object pruner is not registered.',
          })
          continue
        }
        try {
          const dryRun = await handler.pruneExpired({ tenantId }, now, {
            dryRun: true,
            limit: PRIVACY_RETENTION_BATCH_LIMIT,
          })
          const estimated = Math.max(0, Math.trunc((dryRun.deleted ?? 0) + (dryRun.anonymized ?? 0)))
          externalClassesCounts[store.classId] = estimated
          totalExternalClassObjects += estimated
        } catch (error) {
          logger.warn('External-object dry-run preview failed during tenant purge preview', {
            tenantId,
            classId: store.classId,
            moduleId: store.moduleId,
            err: error,
          })
          reportOperationalError(error, 'privacy.tenant_purge_external_preview_failed')
          pushUnresolved({
            code: 'external_owner_preview_failed',
            moduleId: store.moduleId,
            classId: store.classId,
            reason: 'Owning module failed to inspect external objects for purge.',
          })
        }

        // Check for non-terminal agent_orchestrator processes holding external storage keys that pruneExpired skips.
        if (
          store.classId === 'agent_orchestrator.runs'
          && liveInventory.liveTableSet.has('agent_run_artifacts')
          && liveInventory.liveTableSet.has('agent_runs')
          && liveInventory.liveTableSet.has('process_instances')
        ) {
          try {
            const activeRows = (await em
              .fork()
              .getConnection()
              .execute(
                `select count(*)::int as cnt
                 from only public.agent_run_artifacts a
                 join only public.agent_runs r on r.id = a.run_id
                 left join only public.process_instances p on p.id = r.process_instance_id
                 where a.tenant_id = ?
                   and (a.storage_key is not null or a.payload_storage_key is not null)
                   and (p.id is null or p.status not in ('completed', 'failed', 'cancelled', 'aborted', 'timed_out'))`,
                [tenantId],
              )) as Array<{ cnt?: number | string }>
            const activeCount = Math.max(0, Math.trunc(Number(activeRows[0]?.cnt ?? 0)))
            if (activeCount > 0) {
              pushUnresolved({
                code: 'external_objects_active_process',
                moduleId: store.moduleId,
                classId: store.classId,
                reason: 'Active or process-less agent runs still reference external objects that require owner cleanup first.',
              })
            }
          } catch {
            // Optional table schema mismatch ignored when module not active
          }
        }
      }
    }

    // Check search strategies readiness
    const searchService = resolveContainerOptional<SearchServiceLike>(container, 'searchService')
    const registeredStrategies =
      searchService && typeof searchService.getRegisteredStrategies === 'function'
        ? searchService.getRegisteredStrategies()
        : []
    const searchEntityIds = collectSearchEntityIds(container)

    if (searchService && registeredStrategies.includes('fulltext')) {
      const fulltextAvailable =
        typeof searchService.isStrategyAvailable === 'function'
          ? await searchService.isStrategyAvailable('fulltext').catch(() => false)
          : true
      if (!fulltextAvailable) {
        pushUnresolved({
          code: 'search_fulltext_unavailable',
          moduleId: 'search',
          reason: 'Configured fulltext search strategy is unavailable for tenant purge.',
        })
      }
    }

    const canApply = unresolvedStores.length === 0
    const tableNames = staticInventory.deletionOrder
      .filter((r) => liveInventory.liveTableSet.has(r.table))
      .map((r) => r.table)
    const outsideInventoryTableNames = liveInventory.outsideInventoryTables.map((r) => r.table)
    const externalStoreKeys = externalStores.map((s) => s.storeKey).sort((a, b) => a.localeCompare(b, 'en'))

    const policySnapshot: StoredTenantPurgePolicySnapshot = {
      tenantId,
      targetDeletedAt: targetDeletedAt.toISOString(),
      organizationIds,
      tableNames,
      outsideInventoryTables: outsideInventoryTableNames,
      externalStoreKeys,
    }

    const planDigest = computePlanDigest({
      kind: 'tenant_purge',
      ...policySnapshot,
      canApply,
    })

    return {
      staticInventory,
      liveInventory,
      externalStores,
      organizationIds,
      counts: {
        tables: tableCounts,
        outsideInventory: outsideInventoryCounts,
        files: {
          attachments: attachmentFileCount,
          dataExitParts: dataExitPartCount,
          externalClasses: externalClassesCounts,
        },
        search: {
          strategies: registeredStrategies,
          entityCount: searchEntityIds.length,
        },
        totalRows,
        totalFiles: attachmentFileCount + dataExitPartCount + totalExternalClassObjects,
      },
      unresolvedStores,
      canApply,
      planDigest,
      policySnapshot,
    }
  }

  const previewTenantPurge = async (input: {
    actor: DataExitSubjectActor
    tenantId: string
  }): Promise<TenantPurgePreviewResult> => {
    await assertTenantPurgeActorAuthorized(container, input.actor, input.tenantId)

    const marker = await loadTenantMarker(em, input.tenantId)
    if (!marker) {
      throw new PrivacyRequestError('not_found')
    }
    if (!marker.deletedAt) {
      throw new PrivacyRequestError('tenant_ineligible')
    }

    const evaluated = await evaluateTenantPurgePlan(input.tenantId, marker.deletedAt, {
      includeCounts: true,
    })
    const confirmationPhrase = buildTenantPurgeConfirmationPhrase(input.tenantId)
    const now = getNow()

    const issued = await issueGovernancePlan(em, {
      kind: 'tenant_purge',
      tenantId: input.tenantId,
      actor: input.actor,
      planDigest: evaluated.planDigest,
      policySnapshot: evaluated.policySnapshot,
      canApply: evaluated.canApply,
      targetDeletedAt: marker.deletedAt,
      confirmationPhrase,
      now,
      ttlMs: planTtlMs,
    })

    return {
      tenantId: input.tenantId,
      counts: evaluated.counts,
      unresolvedStores: evaluated.unresolvedStores,
      canApply: evaluated.canApply,
      planHash: issued.planHash,
      planDigest: issued.planDigest,
      expiresAt: issued.expiresAt.toISOString(),
      confirmationPhrase,
    }
  }

  const applyTenantPurge = async (input: {
    actor: DataExitSubjectActor
    tenantId: string
    planHash: string
    confirmationText: string
    triggerSource?: PrivacyOperationTriggerSource
  }): Promise<TenantPurgeApplyResult> => {
    await assertTenantPurgeActorAuthorized(container, input.actor, input.tenantId)

    const now = getNow()
    const operation = await consumePlanAndCreateOperation(em, {
      kind: 'tenant_purge',
      tenantId: input.tenantId,
      actor: input.actor,
      planHash: input.planHash,
      triggerSource: input.triggerSource ?? 'manual_api',
      initialCounts: emptyExecutionCounts(),
      now,
      verifyBeforeConsume: async (tx, plan) => {
        // Mutual exclusion with directory tenant restore/delete
        await acquireTenantLifecycleLock(tx, input.tenantId)

        const marker = await loadTenantMarker(tx, input.tenantId, { forUpdate: true })
        if (!marker) {
          throw new PrivacyRequestError('not_found')
        }
        if (!marker.deletedAt) {
          throw new PrivacyRequestError('tenant_ineligible')
        }
        if (
          !plan.targetDeletedAt
          || marker.deletedAt.getTime() !== plan.targetDeletedAt.getTime()
        ) {
          throw new PrivacyRequestError('plan_mismatch')
        }
        if (
          !plan.confirmationPhrase
          || !matchesConfirmationPhrase(plan.confirmationPhrase, input.confirmationText ?? '')
        ) {
          throw new PrivacyRequestError('confirmation_phrase_mismatch')
        }

        // Recheck material coverage, organizations (including archived), and inventory digest immediately before admission.
        const current = await evaluateTenantPurgePlan(input.tenantId, marker.deletedAt, {
          includeCounts: false,
        })
        if (!current.canApply) {
          throw new PrivacyRequestError('plan_blocked', undefined, 422, {
            unresolvedStores: current.unresolvedStores,
          })
        }
        if (current.planDigest !== plan.planDigest) {
          throw new PrivacyRequestError('plan_mismatch')
        }
      },
    })

    await enqueueJob({
      mode: 'operation',
      operationId: operation.id,
      tenantId: input.tenantId,
    })

    try {
      await emitPrivacyEvent(
        'privacy.tenant_purge.queued',
        {
          operationId: operation.id,
          tenantId: input.tenantId,
          triggerSource: operation.triggerSource,
          status: operation.status,
        },
        { persistent: false },
      )
    } catch (error) {
      logger.warn('Failed to emit privacy.tenant_purge.queued event', { err: error })
    }

    return {
      operationId: operation.id,
      status: operation.status,
    }
  }

  const deleteTableInBatches = async (
    tableName: string,
    predicateSql: string,
    predicateParams: unknown[],
    options: {
      batchLimit: number
      nullColumns?: readonly string[]
      onBatch?: (deletedInBatch: number) => Promise<boolean>
    },
  ): Promise<{ deleted: number; leaseLost: boolean }> => {
    const quotedTable = quoteSqlIdent(tableName)
    const safeBatchLimit = Math.max(1, Math.trunc(options.batchLimit))

    // Clear nullable self-ref or cycle-breaking columns on the tenant's rows before deleting.
    for (const col of options.nullColumns ?? []) {
      const quotedCol = quoteSqlIdent(col)
      await executeRawSql(
        em,
        `update only public.${quotedTable} set ${quotedCol} = null where (${predicateSql}) and ${quotedCol} is not null`,
        predicateParams,
      )
    }

    let totalDeleted = 0
    while (true) {
      const sql = `with batch as (
        select ctid from only public.${quotedTable} where ${predicateSql} limit ${safeBatchLimit}
      ), deleted as (
        delete from only public.${quotedTable} using batch where ${quotedTable}.ctid = batch.ctid returning 1
      ) select count(*)::int as cnt from deleted`
      const rows = await executeRawSql<{ cnt?: number | string }>(em, sql, predicateParams)
      const batchDeleted = Math.max(0, Math.trunc(Number(rows[0]?.cnt ?? 0)))
      totalDeleted += batchDeleted
      if (batchDeleted > 0 && options.onBatch) {
        const stillOwned = await options.onBatch(batchDeleted)
        if (!stillOwned) {
          return { deleted: totalDeleted, leaseLost: true }
        }
      }
      if (batchDeleted < safeBatchLimit) {
        break
      }
    }

    return { deleted: totalDeleted, leaseLost: false }
  }

  const executePurgeOperation = async (
    operationId: string,
    options: {
      batchLimit?: number
      leaseMs?: number
    } = {},
  ): Promise<ExecuteTenantPurgeResult> => {
    const batchLimit = options.batchLimit ?? defaultBatchLimit
    const leaseMs = options.leaseMs ?? defaultLeaseMs

    const claim = await claimOperationLease(em, operationId, {
      now: getNow(),
      leaseMs,
    })
    if (!claim.claimed) {
      return {
        executed: false,
        operationId,
        status: claim.operation?.status ?? null,
      }
    }

    const { leaseId, operation } = claim
    const tenantId = operation.tenantId
    const counts = hydrateExecutionCounts(operation.countsJson)
    const unresolvedStores: PrivacyUnresolvedStore[] = []
    const storedSnapshot = (operation.policySnapshotJson ?? null) as StoredTenantPurgePolicySnapshot | null

    try {
      // Pre-write gate under shared directory lifecycle lock: recheck tenant soft-delete marker!
      const preWriteCheck = await forkIsolatedEm(em).transactional(async (tx) => {
        await acquireTenantLifecycleLock(tx, tenantId)
        const marker = await loadTenantMarker(tx, tenantId, { forUpdate: true })
        return marker
      })

    if (!preWriteCheck) {
      // If tenant row is already gone and prior progress recorded deletion, finalize idempotently as completed;
      // otherwise fail closed so a bogus/never-existed tenant doesn't falsely report completed.
      const hadProgress = counts.totals.rowsDeleted > 0 || counts.totals.filesDeleted > 0
      const finalStatus: 'completed' | 'failed' = hadProgress ? 'completed' : 'failed'
      const finalUnresolved: PrivacyUnresolvedStore[] = hadProgress
        ? []
        : [{ code: 'not_found', reason: 'Target tenant record no longer exists.' }]
      await finalizeOperation(em, operationId, leaseId, {
        status: finalStatus,
        countsJson: counts,
        unresolvedStoresJson: finalUnresolved,
        lastErrorCode: finalUnresolved[0]?.code ?? null,
        now: getNow(),
      })
      return {
        executed: true,
        operationId,
        status: finalStatus,
        counts,
        unresolvedStores: finalUnresolved,
      }
    }

    if (!preWriteCheck.deletedAt) {
      const ineligible: PrivacyUnresolvedStore[] = [
        {
          code: 'tenant_ineligible',
          reason: 'Tenant is live (deleted_at is null) and cannot be purged.',
        },
      ]
      await finalizeOperation(em, operationId, leaseId, {
        status: 'failed',
        countsJson: counts,
        unresolvedStoresJson: ineligible,
        lastErrorCode: 'tenant_ineligible',
        now: getNow(),
      })
      return {
        executed: true,
        operationId,
        status: 'failed',
        counts,
        unresolvedStores: ineligible,
      }
    }

    const expectedDeletedAt = parseTimestamp(storedSnapshot?.targetDeletedAt)
    if (
      operation.attemptCount <= 1
      && expectedDeletedAt
      && preWriteCheck.deletedAt.getTime() !== expectedDeletedAt.getTime()
    ) {
      const mismatch: PrivacyUnresolvedStore[] = [
        {
          code: 'plan_mismatch',
          reason: 'Tenant soft-delete marker changed after preview.',
        },
      ]
      await finalizeOperation(em, operationId, leaseId, {
        status: 'failed',
        countsJson: counts,
        unresolvedStoresJson: mismatch,
        lastErrorCode: 'plan_mismatch',
        now: getNow(),
      })
      return {
        executed: true,
        operationId,
        status: 'failed',
        counts,
        unresolvedStores: mismatch,
      }
    }

    const staticInventory = getStaticInventory()
    const liveInventory = await getLiveInventory(staticInventory)
    const externalStores = discoverExternalStoreInventory(deps.getModules ? deps.getModules() : undefined)

    // Snapshot all org IDs (including archived) into policySnapshot so retries never lose them.
    const liveOrgIds = await loadAllTenantOrganizationIds(em, tenantId)
    const mergedOrgIds = Array.from(
      new Set([...(storedSnapshot?.organizationIds ?? []), ...liveOrgIds]),
    ).sort((a, b) => a.localeCompare(b, 'en'))

    const updatedSnapshot: StoredTenantPurgePolicySnapshot = {
      tenantId,
      targetDeletedAt: preWriteCheck.deletedAt.toISOString(),
      organizationIds: mergedOrgIds,
      tableNames: storedSnapshot?.tableNames ?? [],
      outsideInventoryTables: storedSnapshot?.outsideInventoryTables ?? [],
      externalStoreKeys: storedSnapshot?.externalStoreKeys ?? [],
    }

    const checkpoint = async (lastErrorCode?: string | null): Promise<boolean> => {
      recomputeExecutionTotals(counts)
      return renewOperationLease(em, operationId, leaseId, {
        countsJson: counts,
        unresolvedStoresJson: unresolvedStores,
        policySnapshotJson: updatedSnapshot,
        lastErrorCode: lastErrorCode ?? unresolvedStores[0]?.code ?? null,
        now: getNow(),
        leaseMs,
      })
    }

    if (!(await checkpoint())) {
      return { executed: true, operationId, status: 'running', leaseLost: true }
    }

    // Fail closed if snapshot or live inventory contains unmapped tables or unmapped external stores.
    for (const unmapped of staticInventory.unmappedTables) {
      unresolvedStores.push({
        code: 'unmapped_table',
        moduleId: unmapped.moduleId,
        classId: unmapped.table,
        reason: unmapped.reason,
      })
    }
    for (const unmappedLive of liveInventory.unmappedLiveTables) {
      unresolvedStores.push({
        code: 'unmapped_live_table',
        classId: unmappedLive.table,
        reason: unmappedLive.reason,
      })
    }
    for (const store of externalStores) {
      if (store.kind === 'unmapped') {
        unresolvedStores.push({
          code: 'unmapped_external_store',
          moduleId: store.moduleId,
          classId: store.classId,
          reason: store.reason,
        })
      }
    }

    if (unresolvedStores.length > 0) {
      recomputeExecutionTotals(counts)
      await finalizeOperation(em, operationId, leaseId, {
        status: 'incomplete',
        countsJson: counts,
        unresolvedStoresJson: unresolvedStores,
        lastErrorCode: unresolvedStores[0].code,
        now: getNow(),
      })
      return {
        executed: true,
        operationId,
        status: 'incomplete',
        counts,
        unresolvedStores,
      }
    }

    // =========================================================================
    // STEP 1: Files & external objects (acknowledged cleanup before row delete)
    // =========================================================================

    // 1a. Attachments stored objects
    if (liveInventory.liveTableSet.has('attachments')) {
      const driverFactory = resolveContainerOptional<StorageDriverFactoryLike>(container, 'storageDriverFactory')
      let lastAttachmentId: string | null = null
      type AttachmentScanRow = {
        id: string
        partitionCode: string
        storagePath: string | null
        storageDriver?: string | null
        organizationId?: string | null
      }
      while (true) {
        const currentCursor: string | null = lastAttachmentId
        const rows: AttachmentScanRow[] = await executeRawSql<AttachmentScanRow>(
          em,
          currentCursor
            ? `select id, partition_code as "partitionCode", storage_path as "storagePath",
                      storage_driver as "storageDriver", organization_id as "organizationId"
               from only public.attachments
               where tenant_id = ? and id > ?
               order by id asc
               limit ${ATTACHMENT_SCAN_BATCH_SIZE}`
            : `select id, partition_code as "partitionCode", storage_path as "storagePath",
                      storage_driver as "storageDriver", organization_id as "organizationId"
               from only public.attachments
               where tenant_id = ?
               order by id asc
               limit ${ATTACHMENT_SCAN_BATCH_SIZE}`,
          currentCursor ? [tenantId, currentCursor] : [tenantId],
        )

        if (rows.length === 0) break

        for (const row of rows) {
          lastAttachmentId = row.id
          try {
            const storagePath = typeof row.storagePath === 'string' ? row.storagePath.trim() : ''
            if (storagePath) {
              // Cross-tenant safety: never unlink a storage object still referenced by another tenant.
              const sharedRefs = (await em
                .fork()
                .getConnection()
                .execute(
                  `select 1 as hit from only public.attachments where partition_code = ? and storage_path = ? and tenant_id <> ? limit 1`,
                  [row.partitionCode, storagePath, tenantId],
                )) as Array<{ hit?: number }>

              if (sharedRefs.length === 0) {
                if (!driverFactory || typeof driverFactory.resolveForPartition !== 'function') {
                  throw new Error('[internal] storageDriverFactory unavailable')
                }
                const driver =
                  row.storageDriver === 'legacyPublic' && typeof driverFactory.resolveForAttachment === 'function'
                    ? driverFactory.resolveForAttachment('legacyPublic')
                    : await driverFactory.resolveForPartition(
                        row.partitionCode,
                        row.organizationId ? { tenantId, organizationId: row.organizationId } : undefined,
                      )
                if (typeof driver.deleteStrict === 'function') {
                  await driver.deleteStrict(row.partitionCode, storagePath)
                } else {
                  await driver.delete(row.partitionCode, storagePath)
                }
              }
            }

            await clearThumbnailCache(row.partitionCode, row.id)

            // Only delete the DB row AFTER external object deletion was acknowledged!
            await em
              .fork()
              .getConnection()
              .execute('delete from only public.attachments where id = ? and tenant_id = ?', [row.id, tenantId])
            counts.files.attachmentsDeleted += 1
            counts.tables.attachments = (counts.tables.attachments ?? 0) + 1
          } catch (error) {
            counts.files.attachmentsFailed += 1
            logger.warn('Failed to delete attachment stored object during tenant purge', {
              operationId,
              tenantId,
              attachmentId: row.id,
              partitionCode: row.partitionCode,
              err: error,
            })
            reportOperationalError(error, 'privacy.tenant_purge_attachment_delete_failed')
            if (!unresolvedStores.some((item) => item.code === 'attachment_storage_delete_failed' && item.classId === row.partitionCode)) {
              unresolvedStores.push({
                code: 'attachment_storage_delete_failed',
                moduleId: 'attachments',
                classId: row.partitionCode,
                reason: 'One or more attachment objects failed acknowledged storage deletion; rows retained for retry.',
              })
            }
          }
        }

        if (!(await checkpoint())) {
          return { executed: true, operationId, status: 'running', leaseLost: true }
        }
        if (rows.length < ATTACHMENT_SCAN_BATCH_SIZE) break
      }
    }

    // 1b. Data Exit archive parts stored outside PostgreSQL
    if (liveInventory.liveTableSet.has('data_exit_parts') && liveInventory.liveTableSet.has('data_exit_runs')) {
      const driverFactory = resolveContainerOptional<StorageDriverFactoryLike>(container, 'storageDriverFactory')
      const partRows = (await em
        .fork()
        .getConnection()
        .execute(
          `select p.id, p.storage_key as "storageKey", r.organization_id as "organizationId"
           from only public.data_exit_parts p
           join only public.data_exit_runs r on r.id = p.run_id
           where r.tenant_id = ? and p.storage_key is not null and length(trim(p.storage_key)) > 0
           order by p.id asc`,
          [tenantId],
        )) as Array<{ id: string; storageKey: string; organizationId?: string | null }>

      for (const part of partRows) {
        try {
          if (!driverFactory || typeof driverFactory.resolveForPartition !== 'function') {
            throw new Error('[internal] storageDriverFactory unavailable')
          }
          const driver = await driverFactory.resolveForPartition(
            DATA_EXIT_STORAGE_PARTITION,
            part.organizationId ? { tenantId, organizationId: part.organizationId } : undefined,
          )
          if (typeof driver.deleteStrict === 'function') {
            await driver.deleteStrict(DATA_EXIT_STORAGE_PARTITION, part.storageKey)
          } else {
            await driver.delete(DATA_EXIT_STORAGE_PARTITION, part.storageKey)
          }
          await em.fork().getConnection().execute('delete from only public.data_exit_parts where id = ?', [part.id])
          counts.files.dataExitPartsDeleted += 1
          counts.tables.data_exit_parts = (counts.tables.data_exit_parts ?? 0) + 1
        } catch (error) {
          counts.files.dataExitPartsFailed += 1
          logger.warn('Failed to delete Data Exit archive part during tenant purge', {
            operationId,
            tenantId,
            partId: part.id,
            err: error,
          })
          reportOperationalError(error, 'privacy.tenant_purge_data_exit_part_failed')
          if (!unresolvedStores.some((item) => item.code === 'data_exit_storage_delete_failed')) {
            unresolvedStores.push({
              code: 'data_exit_storage_delete_failed',
              moduleId: 'data_exit',
              reason: 'One or more Data Exit archive parts failed acknowledged storage deletion.',
            })
          }
        }
      }
      if (partRows.length > 0 && !(await checkpoint())) {
        return { executed: true, operationId, status: 'running', leaseLost: true }
      }
    }

    // 1c. Module-owned external objects via pruneExpired(scope, purgeTime)
    const purgeTime = new Date(getNow().getTime() + 60_000)
    for (const store of externalStores) {
      if (store.kind !== 'owner_prune_expired' || !store.classId || !store.handler) continue
      const handler = resolveContainerOptional<PrivacyHandler>(container, store.handler)
      if (!handler || typeof handler.pruneExpired !== 'function') {
        unresolvedStores.push({
          code: 'external_owner_unavailable',
          moduleId: store.moduleId,
          classId: store.classId,
          reason: 'Owning module external-object pruner is not registered.',
        })
        continue
      }

      let totalClassDeleted = counts.files.externalClassesDeleted[store.classId] ?? 0
      try {
        while (true) {
          const result = await handler.pruneExpired({ tenantId }, purgeTime, {
            dryRun: false,
            limit: PRIVACY_RETENTION_BATCH_LIMIT,
          })
          const mutated = Math.max(0, Math.trunc((result.deleted ?? 0) + (result.anonymized ?? 0)))
          totalClassDeleted += mutated
          counts.files.externalClassesDeleted[store.classId] = totalClassDeleted
          if (!(await checkpoint())) {
            return { executed: true, operationId, status: 'running', leaseLost: true }
          }
          if (result.done) break
          if (mutated === 0) {
            unresolvedStores.push({
              code: 'external_owner_no_progress',
              moduleId: store.moduleId,
              classId: store.classId,
              reason: 'Owning module external-object pruner reported remaining work with zero mutations.',
            })
            break
          }
        }
      } catch (error) {
        logger.warn('Failed to prune external objects for class during tenant purge', {
          operationId,
          tenantId,
          classId: store.classId,
          moduleId: store.moduleId,
          err: error,
        })
        reportOperationalError(error, 'privacy.tenant_purge_external_owner_failed')
        unresolvedStores.push({
          code: 'external_owner_prune_failed',
          moduleId: store.moduleId,
          classId: store.classId,
          reason: 'Owning module failed while deleting external objects.',
        })
      }

      // Verify zero unpruned agent_run_artifacts referencing external storage remain.
      if (store.classId === 'agent_orchestrator.runs' && liveInventory.liveTableSet.has('agent_run_artifacts')) {
        try {
          const remaining = (await em
            .fork()
            .getConnection()
            .execute(
              `select count(*)::int as cnt from only public.agent_run_artifacts
               where tenant_id = ? and (storage_key is not null or payload_storage_key is not null)`,
              [tenantId],
            )) as Array<{ cnt?: number | string }>
          if (Number(remaining[0]?.cnt ?? 0) > 0) {
            unresolvedStores.push({
              code: 'external_objects_remaining',
              moduleId: store.moduleId,
              classId: store.classId,
              reason: 'External agent artifact objects still remain after owner pruneExpired.',
            })
          }
        } catch {
          // Ignore if column shape differs
        }
      }
    }

    // =========================================================================
    // STEP 2: Search (purge every registered entityId + fulltext clearIndex)
    // =========================================================================
    const searchService = resolveContainerOptional<SearchServiceLike>(container, 'searchService')
    if (searchService && typeof searchService.purge === 'function') {
      const entityIds = collectSearchEntityIds(container)
      const registeredStrategies =
        typeof searchService.getRegisteredStrategies === 'function'
          ? searchService.getRegisteredStrategies()
          : []

      if (registeredStrategies.includes('fulltext')) {
        const available =
          typeof searchService.isStrategyAvailable === 'function'
            ? await searchService.isStrategyAvailable('fulltext').catch(() => false)
            : true
        if (!available) {
          unresolvedStores.push({
            code: 'search_fulltext_unavailable',
            moduleId: 'search',
            reason: 'Configured fulltext search strategy is unavailable during tenant purge.',
          })
        }
      }

      for (const entityId of entityIds) {
        try {
          await searchService.purge(entityId, tenantId)
          counts.search.entitiesPurged += 1
        } catch (error) {
          logger.warn('Search purge failed for entity during tenant purge', {
            operationId,
            tenantId,
            entityId,
            err: error,
          })
          reportOperationalError(error, 'privacy.tenant_purge_search_failed')
          if (!unresolvedStores.some((item) => item.code === 'search_purge_failed' && item.classId === entityId)) {
            unresolvedStores.push({
              code: 'search_purge_failed',
              moduleId: 'search',
              classId: entityId,
              reason: 'Failed to purge entity documents from search index.',
            })
          }
        }
      }

      const fulltext =
        typeof searchService.getStrategy === 'function' ? searchService.getStrategy('fulltext') : undefined
      if (fulltext && typeof fulltext.clearIndex === 'function') {
        try {
          await fulltext.clearIndex(tenantId)
          counts.search.fulltextCleared = true
        } catch (error) {
          logger.warn('Fulltext clearIndex failed during tenant purge', {
            operationId,
            tenantId,
            err: error,
          })
          reportOperationalError(error, 'privacy.tenant_purge_fulltext_clear_failed')
          unresolvedStores.push({
            code: 'search_fulltext_clear_failed',
            moduleId: 'search',
            reason: 'Failed to clear fulltext tenant index.',
          })
        }
      }

      if (!(await checkpoint())) {
        return { executed: true, operationId, status: 'running', leaseLost: true }
      }
    }

    // Fail closed BEFORE deleting DB rows or `tenants` if ANY external object or search cleanup failed!
    // Retaining the DB rows preserves pointers so retry/reconciliation can complete acknowledged cleanup.
    if (unresolvedStores.length > 0) {
      recomputeExecutionTotals(counts)
      const finalized = await finalizeOperation(em, operationId, leaseId, {
        status: 'incomplete',
        countsJson: counts,
        unresolvedStoresJson: unresolvedStores,
        lastErrorCode: unresolvedStores[0].code,
        now: getNow(),
      })
      if (!finalized) {
        return { executed: true, operationId, status: 'running', leaseLost: true }
      }
      try {
        await emitPrivacyEvent(
          'privacy.tenant_purge.incomplete',
          {
            operationId,
            tenantId,
            status: 'incomplete',
            totals: counts.totals,
            unresolvedStoreCodes: unresolvedStores.map((item) => item.code),
          },
          { persistent: false },
        )
      } catch (error) {
        logger.warn('Failed to emit privacy.tenant_purge.incomplete event', { err: error })
      }
      return {
        executed: true,
        operationId,
        status: 'incomplete',
        counts,
        unresolvedStores,
      }
    }

    // =========================================================================
    // STEP 3: Database rows (children before parents, batches of 1000, tenants last)
    // =========================================================================
    const deleteCtx = {
      tenantId,
      organizationIds: mergedOrgIds,
      liveTableSet: liveInventory.liveTableSet,
    }

    for (const rule of staticInventory.deletionOrder) {
      if (rule.kind === 'tenant_root') continue // `tenants` goes strictly last (after outside_inventory too)
      if (!liveInventory.liveTableSet.has(rule.table)) continue
      const predicate = buildTenantScopedPredicate(rule, staticInventory.tables, deleteCtx)
      if (predicate.empty) continue

      const nullCols = [
        ...(rule.selfRefNullColumns ?? []),
        ...(rule.cycleBreakNullColumns ?? []),
      ]

      try {
        const res = await deleteTableInBatches(rule.table, predicate.sql, predicate.params, {
          batchLimit,
          nullColumns: nullCols,
          onBatch: async (batchDeleted) => {
            counts.tables[rule.table] = (counts.tables[rule.table] ?? 0) + batchDeleted
            return checkpoint()
          },
        })
        if (res.leaseLost) {
          return { executed: true, operationId, status: 'running', leaseLost: true }
        }
        if (!(rule.table in counts.tables)) {
          counts.tables[rule.table] = 0
        }
      } catch (error) {
        logger.warn('Failed to purge database table during tenant purge', {
          operationId,
          tenantId,
          table: rule.table,
          err: error,
        })
        reportOperationalError(error, 'privacy.tenant_purge_table_delete_failed')
        unresolvedStores.push({
          code: 'table_delete_failed',
          moduleId: rule.moduleId,
          classId: rule.table,
          reason: 'Database row deletion failed for this table.',
        })
        break
      }
    }

    // Purge `outside_inventory` tables (e.g. pgvector `vector_search`) before deleting `tenants`
    if (unresolvedStores.length === 0) {
      for (const rule of liveInventory.outsideInventoryTables) {
        const predicate = buildTenantScopedPredicate(rule, staticInventory.tables, deleteCtx)
        if (predicate.empty) continue
        try {
          const res = await deleteTableInBatches(rule.table, predicate.sql, predicate.params, {
            batchLimit,
            onBatch: async (batchDeleted) => {
              counts.outsideInventory[rule.table] = (counts.outsideInventory[rule.table] ?? 0) + batchDeleted
              return checkpoint()
            },
          })
          if (res.leaseLost) {
            return { executed: true, operationId, status: 'running', leaseLost: true }
          }
          if (!(rule.table in counts.outsideInventory)) {
            counts.outsideInventory[rule.table] = 0
          }
        } catch (error) {
          logger.warn('Failed to purge outside-inventory table during tenant purge', {
            operationId,
            tenantId,
            table: rule.table,
            err: error,
          })
          reportOperationalError(error, 'privacy.tenant_purge_outside_inventory_failed')
          unresolvedStores.push({
            code: 'outside_inventory_delete_failed',
            classId: rule.table,
            reason: 'Database row deletion failed for outside-inventory table.',
          })
          break
        }
      }
    }

    // Delete `tenants` strictly LAST under the shared directory lifecycle lock!
    if (unresolvedStores.length === 0 && liveInventory.liveTableSet.has('tenants')) {
      try {
        const deletedTenantRows = await forkIsolatedEm(em).transactional(async (tx) => {
          await acquireTenantLifecycleLock(tx, tenantId)
          const rows = await executeRawSql<{ cnt?: number | string }>(
            tx,
            'with d as (delete from only public.tenants where id = ? and deleted_at is not null returning 1) select count(*)::int as cnt from d',
            [tenantId],
            { inTransaction: true },
          )
          return Math.max(0, Math.trunc(Number(rows[0]?.cnt ?? 0)))
        })
        counts.tables.tenants = (counts.tables.tenants ?? 0) + deletedTenantRows
      } catch (error) {
        logger.warn('Failed to delete tenant root row during tenant purge', {
          operationId,
          tenantId,
          err: error,
        })
        reportOperationalError(error, 'privacy.tenant_purge_root_delete_failed')
        unresolvedStores.push({
          code: 'tenant_root_delete_failed',
          moduleId: 'directory',
          classId: 'tenants',
          reason: 'Failed to delete root tenants row.',
        })
      }
    }

    recomputeExecutionTotals(counts)
    const finalStatus: 'completed' | 'incomplete' = unresolvedStores.length === 0 ? 'completed' : 'incomplete'
    const lastErrorCode = unresolvedStores[0]?.code ?? null

    if (!(await checkpoint(lastErrorCode))) {
      return { executed: true, operationId, status: 'running', leaseLost: true }
    }

    // =========================================================================
    // STEP 4: Retained instance-level action-log entry (tenantId: null)
    // =========================================================================
    if (finalStatus === 'completed') {
      await recordTenantPurgeAuditLog(container, {
        purgedTenantId: tenantId,
        actorUserId: operation.actorUserId ?? null,
        operationId,
        triggerSource: operation.triggerSource,
        status: finalStatus,
        counts,
        unresolvedStores,
      })
    }

    const finalized = await finalizeOperation(em, operationId, leaseId, {
      status: finalStatus,
      countsJson: counts,
      unresolvedStoresJson: unresolvedStores,
      lastErrorCode,
      now: getNow(),
    })
    if (!finalized) {
      return { executed: true, operationId, status: 'running', leaseLost: true }
    }

    try {
      await emitPrivacyEvent(
        finalStatus === 'completed' ? 'privacy.tenant_purge.completed' : 'privacy.tenant_purge.incomplete',
        {
          operationId,
          tenantId,
          status: finalStatus,
          totals: counts.totals,
          unresolvedStoreCodes: unresolvedStores.map((item) => item.code),
        },
        { persistent: false },
      )
    } catch (error) {
      logger.warn('Failed to emit privacy tenant purge completion event', { err: error })
    }

    return {
      executed: true,
      operationId,
      status: finalStatus,
      counts,
      unresolvedStores,
    }
    } catch (error) {
      logger.error('Unexpected error during tenant purge execution', {
        operationId,
        tenantId,
        err: error,
      })
      reportOperationalError(error, 'privacy.tenant_purge_unexpected_error')
      unresolvedStores.push({
        code: 'unexpected_error',
        reason: 'Unexpected internal error during tenant purge execution.',
      })
      recomputeExecutionTotals(counts)
      await finalizeOperation(em, operationId, leaseId, {
        status: 'incomplete',
        countsJson: counts,
        unresolvedStoresJson: unresolvedStores,
        lastErrorCode: 'unexpected_error',
        now: getNow(),
      }).catch(() => null)
      return {
        executed: true,
        operationId,
        status: 'incomplete',
        counts,
        unresolvedStores,
      }
    }
  }

  const reconcilePurgeOperations = async (
    options: {
      batchLimit?: number
      leaseMs?: number
    } = {},
  ): Promise<ReconcileTenantPurgeResult> => {
    const now = getNow()
    try {
      await expireStalePlans(em, now)
    } catch (error) {
      logger.warn('Failed to expire stale privacy governance plans during purge reconciliation', {
        err: error,
      })
      reportOperationalError(error, 'privacy.tenant_purge_expire_plans_failed')
    }

    const operations: Array<{ tenantId: string; operationId: string; status: PrivacyOperationStatus | null }> = []
    let reclaimedOperations = 0

    const reclaimable = await listReclaimableOperations(em, 'tenant_purge', { now })
    for (const op of reclaimable) {
      const outcome = await executePurgeOperation(op.id, options)
      if (outcome.executed) {
        reclaimedOperations += 1
        operations.push({ tenantId: op.tenantId, operationId: op.id, status: outcome.status })
      }
    }

    return {
      reclaimedOperations,
      operations,
    }
  }

  return {
    previewTenantPurge,
    applyTenantPurge,
    executePurgeOperation,
    reconcilePurgeOperations,
  }
}
