import type { ModuleCli } from '@open-mercato/shared/modules/registry'
import { createRoutedQueueProducer } from '@open-mercato/queue'
import type { CleanupExpiredJob } from './workers/create-notification.worker'

const cleanupExpiredCommand: ModuleCli = {
  command: 'cleanup-expired',
  async run() {
    const queue = createRoutedQueueProducer<CleanupExpiredJob>('notifications')

    await queue.enqueue({
      type: 'cleanup-expired',
    } satisfies CleanupExpiredJob)

    console.log('✓ Cleanup job enqueued')
  },
}

export default [cleanupExpiredCommand]
