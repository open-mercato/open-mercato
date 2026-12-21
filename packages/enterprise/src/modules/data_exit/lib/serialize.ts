import type { DataExitErasureReportClassEntry, DataExitPart, DataExitRun, DataExitRunItem } from '../data/entities'
import { isErasureRunKind } from './constants'
import { runProfile } from './gdprReturn'
import { isAbandonedRun, isResumable } from './runStore'
import { ERASURE_BACKUP_RESTORE_NOTICE, ERASURE_KNOWN_LIMITS } from './subjectErasureExecutor'
import type { NotCoveredModuleEntry } from './subjectRegistry'

const iso = (value: Date | null | undefined) => (value ? value.toISOString() : null)

export type InterimErasureSummary = {
  runId: string
  mode: 'anonymize' | 'hard_delete'
  policy: 'strict' | 'fallback_anonymize'
  status: string
  startedAt: string
  reportExpiresAt: string | null
  domainEffectsCommitted: boolean
  subjectsCount: number
  classes: DataExitErasureReportClassEntry[]
  totals: {
    deleted: number
    anonymized: number
    retained: number
    files: number
    incompleteClasses: number
  }
  notCovered: NotCoveredModuleEntry[]
  knownLimits: string[]
  backupRestoreNotice: string
}

export function buildInterimErasureSummary(
  run: DataExitRun,
  items: readonly DataExitRunItem[],
  notCovered: NotCoveredModuleEntry[] = [],
  now: Date = new Date(),
): InterimErasureSummary | null {
  if (!isErasureRunKind(run.kind) || run.status !== 'incomplete') return null
  if (run.reportExpiresAt && run.reportExpiresAt.getTime() <= now.getTime()) return null

  const classes: DataExitErasureReportClassEntry[] = items.map((item) => {
    const cp = item.erasureCheckpoint
    return {
      classId: item.strategyId.replace(/^privacy:/, ''),
      moduleId: item.moduleId,
      erasePhase: cp?.erasePhase ?? 'dependant',
      status: item.status,
      deleted: cp?.deleted ?? 0,
      anonymized: cp?.anonymized ?? 0,
      retained: cp?.retained ?? [],
      tableBreakdown: cp?.tableBreakdown ?? [],
    }
  })

  const deleted = classes.reduce((acc, c) => acc + c.deleted, 0)
  const anonymized = classes.reduce((acc, c) => acc + c.anonymized, 0)
  const retained = classes.reduce(
    (acc, c) => acc + c.retained.reduce((rAcc: number, r) => rAcc + r.count, 0),
    0,
  )
  const incompleteClasses = classes.filter(
    (c) => c.status === 'incomplete' || c.status === 'failed' || c.status === 'queued',
  ).length

  return {
    runId: run.id,
    mode: run.kind === 'subject_delete' ? 'hard_delete' : 'anonymize',
    policy: run.erasurePolicy ?? 'strict',
    status: run.status,
    startedAt: (run.startedAt ?? run.createdAt).toISOString(),
    reportExpiresAt: iso(run.reportExpiresAt),
    domainEffectsCommitted: Boolean(run.erasureCheckpoint?.domainEffectsCommitted),
    subjectsCount: Array.isArray(run.subjectKeys) ? run.subjectKeys.length : 0,
    classes,
    totals: {
      deleted,
      anonymized,
      retained,
      files: run.erasureCheckpoint?.filesToDelete?.length ?? 0,
      incompleteClasses,
    },
    notCovered,
    knownLimits: [...ERASURE_KNOWN_LIMITS],
    backupRestoreNotice: ERASURE_BACKUP_RESTORE_NOTICE,
  }
}

export function serializeRun(run: DataExitRun, now: Date = new Date()) {
  const isErasure = isErasureRunKind(run.kind)
  const subjectSummary =
    run.kind === 'subject' && run.subjectRequest && typeof run.subjectRequest === 'object'
      ? {
          count: Array.isArray(run.subjectRequest.subjects) ? run.subjectRequest.subjects.length : 0,
          maskedLabels: Array.isArray(run.subjectRequest.subjects)
            ? run.subjectRequest.subjects
                .map((entry) => entry.maskedLabel)
                .filter((label): label is string => typeof label === 'string' && label.length > 0)
            : [],
          identifierKinds: Array.isArray(run.subjectRequest.identifiers)
            ? Array.from(new Set(run.subjectRequest.identifiers.map((entry) => entry.kind))).sort((a, b) =>
                a.localeCompare(b),
              )
            : [],
        }
      : null

  const reportExpired = Boolean(
    isErasure && run.reportExpiresAt && run.reportExpiresAt.getTime() <= now.getTime(),
  )
  const hasCertificate = Boolean(
    isErasure && run.status === 'completed' && run.erasureReport && !reportExpired,
  )

  const erasureSummary = isErasure
    ? run.erasureReport && !reportExpired
      ? {
          subjectsCount: run.erasureReport.subjects.length,
          deleted: run.erasureReport.classes.reduce((acc, c) => acc + c.deleted, 0),
          anonymized: run.erasureReport.classes.reduce((acc, c) => acc + c.anonymized, 0),
          retained: run.erasureReport.classes.reduce(
            (acc, c) => acc + c.retained.reduce((rAcc, r) => rAcc + r.count, 0),
            0,
          ),
          certificateSha256: run.erasureReport.certificateSha256,
        }
      : {
          subjectsCount: Array.isArray(run.subjectKeys) ? run.subjectKeys.length : 0,
          deleted: 0,
          anonymized: 0,
          retained: 0,
          certificateSha256: null,
        }
    : null

  return {
    id: run.id,
    tenantId: run.tenantId,
    organizationId: run.organizationId ?? null,
    kind: run.kind,
    profile: runProfile(run),
    mode: run.mode,
    includeFiles: run.includeFiles,
    archiveEncrypted: Boolean(run.archiveEncrypted),
    partSizeBytes: Number(run.partSizeBytes),
    moduleIds: run.moduleIds ?? null,
    status: run.status,
    abandoned: isAbandonedRun(run, now),
    resumable: isResumable(run, now),
    cancelRequested: run.cancelRequested,
    scheduledFor: iso(run.scheduledFor),
    startedAt: iso(run.startedAt),
    finishedAt: iso(run.finishedAt),
    retentionExpiresAt: iso(run.retentionExpiresAt),
    requestedByUserId: run.requestedByUserId ?? null,
    progressJobId: run.progressJobId ?? null,
    totals: run.totals ?? { records: 0, files: 0, bytes: 0, parts: 0 },
    estimate: run.estimate ?? null,
    ...(run.checkpoint?.gdprReturnSummary ? { gdprReturnSummary: run.checkpoint.gdprReturnSummary } : {}),
    subjectSummary,
    ...(isErasure
      ? {
          erasurePolicy: run.erasurePolicy ?? null,
          reasonCode: run.reasonCode ?? null,
          ticketRef: run.ticketRef ?? null,
          approvalExpiresAt: iso(run.approvalExpiresAt),
          approvedByUserId: run.approvedByUserId ?? null,
          approvedAt: iso(run.approvedAt),
          rejectedByUserId: run.rejectedByUserId ?? null,
          rejectedAt: iso(run.rejectedAt),
          reportExpiresAt: iso(run.reportExpiresAt),
          erasureSummary,
          hasCertificate,
          certificateExpired: reportExpired,
          domainEffectsCommitted: Boolean(run.erasureCheckpoint?.domainEffectsCommitted),
        }
      : {}),
    originKey: run.originKey ?? null,
    originRef: run.originRef ?? null,
    attempt: run.attempt,
    lastHeartbeatAt: iso(run.lastHeartbeatAt),
    errorCode: run.errorCode ?? null,
    createdAt: run.createdAt.toISOString(),
    updatedAt: run.updatedAt.toISOString(),
  }
}

export function serializeRunItem(item: DataExitRunItem) {
  const cp = item.erasureCheckpoint
  return {
    id: item.id,
    moduleId: item.moduleId,
    strategyId: item.strategyId,
    format: item.format,
    status: item.status,
    recordsDone: Number(item.recordsDone),
    recordsEstimated: item.recordsEstimated == null ? null : Number(item.recordsEstimated),
    bytesDone: Number(item.bytesDone),
    filesDone: item.filesDone,
    restarted: item.restarted,
    errorCode: item.errorCode ?? null,
    ...(cp
      ? {
          erasurePhase: cp.erasePhase,
          deleted: cp.deleted,
          anonymized: cp.anonymized,
          retainedCount: cp.retained.reduce((acc, r) => acc + r.count, 0),
          hasPending: Boolean(cp.pending),
        }
      : {}),
  }
}

export function serializePart(part: DataExitPart) {
  return {
    seq: part.seq,
    sizeBytes: Number(part.sizeBytes),
    sha256: part.sha256,
    entries: part.entries,
    oversize: part.oversize,
    sealedAt: part.sealedAt.toISOString(),
    available: !part.deletedAt,
  }
}
