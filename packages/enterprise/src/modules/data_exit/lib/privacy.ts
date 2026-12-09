import type { EntityManager } from '@mikro-orm/postgresql'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import {
  type PrivacyCountResult,
  type PrivacyExportResult,
  type PrivacyHandler,
  type PrivacyRequest,
  type PrivacyScope,
} from '@open-mercato/shared/modules/privacy'
import { DataExitRun } from '../data/entities'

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

export function createDataExitPrivacyHandler(em: EntityManager): PrivacyHandler {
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
        if (run.subjectRequest?.subjects?.some((s) => s.kind === 'auth:user' && s.id === request.subject!.id)) {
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
    return subjectRuns.filter((run) =>
      run.subjectRequest?.subjects?.some(
        (s) => s.kind === request.subject!.kind && s.id === request.subject!.id,
      ),
    )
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
  }
}
