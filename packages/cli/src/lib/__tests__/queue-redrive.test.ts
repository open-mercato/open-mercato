import { QueueRedriveError } from '@open-mercato/queue/driver'
import { closeQueueProviders, redriveExternalQueue } from '@open-mercato/queue/driver-runtime'
import { runQueueRedrive } from '../queue-redrive'

jest.mock('@open-mercato/queue/driver-runtime', () => ({
  closeQueueProviders: jest.fn().mockResolvedValue(undefined),
  redriveExternalQueue: jest.fn(),
}))

afterEach(() => {
  jest.restoreAllMocks()
  jest.clearAllMocks()
})

it('preserves the successful redrive count and default limit', async () => {
  const output = jest.spyOn(console, 'log').mockImplementation(() => undefined)
  jest.mocked(redriveExternalQueue).mockResolvedValueOnce(2)
  await runQueueRedrive(['work'])
  expect(redriveExternalQueue).toHaveBeenCalledWith('work', 10)
  expect(output).toHaveBeenCalledWith('Redrove 2 jobs for queue "work"')
  expect(closeQueueProviders).toHaveBeenCalledTimes(1)
})

it('prints the accepted transfer and unresolved removal on timeout and still fails', async () => {
  const output = jest.spyOn(console, 'error').mockImplementation(() => undefined)
  const failure = new QueueRedriveError('timeout', {
    observed: 1, acceptedTransfers: 1, acceptedQuarantineTransfers: 0,
    removalRequested: 1, removalRequestsCompleted: 0, leftUnacknowledged: 0,
    uncertainPublications: 0, observedWithoutCompletedRemovalRequest: 1,
    deliveries: [{
      jobId: 'original-job', destination: 'source', publication: 'accepted',
      removalRequest: 'outcome_unknown', leftUnacknowledged: false,
    }],
  })
  jest.mocked(redriveExternalQueue).mockRejectedValueOnce(failure)
  await expect(runQueueRedrive(['work', '2'])).rejects.toBe(failure)
  expect(JSON.parse(String(output.mock.lastCall?.[0]))).toEqual({
    queueName: 'work', code: 'timeout', progress: failure.progress, remainingBacklog: 'unknown',
  })
  expect(closeQueueProviders).toHaveBeenCalledTimes(1)
})
