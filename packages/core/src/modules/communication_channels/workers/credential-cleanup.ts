import type { EntityManager } from '@mikro-orm/postgresql'
import type { JobContext, QueuedJob, WorkerMeta } from '@open-mercato/queue'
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

function tryResolveOptional<T>(ctx: HandlerContext, key: string): T | null {
  try {
    return (ctx.resolve<T | undefined>(key, { allowUnregistered: true }) ?? null) as T | null
  } catch {
    return null
  }
}

export async function handleChannelCredentialCleanupJob(
  job: QueuedJob<ChannelCredentialCleanupPayload>,
  ctx: HandlerContext,
): Promise<ChannelCredentialCleanupResult> {
  const rawEm = ctx.resolve<EntityManager>('em')
  const em = typeof rawEm.fork === 'function' ? rawEm.fork() : rawEm
  const credentialsService = tryResolveOptional<ChannelCredentialsService>(
    ctx,
    'integrationCredentialsService',
  )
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
    reportTelemetryError(error, {
      module: 'communication_channels',
      code: 'communication_channels.credential_cleanup_failed',
    })
    throw error
  }
}
