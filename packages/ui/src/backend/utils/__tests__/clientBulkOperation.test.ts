import {
  getRunningClientBulkOperations,
  runClientBulkOperation,
  stopRunningClientBulkOperations,
} from '../clientBulkOperation'
import { emitProgressUpdate } from '@open-mercato/shared/lib/frontend/progressEvents'

jest.mock('@open-mercato/shared/lib/frontend/progressEvents', () => ({
  emitProgressUpdate: jest.fn(),
}))

describe('runClientBulkOperation', () => {
  beforeEach(() => {
    jest.mocked(emitProgressUpdate).mockClear()
  })

  it('registers the run while it processes rows and unregisters it afterwards', async () => {
    const seen: Array<ReturnType<typeof getRunningClientBulkOperations>> = []
    const outcome = await runClientBulkOperation(
      [{ id: 'a' }],
      async () => { seen.push(getRunningClientBulkOperations()) },
      { kind: 'delete', progress: { jobType: 'customers.people.delete', name: 'Deleting people' } },
    )
    expect(seen[0]).toEqual([expect.objectContaining({ kind: 'delete', name: 'Deleting people' })])
    expect(getRunningClientBulkOperations()).toEqual([])
    expect(outcome).toMatchObject({ stopped: false, failures: [] })
  })

  it('keeps overlapping runs independently stoppable when they share a progress job ID', async () => {
    const progress = { jobId: 'shared', jobType: 'bulk', name: 'Updating' }
    const first = runClientBulkOperation([{ id: 'a' }, { id: 'b' }], async (row) => {
      if (row.id !== 'a') return
      await runClientBulkOperation([{ id: 'c' }], async () => {}, { progress })
      stopRunningClientBulkOperations()
    }, { progress })

    await expect(first).resolves.toMatchObject({ stopped: true, succeeded: [{ id: 'a' }] })
  })

  it('stops before the next row when asked and reports the run as cancelled', async () => {
    const processed: string[] = []
    const outcome = await runClientBulkOperation(
      [{ id: 'a' }, { id: 'b' }, { id: 'c' }],
      async (row) => {
        processed.push(row.id)
        if (row.id === 'a') stopRunningClientBulkOperations()
      },
      { progress: { jobType: 'warranty_claims.bulk', name: 'Updating claims' } },
    )

    expect(processed).toEqual(['a'])
    expect(outcome.stopped).toBe(true)
    expect(outcome.succeeded.map((row) => row.id)).toEqual(['a'])
    const calls = jest.mocked(emitProgressUpdate).mock.calls.map(([detail]) => detail)
    const last = calls[calls.length - 1]
    expect(last).toMatchObject({
      status: 'cancelled',
      processedCount: 1,
      totalCount: 3,
      meta: { succeededCount: 1, failedCount: 0 },
    })
    expect(getRunningClientBulkOperations()).toEqual([])
  })

  it('hides a run from the running list once a stop was requested', async () => {
    let listedAfterStop: ReturnType<typeof getRunningClientBulkOperations> | null = null
    await runClientBulkOperation([{ id: 'a' }, { id: 'b' }], async (row) => {
      if (row.id === 'a') {
        stopRunningClientBulkOperations()
        listedAfterStop = getRunningClientBulkOperations()
      }
    })
    expect(listedAfterStop).toEqual([])
  })

  it('records failures and completes when nobody stops the run', async () => {
    const outcome = await runClientBulkOperation(
      [{ id: 'a' }, { id: 'b' }],
      async (row) => {
        if (row.id === 'b') throw Object.assign(new Error('Claim is locked'), { code: 'LOCKED' })
      },
      { progress: { jobType: 'warranty_claims.bulk', name: 'Updating claims' } },
    )
    expect(outcome).toMatchObject({
      stopped: false,
      failures: [{ id: 'b', code: 'LOCKED', message: 'Claim is locked' }],
    })
    const calls = jest.mocked(emitProgressUpdate).mock.calls.map(([detail]) => detail)
    expect(calls[calls.length - 1]).toMatchObject({ status: 'completed', progressPercent: 100, processedCount: 2 })
  })
})
