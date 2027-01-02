import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { loadRegisteredDefaultQueueProvider } from '@open-mercato/queue/driver-runtime'
import { bootstrapQueueProviders } from '../../queue-provider-manifest'

export async function checkPreviewQueueBroker(app: string) {
  await bootstrapQueueProviders(app)
  const registration = await loadRegisteredDefaultQueueProvider('async')
  const require = createRequire(join(app, 'package.json'))
  const provider: typeof import('@open-mercato/queue-provider-bullmq') = await import(
    pathToFileURL(require.resolve('@open-mercato/queue-provider-bullmq')).href
  )
  if (!registration || registration.driver !== provider.queueDriver || registration.settings?.connection) {
    throw new Error('The Vercel worker requires the standalone stock BullMQ provider using its environment connection.')
  }
  const { Redis }: typeof import('ioredis') = require('ioredis')
  const connection = provider.resolveBullMQConnection()
  if (!connection.tls || !connection.password || !provider.getBullMQPrefix()) throw new Error('Invalid Vercel worker Redis configuration.')
  const client = new Redis({
    ...connection, tls: { ...connection.tls, rejectUnauthorized: true }, lazyConnect: true,
    connectTimeout: 5_000, commandTimeout: 5_000, retryStrategy: () => null, enableReadyCheck: false,
  })
  let timer: NodeJS.Timeout | undefined
  try {
    const ping = async () => {
      await client.connect()
      if (await client.ping() !== 'PONG') throw new Error('Unexpected Redis response.')
    }
    await Promise.race([ping(), new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('Redis connection timed out.')), 10_000)
    })])
  } finally {
    clearTimeout(timer)
    client.disconnect()
  }
}
