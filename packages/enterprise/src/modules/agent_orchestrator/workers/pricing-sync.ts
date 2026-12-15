import type { JobContext, QueuedJob, WorkerMeta } from '@open-mercato/queue'
import type { EntityManager } from '@mikro-orm/postgresql'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { AGENT_ORCHESTRATOR_PRICING_SYNC_QUEUE } from '../lib/queue'
import { syncPriceCatalog } from '../lib/pricing/syncService'

const logger = createLogger('agent_orchestrator').child({ worker: 'pricing-sync' })

export const metadata: WorkerMeta = {
  queue: AGENT_ORCHESTRATOR_PRICING_SYNC_QUEUE,
  id: 'agent_orchestrator:pricing-sync',
  concurrency: 1,
}

export default async function handle(_job: QueuedJob<Record<string, never>>, _ctx: JobContext): Promise<void> {
  const container = await createRequestContainer()
  const em = (container.resolve('em') as EntityManager).fork()
  try {
    const result = await syncPriceCatalog(em)
    logger.info('pricing sync finished', {
      skipped: result.skipped,
      sources: result.sources.map((source) => ({ source: source.source, fetched: source.fetched, inserted: source.inserted, failed: source.error != null })),
      discrepanciesOpened: result.discrepanciesOpened,
    })
  } catch (error) {
    logger.warn('pricing sync failed', { error: error instanceof Error ? error.message : String(error) })
    getTelemetryRuntime()?.reportError(error, { module: 'agent_orchestrator', code: 'agent_orchestrator.pricing_sync_failed' })
  }
}
