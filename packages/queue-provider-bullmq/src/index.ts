import packageMetadata from '../package.json' with { type: 'json' }
import type { StockQueueDriver } from '@open-mercato/queue-provider-kit/stock'
import { __resetPendingProbeBullMQCache, probeAsyncQueue } from './probe'
import { createAsyncQueue, resolveBullMQResourceIdentity } from './strategy'


export const queueDriver: StockQueueDriver<'async'> = {
  contractVersion: 1,
  edition: 'oss',
  strategy: 'async',
  packageVersion: packageMetadata.version,
  createQueue: createAsyncQueue,
  probe: probeAsyncQueue,
  async resourceIdentity(name, options) {
    return resolveBullMQResourceIdentity(name, options?.connection)
  },
}

export { createAsyncQueue, __resetPendingProbeBullMQCache }
export { resolveBullMQConnection } from './strategy'
export { ABANDONED_JOB_REASONS, ABANDONED_JOB_SWEEP_INTERVAL_MS, ABANDONED_JOB_DRAIN_TIMEOUT_MS, COMPLETED_RETENTION_COUNT } from './strategy'
