import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import crypto from 'node:crypto'
import type { Readable } from 'node:stream'
import type { DataExitBatch, DataExitContext, DataExitMode, DataExitScope } from '@open-mercato/shared/modules/data-exit'
import { dataExitBatchSchema } from '@open-mercato/shared/modules/data-exit'
import { DATA_EXIT_BATCH_SIZE } from './constants'
import { isAlreadyCompressedMime, loadAttachmentRows, type AttachmentFileReader, type AttachmentFileRow } from './fileStreamer'
import { buildIndex, buildManifest, buildReadme, chunkPath, type DataExitManifest, type ManifestFileChunk, type ManifestItem, type ManifestPartRef } from './manifest'
import { ATTACHMENT_ENTITY_ID, type DataExitPlan, type PlannedItem } from './planner'
import { DataExitError, readTableBatch, toJsonValue, type RowDecryptor, type SqlExecutor } from './tableJsonExporter'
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
  decrypt?: RowDecryptor
  strategyContext: (item: PlannedItem & { kind: 'strategy' }, cursor: unknown | null, signal: AbortSignal) => DataExitContext
  readAttachment?: AttachmentFileReader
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

export async function executeDataExit(input: ExecutorInput, deps: ExecutorDeps): Promise<ExecutorResult> {
  const now = deps.now ?? (() => new Date())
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
  const controller = new AbortController()

  const progress = (): ExecutorProgress => ({
    recordsDone: states.reduce((sum, state) => sum + state.recordsDone, 0),
    bytesDone: states.reduce((sum, state) => sum + state.bytesDone, 0),
    filesDone: states.reduce((sum, state) => sum + state.filesDone, 0),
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
    readme: (seq) => buildReadme({ runId: input.runId, scope: input.scope, mode: input.mode, seq, archiveEncrypted }),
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
            })
            for (const row of batch.rows) {
              const line = `${JSON.stringify(row)}\n`
              chunk.lines.push(line)
              chunk.rows += 1
              chunk.bytes += Buffer.byteLength(line)
            }
            state.recordsDone += batch.rows.length
            cursor = batch.cursor
            if (item.entityId === ATTACHMENT_ENTITY_ID) {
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
    const maps = input.mode === 'encrypted' && deps.encryptionMaps ? await deps.encryptionMaps() : null
    let manifest: DataExitManifest | null = null
    await partSet.finish((_sealedParts, finalSeq, oversize) => {
      const partRefs: ManifestPartRef[] = [
        ...parts,
        { seq: finalSeq, file: `part-${String(finalSeq).padStart(4, '0')}.zip`, sizeBytes: null, sha256: null, oversize, final: true },
      ]
      manifest = buildManifest({
        runId: input.runId,
        scope: input.scope,
        mode: input.mode,
        includeFiles: input.includeFiles,
        generatedAt: { startedAt, finishedAt },
        modules: manifestItems,
        omittedColumns: input.plan.omittedColumns,
        excludedTables: input.plan.skipped,
        excludedTenantShared: input.excludedTenantShared ?? {},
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
        files: written.size,
        bytes: parts.reduce((sum, part) => sum + (part.sizeBytes ?? 0), 0),
        parts: parts.length,
      },
    }
  }
}
