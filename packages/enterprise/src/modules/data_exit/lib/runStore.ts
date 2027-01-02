import { randomUUID } from 'node:crypto'
import { LockMode, type EntityManager } from '@mikro-orm/postgresql'
import type { DataExitProfile } from '@open-mercato/shared/modules/data-exit'
import type { PrivacyEraseMode, PrivacyEraseReceiptTransaction, PrivacyHardDeletePolicy } from '@open-mercato/shared/modules/privacy'
import {
  DataExitPart,
  DataExitPartFile,
  DataExitRun,
  DataExitRunItem,
  type DataExitErasureCheckpoint,
  type DataExitErasureReport,
  type DataExitRunKind,
  type DataExitSubjectRequest,
} from '../data/entities'
import { resolveDataExitConfig, retentionExpiry } from './config'
import type { DataExitGdprReturnSummary } from './gdprReturn'
import {
  DATA_EXIT_ACTIVE_ERASURE_STATUSES,
  DATA_EXIT_ACTIVE_STATUSES,
  isErasureRunKind,
  type DataExitErasureReasonCode,
  type DataExitErasureRejectReason,
  type DataExitRunStatus,
} from './constants'
import type { ManifestFileChunk, ManifestPartRef } from './manifest'
import type { DataExitPlan } from './planner'
import type { ExecutorCheckpoint, ExecutorItemState } from './runExecutor'
import type { ErasureItemExecutionState } from './subjectErasureExecutor'
import { DataExitError } from './tableJsonExporter'
import type { SealedPart } from './zipPartWriter'
import { partFileName } from './zipPartWriter'

export type CreateRunInput = {
  tenantId: string
  organizationId: string | null
  kind?: DataExitRunKind
  profile?: DataExitProfile
  subjectRequest?: DataExitSubjectRequest | null
  originKey?: string | null
  originRef?: Record<string, unknown> | null
  mode: 'encrypted' | 'plain'
  includeFiles: boolean
  archivePassword?: string | null
  partSizeBytes: number
  moduleIds: string[] | null
  scheduledFor: Date | null
  requestedByUserId: string | null
  now?: Date
}

type StoredItemCursor = {
  value: unknown
  chunkIndex: number
  files: ManifestFileChunk[]
}

function isStoredItemCursor(value: unknown): value is StoredItemCursor {
  return Boolean(value) && typeof value === 'object' && 'chunkIndex' in (value as object) && 'files' in (value as object)
}

export async function createOrFindRunByOriginKey(
  em: EntityManager,
  input: CreateRunInput,
): Promise<{ run: DataExitRun; created: boolean }> {
  const now = input.now ?? new Date()
  const kind: DataExitRunKind = input.kind ?? 'scope'
  return em.transactional(async (tx) => {
    await tx.execute('select pg_advisory_xact_lock(hashtext(?))', [`data_exit:${input.tenantId}:${kind}`])
    if (input.originKey) {
      const existing = await tx.findOne(DataExitRun, {
        tenantId: input.tenantId,
        originKey: input.originKey,
        deletedAt: null,
      })
      if (existing) return { run: existing, created: false }
    }
    const active = await tx.count(DataExitRun, {
      tenantId: input.tenantId,
      organizationId: input.organizationId,
      kind,
      status: { $in: [...DATA_EXIT_ACTIVE_STATUSES] },
      deletedAt: null,
    })
    if (active > 0) throw new DataExitError('run_limit')
    const scheduled = input.scheduledFor !== null && input.scheduledFor.getTime() > now.getTime()
    const profile: DataExitProfile = kind === 'scope' && input.profile === 'gdpr_return' ? 'gdpr_return' : 'standard'
    const run = tx.create(DataExitRun, {
      tenantId: input.tenantId,
      organizationId: input.organizationId,
      kind,
      subjectRequest: kind === 'subject' ? (input.subjectRequest ?? null) : null,
      originKey: input.originKey ?? null,
      originRef: input.originRef ?? null,
      mode: kind === 'subject' || profile === 'gdpr_return' ? 'plain' : input.mode,
      includeFiles: input.includeFiles,
      archiveEncrypted: Boolean(input.archivePassword && input.archivePassword.length > 0),
      archivePassword: input.archivePassword && input.archivePassword.length > 0 ? input.archivePassword : null,
      partSizeBytes: String(input.partSizeBytes),
      moduleIds: input.moduleIds,
      status: scheduled ? 'scheduled' : 'queued',
      scheduledFor: scheduled ? input.scheduledFor : null,
      requestedByUserId: input.requestedByUserId,
      totals: { records: 0, files: 0, bytes: 0, parts: 0 },
      ...(profile === 'gdpr_return' ? { checkpoint: { failedFiles: [], profile: 'gdpr_return' } } : {}),
      resumable: false,
      attempt: 0,
      cancelRequested: false,
    })
    tx.persist(run)
    await tx.flush()
    return { run, created: true }
  })
}

export async function createRunRecord(em: EntityManager, input: CreateRunInput): Promise<DataExitRun> {
  const { run } = await createOrFindRunByOriginKey(em, input)
  return run
}

export async function findRun(em: EntityManager, runId: string): Promise<DataExitRun | null> {
  return em.fork().findOne(DataExitRun, { id: runId, deletedAt: null })
}

export async function findRunByOriginKey(
  em: EntityManager,
  tenantId: string,
  originKey: string,
): Promise<DataExitRun | null> {
  return em.fork().findOne(DataExitRun, { tenantId, originKey, deletedAt: null })
}

export async function ensureRunItems(
  em: EntityManager,
  run: DataExitRun,
  plan: { items: ReadonlyArray<{ moduleId: string; strategyId: string; format: string }> },
): Promise<void> {
  const existing = await em.find(DataExitRunItem, { runId: run.id, deletedAt: null })
  const known = new Set(existing.map((item) => item.strategyId))
  let created = false
  plan.items.forEach((item, position) => {
    if (known.has(item.strategyId)) return
    em.persist(
      em.create(DataExitRunItem, {
        runId: run.id,
        moduleId: item.moduleId,
        strategyId: item.strategyId,
        format: item.format,
        position,
        status: 'queued',
        recordsDone: '0',
        bytesDone: '0',
        filesDone: 0,
        cursor: null,
        restarted: false,
      }),
    )
    created = true
  })
  if (created) await em.flush()
}

function toItemState(item: DataExitRunItem): ExecutorItemState {
  const stored = isStoredItemCursor(item.cursor) ? item.cursor : null
  const status: ExecutorItemState['status'] = item.status === 'incomplete' ? 'failed' : item.status
  return {
    moduleId: item.moduleId,
    strategyId: item.strategyId,
    format: item.format,
    status,
    cursor: stored ? stored.value : null,
    recordsDone: Number(item.recordsDone),
    bytesDone: Number(item.bytesDone),
    filesDone: item.filesDone,
    chunkIndex: stored ? stored.chunkIndex : 0,
    restarted: item.restarted,
    errorCode: item.errorCode ?? null,
    files: stored ? stored.files : [],
  }
}

function partRef(part: DataExitPart): ManifestPartRef {
  return {
    seq: part.seq,
    file: partFileName(part.seq),
    sizeBytes: Number(part.sizeBytes),
    sha256: part.sha256,
    oversize: part.oversize,
  }
}

export async function loadCheckpoint(em: EntityManager, run: DataExitRun): Promise<ExecutorCheckpoint | null> {
  const parts = await em.find(DataExitPart, { runId: run.id, deletedAt: null }, { orderBy: { seq: 'asc' } })
  if (parts.length === 0) return null
  const items = await em.find(DataExitRunItem, { runId: run.id, deletedAt: null }, { orderBy: { position: 'asc' } })
  const files = await em.find(DataExitPartFile, { runId: run.id, deletedAt: null }, { fields: ['attachmentId'] })
  const gdpr = run.checkpoint?.gdprReturn
  return {
    partSeq: parts[parts.length - 1].seq,
    items: items.map(toItemState),
    writtenAttachmentIds: files.map((file) => file.attachmentId),
    pendingAttachmentIds: run.checkpoint?.pendingAttachmentIds ?? [],
    failedFiles: run.checkpoint?.failedFiles ?? [],
    parts: parts.map(partRef),
    startedAt: (run.startedAt ?? run.createdAt).toISOString(),
    ...(gdpr
      ? {
          writtenExternalObjectKeys: gdpr.writtenExternalObjectKeys ?? [],
          completedExternalSources: gdpr.completedExternalSources ?? [],
          externalObjectResults: gdpr.externalObjectResults ?? [],
          runtimeUnresolvedSources: gdpr.runtimeUnresolvedSources ?? [],
          runtimeOmittedColumns: gdpr.runtimeOmittedColumns,
          runtimeOmittedNestedPaths: gdpr.runtimeOmittedNestedPaths,
        }
      : {}),
  }
}

function applyItemState(row: DataExitRunItem, state: ExecutorItemState): void {
  row.status = state.status
  row.recordsDone = String(state.recordsDone)
  row.bytesDone = String(state.bytesDone)
  row.filesDone = state.filesDone
  row.restarted = state.restarted
  row.errorCode = state.errorCode
  row.cursor = { value: state.cursor, chunkIndex: state.chunkIndex, files: state.files } satisfies StoredItemCursor
}

async function writeItemStates(em: EntityManager, runId: string, states: readonly ExecutorItemState[]): Promise<void> {
  const rows = await em.find(DataExitRunItem, { runId, deletedAt: null })
  const byStrategy = new Map(rows.map((row) => [row.strategyId, row]))
  states.forEach((state, position) => {
    const row = byStrategy.get(state.strategyId)
    if (row) {
      applyItemState(row, state)
      return
    }
    const created = em.create(DataExitRunItem, {
      runId,
      moduleId: state.moduleId,
      strategyId: state.strategyId,
      format: state.format,
      position,
      status: state.status,
      recordsDone: '0',
      bytesDone: '0',
      filesDone: 0,
      restarted: false,
    })
    applyItemState(created, state)
    em.persist(created)
  })
}

export function totalsOf(states: readonly ExecutorItemState[], parts: number) {
  return {
    records: states.reduce((sum, state) => sum + state.recordsDone, 0),
    files: states.reduce((sum, state) => sum + state.filesDone, 0),
    bytes: states.reduce((sum, state) => sum + state.bytesDone, 0),
    parts,
  }
}

export const DATA_EXIT_LEASE_LOST = 'lease_lost'

export function isLeaseLost(error: unknown): boolean {
  return error instanceof DataExitError && error.code === DATA_EXIT_LEASE_LOST
}

async function loadLeasedRun(tx: EntityManager, runId: string, leaseId: string | null | undefined): Promise<DataExitRun> {
  const run = await tx.findOneOrFail(DataExitRun, { id: runId }, { lockMode: LockMode.PESSIMISTIC_WRITE })
  if (leaseId && run.leaseId !== leaseId) throw new DataExitError(DATA_EXIT_LEASE_LOST)
  return run
}

function pendingUploads(run: DataExitRun): string[] {
  return run.checkpoint?.pendingPartUploads ?? []
}

async function lockPartUpload(tx: EntityManager, storageKey: string): Promise<void> {
  await tx.execute('select pg_advisory_xact_lock(hashtextextended(?, 0))', [`data_exit:part:${storageKey}`])
}

export async function registerPartUpload(em: EntityManager, runId: string, storageKey: string, leaseId: string): Promise<void> {
  await em.fork().transactional(async (tx) => {
    const run = await loadLeasedRun(tx, runId, leaseId)
    if (run.status !== 'running') throw new DataExitError(DATA_EXIT_LEASE_LOST)
    run.checkpoint = {
      failedFiles: [],
      ...run.checkpoint,
      pendingPartUploads: [...pendingUploads(run), storageKey],
    }
    await tx.flush()
  })
}

export async function deletePendingPartUpload(
  em: EntityManager,
  runId: string,
  storageKey: string,
  remove: () => Promise<void>,
): Promise<boolean> {
  return em.fork().transactional(async (tx) => {
    await lockPartUpload(tx, storageKey)
    const run = await tx.findOneOrFail(DataExitRun, { id: runId }, { lockMode: LockMode.PESSIMISTIC_WRITE })
    if (!pendingUploads(run).includes(storageKey)) return false
    await tx.execute('set local idle_in_transaction_session_timeout = 0')
    await remove()
    run.checkpoint = { failedFiles: [], ...run.checkpoint, pendingPartUploads: pendingUploads(run).filter((key) => key !== storageKey) }
    await tx.flush()
    return true
  })
}

export async function deleteSealedPart(
  em: EntityManager,
  part: Pick<DataExitPart, 'id' | 'runId' | 'storageKey'>,
  now: Date,
  remove: () => Promise<void>,
): Promise<boolean> {
  return em.fork().transactional(async (tx) => {
    await lockPartUpload(tx, part.storageKey)
    const current = await tx.findOne(DataExitPart, {
      id: part.id,
      runId: part.runId,
      storageKey: part.storageKey,
      deletedAt: null,
    })
    if (!current) return false
    await tx.execute('set local idle_in_transaction_session_timeout = 0')
    await remove()
    current.deletedAt = now
    await tx.nativeDelete(DataExitPartFile, { runId: part.runId, partSeq: current.seq })
    await tx.flush()
    return true
  })
}

export async function persistSeal(
  em: EntityManager,
  runId: string,
  sealed: SealedPart,
  storageKey: string,
  checkpoint: ExecutorCheckpoint,
  leaseId: string,
  upload: () => Promise<void>,
): Promise<void> {
  await em.fork().transactional(async (tx) => {
    await lockPartUpload(tx, storageKey)
    const registered = await tx.findOneOrFail(DataExitRun, { id: runId })
    if (registered.status !== 'running' || registered.leaseId !== leaseId || !pendingUploads(registered).includes(storageKey)) {
      throw new DataExitError(DATA_EXIT_LEASE_LOST)
    }
    await tx.execute('set local idle_in_transaction_session_timeout = 0')
    await upload()
    const run = await tx.findOneOrFail(DataExitRun, { id: runId }, { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true })
    if (run.status !== 'running' || run.leaseId !== leaseId) throw new DataExitError(DATA_EXIT_LEASE_LOST)
    tx.persist(
      tx.create(DataExitPart, {
        runId,
        seq: sealed.seq,
        storageKey,
        sizeBytes: String(sealed.sizeBytes),
        sha256: sealed.sha256,
        entries: sealed.entries,
        oversize: sealed.oversize,
        sealedAt: new Date(),
      }),
    )
    for (const attachmentId of sealed.attachmentIds) {
      tx.persist(tx.create(DataExitPartFile, { runId, partSeq: sealed.seq, attachmentId }))
    }
    await writeItemStates(tx, runId, checkpoint.items)
    if (run.kind === 'subject' && checkpoint.subjectRequest) {
      run.subjectRequest = checkpoint.subjectRequest
    }
    const hasGdprCheckpoint =
      run.checkpoint?.profile === 'gdpr_return' ||
      checkpoint.writtenExternalObjectKeys !== undefined ||
      checkpoint.completedExternalSources !== undefined ||
      checkpoint.externalObjectResults !== undefined ||
      checkpoint.runtimeUnresolvedSources !== undefined
    run.checkpoint = {
      ...(run.checkpoint?.profile ? { profile: run.checkpoint.profile } : {}),
      ...(run.checkpoint?.gdprReturnSummary ? { gdprReturnSummary: run.checkpoint.gdprReturnSummary } : {}),
      failedFiles: checkpoint.failedFiles,
      pendingAttachmentIds: checkpoint.pendingAttachmentIds,
      pendingPartUploads: pendingUploads(run).filter((key) => key !== storageKey),
      ...(hasGdprCheckpoint
        ? {
            gdprReturn: {
              writtenExternalObjectKeys: checkpoint.writtenExternalObjectKeys ?? [],
              completedExternalSources: checkpoint.completedExternalSources ?? [],
              externalObjectResults: checkpoint.externalObjectResults ?? [],
              runtimeUnresolvedSources: checkpoint.runtimeUnresolvedSources ?? [],
              ...(checkpoint.runtimeOmittedColumns ? { runtimeOmittedColumns: checkpoint.runtimeOmittedColumns } : {}),
              ...(checkpoint.runtimeOmittedNestedPaths ? { runtimeOmittedNestedPaths: checkpoint.runtimeOmittedNestedPaths } : {}),
            },
          }
        : {}),
    }
    run.totals = totalsOf(checkpoint.items, checkpoint.parts.length)
    run.lastHeartbeatAt = new Date()
    await tx.flush()
  })
}

type FinalizeRunInput = {
  status: Extract<DataExitRunStatus, 'completed' | 'incomplete' | 'cancelled' | 'failed'>
  items?: readonly ExecutorItemState[]
  parts?: number
  files?: number
  errorCode?: string | null
  resumable?: boolean
  retentionExpiresAt?: Date | null
  gdprReturnSummary?: DataExitGdprReturnSummary | null
  leaseId?: string | null
  now?: Date
}

async function applyRunFinalization(tx: EntityManager, run: DataExitRun, input: FinalizeRunInput): Promise<DataExitRun> {
  const now = input.now ?? new Date()
  if (input.items) {
    await writeItemStates(tx, run.id, input.items)
    const computed = totalsOf(input.items, input.parts ?? run.totals?.parts ?? 0)
    run.totals = {
      ...computed,
      files: input.files !== undefined ? Math.max(computed.files, input.files) : computed.files,
    }
  }
  if (input.gdprReturnSummary) {
    run.checkpoint = {
      failedFiles: [],
      ...run.checkpoint,
      profile: 'gdpr_return',
      gdprReturnSummary: input.gdprReturnSummary,
    }
  }
  run.status = input.status
  run.finishedAt = now
  run.errorCode = input.errorCode ?? null
  run.resumable = input.resumable ?? false
  run.retentionExpiresAt = isErasureRunKind(run.kind) ? null : input.retentionExpiresAt ?? null
  run.lastHeartbeatAt = now
  run.leaseId = null
  if (input.status === 'completed' || input.status === 'incomplete') {
    run.archivePassword = null
  }
  await tx.flush()
  return run
}

export async function finalizeRun(em: EntityManager, runId: string, input: FinalizeRunInput): Promise<DataExitRun> {
  return em.fork().transactional(async (tx) => {
    const run = await loadLeasedRun(tx, runId, input.leaseId)
    return applyRunFinalization(tx, run, input)
  })
}

export async function finalizeAbandonedRun(
  em: EntityManager,
  runId: string,
  expectedAttempt: number,
  retentionExpiresAt: (run: DataExitRun, now: Date) => Date | null,
  now = new Date(),
): Promise<DataExitRun | null> {
  return em.fork().transactional(async (tx) => {
    const run = await tx.findOne(DataExitRun, { id: runId, deletedAt: null }, { lockMode: LockMode.PESSIMISTIC_WRITE })
    if (!run || run.attempt !== expectedAttempt || !isAbandonedRun(run, now)) return null
    return applyRunFinalization(tx, run, {
      status: run.cancelRequested ? 'cancelled' : 'failed',
      errorCode: run.cancelRequested ? null : 'worker_lost',
      resumable: true,
      retentionExpiresAt: retentionExpiresAt(run, now),
      now,
    })
  })
}

export const DATA_EXIT_STALE_HEARTBEAT_MS = 60_000

export type ClaimResult =
  | { kind: 'claimed'; run: DataExitRun }
  | { kind: 'busy' }
  | { kind: 'cancelled'; run: DataExitRun }
  | { kind: 'skip'; reason: 'missing' | 'not_runnable' | 'already_running' }

export async function claimRun(
  em: EntityManager,
  runId: string,
  input: { maxParallelRuns: number; now?: Date; config?: ReturnType<typeof resolveDataExitConfig> },
): Promise<ClaimResult> {
  const now = input.now ?? new Date()
  const staleBefore = new Date(now.getTime() - DATA_EXIT_STALE_HEARTBEAT_MS)
  return em.fork().transactional(async (tx) => {
    await tx.execute('select pg_advisory_xact_lock(hashtext(?))', ['data_exit:claim'])
    const run = await tx.findOne(DataExitRun, { id: runId, deletedAt: null }, { lockMode: LockMode.PESSIMISTIC_WRITE })
    if (!run) return { kind: 'skip', reason: 'missing' }
    if (run.status !== 'queued' && run.status !== 'running') return { kind: 'skip', reason: 'not_runnable' }
    if (run.status === 'running' && !isAbandonedRun(run, now)) {
      return { kind: 'skip', reason: 'already_running' }
    }
    if (run.cancelRequested) {
      const isErasure = isErasureRunKind(run.kind)
      if (isErasure) run.subjectRequest = scrubRequestInline(run.subjectRequest)
      await applyRunFinalization(tx, run, {
        status: 'cancelled',
        resumable: !isErasure,
        retentionExpiresAt: retentionExpiry(run, input.config ?? resolveDataExitConfig(), now),
        now,
      })
      return { kind: 'cancelled', run }
    }
    const running = await tx.count(DataExitRun, {
      id: { $ne: run.id },
      status: 'running',
      lastHeartbeatAt: { $gt: staleBefore },
      deletedAt: null,
    })
    if (running >= input.maxParallelRuns) return { kind: 'busy' }
    run.status = 'running'
    run.attempt += 1
    run.startedAt = run.startedAt ?? now
    run.lastHeartbeatAt = now
    run.errorCode = null
    run.leaseId = randomUUID()
    await tx.flush()
    return { kind: 'claimed', run }
  })
}

export async function recordHeartbeat(
  em: EntityManager,
  runId: string,
  totals: { records: number; files: number; bytes: number; parts: number },
  leaseId?: string | null,
  now: Date = new Date(),
): Promise<boolean> {
  return em.fork().transactional(async (tx) => {
    const run = await loadLeasedRun(tx, runId, leaseId)
    run.lastHeartbeatAt = now
    run.totals = totals
    await tx.flush()
    return run.cancelRequested
  })
}

export async function isCancelRequested(em: EntityManager, runId: string): Promise<boolean> {
  const run = await em.fork().findOne(DataExitRun, { id: runId }, { fields: ['id', 'cancelRequested'] })
  return run?.cancelRequested ?? true
}

export async function markRetrying(em: EntityManager, runId: string, errorCode: string, leaseId?: string | null): Promise<void> {
  await em.fork().transactional(async (tx) => {
    const run = await tx.findOne(DataExitRun, { id: runId, deletedAt: null }, { lockMode: LockMode.PESSIMISTIC_WRITE })
    if (!run || run.status !== 'running' || (leaseId != null && run.leaseId !== leaseId)) return
    run.status = 'queued'
    run.errorCode = errorCode
    run.leaseId = null
    await tx.flush()
  })
}

export type RunTransition = { ok: true; run: DataExitRun; enqueue: boolean } | { ok: false; code: 'not_cancellable' | 'not_resumable' | 'run_limit' }

function lockRunForTransition(tx: EntityManager, run: DataExitRun): Promise<DataExitRun> {
  return tx.findOneOrFail(DataExitRun, {
    id: run.id,
    tenantId: run.tenantId,
    organizationId: run.organizationId ?? null,
    deletedAt: null,
  }, { lockMode: LockMode.PESSIMISTIC_WRITE })
}

function scrubRequestInline(request: DataExitSubjectRequest | null | undefined): DataExitSubjectRequest | null {
  if (!request) return null
  return {
    ...request,
    identifiers: [],
    subjects: (request.subjects ?? []).map((s) => ({ kind: s.kind, id: s.id, maskedLabel: '' })),
  }
}

export async function requestCancel(em: EntityManager, run: DataExitRun, now: Date = new Date()): Promise<RunTransition> {
  return em.fork().transactional(async (tx) => {
    const current = await lockRunForTransition(tx, run)
    if (isErasureRunKind(current.kind)) {
      if (current.erasureCheckpoint?.effectsStarted || current.erasureCheckpoint?.domainEffectsCommitted || current.erasureCheckpoint?.lockedSubjects?.length) {
        return { ok: false, code: 'not_cancellable' }
      }
      if (current.status === 'pending_approval' || current.status === 'queued') {
        current.status = 'cancelled'
        current.finishedAt = now
        current.resumable = false
        current.cancelRequested = true
        current.subjectRequest = scrubRequestInline(current.subjectRequest)
      } else if (current.status === 'running') {
        current.cancelRequested = true
      } else if (current.status !== 'cancelled') {
        return { ok: false, code: 'not_cancellable' }
      }
      await tx.flush()
      return { ok: true, run: current, enqueue: false }
    }
    if (current.status === 'scheduled' || current.status === 'queued') {
      current.status = 'cancelled'
      current.finishedAt = now
      current.retentionExpiresAt = retentionExpiry(current, resolveDataExitConfig(), now)
      current.resumable = true
      current.cancelRequested = true
    } else if (current.status === 'running') {
      current.cancelRequested = true
    } else if (current.status !== 'cancelled') {
      return { ok: false, code: 'not_cancellable' }
    }
    await tx.flush()
    return { ok: true, run: current, enqueue: false }
  })
}

export function isAbandonedRun(run: DataExitRun, now: Date = new Date()): boolean {
  if (run.status !== 'running') return false
  const heartbeat = run.lastHeartbeatAt ?? run.startedAt ?? run.createdAt
  return now.getTime() - heartbeat.getTime() > DATA_EXIT_STALE_HEARTBEAT_MS
}

export function isResumable(run: DataExitRun, now: Date = new Date()): boolean {
  if (isErasureRunKind(run.kind)) return false
  if (isAbandonedRun(run, now)) return true
  return run.resumable && (run.status === 'failed' || run.status === 'cancelled')
}

async function resetIncompleteSubjectExport(tx: EntityManager, run: DataExitRun): Promise<void> {
  const parts = await tx.find(DataExitPart, { runId: run.id, deletedAt: null }, { fields: ['storageKey'] })
  run.checkpoint = {
    failedFiles: [],
    pendingPartUploads: [...new Set([...pendingUploads(run), ...parts.map((part) => part.storageKey)])],
  }
  await tx.nativeDelete(DataExitPartFile, { runId: run.id })
  await tx.nativeDelete(DataExitPart, { runId: run.id })
  await tx.nativeDelete(DataExitRunItem, { runId: run.id })
  run.startedAt = null
  run.totals = totalsOf([], 0)
}

export async function requestResume(
  em: EntityManager,
  run: DataExitRun,
  now: Date = new Date(),
  options: { allowIncompleteSubject?: boolean } = {},
): Promise<RunTransition> {
  return em.fork().transactional(async (tx) => {
    const lockKind = run.kind === 'subject' ? 'subject' : 'scope'
    await tx.execute('select pg_advisory_xact_lock(hashtext(?))', [`data_exit:${run.tenantId}:${lockKind}`])
    const current = await lockRunForTransition(tx, run)
    const retryableIncompleteSubject = options.allowIncompleteSubject
      && current.kind === 'subject'
      && current.status === 'incomplete'
      && current.resumable
    if (!isResumable(current, now) && !retryableIncompleteSubject) return { ok: false, code: 'not_resumable' }
    const active = await tx.count(DataExitRun, {
      id: { $ne: current.id },
      tenantId: current.tenantId,
      organizationId: current.organizationId ?? null,
      kind: current.kind,
      status: { $in: [...DATA_EXIT_ACTIVE_STATUSES] },
      deletedAt: null,
    })
    if (active > 0) return { ok: false, code: 'run_limit' }
    if (retryableIncompleteSubject) await resetIncompleteSubjectExport(tx, current)
    current.status = 'queued'
    current.attempt = 0
    current.resumable = false
    current.cancelRequested = false
    current.finishedAt = null
    current.retentionExpiresAt = null
    current.errorCode = null
    current.leaseId = null
    await tx.flush()
    return { ok: true, run: current, enqueue: true }
  })
}

export type CreateErasureRunInput = {
  tenantId: string
  organizationId: string | null
  mode: PrivacyEraseMode
  erasurePolicy: PrivacyHardDeletePolicy
  subjectRequest: DataExitSubjectRequest
  subjectKeys: string[]
  planHash: string
  reasonCode: DataExitErasureReasonCode | null
  ticketRef: string | null
  requestedByUserId: string | null
  requiresApproval: boolean
  approvalExpiresAt: Date | null
  originKey?: string
  originRef?: Record<string, unknown>
  now?: Date
}

function scopesOverlap(orgA: string | null | undefined, orgB: string | null | undefined): boolean {
  if (!orgA || !orgB) return true
  return orgA === orgB
}

async function lockErasureAdmission(tx: EntityManager, tenantId: string): Promise<void> {
  await tx.execute('select pg_advisory_xact_lock(hashtext(?))', [`data_exit:${tenantId}:erasure`])
}

async function assertErasureAvailable(
  tx: EntityManager,
  candidate: Pick<DataExitRun, 'tenantId' | 'organizationId' | 'subjectKeys'>,
  excludeId?: string,
): Promise<void> {
  const keys = new Set(candidate.subjectKeys)
  const activeRuns = await tx.find(DataExitRun, {
    ...(excludeId ? { id: { $ne: excludeId } } : {}),
    tenantId: candidate.tenantId,
    kind: { $in: ['subject_anonymize', 'subject_delete'] },
    status: { $in: [...DATA_EXIT_ACTIVE_ERASURE_STATUSES] },
    deletedAt: null,
  }, { fields: ['organizationId', 'subjectKeys'] })

  for (const active of activeRuns) {
    if (!scopesOverlap(active.organizationId, candidate.organizationId)) continue
    if (active.subjectKeys?.some((key) => keys.has(key))) {
      throw new DataExitError(
        'already_in_progress',
        'An active erasure run already covers one or more of the selected subjects',
      )
    }
  }
}

export async function createOrFindErasureRunRecord(
  em: EntityManager,
  input: CreateErasureRunInput,
): Promise<{ run: DataExitRun; created: boolean }> {
  const kind: DataExitRunKind = input.mode === 'hard_delete' ? 'subject_delete' : 'subject_anonymize'

  return em.transactional(async (tx) => {
    await lockErasureAdmission(tx, input.tenantId)
    if (input.originKey) {
      const existing = await tx.findOne(DataExitRun, {
        tenantId: input.tenantId,
        originKey: input.originKey,
        deletedAt: null,
      })
      if (existing) {
        if (existing.kind !== kind || (existing.organizationId ?? null) !== input.organizationId) {
          throw new DataExitError('not_found')
        }
        return { run: existing, created: false }
      }
    }
    await assertErasureAvailable(tx, input)

    const run = tx.create(DataExitRun, {
      tenantId: input.tenantId,
      organizationId: input.organizationId,
      kind,
      subjectRequest: input.subjectRequest,
      originKey: input.originKey ?? null,
      originRef: input.originRef ?? null,
      mode: 'plain',
      includeFiles: false,
      archiveEncrypted: false,
      archivePassword: null,
      partSizeBytes: '0',
      moduleIds: null,
      status: input.requiresApproval ? 'pending_approval' : 'queued',
      scheduledFor: null,
      requestedByUserId: input.requestedByUserId,
      totals: { records: 0, files: 0, bytes: 0, parts: 0 },
      resumable: false,
      attempt: 0,
      cancelRequested: false,
      erasurePolicy: input.erasurePolicy,
      reasonCode: input.reasonCode,
      ticketRef: input.ticketRef,
      subjectKeys: [...input.subjectKeys],
      planHash: input.planHash,
      approvalExpiresAt: input.requiresApproval ? input.approvalExpiresAt : null,
    })
    tx.persist(run)
    await tx.flush()
    return { run, created: true }
  })
}

export async function createErasureRunRecord(em: EntityManager, input: CreateErasureRunInput): Promise<DataExitRun> {
  const { run } = await createOrFindErasureRunRecord(em, input)
  return run
}

async function writeErasureItemStates(
  tx: EntityManager,
  runId: string,
  states: readonly ErasureItemExecutionState[],
): Promise<void> {
  const rows = await tx.find(DataExitRunItem, { runId, deletedAt: null })
  const byStrategy = new Map(rows.map((row) => [row.strategyId, row]))
  states.forEach((state, position) => {
    const existing = byStrategy.get(state.strategyId)
    if (existing) {
      existing.status = state.status
      existing.recordsDone = String(state.recordsDone)
      existing.filesDone = state.filesDone
      existing.bytesDone = String(state.bytesDone)
      existing.errorCode = state.errorCode
      existing.erasureCheckpoint = state.erasureCheckpoint
      return
    }
    tx.persist(
      tx.create(DataExitRunItem, {
        runId,
        moduleId: state.moduleId,
        strategyId: state.strategyId,
        format: state.format,
        position,
        status: state.status,
        recordsDone: String(state.recordsDone),
        bytesDone: String(state.bytesDone),
        filesDone: state.filesDone,
        restarted: false,
        errorCode: state.errorCode,
        erasureCheckpoint: state.erasureCheckpoint,
      }),
    )
  })
}

export async function beginErasureEffects(
  em: EntityManager,
  runId: string,
  checkpoint: DataExitErasureCheckpoint,
  leaseId: string | null,
): Promise<boolean> {
  return em.fork().transactional(async (tx) => {
    const run = await loadLeasedRun(tx, runId, leaseId)
    if (run.cancelRequested) return false
    run.erasureCheckpoint = {
      ...checkpoint,
      effectsStarted: true,
      ownerReceipts: run.erasureCheckpoint?.ownerReceipts,
    }
    await tx.flush()
    return true
  })
}

export function erasureOwnerReceiptTransaction(
  em: EntityManager,
  runId: string,
  leaseId: string | null,
  receiptId: string,
): PrivacyEraseReceiptTransaction {
  return (kind, mutate) => em.fork().transactional(async (tx) => {
    const run = await loadLeasedRun(tx, runId, leaseId)
    if (!leaseId || !isErasureRunKind(run.kind) || run.status !== 'running' || run.deletedAt || !run.erasureCheckpoint?.effectsStarted) {
      throw new DataExitError(DATA_EXIT_LEASE_LOST)
    }
    const checkpoint = run.erasureCheckpoint
    const receipts = checkpoint.ownerReceipts ?? {}
    const previous = receipts[kind]?.[receiptId]
    if (previous) return previous

    const result = await mutate(tx)
    const committed = 'locked' in result
      ? result.locked
      : !result.blockers?.length && !result.pending && (
        result.deleted > 0
        || result.anonymized > 0
        || result.touched.length > 0
        || (result.attachmentOwnerRefs?.length ?? 0) > 0
        || result.filesToDelete.length > 0
      )
    if (committed) {
      run.erasureCheckpoint = {
        ...checkpoint,
        ownerReceipts: { ...receipts, [kind]: { ...receipts[kind], [receiptId]: result } },
      }
      run.lastHeartbeatAt = new Date()
      await tx.flush()
    }
    return result
  })
}

export async function persistErasureCheckpoint(
  em: EntityManager,
  runId: string,
  input: {
    checkpoint: DataExitErasureCheckpoint
    items: readonly ErasureItemExecutionState[]
    leaseId?: string | null
    now?: Date
  },
): Promise<void> {
  const now = input.now ?? new Date()
  await em.fork().transactional(async (tx) => {
    const run = await loadLeasedRun(tx, runId, input.leaseId)
    await writeErasureItemStates(tx, run.id, input.items)
    run.erasureCheckpoint = { ...input.checkpoint, ownerReceipts: run.erasureCheckpoint?.ownerReceipts }
    const records = input.items.reduce((acc, item) => acc + item.recordsDone, 0)
    run.totals = {
      records,
      files: input.checkpoint.filesToDelete.length,
      bytes: 0,
      parts: 0,
    }
    run.lastHeartbeatAt = now
    await tx.flush()
  })
}

export async function finalizeErasureRun(
  em: EntityManager,
  runId: string,
  input: {
    status: 'completed' | 'incomplete' | 'refused' | 'cancelled'
    items: readonly ErasureItemExecutionState[]
    checkpoint: DataExitErasureCheckpoint
    scrubbedSubjectRequest: DataExitSubjectRequest | null
    report: DataExitErasureReport | null
    reportExpiresAt: Date | null
    errorCode?: string | null
    leaseId?: string | null
    now?: Date
  },
): Promise<DataExitRun> {
  const now = input.now ?? new Date()
  return em.fork().transactional(async (tx) => {
    const run = await loadLeasedRun(tx, runId, input.leaseId)
    await writeErasureItemStates(tx, run.id, input.items)
    run.erasureCheckpoint = {
      ...input.checkpoint,
      ownerReceipts: input.status === 'incomplete' ? run.erasureCheckpoint?.ownerReceipts : undefined,
    }
    run.status = input.status === 'refused' && run.cancelRequested && !input.checkpoint.effectsStarted
      ? 'cancelled'
      : input.status
    run.finishedAt = now
    run.retentionExpiresAt = null
    run.errorCode = run.status === 'cancelled' ? null : input.errorCode ?? null
    run.resumable = false
    run.lastHeartbeatAt = now
    run.leaseId = null
    if (input.scrubbedSubjectRequest) {
      run.subjectRequest = input.scrubbedSubjectRequest
    }
    if (input.report) {
      run.erasureReport = input.report
    }
    if (input.reportExpiresAt) {
      run.reportExpiresAt = input.reportExpiresAt
    }
    const records = input.items.reduce((acc, item) => acc + item.recordsDone, 0)
    run.totals = {
      records,
      files: input.checkpoint.filesToDelete.length,
      bytes: 0,
      parts: 0,
    }
    await tx.flush()
    return run
  })
}

export async function approveErasureRun(
  em: EntityManager,
  runId: string,
  input: {
    approverUserId: string
    freshPlanDigest: string
    now?: Date
  },
): Promise<DataExitRun> {
  const approverUserId = typeof input.approverUserId === 'string' ? input.approverUserId.trim() : ''
  if (!approverUserId || approverUserId.toLowerCase().startsWith('api_key:')) {
    throw new DataExitError('api_key_approval_forbidden', 'API keys cannot approve erasure requests')
  }
  const now = input.now ?? new Date()
  return em.fork().transactional(async (tx) => {
    const run = await tx.findOne(
      DataExitRun,
      { id: runId, deletedAt: null },
      { lockMode: LockMode.PESSIMISTIC_WRITE },
    )
    if (!run || !isErasureRunKind(run.kind)) {
      throw new DataExitError('not_found', 'Erasure run not found')
    }
    if (run.status !== 'pending_approval') {
      throw new DataExitError('not_pending_approval', 'Erasure run is not awaiting approval')
    }
    if (run.approvalExpiresAt && run.approvalExpiresAt.getTime() <= now.getTime()) {
      run.status = 'expired'
      run.finishedAt = now
      run.subjectRequest = scrubRequestInline(run.subjectRequest)
      await tx.flush()
      throw new DataExitError('approval_expired', 'Approval window has expired')
    }
    const requesterUserId = typeof run.requestedByUserId === 'string' ? run.requestedByUserId.trim() : ''
    if (!requesterUserId) {
      throw new DataExitError(
        'approval_requester_unknown',
        'Erasure request has no recorded requester and cannot be approved',
      )
    }
    if (requesterUserId.toLowerCase() === approverUserId.toLowerCase()) {
      throw new DataExitError('self_approval_forbidden', 'Requester cannot approve their own erasure request')
    }
    run.status = 'queued'
    run.approvedByUserId = approverUserId
    run.approvedAt = now
    run.approvalExpiresAt = null
    run.planHash = input.freshPlanDigest
    run.errorCode = null
    await tx.flush()
    return run
  })
}

export async function rejectErasureRun(
  em: EntityManager,
  runId: string,
  input: {
    rejectorUserId: string
    reasonCode: DataExitErasureRejectReason
    now?: Date
  },
): Promise<DataExitRun> {
  const now = input.now ?? new Date()
  return em.fork().transactional(async (tx) => {
    const run = await tx.findOne(
      DataExitRun,
      { id: runId, deletedAt: null },
      { lockMode: LockMode.PESSIMISTIC_WRITE },
    )
    if (!run || !isErasureRunKind(run.kind)) {
      throw new DataExitError('not_found', 'Erasure run not found')
    }
    if (run.status !== 'pending_approval') {
      throw new DataExitError('not_pending_approval', 'Erasure run is not awaiting approval')
    }
    const rejectorUserId = typeof input.rejectorUserId === 'string' ? input.rejectorUserId.trim() : ''
    if (!rejectorUserId || rejectorUserId.toLowerCase().startsWith('api_key:')) {
      throw new DataExitError('api_key_approval_forbidden', 'API keys cannot reject erasure requests')
    }
    // Legacy or unowned-key runs with requestedByUserId = null cannot be approved,
    // but a human approver may still reject (cancel) them so the subject is not stranded.
    const requesterUserId = typeof run.requestedByUserId === 'string' ? run.requestedByUserId.trim() : ''
    if (requesterUserId && requesterUserId.toLowerCase() === rejectorUserId.toLowerCase()) {
      throw new DataExitError('self_approval_forbidden', 'Requester cannot reject their own erasure request')
    }
    run.status = 'cancelled'
    run.rejectedByUserId = rejectorUserId
    run.rejectedAt = now
    run.finishedAt = now
    run.errorCode = input.reasonCode
    run.approvalExpiresAt = null
    run.subjectRequest = scrubRequestInline(run.subjectRequest)
    await tx.flush()
    return run
  })
}

export async function retryErasureRun(
  em: EntityManager,
  runId: string,
  now: Date = new Date(),
): Promise<DataExitRun> {
  return em.fork().transactional(async (tx) => {
    const run = await tx.findOne(
      DataExitRun,
      { id: runId, deletedAt: null },
      { lockMode: LockMode.PESSIMISTIC_WRITE },
    )
    if (!run || !isErasureRunKind(run.kind)) {
      throw new DataExitError('not_found', 'Erasure run not found')
    }
    if (run.status !== 'incomplete' && run.status !== 'failed') {
      throw new DataExitError('not_retryable', 'Only incomplete or failed erasure runs can be retried')
    }
    await lockErasureAdmission(tx, run.tenantId)
    await assertErasureAvailable(tx, run, run.id)
    const items = await tx.find(DataExitRunItem, { runId: run.id, deletedAt: null })
    for (const item of items) {
      if (item.status === 'failed') {
        item.status = 'queued'
        item.errorCode = null
      }
    }
    run.status = 'queued'
    run.attempt = 0
    run.errorCode = null
    run.finishedAt = null
    run.retentionExpiresAt = null
    run.leaseId = null
    run.lastHeartbeatAt = now
    await tx.flush()
    return run
  })
}
