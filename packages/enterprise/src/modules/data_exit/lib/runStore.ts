import { randomUUID } from 'node:crypto'
import { LockMode, type EntityManager } from '@mikro-orm/postgresql'
import { DataExitPart, DataExitPartFile, DataExitRun, DataExitRunItem, type DataExitRunKind, type DataExitSubjectRequest } from '../data/entities'
import { resolveDataExitConfig, retentionExpiry } from './config'
import { DATA_EXIT_ACTIVE_STATUSES, type DataExitRunStatus } from './constants'
import type { ManifestFileChunk, ManifestPartRef } from './manifest'
import type { DataExitPlan } from './planner'
import type { ExecutorCheckpoint, ExecutorItemState } from './runExecutor'
import { DataExitError } from './tableJsonExporter'
import type { SealedPart } from './zipPartWriter'
import { partFileName } from './zipPartWriter'

export type CreateRunInput = {
  tenantId: string
  organizationId: string | null
  kind?: DataExitRunKind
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
    const run = tx.create(DataExitRun, {
      tenantId: input.tenantId,
      organizationId: input.organizationId,
      kind,
      subjectRequest: kind === 'subject' ? (input.subjectRequest ?? null) : null,
      originKey: input.originKey ?? null,
      originRef: input.originRef ?? null,
      mode: kind === 'subject' ? 'plain' : input.mode,
      includeFiles: input.includeFiles,
      archiveEncrypted: Boolean(input.archivePassword && input.archivePassword.length > 0),
      archivePassword: input.archivePassword && input.archivePassword.length > 0 ? input.archivePassword : null,
      partSizeBytes: String(input.partSizeBytes),
      moduleIds: input.moduleIds,
      status: scheduled ? 'scheduled' : 'queued',
      scheduledFor: scheduled ? input.scheduledFor : null,
      requestedByUserId: input.requestedByUserId,
      totals: { records: 0, files: 0, bytes: 0, parts: 0 },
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
  return {
    moduleId: item.moduleId,
    strategyId: item.strategyId,
    format: item.format,
    status: item.status,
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
  return {
    partSeq: parts[parts.length - 1].seq,
    items: items.map(toItemState),
    writtenAttachmentIds: files.map((file) => file.attachmentId),
    pendingAttachmentIds: run.checkpoint?.pendingAttachmentIds ?? [],
    failedFiles: run.checkpoint?.failedFiles ?? [],
    parts: parts.map(partRef),
    startedAt: (run.startedAt ?? run.createdAt).toISOString(),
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
    run.checkpoint = {
      failedFiles: checkpoint.failedFiles,
      pendingAttachmentIds: checkpoint.pendingAttachmentIds,
      pendingPartUploads: pendingUploads(run).filter((key) => key !== storageKey),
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
  errorCode?: string | null
  resumable?: boolean
  retentionExpiresAt?: Date | null
  leaseId?: string | null
  now?: Date
}

async function applyRunFinalization(tx: EntityManager, run: DataExitRun, input: FinalizeRunInput): Promise<DataExitRun> {
  const now = input.now ?? new Date()
  if (input.items) {
    await writeItemStates(tx, run.id, input.items)
    run.totals = totalsOf(input.items, input.parts ?? run.totals?.parts ?? 0)
  }
  run.status = input.status
  run.finishedAt = now
  run.errorCode = input.errorCode ?? null
  run.resumable = input.resumable ?? false
  run.retentionExpiresAt = input.retentionExpiresAt ?? null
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
      await applyRunFinalization(tx, run, {
        status: 'cancelled',
        resumable: true,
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

export async function requestCancel(em: EntityManager, run: DataExitRun, now: Date = new Date()): Promise<RunTransition> {
  return em.fork().transactional(async (tx) => {
    const current = await lockRunForTransition(tx, run)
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
  if (isAbandonedRun(run, now)) return true
  return run.resumable && (run.status === 'failed' || run.status === 'cancelled')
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
