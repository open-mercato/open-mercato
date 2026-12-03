import { defineQueueProviderRegistration } from '@open-mercato/queue/driver'
import localMetadata from '@open-mercato/queue-provider-local/package.json' with { type: 'json' }
import bullmqMetadata from '@open-mercato/queue-provider-bullmq/package.json' with { type: 'json' }

export const queueProviders = [
  defineQueueProviderRegistration({
    strategy: 'local',
    packageMetadata: localMetadata,
    load: () => import('@open-mercato/queue-provider-local').then(({ queueDriver }) => queueDriver),
  }),
  defineQueueProviderRegistration({
    strategy: 'async',
    packageMetadata: bullmqMetadata,
    load: () => import('@open-mercato/queue-provider-bullmq').then(({ queueDriver }) => queueDriver),
  }),
]
