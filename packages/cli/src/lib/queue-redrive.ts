import { QueueRedriveError } from '@open-mercato/queue/driver'
import { closeQueueProviders, redriveExternalQueue } from '@open-mercato/queue/driver-runtime'

export async function runQueueRedrive(args: string[]): Promise<void> {
  const [queueName, limitText = '10'] = args
  const limit = Number(limitText)
  if (!queueName || !Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new Error('[internal] Usage: mercato queue redrive <queueName> [limit 1–100]')
  }
  try {
    const moved = await redriveExternalQueue(queueName, limit)
    console.log(`Redrove ${moved} jobs for queue "${queueName}"`)
  } catch (error) {
    if (error instanceof QueueRedriveError) {
      console.error(JSON.stringify({
        queueName,
        code: error.code,
        progress: error.progress,
        remainingBacklog: 'unknown',
      }, null, 2))
    }
    throw error
  } finally {
    await closeQueueProviders()
  }
}
