import type { DataExitPart, DataExitRun, DataExitRunItem } from '../data/entities'
import { isAbandonedRun, isResumable } from './runStore'

const iso = (value: Date | null | undefined) => (value ? value.toISOString() : null)

export function serializeRun(run: DataExitRun, now: Date = new Date()) {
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

  return {
    id: run.id,
    tenantId: run.tenantId,
    organizationId: run.organizationId ?? null,
    kind: run.kind,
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
    subjectSummary,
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
