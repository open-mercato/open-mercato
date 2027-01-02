import type { EntityManager } from '@mikro-orm/postgresql'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import crypto from 'node:crypto'
import type { Readable } from 'node:stream'
import type {
  DataExitBatch,
  DataExitContext,
  DataExitMode,
  DataExitProfile,
  DataExitScope,
} from '@open-mercato/shared/modules/data-exit'
import { dataExitBatchSchema } from '@open-mercato/shared/modules/data-exit'
import { DATA_EXIT_BATCH_SIZE } from './constants'
import {
  isAlreadyCompressedMime,
  loadAttachmentRows,
  type AttachmentFileReader,
  type AttachmentFileRow,
  type ExternalObjectReader,
} from './fileStreamer'
import {
  buildSafeAttachmentMetadata,
  externalObjectArchiveBasePath,
  parseExternalStoragePath,
  validateExternalObjectId,
  validateExternalObjectPathScope,
  validateSafePartitionCode,
  validateSafeRelativeStoragePath,
} from './gdprReturn'
import {
  buildIndex,
  buildManifest,
  buildReadme,
  chunkPath,
  type DataExitManifest,
  type ManifestExternalObjectEntry,
  type ManifestFileChunk,
  type ManifestItem,
  type ManifestPartRef,
  type ManifestUnresolvedSource,
  type ManifestUnresolvedSourceReason,
} from './manifest'
import { ATTACHMENT_ENTITY_ID, type DataExitPlan, type PlannedItem } from './planner'
import {
  buildTenantSharedCountQuery,
  DataExitError,
  readTableBatch,
  toJsonValue,
  type RowDecryptor,
  type SqlExecutor,
} from './tableJsonExporter'
import { ZipPartSet, type PartEntry, type SealedPart } from './zipPartWriter'
import type { DataExitSubjectRequest } from '../data/entities'

const logger = createLogger('data_exit').child({ component: 'executor' })

export const JSONL_CHUNK_FLUSH_BYTES = 8 * 1024 * 1024

export type ExecutorItemState = {
  moduleId: string
  strategyId: string
  format: string
  status: 'queued' | 'running' | 'done' | 'failed' | 'skipped'
  cursor: unknown | null
  recordsDone: number
  bytesDone: number
  filesDone: number
  chunkIndex: number
  restarted: boolean
  errorCode: string | null
  files: ManifestFileChunk[]
}

export type ExecutorCheckpoint = {
  partSeq: number
  items: ExecutorItemState[]
  writtenAttachmentIds: string[]
  pendingAttachmentIds: string[]
  failedFiles: Array<{ attachmentId: string; reason: string }>
  parts: ManifestPartRef[]
  startedAt: string
  subjectRequest?: DataExitSubjectRequest
  writtenExternalObjectKeys?: string[]
  completedExternalSources?: string[]
  externalObjectResults?: ManifestExternalObjectEntry[]
  runtimeUnresolvedSources?: ManifestUnresolvedSource[]
  runtimeOmittedColumns?: Record<string, string[]>
  runtimeOmittedNestedPaths?: Record<string, string[]>
}

export type ExecutorProgress = {
  recordsDone: number
  bytesDone: number
  filesDone: number
  partsSealed: number
  currentItem: string | null
}

export type ExecutorDeps = {
  exec: SqlExecutor
  em?: EntityManager | null
  decrypt?: RowDecryptor
  strategyContext: (item: PlannedItem & { kind: 'strategy' }, cursor: unknown | null, signal: AbortSignal) => DataExitContext
  externalObjectContext?: (signal: AbortSignal) => DataExitContext
  readAttachment?: AttachmentFileReader
  readExternalObject?: ExternalObjectReader
  onSeal: (part: SealedPart, checkpoint: ExecutorCheckpoint) => Promise<void>
  onProgress?: (progress: ExecutorProgress, items: readonly ExecutorItemState[]) => Promise<void>
  isCancelled?: () => Promise<boolean>
  encryptionMaps?: () => Promise<unknown>
  batchDelayMs?: number
  now?: () => Date
}

export type ExecutorInput = {
  runId: string
  scope: DataExitScope
  mode: DataExitMode
  profile?: DataExitProfile
  includeFiles: boolean
  partSizeBytes: number
  plan: DataExitPlan
  workspaceDir: string
  archivePassword?: string | null
  excludedTenantShared?: Record<string, number>
  resume?: ExecutorCheckpoint | null
}

export type ExecutorResult = {
  status: 'completed' | 'incomplete' | 'cancelled'
  manifest: DataExitManifest | null
  items: ExecutorItemState[]
  parts: ManifestPartRef[]
  totals: { records: number; files: number; bytes: number; parts: number }
}

type PendingChunk = {
  lines: string[]
  rows: number
  bytes: number
}

function cloneState(state: ExecutorItemState): ExecutorItemState {
  return { ...state, files: state.files.map((file) => ({ ...file })) }
}

function initialState(item: PlannedItem): ExecutorItemState {
  return {
    moduleId: item.moduleId,
    strategyId: item.strategyId,
    format: item.format,
    status: 'queued',
    cursor: null,
    recordsDone: 0,
    bytesDone: 0,
    filesDone: 0,
    chunkIndex: 0,
    restarted: false,
    errorCode: null,
    files: [],
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function parseTenantSharedCount(value: unknown, targetKey: string): number {
  if (value === undefined || value === null) return 0
  if (typeof value === 'bigint') {
    if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new DataExitError(
        'tenant_shared_count_invalid',
        `[internal] Invalid excluded tenant-shared count for ${targetKey}`,
      )
    }
    return Number(value)
  }
  if (typeof value === 'number' || typeof value === 'string') {
    const normalized = typeof value === 'string' ? value.trim() : value
    if (normalized === '') {
      throw new DataExitError(
        'tenant_shared_count_invalid',
        `[internal] Invalid excluded tenant-shared count for ${targetKey}`,
      )
    }
    const parsed = Number(normalized)
    if (!Number.isSafeInteger(parsed) || parsed < 0) {
      throw new DataExitError(
        'tenant_shared_count_invalid',
        `[internal] Invalid excluded tenant-shared count for ${targetKey}`,
      )
    }
    return parsed
  }
  throw new DataExitError(
    'tenant_shared_count_invalid',
    `[internal] Invalid excluded tenant-shared count for ${targetKey}`,
  )
}

export async function countExcludedTenantShared(input: {
  exec: SqlExecutor
  plan: DataExitPlan
  scope: DataExitScope
  isCancelled?: () => Promise<boolean>
}): Promise<Record<string, number>> {
  if (input.scope.organizationId === null) return {}
  const counts = new Map<string, number>()
  for (const item of input.plan.items) {
    if (item.kind !== 'table') continue
    const query = buildTenantSharedCountQuery(item.plan, input.scope)
    if (!query) continue
    if (input.isCancelled && (await input.isCancelled())) break
    const rows = await input.exec(query.sql, query.params)
    const targetKey = item.entityId ?? item.plan.table.tableName
    const count = parseTenantSharedCount(rows[0]?.count, targetKey)
    if (count > 0) {
      counts.set(targetKey, count)
    }
  }
  const result: Record<string, number> = {}
  for (const [key, count] of Array.from(counts.entries()).sort(([left], [right]) => left.localeCompare(right))) {
    result[key] = count
  }
  return result
}

function mapExternalObjectReadError(error: unknown): ManifestUnresolvedSourceReason {
  if (error instanceof DataExitError) {
    if (error.code === 'storage_unavailable') return 'storage_unavailable'
    if (error.code === 'invalid_object_id') return 'invalid_object_id'
    if (error.code === 'invalid_storage_path') return 'invalid_storage_path'
    if (error.code === 'out_of_scope_or_not_found') return 'out_of_scope_or_not_found'
  }
  if (error instanceof Error) {
    const message = error.message
    if (message.includes('agent_artifact_not_found')) return 'out_of_scope_or_not_found'
    if (message.includes('agent_artifact_storage_boundary_violation')) return 'invalid_storage_path'
    if (
      message.includes('agent_artifact_storage_unavailable') ||
      message.includes('agent_orchestrator_data_exit_service_unavailable')
    ) {
      return 'storage_unavailable'
    }
  }
  return 'unreadable'
}

export async function executeDataExit(input: ExecutorInput, deps: ExecutorDeps): Promise<ExecutorResult> {
  const now = deps.now ?? (() => new Date())
  const profile: DataExitProfile = input.profile ?? input.plan.profile ?? 'standard'
  const isGdprReturn = profile === 'gdpr_return'
  const startedAt = input.resume?.startedAt ?? now().toISOString()
  const resumeStates = new Map((input.resume?.items ?? []).map((state) => [state.strategyId, state]))
  const states: ExecutorItemState[] = input.plan.items.map((item) => {
    const previous = resumeStates.get(item.strategyId)
    if (!previous) return initialState(item)
    const resumed = cloneState(previous)
    if (resumed.status === 'running') resumed.status = 'queued'
    if (item.kind === 'strategy' && resumed.status === 'queued' && resumed.recordsDone > 0 && resumed.cursor === null) {
      resumed.restarted = true
      resumed.recordsDone = 0
      resumed.bytesDone = 0
      resumed.files = []
    }
    return resumed
  })
  const flushed: ExecutorItemState[] = states.map(cloneState)
  const sealedWritten = new Set(input.resume?.writtenAttachmentIds ?? [])
  const written = new Set(sealedWritten)
  const failedFiles = [...(input.resume?.failedFiles ?? [])]
  const parts: ManifestPartRef[] = [...(input.resume?.parts ?? [])]
  const pendingAttachmentIds: string[] = []
  const committedAttachmentIds: string[] = [...(input.resume?.pendingAttachmentIds ?? [])]
  const writtenExternalObjectKeys = new Set(input.resume?.writtenExternalObjectKeys ?? [])
  const completedExternalSources = new Set(input.resume?.completedExternalSources ?? [])
  const externalObjectResults: ManifestExternalObjectEntry[] = (input.resume?.externalObjectResults ?? []).map((entry) => ({
    ...entry,
    failed: entry.failed.map((failure) => ({ ...failure })),
  }))
  const runtimeUnresolvedSources: ManifestUnresolvedSource[] = (input.resume?.runtimeUnresolvedSources ?? []).map((entry) => ({
    ...entry,
  }))
  const omittedColumnsMap = new Map<string, Set<string>>()
  const omittedNestedPathsMap = new Map<string, Set<string>>()
  const mergeRecordSets = (target: Map<string, Set<string>>, source?: Readonly<Record<string, readonly string[]>>) => {
    if (!source) return
    for (const [key, values] of Object.entries(source)) {
      if (!values.length) continue
      const set = target.get(key) ?? new Set<string>()
      for (const value of values) set.add(value)
      target.set(key, set)
    }
  }
  const serializeRecordSets = (source: Map<string, Set<string>>): Record<string, string[]> => {
    const out: Record<string, string[]> = {}
    for (const [key, set] of Array.from(source.entries()).sort(([a], [b]) => a.localeCompare(b))) {
      if (set.size > 0) out[key] = Array.from(set).sort((a, b) => a.localeCompare(b))
    }
    return out
  }
  mergeRecordSets(omittedColumnsMap, input.plan.omittedColumns)
  mergeRecordSets(omittedColumnsMap, input.resume?.runtimeOmittedColumns)
  mergeRecordSets(omittedNestedPathsMap, input.plan.omittedNestedPaths)
  mergeRecordSets(omittedNestedPathsMap, input.resume?.runtimeOmittedNestedPaths)
  const controller = new AbortController()

  const nonAttachmentExternalFilesCount = (): number =>
    externalObjectResults
      .filter((entry) => entry.kind !== 'attachment')
      .reduce((sum, entry) => sum + entry.ok, 0)

  const progress = (): ExecutorProgress => ({
    recordsDone: states.reduce((sum, state) => sum + state.recordsDone, 0),
    bytesDone: states.reduce((sum, state) => sum + state.bytesDone, 0),
    filesDone: states.reduce((sum, state) => sum + state.filesDone, 0) + (isGdprReturn ? written.size + nonAttachmentExternalFilesCount() : 0),
    partsSealed: parts.length,
    currentItem: states.find((state) => state.status === 'running')?.strategyId ?? null,
  })

  const archiveEncrypted = Boolean(input.archivePassword && input.archivePassword.length > 0)
  const partSet = new ZipPartSet({
    workspaceDir: input.workspaceDir,
    partSizeBytes: input.partSizeBytes,
    startSeq: (input.resume?.partSeq ?? 0) + 1,
    filePrefix: input.runId,
    archivePassword: input.archivePassword,
    readme: (seq) => buildReadme({ runId: input.runId, scope: input.scope, mode: input.mode, profile, seq, archiveEncrypted }),
    onSeal: async (part) => {
      for (const id of part.attachmentIds) sealedWritten.add(id)
      parts.push({ seq: part.seq, file: part.fileName, sizeBytes: part.sizeBytes, sha256: part.sha256, oversize: part.oversize })
      await deps.onSeal(part, {
        partSeq: part.seq,
        items: flushed.map(cloneState),
        writtenAttachmentIds: Array.from(sealedWritten),
        pendingAttachmentIds: committedAttachmentIds.filter((id) => !sealedWritten.has(id)),
        failedFiles: [...failedFiles],
        parts: [...parts],
        startedAt,
        ...(isGdprReturn
          ? {
              writtenExternalObjectKeys: Array.from(writtenExternalObjectKeys),
              completedExternalSources: Array.from(completedExternalSources),
              externalObjectResults: externalObjectResults.map((entry) => ({
                ...entry,
                failed: entry.failed.map((failure) => ({ ...failure })),
              })),
            }
          : {}),
        ...(isGdprReturn || input.mode === 'plain'
          ? {
              runtimeUnresolvedSources: runtimeUnresolvedSources.map((entry) => ({ ...entry })),
              runtimeOmittedColumns: serializeRecordSets(omittedColumnsMap),
              runtimeOmittedNestedPaths: serializeRecordSets(omittedNestedPathsMap),
            }
          : {}),
      })
    },
  })

  const flushChunk = async (index: number, item: PlannedItem, file: string, chunk: PendingChunk, cursor: unknown): Promise<void> => {
    const state = states[index]
    if (chunk.rows > 0) {
      state.chunkIndex += 1
      const body = Buffer.from(chunk.lines.join(''), 'utf8')
      const entryPath = chunkPath(item.moduleId, file, state.chunkIndex)
      await partSet.add({ name: entryPath, source: body, estimatedBytes: body.length })
      state.files.push({
        path: entryPath,
        rows: chunk.rows,
        bytes: body.length,
        sha256: crypto.createHash('sha256').update(body).digest('hex'),
        part: partSet.nextSeq,
      })
      state.bytesDone += body.length
    }
    state.cursor = cursor
    committedAttachmentIds.push(...pendingAttachmentIds.splice(0, pendingAttachmentIds.length))
    flushed[index] = cloneState(state)
    await writeCommittedFiles(index)
  }

  const settleAttachment = (index: number, id: string): void => {
    const position = committedAttachmentIds.indexOf(id)
    if (position >= 0) committedAttachmentIds.splice(position, 1)
    flushed[index] = cloneState(states[index])
  }

  const writeCommittedFiles = async (index: number): Promise<void> => {
    const state = states[index]
    if (committedAttachmentIds.length === 0) return
    if (!input.includeFiles || !deps.readAttachment) {
      committedAttachmentIds.splice(0, committedAttachmentIds.length)
      flushed[index] = cloneState(state)
      return
    }
    for (const id of Array.from(new Set(committedAttachmentIds))) if (written.has(id)) settleAttachment(index, id)
    const ids = Array.from(new Set(committedAttachmentIds))
    if (ids.length === 0) return
    const rows = await loadAttachmentRows(deps.exec, ids, input.scope.tenantId, input.scope.organizationId)
    const found = new Set(rows.map((row) => row.id))
    for (const id of ids) {
      if (found.has(id)) continue
      if (!failedFiles.some((failure) => failure.attachmentId === id)) failedFiles.push({ attachmentId: id, reason: 'not_found' })
      settleAttachment(index, id)
    }
    for (const row of rows) {
      if (written.has(row.id)) {
        settleAttachment(index, row.id)
        continue
      }
      const stream = await openAttachment(row)
      if (!stream) {
        settleAttachment(index, row.id)
        continue
      }
      const metadata = Buffer.from(JSON.stringify(toJsonValue(row)), 'utf8')
      await partSet.addGroup([
        {
          name: `files/${row.id}`,
          source: async () => stream,
          estimatedBytes: Math.max(0, row.file_size),
          compress: !isAlreadyCompressedMime(row.mime_type),
          attachmentId: row.id,
        },
        { name: `files/${row.id}.json`, source: metadata, estimatedBytes: metadata.length },
      ])
      written.add(row.id)
      state.filesDone += 1
      state.bytesDone += Math.max(0, row.file_size)
      settleAttachment(index, row.id)
    }
  }

  const openAttachment = async (row: AttachmentFileRow): Promise<Readable | null> => {
    try {
      return await deps.readAttachment!(row)
    } catch (error) {
      getTelemetryRuntime()?.reportError(error, { module: 'data_exit', code: 'data_exit.attachment_unreadable' })
      if (!failedFiles.some((failure) => failure.attachmentId === row.id)) {
        failedFiles.push({ attachmentId: row.id, reason: 'unreadable' })
      }
      return null
    }
  }

  const checkCancelled = async (): Promise<boolean> => {
    if (!deps.isCancelled) return false
    if (await deps.isCancelled()) {
      controller.abort()
      return true
    }
    return false
  }

  try {
    for (let index = 0; index < input.plan.items.length; index++) {
      const item = input.plan.items[index]
      const state = states[index]
      if (state.status === 'done' || state.status === 'failed' || state.status === 'skipped') continue
      state.status = 'running'
      await writeCommittedFiles(index)
      if (await checkCancelled()) break
      let processingBatch = false
      try {
        if (item.kind === 'table') {
          const file = item.file
          let chunk: PendingChunk = { lines: [], rows: 0, bytes: 0 }
          let cursor = state.cursor as unknown[] | null
          for (;;) {
            const batch = await readTableBatch({
              exec: deps.exec,
              plan: item.plan,
              scope: input.scope,
              mode: input.mode,
              after: cursor,
              limit: DATA_EXIT_BATCH_SIZE,
              decrypt: deps.decrypt,
              em: deps.em,
            })
            for (const row of batch.rows) {
              const line = `${JSON.stringify(row)}\n`
              chunk.lines.push(line)
              chunk.rows += 1
              chunk.bytes += Buffer.byteLength(line)
            }
            state.recordsDone += batch.rows.length
            cursor = batch.cursor
            if (isGdprReturn || input.mode === 'plain') {
              const targetKey = item.entityId ?? item.plan.table.tableName
              if (batch.omittedFields?.length) {
                const set = omittedColumnsMap.get(targetKey) ?? new Set<string>()
                for (const field of batch.omittedFields) set.add(field)
                omittedColumnsMap.set(targetKey, set)
              }
              if (batch.omittedNestedPaths?.length) {
                const set = omittedNestedPathsMap.get(targetKey) ?? new Set<string>()
                for (const nestedPath of batch.omittedNestedPaths) set.add(nestedPath)
                omittedNestedPathsMap.set(targetKey, set)
              }
              if (batch.unresolvedSources?.length) {
                for (const entry of batch.unresolvedSources) {
                  const exists = runtimeUnresolvedSources.some(
                    (existing) =>
                      existing.kind === 'entity_projection' &&
                      existing.moduleId === item.moduleId &&
                      existing.target === entry.target &&
                      existing.reason === entry.reason,
                  )
                  if (!exists) {
                    runtimeUnresolvedSources.push({
                      kind: 'entity_projection',
                      moduleId: item.moduleId,
                      target: entry.target,
                      reason: entry.reason,
                    })
                  }
                }
              }
            }
            if (!isGdprReturn && item.entityId === ATTACHMENT_ENTITY_ID) {
              for (const row of batch.rows) if (typeof row.id === 'string') pendingAttachmentIds.push(row.id)
            }
            if (chunk.bytes >= JSONL_CHUNK_FLUSH_BYTES || pendingAttachmentIds.length > 0 || batch.done) {
              await flushChunk(index, item, file, chunk, cursor)
              chunk = { lines: [], rows: 0, bytes: 0 }
            }
            await deps.onProgress?.(progress(), states)
            if (batch.done) break
            if (deps.batchDelayMs) await sleep(deps.batchDelayMs)
            if (await checkCancelled()) {
              await flushChunk(index, item, file, chunk, cursor)
              break
            }
          }
        } else {
          const ctx = deps.strategyContext(item, state.cursor, controller.signal)
          let cursor: unknown = state.cursor
          let file = `${item.strategyId}.jsonl`
          let chunk: PendingChunk = { lines: [], rows: 0, bytes: 0 }
          const flush = async () => {
            await flushChunk(index, item, file, chunk, cursor)
            chunk = { lines: [], rows: 0, bytes: 0 }
          }
          for await (const raw of item.strategy.export(ctx)) {
            const batch = dataExitBatchSchema.parse(raw) as DataExitBatch
            const lines = batch.records.map((record) => `${JSON.stringify(toJsonValue(record))}\n`)
            processingBatch = true
            if (file !== batch.file && chunk.rows > 0) await flush()
            file = batch.file
            for (const line of lines) {
              chunk.lines.push(line)
              chunk.rows += 1
              chunk.bytes += Buffer.byteLength(line)
            }
            state.recordsDone += batch.records.length
            cursor = batch.cursor
            for (const id of batch.attachmentIds ?? []) pendingAttachmentIds.push(id)
            if (chunk.bytes >= JSONL_CHUNK_FLUSH_BYTES || pendingAttachmentIds.length > 0) await flush()
            await deps.onProgress?.(progress(), states)
            if (await checkCancelled()) break
            processingBatch = false
          }
          processingBatch = true
          await flush()
        }
        if (controller.signal.aborted) break
        state.status = 'done'
        flushed[index] = cloneState(state)
      } catch (error) {
        if (error instanceof DataExitError && error.code === 'encryption_key_unavailable') throw error
        if (item.kind !== 'strategy' || processingBatch) throw error
        try {
          getTelemetryRuntime()?.reportError(error, {
            module: 'data_exit',
            code: 'data_exit.strategy_failed',
            attributes: { runId: input.runId, strategyId: item.strategyId },
          })
        } catch (telemetryError) {
          logger.error('Strategy error reporting failed', { err: telemetryError })
        }
        Object.assign(state, flushed[index])
        state.status = 'failed'
        state.errorCode = 'strategy_failed'
        flushed[index] = cloneState(state)
      }
    }

    if (!controller.signal.aborted && isGdprReturn && input.includeFiles) {
      const recordUnresolved = (entry: ManifestUnresolvedSource) => {
        const exists = runtimeUnresolvedSources.some(
          (item) =>
            item.kind === entry.kind &&
            item.moduleId === entry.moduleId &&
            item.target === entry.target &&
            item.reason === entry.reason,
        )
        if (!exists) runtimeUnresolvedSources.push(entry)
      }

      for (const { moduleId, source } of input.plan.externalObjectSources ?? []) {
        if (completedExternalSources.has(source.id)) continue
        if (await checkCancelled()) break

        let sourceSummary = externalObjectResults.find((entry) => entry.sourceId === source.id)
        if (!sourceSummary) {
          sourceSummary = { sourceId: source.id, moduleId, kind: source.kind, ok: 0, failed: [] }
          externalObjectResults.push(sourceSummary)
        }

        const recordObjectFailure = (
          objectId: string | null,
          reason: ManifestUnresolvedSourceReason,
          includeInFailedFiles: boolean,
        ) => {
          sourceSummary!.failed.push({ objectId, reason })
          recordUnresolved({ kind: 'external_object', moduleId, target: source.id, reason })
          if (includeInFailedFiles && objectId && !failedFiles.some((failure) => failure.attachmentId === objectId)) {
            failedFiles.push({ attachmentId: objectId, reason })
          }
        }

        let refs
        try {
          const ctx = deps.externalObjectContext
            ? deps.externalObjectContext(controller.signal)
            : deps.strategyContext(null as never, null, controller.signal)
          refs = await source.enumerate(ctx)
        } catch (error) {
          try {
            getTelemetryRuntime()?.reportError(error, {
              module: 'data_exit',
              code: 'data_exit.external_source_failed',
              attributes: { runId: input.runId, sourceId: source.id },
            })
          } catch (telemetryError) {
            logger.error('External source error reporting failed', { err: telemetryError })
          }
          recordUnresolved({
            kind: 'external_object_source',
            moduleId,
            target: source.id,
            reason: 'source_enumeration_failed',
          })
          completedExternalSources.add(source.id)
          continue
        }

        for (const ref of refs) {
          if (await checkCancelled()) break
          const safeId = validateExternalObjectId(ref?.id, source.kind)
          if (!safeId) {
            recordObjectFailure(null, 'invalid_object_id', false)
            continue
          }
          const objectKey = `${source.id}:${safeId}`
          if (writtenExternalObjectKeys.has(objectKey)) continue

          if (source.kind === 'attachment') {
            if (typeof ref.path === 'string' && ref.path.length > 0 && !validateSafeRelativeStoragePath(ref.path)) {
              recordObjectFailure(safeId, 'invalid_object_path', true)
              continue
            }
            if (written.has(safeId)) {
              writtenExternalObjectKeys.add(objectKey)
              continue
            }
            const rows = await loadAttachmentRows(deps.exec, [safeId], input.scope.tenantId, input.scope.organizationId)
            if (rows.length === 0) {
              recordObjectFailure(safeId, 'out_of_scope_or_not_found', true)
              continue
            }
            const row = rows[0]
            if (
              !validateSafePartitionCode(row.partition_code) ||
              !validateSafeRelativeStoragePath(row.storage_path) ||
              !validateExternalObjectPathScope(row.storage_path, input.scope)
            ) {
              recordObjectFailure(safeId, 'invalid_storage_path', true)
              continue
            }
            if (!deps.readAttachment) {
              recordObjectFailure(safeId, 'storage_unavailable', true)
              continue
            }
            let stream: Readable
            try {
              stream = await deps.readAttachment(row)
            } catch (error) {
              getTelemetryRuntime()?.reportError(error, { module: 'data_exit', code: 'data_exit.attachment_unreadable' })
              recordObjectFailure(safeId, 'unreadable', true)
              continue
            }
            const metadata = Buffer.from(JSON.stringify(toJsonValue(buildSafeAttachmentMetadata(row))), 'utf8')
            await partSet.addGroup([
              {
                name: `files/${row.id}`,
                source: async () => stream,
                estimatedBytes: Math.max(0, row.file_size),
                compress: !isAlreadyCompressedMime(row.mime_type),
                attachmentId: row.id,
              },
              { name: `files/${row.id}.json`, source: metadata, estimatedBytes: metadata.length },
            ])
            written.add(row.id)
            writtenExternalObjectKeys.add(objectKey)
            sourceSummary.ok += 1
          } else {
            const parsedPath = parseExternalStoragePath(ref?.path)
            if (!parsedPath) {
              recordObjectFailure(safeId, 'invalid_object_path', false)
              continue
            }
            if (!validateExternalObjectPathScope(parsedPath.storagePath, input.scope)) {
              recordObjectFailure(safeId, 'out_of_scope_or_not_found', false)
              continue
            }
            if (!deps.readExternalObject) {
              recordObjectFailure(safeId, 'storage_unavailable', false)
              continue
            }
            let stream: Readable
            try {
              stream = await deps.readExternalObject({
                partitionCode: parsedPath.partitionCode,
                storagePath: parsedPath.storagePath,
                scope: input.scope,
                moduleId,
                sourceId: source.id,
                kind: source.kind,
                objectId: safeId,
              })
            } catch (error) {
              getTelemetryRuntime()?.reportError(error, { module: 'data_exit', code: 'data_exit.external_object_unreadable' })
              recordObjectFailure(safeId, mapExternalObjectReadError(error), false)
              continue
            }
            const basePath = externalObjectArchiveBasePath(moduleId, source.id, safeId)
            const metadata = Buffer.from(
              JSON.stringify(
                toJsonValue({
                  id: safeId,
                  sourceId: source.id,
                  kind: source.kind,
                  contentType: ref.contentType ?? null,
                  sizeBytes: ref.sizeBytes ?? null,
                }),
              ),
              'utf8',
            )
            await partSet.addGroup([
              {
                name: basePath,
                source: async () => stream,
                estimatedBytes: Math.max(0, Number(ref.sizeBytes ?? 0)),
                compress: !isAlreadyCompressedMime(ref.contentType),
              },
              { name: `${basePath}.json`, source: metadata, estimatedBytes: metadata.length },
            ])
            writtenExternalObjectKeys.add(objectKey)
            sourceSummary.ok += 1
          }
        }
        if (!controller.signal.aborted) completedExternalSources.add(source.id)
      }
    }

    if (controller.signal.aborted) {
      await partSet.sealCurrent()
      return finalizeResult('cancelled', null)
    }

    const excludedTenantShared =
      input.excludedTenantShared !== undefined
        ? input.excludedTenantShared
        : isGdprReturn
          ? await countExcludedTenantShared({
              exec: deps.exec,
              plan: input.plan,
              scope: input.scope,
              isCancelled: checkCancelled,
            })
          : {}

    if (controller.signal.aborted) {
      await partSet.sealCurrent()
      return finalizeResult('cancelled', null)
    }

    const finishedAt = now().toISOString()
    const manifestItems: ManifestItem[] = states.map((state, index) => ({
      moduleId: state.moduleId,
      strategyId: state.strategyId,
      format: state.format,
      status: state.status === 'failed' ? 'failed' : 'done',
      rows: state.recordsDone,
      files: state.files,
      errorCode: state.errorCode,
      restarted: state.restarted || undefined,
      unmapped: (() => {
        const item = input.plan.items[index]
        return item.kind === 'table' && item.unmapped ? true : undefined
      })(),
    }))
    const usesPlainAllowlist = isGdprReturn || input.mode === 'plain'
    const mergedUnresolved: ManifestUnresolvedSource[] = []
    if (usesPlainAllowlist) {
      const seen = new Set<string>()
      for (const entry of [...(input.plan.unresolvedSources ?? []), ...runtimeUnresolvedSources]) {
        const key = `${entry.kind}|${entry.moduleId}|${entry.target}|${entry.reason}`
        if (seen.has(key)) continue
        seen.add(key)
        mergedUnresolved.push(entry)
      }
      mergedUnresolved.sort(
        (left, right) =>
          left.moduleId.localeCompare(right.moduleId) ||
          left.kind.localeCompare(right.kind) ||
          left.target.localeCompare(right.target) ||
          left.reason.localeCompare(right.reason),
      )
    }
    const mergedOmittedColumns = usesPlainAllowlist ? serializeRecordSets(omittedColumnsMap) : input.plan.omittedColumns
    const mergedOmittedNestedPaths = usesPlainAllowlist ? serializeRecordSets(omittedNestedPathsMap) : undefined
    const maps = input.mode === 'encrypted' && deps.encryptionMaps ? await deps.encryptionMaps() : null
    let manifest: DataExitManifest | null = null
    await partSet.finish((_sealedParts, finalSeq, oversize) => {
      const partRefs: ManifestPartRef[] = [
        ...parts,
        { seq: finalSeq, file: `part-${String(finalSeq).padStart(4, '0')}.zip`, sizeBytes: null, sha256: null, oversize, final: true },
      ]
      manifest = buildManifest({
        profile,
        runId: input.runId,
        scope: input.scope,
        mode: input.mode,
        includeFiles: input.includeFiles,
        generatedAt: { startedAt, finishedAt },
        modules: manifestItems,
        omittedColumns: mergedOmittedColumns,
        ...(usesPlainAllowlist
          ? {
              omittedNestedPaths: mergedOmittedNestedPaths,
              policyExemptions: input.plan.policyExemptions ?? [],
              unresolvedSources: mergedUnresolved,
              ...(isGdprReturn ? { externalObjects: externalObjectResults } : {}),
            }
          : {}),
        excludedTables: input.plan.skipped,
        excludedTenantShared,
        files: { ok: written.size, failed: failedFiles },
        oversizeParts: partRefs.filter((part) => part.oversize).map((part) => part.seq),
        restartedItems: states.filter((state) => state.restarted).map((state) => state.strategyId),
        parts: partRefs,
      })
      const trailer: PartEntry[] = []
      if (maps !== null) {
        const body = JSON.stringify(maps, null, 2)
        trailer.push({ name: 'encryption/maps.json', source: body, estimatedBytes: body.length })
      }
      const manifestBody = JSON.stringify(manifest, null, 2)
      const indexBody = JSON.stringify(buildIndex(partRefs), null, 2)
      trailer.push({ name: 'manifest.json', source: manifestBody, estimatedBytes: manifestBody.length })
      trailer.push({ name: 'index.json', source: indexBody, estimatedBytes: indexBody.length })
      return trailer
    })
    const resolvedManifest = manifest as DataExitManifest | null
    return finalizeResult(resolvedManifest?.status === 'complete' ? 'completed' : 'incomplete', resolvedManifest)
  } catch (error) {
    await partSet.abort()
    throw error
  }

  function finalizeResult(status: ExecutorResult['status'], manifest: DataExitManifest | null): ExecutorResult {
    const current = progress()
    return {
      status,
      manifest,
      items: states,
      parts,
      totals: {
        records: current.recordsDone,
        files: written.size + (isGdprReturn ? nonAttachmentExternalFilesCount() : 0),
        bytes: parts.reduce((sum, part) => sum + (part.sizeBytes ?? 0), 0),
        parts: parts.length,
      },
    }
  }
}
