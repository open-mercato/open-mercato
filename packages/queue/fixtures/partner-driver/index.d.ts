import type { QueueDriverDefinition } from '@open-mercato/queue/driver'

type FixtureSettings = { baseDir: string; queueName: string }

export const queueDriver: QueueDriverDefinition<FixtureSettings>
