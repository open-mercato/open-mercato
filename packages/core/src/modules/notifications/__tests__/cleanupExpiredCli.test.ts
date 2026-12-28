import { createRoutedQueueProducer } from '@open-mercato/queue'
import commands from '../cli'

jest.mock('@open-mercato/queue', () => ({
  createRoutedQueueProducer: jest.fn(),
}))

test('enqueues notification cleanup on the configured queue route', async () => {
  const enqueue = jest.fn().mockResolvedValue('cleanup-job')
  jest.mocked(createRoutedQueueProducer).mockReturnValue({ name: 'notifications', enqueue })
  const [cleanupExpired] = commands
  const log = jest.spyOn(console, 'log').mockImplementation(() => undefined)

  try {
    await cleanupExpired.run([])

    expect(createRoutedQueueProducer).toHaveBeenCalledWith('notifications')
    expect(enqueue).toHaveBeenCalledWith({ type: 'cleanup-expired' })
  } finally {
    log.mockRestore()
  }
})
