import type { EntityManager } from '@mikro-orm/postgresql'
import type { JobContext, QueuedJob, WorkerMeta } from '@open-mercato/queue'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import type { ChannelCredentialsService } from '../lib/channel-credentials'
import {
  cleanupDisconnectedChannelCredentials,
  type ChannelCredentialCleanupPayload,
  type ChannelCredentialCleanupResult,
} from '../lib/credential-cleanup'
import { COMMUNICATION_CHANNELS_QUEUES } from '../lib/queue'

const logger = createLogger('communication_channels').child({
  component: 'credential-cleanup-worker',
})

export const metadata: WorkerMeta = {
  queue: COMMUNICATION_CHANNELS_QUEUES.credentialCleanup,
  id: 'communication_channels:credential-cleanup',
  concurrency: 2,
}

type HandlerContext = JobContext & {
  resolve: <T = unknown>(name: string, options?: { allowUnregistered?: boolean }) => T
}

export async function handleChannelCredentialCleanupJob(
  job: QueuedJob<ChannelCredentialCleanupPayload>,
  ctx: HandlerContext,
): Promise<ChannelCredentialCleanupResult> {
  const rawEm = ctx.resolve<EntityManager>('em')
  // Fork a job-scoped EM so advisory-lock transactions do not leak identity-map state across jobs.
  const em = typeof rawEm.fork === 'function' ? rawEm.fork() : rawEm
  const credentialsService = tryResolve<ChannelCredentialsService>(
    ctx,
    'integrationCredentialsService',
  ) ?? null
  return cleanupDisconnectedChannelCredentials({ em, credentialsService }, job.payload)
}

export default async function handle(
  job: QueuedJob<ChannelCredentialCleanupPayload>,
  ctx: HandlerContext,
): Promise<void> {
  try {
    await handleChannelCredentialCleanupJob(job, ctx)
  } catch (error) {
    logger.error('Channel credential cleanup worker failed', { err: error })
    try {
      reportTelemetryError(error, {
        module: 'communication_channels',
        code: 'communication_channels.credential_cleanup_failed',
      })
    } catch (telemetryErr) {
      logger.warn('Failed to report credential cleanup worker telemetry error', { err: telemetryErr })
    }
    throw error
  }
}
