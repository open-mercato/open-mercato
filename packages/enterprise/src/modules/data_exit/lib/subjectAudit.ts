import type { AwilixContainer } from 'awilix'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'

const logger = createLogger('data_exit').child({ component: 'subject-audit' })

type ActionLogServiceLike = {
  log(input: {
    tenantId?: string | null
    organizationId?: string | null
    actorUserId?: string | null
    commandId: string
    actionLabel?: string | null
    resourceKind?: string | null
    resourceId?: string | null
    contextJson?: Record<string, unknown> | null
    context?: Record<string, unknown> | null
  }): Promise<unknown>
}

export type SubjectDsrAuditInput = {
  action: 'resolve' | 'estimate' | 'export'
  tenantId: string
  organizationId: string | null
  actorUserId: string | null
  resourceId?: string | null
  identifierKinds: string[]
  subjectCount: number
  totalRecords?: number
  totalFiles?: number
  scanIncomplete?: boolean
  archiveEncrypted?: boolean
}

const ACTION_LABELS: Record<SubjectDsrAuditInput['action'], string> = {
  resolve: 'GDPR subject lookup',
  estimate: 'GDPR subject dry run',
  export: 'GDPR subject export queued',
}

export async function recordSubjectDsrAction(
  container: AwilixContainer,
  input: SubjectDsrAuditInput,
): Promise<void> {
  const actionLogService = tryResolve<ActionLogServiceLike>(container, 'actionLogService')
  if (!actionLogService || typeof actionLogService.log !== 'function') return

  const safeContext: Record<string, unknown> = {
    identifierKinds: Array.from(new Set(input.identifierKinds)).sort((a, b) => a.localeCompare(b)),
    subjectCount: input.subjectCount,
    ...(input.totalRecords !== undefined ? { totalRecords: input.totalRecords } : {}),
    ...(input.totalFiles !== undefined ? { totalFiles: input.totalFiles } : {}),
    ...(input.scanIncomplete !== undefined ? { scanIncomplete: input.scanIncomplete } : {}),
    ...(input.archiveEncrypted !== undefined ? { archiveEncrypted: input.archiveEncrypted } : {}),
  }

  try {
    await actionLogService.log({
      tenantId: input.tenantId,
      organizationId: input.organizationId,
      actorUserId: input.actorUserId,
      commandId: `data_exit.subject.${input.action}`,
      actionLabel: ACTION_LABELS[input.action],
      resourceKind: 'data_exit.subject_export',
      resourceId: input.resourceId ?? 'subject-request',
      context: safeContext,
      contextJson: safeContext,
    })
  } catch (error) {
    logger.warn('Failed to write GDPR subject DSR audit log', {
      err: error,
      action: input.action,
      tenantId: input.tenantId,
    })
    try {
      getTelemetryRuntime()?.reportError(error, {
        module: 'data_exit',
        code: `data_exit.subject_${input.action}_audit_failed`,
      })
    } catch {
      // Never let telemetry failures abort DSR API operations
    }
  }
}

export type SubjectErasureDsrAuditAction =
  | 'preview'
  | 'requested'
  | 'approved'
  | 'rejected'
  | 'started'
  | 'completed'
  | 'incomplete'
  | 'refused'
  | 'cancelled'

export type SubjectErasureDsrAuditInput = {
  action: SubjectErasureDsrAuditAction
  tenantId: string
  organizationId: string | null
  actorUserId: string | null
  resourceId?: string | null
  mode: 'anonymize' | 'hard_delete'
  policy: 'strict' | 'fallback_anonymize'
  via: 'ui' | 'api' | 'cli'
  identifierKinds: string[]
  subjectCount: number
  deleted?: number
  anonymized?: number
  retained?: number
  blockerCount?: number
  certificateSha256?: string | null
}

const ERASURE_ACTION_LABELS: Record<SubjectErasureDsrAuditAction, string> = {
  preview: 'GDPR subject erasure preview',
  requested: 'GDPR subject erasure requested',
  approved: 'GDPR subject erasure approved',
  rejected: 'GDPR subject erasure rejected',
  started: 'GDPR subject erasure started',
  completed: 'GDPR subject erasure completed',
  incomplete: 'GDPR subject erasure incomplete',
  refused: 'GDPR subject erasure refused',
  cancelled: 'GDPR subject erasure cancelled',
}

export async function recordSubjectErasureDsrAction(
  container: AwilixContainer,
  input: SubjectErasureDsrAuditInput,
): Promise<void> {
  const actionLogService = tryResolve<ActionLogServiceLike>(container, 'actionLogService')
  if (!actionLogService || typeof actionLogService.log !== 'function') return

  const safeContext: Record<string, unknown> = {
    mode: input.mode,
    policy: input.policy,
    via: input.via,
    identifierKinds: Array.from(new Set(input.identifierKinds)).sort((a, b) => a.localeCompare(b)),
    subjectCount: input.subjectCount,
    ...(input.deleted !== undefined ? { deleted: input.deleted } : {}),
    ...(input.anonymized !== undefined ? { anonymized: input.anonymized } : {}),
    ...(input.retained !== undefined ? { retained: input.retained } : {}),
    ...(input.blockerCount !== undefined ? { blockerCount: input.blockerCount } : {}),
    ...(input.certificateSha256 ? { certificateSha256: input.certificateSha256 } : {}),
  }

  try {
    await actionLogService.log({
      tenantId: input.tenantId,
      organizationId: input.organizationId,
      actorUserId: input.actorUserId,
      commandId: `data_exit.subject_erasure.${input.action}`,
      actionLabel: ERASURE_ACTION_LABELS[input.action],
      resourceKind: 'data_exit.subject_erasure',
      resourceId: input.resourceId ?? 'subject-erasure',
      context: safeContext,
      contextJson: safeContext,
    })
  } catch (error) {
    logger.warn('Failed to write GDPR subject erasure DSR audit log', {
      err: error,
      action: input.action,
      tenantId: input.tenantId,
    })
    try {
      getTelemetryRuntime()?.reportError(error, {
        module: 'data_exit',
        code: `data_exit.subject_erasure_${input.action}_audit_failed`,
      })
    } catch {
      // Never let telemetry failures abort DSR API operations
    }
  }
}
