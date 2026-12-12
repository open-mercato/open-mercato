import type { EntityManager } from '@mikro-orm/postgresql'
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
import { DataExitPart, DataExitPartFile, DataExitRun } from '../data/entities'
import type { PartStorage } from './partStorage'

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
  partStorage?: Pick<PartStorage, 'remove'>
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
      const liveParts = typeof em.find === 'function'
        ? await em.find(DataExitPart, { runId: { $in: runIds }, deletedAt: null }, { orderBy: { seq: 'asc' } })
        : []

      const needsScrubCount = matchingRuns.filter((run) => {
        const hasIds = (run.subjectRequest?.identifiers?.length ?? 0) > 0
        const hasMasked = run.subjectRequest?.subjects?.some((s) => Boolean(s.maskedLabel)) ?? false
        const isActive = run.status === 'scheduled' || run.status === 'queued' || run.status === 'running'
        const hasParts = liveParts.some((part) => part.runId === run.id)
        return hasIds || hasMasked || isActive || hasParts
      }).length

      if (opts.dryRun) {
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

      const now = nowFn()
      const partsByRun = new Map<string, DataExitPart[]>()
      for (const part of liveParts) {
        const list = partsByRun.get(part.runId) ?? []
        list.push(part)
        partsByRun.set(part.runId, list)
      }

      const failedPartIds: string[] = []
      let deletedParts = 0
      let scrubbedRuns = 0
      const touched: PrivacyErasureRecordRef[] = []
      const anonymizedRefs: PrivacyErasureRecordRef[] = []

      for (const run of matchingRuns) {
        const runParts = partsByRun.get(run.id) ?? []
        let runPartFailure = false

        for (const part of runParts) {
          if (deps.partStorage) {
            try {
              await deps.partStorage.remove(
                { tenantId: run.tenantId, organizationId: run.organizationId ?? null },
                part.storageKey,
              )
            } catch {
              failedPartIds.push(part.id)
              runPartFailure = true
              continue
            }
          }
          part.deletedAt = now
          deletedParts += 1
          if (typeof em.nativeDelete === 'function') {
            await em.nativeDelete(DataExitPartFile, { runId: run.id, partSeq: part.seq })
          }
        }

        const isActive = run.status === 'scheduled' || run.status === 'queued' || run.status === 'running'
        if (isActive) {
          run.status = 'cancelled'
          run.cancelRequested = true
          run.finishedAt = now
          run.resumable = false
        } else if (!runPartFailure && runParts.length > 0 && run.status !== 'expired') {
          run.status = 'expired'
          run.resumable = false
        }

        if (!runPartFailure && runParts.length > 0) {
          run.totals = {
            records: run.totals?.records ?? 0,
            files: 0,
            bytes: 0,
            parts: 0,
          }
        }

        if (run.subjectRequest) {
          run.subjectRequest = {
            ...run.subjectRequest,
            identifiers: [],
            subjects: (run.subjectRequest.subjects ?? []).map((entry) => ({
              kind: entry.kind,
              id: entry.id,
              maskedLabel: '',
            })),
          }
        }
        run.archivePassword = null
        run.updatedAt = now
        scrubbedRuns += 1

        const ref: PrivacyErasureRecordRef = {
          entityType: 'data_exit:data_exit_run',
          recordId: run.id,
          organizationId: run.organizationId ?? null,
        }
        touched.push(ref)
        anonymizedRefs.push(ref)
      }

      if (typeof em.flush === 'function') {
        await em.flush()
      }

      return {
        deleted: deletedParts,
        anonymized: scrubbedRuns,
        retained: [],
        blockers: [],
        touched,
        anonymizedRefs,
        filesToDelete: [],
        tableBreakdown: [
          ...(scrubbedRuns > 0 ? [{ table: 'data_exit_runs', action: 'anonymize' as const, count: scrubbedRuns }] : []),
          ...(deletedParts > 0 ? [{ table: 'data_exit_parts', action: 'delete' as const, count: deletedParts }] : []),
        ],
        pending: failedPartIds.length > 0 ? { fileIds: failedPartIds } : null,
      }
    },
  }
}
