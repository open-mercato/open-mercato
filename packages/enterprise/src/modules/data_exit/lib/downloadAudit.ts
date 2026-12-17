import type { AwilixContainer } from 'awilix'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import type { DataExitProfile } from '@open-mercato/shared/modules/data-exit'
import { emitDataExitEvent } from '../events'

const logger = createLogger('data_exit').child({ component: 'download-audit' })
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

type ActionLogServiceLike = { log(input: Record<string, unknown>): Promise<unknown> }

export type PartDownload = {
  runId: string
  seq: number
  tenantId: string
  organizationId: string | null
  actorSubject: string
  mode: 'encrypted' | 'plain'
  profile?: DataExitProfile
}

export async function recordPartDownload(container: AwilixContainer, download: PartDownload): Promise<void> {
  const actorUserId = UUID.test(download.actorSubject) ? download.actorSubject : null
  try {
    const actionLog = tryResolve<ActionLogServiceLike>(container, 'actionLogService')
    await actionLog?.log({
      tenantId: download.tenantId,
      organizationId: download.organizationId,
      actorUserId,
      commandId: 'data_exit.part.download',
      actionLabel: 'Data exit part downloaded',
      resourceKind: 'data_exit.run',
      resourceId: download.runId,
      context: {
        seq: download.seq,
        mode: download.mode,
        ...(download.profile ? { profile: download.profile } : {}),
        actor: actorUserId ? undefined : download.actorSubject,
      },
    })
  } catch (error) {
    logger.warn('Failed to write the data exit download action log', { err: error, runId: download.runId })
    getTelemetryRuntime()?.reportError(error, { module: 'data_exit', code: 'data_exit.download_audit_failed' })
  }
  try {
    await emitDataExitEvent(
      'data_exit.part.downloaded',
      { runId: download.runId, seq: download.seq, tenantId: download.tenantId, organizationId: download.organizationId, userId: actorUserId },
      { tenantId: download.tenantId, organizationId: download.organizationId },
    )
  } catch (error) {
    logger.warn('Failed to emit data_exit.part.downloaded', { err: error, runId: download.runId })
    getTelemetryRuntime()?.reportError(error, { module: 'data_exit', code: 'data_exit.download_event_failed' })
  }
}
