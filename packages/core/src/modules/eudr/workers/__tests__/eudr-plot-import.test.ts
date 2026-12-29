/** @jest-environment node */
const mockCreateRequestContainer = jest.fn()
const mockImportPlotsWithProgress = jest.fn()
const mockFailJob = jest.fn()

jest.mock('@open-mercato/queue', () => ({
  createModuleQueue: jest.fn(() => ({ enqueue: jest.fn() })),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: () => mockCreateRequestContainer(),
}))

jest.mock('../../commands/plots', () => ({}))

jest.mock('../../lib/plotImport', () => {
  const actual = jest.requireActual('../../lib/plotImport')
  return {
    ...actual,
    importPlotsWithProgress: (...args: unknown[]) => mockImportPlotsWithProgress(...args),
  }
})

import handle, { metadata } from '../eudr-plot-import'
import { EUDR_PLOT_IMPORT_JOB_TYPE, EUDR_PLOT_IMPORT_QUEUE, type PlotImportJobPayload } from '../../lib/plotImport'

const payload: PlotImportJobPayload = {
  progressJobId: '55555555-5555-4555-8555-555555555555',
  supplierEntityId: '44444444-4444-4444-8444-444444444444',
  defaultCountry: 'PL',
  features: [],
  scope: {
    tenantId: '11111111-1111-4111-8111-111111111111',
    organizationId: '22222222-2222-4222-8222-222222222222',
    userId: '33333333-3333-4333-8333-333333333333',
  },
}

const job = { id: 'queue-job-1', payload, createdAt: new Date().toISOString() }
const ctx = { jobId: 'queue-job-1', attemptNumber: 1, queueName: EUDR_PLOT_IMPORT_QUEUE, resolve: jest.fn() }

describe('eudr-plot-import worker', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockFailJob.mockResolvedValue({ status: 'failed' })
    mockImportPlotsWithProgress.mockResolvedValue({ created: 0, failed: [] })
  })

  it('declares the expected queue metadata', () => {
    expect(metadata).toEqual({
      queue: EUDR_PLOT_IMPORT_QUEUE,
      id: EUDR_PLOT_IMPORT_JOB_TYPE,
      concurrency: 1,
    })
  })

  it('acknowledges without running when progressService is unavailable', async () => {
    mockCreateRequestContainer.mockResolvedValueOnce({
      resolve: jest.fn(() => { throw new Error('missing') }),
    })

    await expect(handle(job as never, ctx as never)).resolves.toBeUndefined()
    expect(mockImportPlotsWithProgress).not.toHaveBeenCalled()
  })

  it('marks the progress job failed and rethrows on unexpected worker errors', async () => {
    const boom = new Error('database disconnected')
    mockImportPlotsWithProgress.mockRejectedValueOnce(boom)
    mockCreateRequestContainer.mockResolvedValueOnce({
      resolve: jest.fn((token: string) => (token === 'progressService' ? { failJob: mockFailJob } : undefined)),
    })

    await expect(handle(job as never, ctx as never)).rejects.toThrow('database disconnected')
    expect(mockFailJob).toHaveBeenCalledWith(
      payload.progressJobId,
      { errorMessage: 'database disconnected' },
      payload.scope,
    )
  })
})
