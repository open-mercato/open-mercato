import crypto from 'node:crypto'
import type { Readable } from 'node:stream'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import {
  normalizePrivacyIdentifier,
  type PrivacyHandler,
  type PrivacyIdentifier,
  type PrivacyLookup,
  type PrivacyScope,
  type PrivacySubject,
} from '@open-mercato/shared/modules/privacy'
import type { DataExitScope } from '@open-mercato/shared/modules/data-exit'
import type { DataExitSubjectRequest } from '../data/entities'
import { isAlreadyCompressedMime } from './fileStreamer'
import { buildIndex, buildReadme, type ManifestPartRef } from './manifest'
import type {
  ExecutorCheckpoint,
  ExecutorItemState,
  ExecutorProgress,
  ExecutorResult,
} from './runExecutor'
import { maskIdentifierValue } from './subjectMasking'
import {
  getCanonicalSubjectKinds,
  type NotCoveredModuleEntry,
  type RegisteredPrivacyClass,
  type SubjectPrivacyRegistry,
} from './subjectRegistry'
import { toJsonValue } from './tableJsonExporter'
import { ZipPartSet, type PartEntry, type SealedPart } from './zipPartWriter'

const logger = createLogger('data_exit').child({ component: 'subject-executor' })

export type SubjectAttachmentReadEntry = {
  id: string
  fileName: string
  mimeType: string
  fileSize: number
  partitionCode: string
  entityId: string
  recordId: string
  openStream: () => Promise<Readable>
}

export type SubjectAttachmentReader = (
  scope: PrivacyScope,
  ids: readonly string[],
) => Promise<SubjectAttachmentReadEntry[]>

export type SubjectDocumentClassSummary = {
  classId: string
  moduleId: string
  status: 'done' | 'failed'
  errorCode: string | null
  sections: Array<{ key: string; file: string; records: number }>
}

export type SubjectExportDocument = {
  schemaVersion: 1
  format: 'open-mercato.data-exit.subject'
  runId: string
  status: 'complete' | 'incomplete'
  request: {
    identifierKinds: string[]
    maskedIdentifiers: Array<{ kind: string; maskedValue: string }>
  }
  scope: DataExitScope
  generatedAt: {
    startedAt: string
    finishedAt: string
  }
  subjects: Array<{ kind: string; id: string; maskedLabel?: string }>
  classes: SubjectDocumentClassSummary[]
  files: {
    ok: Array<{ attachmentId: string; fileName: string; path: string }>
    failed: Array<{ attachmentId: string; reason: string }>
  }
  related: PrivacySubject[]
  notCovered: NotCoveredModuleEntry[]
  coverLetter: {
    basis: string
    generatedAt: string
    notice: string
  }
}

export type SubjectPlanItem = {
  moduleId: string
  strategyId: string
  format: 'subject_jsonl'
  dataClass: RegisteredPrivacyClass
  subjects: PrivacySubject[]
}

export function buildSubjectPlanItems(
  registry: SubjectPrivacyRegistry,
  subjects: readonly PrivacySubject[],
): SubjectPlanItem[] {
  const canonicalSubjectKinds = getCanonicalSubjectKinds(registry)
  const knownSubjects = subjects.filter((subject) => canonicalSubjectKinds.has(subject.kind))
  const items: SubjectPlanItem[] = []
  for (const dataClass of registry.classes) {
    if (dataClass.capabilities && !dataClass.capabilities.includes('export')) continue
    const matched =
      dataClass.subjectKinds.length === 0
        ? [...knownSubjects]
        : knownSubjects.filter((subject) => dataClass.subjectKinds.includes(subject.kind))
    if (matched.length === 0) continue
    items.push({
      moduleId: dataClass.moduleId,
      strategyId: `privacy:${dataClass.id}`,
      format: 'subject_jsonl',
      dataClass,
      subjects: matched,
    })
  }
  return items
}

function buildLookup(
  identifiers: PrivacyIdentifier[] | undefined,
  registry: SubjectPrivacyRegistry,
): PrivacyLookup {
  if (!identifiers || identifiers.length === 0) return {}
  const normalized = identifiers
    .map((entry) => normalizePrivacyIdentifier(entry, registry.normalizeModes))
    .filter((entry) => entry.value.length > 0)
  const emails = normalized.filter((entry) => entry.kind === 'email').map((entry) => entry.value)
  const phones = normalized.filter((entry) => entry.kind === 'phone').map((entry) => entry.value)
  return {
    ...(emails.length > 0 ? { emails } : {}),
    ...(phones.length > 0 ? { phones } : {}),
    ...(normalized.length > 0 ? { identifiers: normalized } : {}),
  }
}

function sanitizeSegment(value: string): string {
  const cleaned = value.replace(/[^A-Za-z0-9_.-]/g, '_')
  return cleaned.length > 0 ? cleaned : 'records'
}

export type ExecuteSubjectExportInput = {
  runId: string
  scope: DataExitScope
  subjectRequest: DataExitSubjectRequest
  includeFiles: boolean
  partSizeBytes: number
  workspaceDir: string
  registry: SubjectPrivacyRegistry
  archivePassword?: string | null
  resume?: ExecutorCheckpoint | null
}

export type ExecuteSubjectExportDeps = {
  resolveHandler: (dataClass: RegisteredPrivacyClass) => PrivacyHandler | null
  readAttachmentsByIds?: SubjectAttachmentReader
  onSeal: (part: SealedPart, checkpoint: ExecutorCheckpoint) => Promise<void>
  onProgress?: (progress: ExecutorProgress, items: readonly ExecutorItemState[]) => Promise<void>
  isCancelled?: () => Promise<boolean>
  now?: () => Date
}

function cloneState(state: ExecutorItemState): ExecutorItemState {
  return { ...state, files: state.files.map((file) => ({ ...file })) }
}

function subjectKey(subject: PrivacySubject): string {
  return `${subject.kind}\0${subject.id}`
}

export async function executeSubjectExport(
  input: ExecuteSubjectExportInput,
  deps: ExecuteSubjectExportDeps,
): Promise<ExecutorResult & { subjectDocument: SubjectExportDocument | null }> {
  const now = deps.now ?? (() => new Date())
  const startedAt = input.resume?.startedAt ?? now().toISOString()
  const planItems = buildSubjectPlanItems(input.registry, input.subjectRequest.subjects)
  const resumeStates = new Map((input.resume?.items ?? []).map((s) => [s.strategyId, s]))

  const states: ExecutorItemState[] = planItems.map((item) => {
    const prev = resumeStates.get(item.strategyId)
    if (prev?.status === 'skipped') {
      return { ...cloneState(prev), status: 'failed', errorCode: 'handler_unavailable' }
    }
    if (prev) {
      if (prev.status === 'running') return { ...cloneState(prev), status: 'queued', restarted: true }
      return cloneState(prev)
    }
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
  })

  const flushed: ExecutorItemState[] = states.map(cloneState)
  const sealedWritten = new Set(input.resume?.writtenAttachmentIds ?? [])
  const written = new Set(sealedWritten)
  const sealedManifest = input.resume
    ? input.resume.subjectRequest?.sealedManifest ?? input.subjectRequest.sealedManifest
    : undefined
  const legacyIncomplete = Boolean(sealedManifest?.legacyIncomplete || (input.resume && !sealedManifest))
  const writtenFilesInfo = new Map((sealedManifest?.files ?? []).map((file) => [file.attachmentId, file]))
  const failedFiles = [...(input.resume?.failedFiles ?? [])]
  const parts: ManifestPartRef[] = [...(input.resume?.parts ?? [])]
  const relatedMap = new Map((sealedManifest?.related ?? []).map((subject) => [subjectKey(subject), subject]))
  const selectedSubjectKeys = new Set(input.subjectRequest.subjects.map(subjectKey))
  const classSectionSummaries = new Map<string, Array<{ key: string; file: string; records: number }>>()

  const privacyScope: PrivacyScope = {
    tenantId: input.scope.tenantId,
    ...(input.scope.organizationId ? { organizationId: input.scope.organizationId } : {}),
  }
  const lookup = buildLookup(input.subjectRequest.identifiers, input.registry)
  let cancelled = false
  let sealFailed = false

  const progress = (): ExecutorProgress => ({
    recordsDone: states.reduce((sum, s) => sum + s.recordsDone, 0),
    bytesDone: states.reduce((sum, s) => sum + s.bytesDone, 0),
    filesDone: states.reduce((sum, s) => sum + s.filesDone, 0),
    partsSealed: parts.length,
    currentItem: states.find((s) => s.status === 'running')?.strategyId ?? null,
  })

  const archiveEncrypted = Boolean(input.archivePassword && input.archivePassword.length > 0)
  const partSet = new ZipPartSet({
    workspaceDir: input.workspaceDir,
    partSizeBytes: input.partSizeBytes,
    startSeq: (input.resume?.partSeq ?? 0) + 1,
    filePrefix: input.runId,
    archivePassword: input.archivePassword,
    readme: (seq) => buildReadme({ runId: input.runId, scope: input.scope, mode: 'plain', seq, archiveEncrypted }),
    onSeal: async (part) => {
      for (const id of part.attachmentIds) sealedWritten.add(id)
      parts.push({
        seq: part.seq,
        file: part.fileName,
        sizeBytes: part.sizeBytes,
        sha256: part.sha256,
        oversize: part.oversize,
      })
      try {
        await deps.onSeal(part, {
          partSeq: part.seq,
          items: flushed.map(cloneState),
          writtenAttachmentIds: Array.from(sealedWritten),
          pendingAttachmentIds: [],
          failedFiles: [...failedFiles],
          parts: [...parts],
          startedAt,
          subjectRequest: {
            ...input.subjectRequest,
            sealedManifest: {
              files: Array.from(writtenFilesInfo.values()).filter((file) => sealedWritten.has(file.attachmentId)),
              related: Array.from(relatedMap.values()),
              ...(legacyIncomplete ? { legacyIncomplete } : {}),
            },
          },
        })
      } catch (error) {
        sealFailed = true
        throw error
      }
    },
  })

  try {
    for (let index = 0; index < planItems.length; index++) {
      const item = planItems[index]
      const state = states[index]
      if (state.status === 'done' || state.status === 'failed') {
        if (state.files.length > 0) {
          const restored = state.files.map((file) => {
            const base = file.path.split('/').pop() ?? file.path
            const key = base.replace(/(\.\d+)?\.jsonl$/, '')
            return { key, file: file.path, records: file.rows }
          })
          classSectionSummaries.set(item.dataClass.id, restored)
        }
        continue
      }
      if (deps.isCancelled && (await deps.isCancelled())) {
        cancelled = true
        break
      }

      state.status = 'running'
      try {
        const handler = deps.resolveHandler(item.dataClass)
        if (!handler) {
          state.status = 'failed'
          state.errorCode = 'handler_unavailable'
          flushed[index] = cloneState(state)
          await deps.onProgress?.(progress(), states)
          continue
        }
        const sectionRecords = new Map<string, Array<Record<string, unknown>>>()
        const attachmentIdsToExport = new Map<string, string>()
        const classRelated = new Map<string, PrivacySubject>()

        if (typeof handler.exportSubject !== 'function') {
          state.status = 'skipped'
          continue
        }
        for (const subject of item.subjects) {
          const exported = await handler.exportSubject({
            scope: privacyScope,
            subject,
            lookup,
          })
          for (const section of exported.sections) {
            if (section.records.length === 0) continue
            const list = sectionRecords.get(section.key) ?? []
            list.push(...section.records)
            sectionRecords.set(section.key, list)
          }
          for (const fileRef of exported.files ?? []) {
            if (fileRef.attachmentId && !attachmentIdsToExport.has(fileRef.attachmentId)) {
              attachmentIdsToExport.set(fileRef.attachmentId, fileRef.fileName)
            }
          }
          for (const rel of exported.related ?? []) {
            const relKey = subjectKey(rel)
            if (!selectedSubjectKeys.has(relKey) && !relatedMap.has(relKey)) {
              classRelated.set(relKey, rel)
            }
          }
        }

        const sectionSummaries: Array<{ key: string; file: string; records: number }> = []
        for (const [sectionKey, records] of sectionRecords.entries()) {
          const safeSection = sanitizeSegment(sectionKey)
          const entryPath = `modules/${item.moduleId}/${safeSection}.jsonl`
          const sealedSection = state.files.find((file) => file.path === entryPath)
          if (sealedSection) {
            sectionSummaries.push({ key: sectionKey, file: entryPath, records: sealedSection.rows })
            continue
          }
          const lines = records.map((record) => `${JSON.stringify(toJsonValue(record))}\n`)
          const body = Buffer.from(lines.join(''), 'utf8')
          await partSet.add({ name: entryPath, source: body, estimatedBytes: body.length })
          state.recordsDone += records.length
          state.bytesDone += body.length
          state.files.push({
            path: entryPath,
            rows: records.length,
            bytes: body.length,
            sha256: crypto.createHash('sha256').update(body).digest('hex'),
            part: partSet.nextSeq,
          })
          sectionSummaries.push({ key: sectionKey, file: entryPath, records: records.length })
          flushed[index] = cloneState(state)
        }
        classSectionSummaries.set(item.dataClass.id, sectionSummaries)

        if (input.includeFiles && deps.readAttachmentsByIds && attachmentIdsToExport.size > 0) {
          const pendingIds = Array.from(attachmentIdsToExport.keys()).filter((id) => !written.has(id))
          if (pendingIds.length > 0) {
            const entries = await deps.readAttachmentsByIds(privacyScope, pendingIds)
            const foundIds = new Set(entries.map((entry) => entry.id))
            for (const missingId of pendingIds) {
              if (!foundIds.has(missingId) && !failedFiles.some((f) => f.attachmentId === missingId)) {
                failedFiles.push({ attachmentId: missingId, reason: 'not_found' })
              }
            }
            for (const entry of entries) {
              if (written.has(entry.id)) continue
              let stream: Readable
              try {
                stream = await entry.openStream()
              } catch (streamError) {
                getTelemetryRuntime()?.reportError(streamError, {
                  module: 'data_exit',
                  code: 'data_exit.subject_attachment_unreadable',
                })
                if (!failedFiles.some((f) => f.attachmentId === entry.id)) {
                  failedFiles.push({ attachmentId: entry.id, reason: 'unreadable' })
                }
                continue
              }
              const metaBuf = Buffer.from(
                JSON.stringify({
                  id: entry.id,
                  fileName: entry.fileName,
                  mimeType: entry.mimeType,
                  fileSize: entry.fileSize,
                  entityId: entry.entityId,
                  recordId: entry.recordId,
                  partitionCode: entry.partitionCode,
                }),
                'utf8',
              )
              const fileEntryPath = `files/${entry.id}`
              await partSet.addGroup([
                {
                  name: fileEntryPath,
                  source: async () => stream,
                  estimatedBytes: Math.max(0, entry.fileSize),
                  compress: !isAlreadyCompressedMime(entry.mimeType),
                  attachmentId: entry.id,
                },
                {
                  name: `${fileEntryPath}.json`,
                  source: metaBuf,
                  estimatedBytes: metaBuf.length,
                },
              ])
              written.add(entry.id)
              writtenFilesInfo.set(entry.id, {
                attachmentId: entry.id,
                fileName: entry.fileName,
                path: fileEntryPath,
              })
              const previousFailure = failedFiles.findIndex((file) => file.attachmentId === entry.id)
              if (previousFailure !== -1) failedFiles.splice(previousFailure, 1)
              state.filesDone += 1
              state.bytesDone += Math.max(0, entry.fileSize)
              flushed[index] = cloneState(state)
            }
          }
        }

        for (const [key, related] of classRelated) relatedMap.set(key, related)
        state.status = 'done'
        flushed[index] = cloneState(state)
      } catch (error) {
        if (sealFailed) throw error
        logger.error('Subject export privacy class failed', {
          err: error,
          runId: input.runId,
          classId: item.dataClass.id,
        })
        getTelemetryRuntime()?.reportError(error, {
          module: 'data_exit',
          code: 'data_exit.subject_class_failed',
          attributes: { runId: input.runId, classId: item.dataClass.id },
        })
        state.status = 'failed'
        state.errorCode = 'handler_failed'
        flushed[index] = cloneState(state)
      }

      await deps.onProgress?.(progress(), states)
    }

    if (cancelled) {
      await partSet.sealCurrent()
      return finalize('cancelled', null)
    }

    const finishedAt = now().toISOString()
    const hasFailure = legacyIncomplete || states.some((state) => state.status === 'failed') || failedFiles.length > 0
    const docStatus: SubjectExportDocument['status'] = hasFailure ? 'incomplete' : 'complete'

    const maskedIdentifiers = (input.subjectRequest.identifiers ?? []).map((entry) => ({
      kind: entry.kind,
      maskedValue: maskIdentifierValue(entry.kind, entry.value),
    }))
    const identifierKinds = Array.from(new Set(maskedIdentifiers.map((entry) => entry.kind))).sort((a, b) =>
      a.localeCompare(b),
    )

    const classSummaries: SubjectDocumentClassSummary[] = planItems.map((item, idx) => ({
      classId: item.dataClass.id,
      moduleId: item.moduleId,
      status: states[idx].status === 'failed' ? 'failed' : 'done',
      errorCode: states[idx].errorCode,
      sections: classSectionSummaries.get(item.dataClass.id) ?? [],
    }))

    let subjectDocument: SubjectExportDocument | null = null
    await partSet.finish((_sealedParts, finalSeq, oversize) => {
      const partRefs: ManifestPartRef[] = [
        ...parts,
        {
          seq: finalSeq,
          file: `part-${String(finalSeq).padStart(4, '0')}.zip`,
          sizeBytes: null,
          sha256: null,
          oversize,
          final: true,
        },
      ]
      subjectDocument = {
        schemaVersion: 1,
        format: 'open-mercato.data-exit.subject',
        runId: input.runId,
        status: docStatus,
        request: {
          identifierKinds,
          maskedIdentifiers,
        },
        scope: input.scope,
        generatedAt: { startedAt, finishedAt },
        subjects: input.subjectRequest.subjects.map((subject) => ({
          kind: subject.kind,
          id: subject.id,
          ...(subject.maskedLabel ? { maskedLabel: subject.maskedLabel } : {}),
        })),
        classes: classSummaries,
        files: {
          ok: Array.from(writtenFilesInfo.values()),
          failed: failedFiles,
        },
        related: Array.from(relatedMap.values()),
        notCovered: [
          ...input.registry.notCovered,
          ...planItems.flatMap((item, index) => states[index].errorCode === 'handler_unavailable'
            ? [{ moduleId: item.moduleId, reason: 'handler_unavailable' }]
            : []),
          ...(legacyIncomplete ? [{ moduleId: 'data_exit', reason: 'checkpoint_manifest_unavailable' }] : []),
        ],
        coverLetter: {
          basis: 'Data subject access and portability request',
          generatedAt: finishedAt,
          notice:
            'This archive contains personal data held by enabled Open Mercato modules for the requested data subject(s). Password hashes, lookup hashes, session tokens, and credentials are omitted.',
        },
      }
      const subjectBody = JSON.stringify(subjectDocument, null, 2)
      const indexBody = JSON.stringify(buildIndex(partRefs), null, 2)
      const trailer: PartEntry[] = [
        { name: 'subject.json', source: subjectBody, estimatedBytes: Buffer.byteLength(subjectBody) },
        { name: 'index.json', source: indexBody, estimatedBytes: Buffer.byteLength(indexBody) },
      ]
      return trailer
    })

    return finalize(docStatus === 'complete' ? 'completed' : 'incomplete', subjectDocument)
  } catch (error) {
    await partSet.abort()
    throw error
  }

  function finalize(
    status: ExecutorResult['status'],
    subjectDocument: SubjectExportDocument | null,
  ): ExecutorResult & { subjectDocument: SubjectExportDocument | null } {
    const current = progress()
    return {
      status,
      manifest: null,
      subjectDocument,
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
