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
