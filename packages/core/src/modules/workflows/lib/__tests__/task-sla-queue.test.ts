import { enqueueTaskSlaJob } from '../activity-executor'

const mockEnqueue = jest.fn()
const mockResolveExternalQueue = jest.fn()

jest.mock('@open-mercato/queue', () => ({
  createRoutedQueueProducer: () => ({ enqueue: mockEnqueue }),
}))

jest.mock('@open-mercato/queue/driver-runtime', () => ({
  resolveExternalQueue: (...args: unknown[]) => mockResolveExternalQueue(...args),
}))

const job = {
  tenantId: 'tenant', organizationId: 'org', workflowInstanceId: 'run', stepInstanceId: 'step',
  userTaskId: 'task', phase: 'breach' as const, deadlineAt: '2026-10-10T12:00:00Z',
  fireAt: '2026-10-10T12:00:00Z', delayMs: 3_600_000,
}

describe('workflow SLA queue routing', () => {
  beforeEach(() => {
    mockEnqueue.mockReset().mockResolvedValue('job')
  })

  test.each([60_000, 900_000])('honors a route limit of %i while keeping the absolute deadline', async maxDelayMs => {
    mockResolveExternalQueue.mockResolvedValue({ capabilities: { maxDelayMs } })
    await expect(enqueueTaskSlaJob(job)).resolves.toBe('job')
    expect(mockEnqueue).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'task_sla', fireAt: job.fireAt, deadlineAt: job.deadlineAt }),
      { delayMs: maxDelayMs },
    )
  })

  test('a queue without delayed delivery cannot immediately spin through an early breach', async () => {
    mockResolveExternalQueue.mockResolvedValue({ capabilities: { maxDelayMs: 0 } })
    await expect(enqueueTaskSlaJob(job)).rejects.toThrow('does not support delayed delivery')
    expect(mockEnqueue).not.toHaveBeenCalled()
  })
})
