import type { EntityManager } from '@mikro-orm/postgresql'
import type { JobContext, QueuedJob, WorkerMeta } from '@open-mercato/queue'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import type {
  PruneInBatchesResult,
  RetentionContinuationQueue,
  RetentionPruneLogger,
} from '@open-mercato/shared/lib/retention/prune'
import type { ReadRetentionWindowOptions } from '@open-mercato/shared/lib/retention/windows'
import type { CredentialsService } from '../lib/credentials-service'
import {
  getIntegrationCredentialsPrunerContinuationQueue,
  INTEGRATION_CREDENTIALS_PRUNER_QUEUE,
  INTEGRATION_CREDENTIALS_PRUNER_WORKER_ID,
  integrationLogPrunerSystemPayloadSchema,
  pruneOrphanedIntegrationCredentials,
  type IntegrationCredentialsPrunerPayload,
  type OrphanedChannelCredentialsPurger,
} from '../lib/retention'

export type { IntegrationCredentialsPrunerPayload }

export const metadata: WorkerMeta = {
  queue: INTEGRATION_CREDENTIALS_PRUNER_QUEUE,
  id: INTEGRATION_CREDENTIALS_PRUNER_WORKER_ID,
  concurrency: 1,
}

type HandlerContext = JobContext & {
  resolve: <T = unknown>(name: string, options?: { allowUnregistered?: boolean }) => T
}

export interface HandleIntegrationCredentialsPrunerOptions {
  now?: Date
  batchSize?: number
  budgetMs?: number
  maxBatches?: number
  clock?: () => number
  env?: ReadRetentionWindowOptions['env']
  continuationQueue?: RetentionContinuationQueue<IntegrationCredentialsPrunerPayload> | null
  logger?: RetentionPruneLogger
  logReport?: boolean
  purgeOrphanedChannelCredentials?: OrphanedChannelCredentialsPurger | null
  credentialsService?: CredentialsService | null
}

const lazyContinuationQueue: RetentionContinuationQueue<IntegrationCredentialsPrunerPayload> = {
  enqueue: (payload, enqueueOptions) =>
    getIntegrationCredentialsPrunerContinuationQueue().enqueue(payload, enqueueOptions),
}

export async function handleIntegrationCredentialsPrunerJob(
  job: QueuedJob<IntegrationCredentialsPrunerPayload>,
  ctx: HandlerContext,
  options?: HandleIntegrationCredentialsPrunerOptions,
): Promise<PruneInBatchesResult> {
  integrationLogPrunerSystemPayloadSchema.parse(job.payload ?? {})
  const rawEm = ctx.resolve<EntityManager>('em')
  // Fork a job-scoped EM so multi-batch retention runs keep an isolated identity map.
  const em = typeof rawEm.fork === 'function' ? rawEm.fork() : rawEm

  const continuationQueue = options?.continuationQueue !== undefined
    ? options.continuationQueue
    : lazyContinuationQueue
  const credentialsService = options?.credentialsService !== undefined
    ? options.credentialsService
    : (tryResolve<CredentialsService>(ctx, 'integrationCredentialsService') ?? null)
  const purgeOrphanedChannelCredentials = options?.purgeOrphanedChannelCredentials !== undefined
    ? options.purgeOrphanedChannelCredentials
    : (tryResolve<OrphanedChannelCredentialsPurger>(ctx, 'communicationChannelsPurgeOrphanedCredentials') ?? null)

  return pruneOrphanedIntegrationCredentials({
    em,
    credentialsService,
    purgeOrphanedChannelCredentials,
    now: options?.now,
    batchSize: options?.batchSize,
    budgetMs: options?.budgetMs,
    maxBatches: options?.maxBatches,
    clock: options?.clock,
    env: options?.env,
    continuationQueue,
    logger: options?.logger,
    logReport: options?.logReport,
  })
}

export default async function handle(
  job: QueuedJob<IntegrationCredentialsPrunerPayload>,
  ctx: HandlerContext,
): Promise<void> {
  await handleIntegrationCredentialsPrunerJob(job, ctx)
}
