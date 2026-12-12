// Add a settings thunk to the corresponding registration in src/providers/queue.ts
// to override the defaults shared by producers, workers, and queue commands.
// QUEUE_STRATEGY=local selects the local driver (default).
// QUEUE_STRATEGY=async selects the BullMQ driver.

/*
import { defineQueueProviderRegistration } from '@open-mercato/queue/driver'
import localPackage from '@open-mercato/queue-provider-local/package.json' with { type: 'json' }
import bullmqPackage from '@open-mercato/queue-provider-bullmq/package.json' with { type: 'json' }
// import kafkaPackage from '@open-mercato/enterprise-queue-kafka/package.json' with { type: 'json' }

export const queueProviders = [
  defineQueueProviderRegistration({
    strategy: 'local',
    packageMetadata: localPackage,
    load: () => import('@open-mercato/queue-provider-local').then(({ queueDriver }) => queueDriver),
    settings: () => ({ baseDir: process.env.QUEUE_BASE_DIR ?? '.mercato/queue' }),
  }),
  defineQueueProviderRegistration({
    strategy: 'async',
    packageMetadata: bullmqPackage,
    load: () => import('@open-mercato/queue-provider-bullmq').then(({ queueDriver }) => queueDriver),
    settings: () => ({ connection: { url: process.env.QUEUE_REDIS_URL || process.env.REDIS_URL } }),
  }),
  // Optional Enterprise Apache Kafka queue driver (requires OM_ENABLE_ENTERPRISE_MODULES=true
  // and QUEUE_STRATEGY=npm:@open-mercato/enterprise-queue-kafka with QUEUE_ROUTES):
  // defineQueueProviderRegistration({
  //   packageMetadata: kafkaPackage,
  //   load: () => import('@open-mercato/enterprise-queue-kafka').then(({ queueDriver }) => queueDriver),
  // }),
]
*/
