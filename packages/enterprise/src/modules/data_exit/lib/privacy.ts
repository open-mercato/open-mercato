import { LockMode, type EntityManager } from '@mikro-orm/postgresql'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import {
  type PrivacyCountResult,
  type PrivacyEraseOptions,
  type PrivacyEraseResult,
  type PrivacyErasureRecordRef,
  type PrivacyExportResult,
  type PrivacyHandler,
  type PrivacyRequest,
  type PrivacyScope,
} from '@open-mercato/shared/modules/privacy'
import { DataExitPart, DataExitRun } from '../data/entities'
import type { PartStorage } from './partStorage'
import { deletePendingPartUpload, deleteSealedPart } from './runStore'
import { DataExitError } from './tableJsonExporter'

function scopeWhere(scope: PrivacyScope): Record<string, unknown> {
  if (!scope.organizationId) return { tenantId: scope.tenantId }
  return {
    tenantId: scope.tenantId,
    $or: [{ organizationId: scope.organizationId }, { organizationId: null }],
  }
}

function toIso(value: Date | string | null | undefined): string | null {
  if (!value) return null
  return value instanceof Date ? value.toISOString() : String(value)
}

function subjectKeyFor(kind: string, id: string): string {
  return `subject:${kind}:${id}`
}

function runMatchesSubject(run: DataExitRun, kind: string, id: string): boolean {
  const canonicalKey = subjectKeyFor(kind, id)
  if (Array.isArray(run.subjectKeys) && run.subjectKeys.includes(canonicalKey)) return true
  if (run.subjectRequest?.subjects?.some((s) => s.kind === kind && s.id === id)) return true
  return false
}

export type DataExitPrivacyHandlerDeps = {
  partStorage?: Pick<PartStorage, 'remove'> & Partial<Pick<PartStorage, 'removePending'>>
  now?: () => Date
}

export function createDataExitPrivacyHandler(
  em: EntityManager,
  deps: DataExitPrivacyHandlerDeps = {},
): PrivacyHandler {
  const nowFn = deps.now ?? (() => new Date())

  const findMatchingRuns = async (request: PrivacyRequest): Promise<DataExitRun[]> => {
    if (!request.subject || !request.scope.tenantId) return []
    const decryptScope = { tenantId: request.scope.tenantId, organizationId: request.scope.organizationId }

    if (request.subject.kind === 'auth:user') {
      const byRequester = await findWithDecryption(
        em,
        DataExitRun,
        { ...scopeWhere(request.scope), requestedByUserId: request.subject.id },
        { orderBy: { createdAt: 'asc' } },
        decryptScope,
      )
      const subjectRuns = await findWithDecryption(
        em,
        DataExitRun,
        { ...scopeWhere(request.scope), kind: 'subject' },
        { orderBy: { createdAt: 'asc' } },
        decryptScope,
      )
      const matched = new Map<string, DataExitRun>(byRequester.map((run) => [run.id, run]))
      for (const run of subjectRuns) {
        if (runMatchesSubject(run, 'auth:user', request.subject.id)) {
          matched.set(run.id, run)
        }
      }
      return Array.from(matched.values())
    }

    const subjectRuns = await findWithDecryption(
      em,
      DataExitRun,
      { ...scopeWhere(request.scope), kind: 'subject' },
      { orderBy: { createdAt: 'asc' } },
      decryptScope,
    )
    return subjectRuns.filter((run) => runMatchesSubject(run, request.subject!.kind, request.subject!.id))
  }

  const findPriorSubjectExportRuns = async (request: PrivacyRequest): Promise<DataExitRun[]> => {
    if (!request.subject || !request.scope.tenantId) return []
    const decryptScope = { tenantId: request.scope.tenantId, organizationId: request.scope.organizationId }
    const subjectRuns = await findWithDecryption(
      em,
      DataExitRun,
      { ...scopeWhere(request.scope), kind: 'subject', deletedAt: null },
      { orderBy: { createdAt: 'asc' } },
      decryptScope,
    )
    return subjectRuns.filter((run) => runMatchesSubject(run, request.subject!.kind, request.subject!.id))
  }

  return {
    async countSubject(request: PrivacyRequest): Promise<PrivacyCountResult> {
      const runs = await findMatchingRuns(request)
      return {
        sections: runs.length > 0 ? [{ key: 'data_exit_runs', records: runs.length }] : [],
        files: 0,
      }
    },

    async exportSubject(request: PrivacyRequest): Promise<PrivacyExportResult> {
      const runs = await findMatchingRuns(request)
      return {
        sections: runs.length > 0
          ? [
              {
                key: 'data_exit_runs',
                records: runs.map((run) => ({
                  id: run.id,
                  kind: run.kind,
                  mode: run.mode,
                  status: run.status,
                  organizationId: run.organizationId ?? null,
                  requestedByUserId: run.requestedByUserId ?? null,
                  identifierKinds: Array.from(
                    new Set((run.subjectRequest?.identifiers ?? []).map((entry) => entry.kind)),
                  ),
                  subjectCount: run.subjectRequest?.subjects?.length ?? 0,
                  totals: run.totals ?? null,
                  createdAt: toIso(run.createdAt),
                  finishedAt: toIso(run.finishedAt),
                  retentionExpiresAt: toIso(run.retentionExpiresAt),
                })),
              },
            ]
          : [],
      }
    },

    async eraseSubject(request: PrivacyRequest, opts: PrivacyEraseOptions): Promise<PrivacyEraseResult> {
      if (!request.subject || !request.scope.tenantId) {
        return {
          deleted: 0,
          anonymized: 0,
          retained: [],
          touched: [],
          filesToDelete: [],
          blockers: [],
          tableBreakdown: [],
        }
      }

      const matchingRuns = await findPriorSubjectExportRuns(request)
      if (matchingRuns.length === 0) {
        return {
          deleted: 0,
          anonymized: 0,
          retained: [],
          touched: [],
          filesToDelete: [],
          blockers: [],
          tableBreakdown: [],
        }
      }

      const runIds = matchingRuns.map((run) => run.id)
      const now = nowFn()
      const cleanup = opts.dryRun ? em : em.fork()
      const runs = opts.dryRun
        ? matchingRuns
        : await cleanup.transactional(async (tx) => {
            const locked = await findWithDecryption(
              tx,
              DataExitRun,
              { ...scopeWhere(request.scope), id: { $in: runIds }, kind: 'subject', deletedAt: null },
              { lockMode: LockMode.PESSIMISTIC_WRITE, orderBy: { id: 'asc' }, refresh: true },
              { tenantId: request.scope.tenantId, organizationId: request.scope.organizationId },
            )
            for (const run of locked) {
              run.status = 'expired'
              run.leaseId = null
              run.cancelRequested = true
              run.finishedAt ??= now
              run.retentionExpiresAt ??= now
              run.resumable = false
              run.archivePassword = null
              run.updatedAt = now
              if (run.totals) run.totals = { records: run.totals.records, files: 0, bytes: 0, parts: 0 }
              if (run.subjectRequest) {
                run.subjectRequest = {
                  identifiers: [],
                  subjects: (run.subjectRequest.subjects ?? []).map(({ kind, id }) => ({ kind, id, maskedLabel: '' })),
                }
              }
            }
            await tx.flush()
            return locked
          })
      const liveParts = await findWithDecryption(
        cleanup,
        DataExitPart,
        { runId: { $in: runs.map((run) => run.id) }, deletedAt: null },
        { orderBy: { seq: 'asc' } },
        request.scope,
      )

      if (opts.dryRun) {
        const needsScrubCount = runs.filter((run) =>
          Boolean(run.subjectRequest?.identifiers?.length)
          || Boolean(run.subjectRequest?.subjects?.some((subject) => subject.maskedLabel))
          || run.status === 'scheduled' || run.status === 'queued' || run.status === 'running'
          || Boolean(run.checkpoint?.pendingPartUploads?.length)
          || liveParts.some((part) => part.runId === run.id),
        ).length
        return {
          deleted: liveParts.length,
          anonymized: needsScrubCount,
          retained: [],
          blockers: [],
          filesToDelete: [],
          tableBreakdown: [
            ...(needsScrubCount > 0 ? [{ table: 'data_exit_runs', action: 'anonymize' as const, count: needsScrubCount }] : []),
            ...(liveParts.length > 0 ? [{ table: 'data_exit_parts', action: 'delete' as const, count: liveParts.length }] : []),
          ],
          touched: matchingRuns.map((run) => ({
            entityType: 'data_exit:data_exit_run',
            recordId: run.id,
            organizationId: run.organizationId ?? null,
          })),
        }
      }

      const partsByRun = new Map<string, DataExitPart[]>()
      for (const part of liveParts) {
        const list = partsByRun.get(part.runId) ?? []
        list.push(part)
        partsByRun.set(part.runId, list)
      }

      const failedPartIds: string[] = []
      const pendingRuns: PrivacyErasureRecordRef[] = []
      const touched: PrivacyErasureRecordRef[] = []
      let deletedParts = 0

      for (const run of runs) {
        const scope = { tenantId: run.tenantId, organizationId: run.organizationId ?? null }
        const ref: PrivacyErasureRecordRef = {
          entityType: 'data_exit:data_exit_run',
          recordId: run.id,
          organizationId: scope.organizationId,
        }
        touched.push(ref)

        let pendingUploadFailed = false
        for (const key of run.checkpoint?.pendingPartUploads ?? []) {
          try {
            await deletePendingPartUpload(cleanup, run.id, key, async () => {
              if (!deps.partStorage?.removePending) throw new DataExitError('storage_unavailable')
              await deps.partStorage.removePending(scope, key)
            })
          } catch (error) {
            getTelemetryRuntime()?.reportError(error, { module: 'data_exit', code: 'data_exit.erasure_pending_upload_failed' })
            pendingUploadFailed = true
          }
        }
        if (pendingUploadFailed) pendingRuns.push(ref)

        for (const part of partsByRun.get(run.id) ?? []) {
          try {
            const deleted = await deleteSealedPart(cleanup, part, now, async () => {
              if (!deps.partStorage) throw new DataExitError('storage_unavailable')
              await deps.partStorage.remove(scope, part.storageKey)
            })
            if (deleted) deletedParts += 1
          } catch (error) {
            getTelemetryRuntime()?.reportError(error, { module: 'data_exit', code: 'data_exit.erasure_archive_delete_failed' })
            failedPartIds.push(part.id)
          }
        }
      }

      const scrubbedRuns = runs.length
      return {
        deleted: deletedParts,
        anonymized: scrubbedRuns,
        retained: [],
        blockers: [],
        touched,
        anonymizedRefs: touched,
        filesToDelete: [],
        tableBreakdown: [
          ...(scrubbedRuns > 0 ? [{ table: 'data_exit_runs', action: 'anonymize' as const, count: scrubbedRuns }] : []),
          ...(deletedParts > 0 ? [{ table: 'data_exit_parts', action: 'delete' as const, count: deletedParts }] : []),
        ],
        pending: failedPartIds.length > 0 || pendingRuns.length > 0
          ? { fileIds: failedPartIds, refs: pendingRuns }
          : null,
      }
    },
  }
}
