import packageMetadata from '../package.json' with { type: 'json' }
import type { DefaultQueueDriver } from '@open-mercato/queue-provider-kit/default-provider'
import { __resetPendingProbeBullMQCache, probeAsyncQueue } from './probe'
import { createAsyncQueue, resolveBullMQResourceIdentity } from './strategy'


export const queueDriver: DefaultQueueDriver<'async'> = {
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
export { resolveBullMQConnection, discoverAsyncQueuesWithFailedJobs } from './strategy'
export {
  ABANDONED_JOB_REASONS,
  ABANDONED_JOB_SWEEP_INTERVAL_MS,
  ABANDONED_JOB_DRAIN_TIMEOUT_MS,
  COMPLETED_RETENTION_COUNT,
  DEFAULT_FAILED_JOB_RETENTION_HOURS,
  FAILED_JOB_RETENTION_COUNT,
  FAILED_JOB_SWEEP_INTERVAL_MS,
} from './strategy'
export { bullMQOptions, getBullMQPrefix } from './prefix'
export { warnOnUnprefixedBacklog } from './strategy'
