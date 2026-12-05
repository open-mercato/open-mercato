const enqueueMock = jest.fn(async () => 'job-1')
const createModuleQueueMock = jest.fn((name: string) => ({ name, enqueue: enqueueMock }))

jest.mock('@open-mercato/queue', () => ({
  createModuleQueue: (...args: unknown[]) => createModuleQueueMock(...(args as [string])),
}))

import {
  CONTACTS_IMPORT_DEFAULT_CONCURRENCY,
  CONTACTS_IMPORT_JOB_TYPE,
  CONTACTS_IMPORT_QUEUE,
  CONTACTS_IMPORT_RECHECK_DELAY_MS,
  contactsImportJobPayloadSchema,
  enqueueContactsImportJob,
  enqueueContactsImportRecheck,
  resetContactsImportQueueForTests,
  resolveContactsImportConcurrency,
} from '../contacts-import-queue'

const PAYLOAD = {
  importId: '44444444-4444-4444-8444-444444444444',
  scope: {
    tenantId: '11111111-1111-4111-8111-111111111111',
    organizationId: '22222222-2222-4222-8222-222222222222',
    userId: '33333333-3333-4333-8333-333333333333',
  },
}

describe('contacts import queue', () => {
  beforeEach(() => {
    resetContactsImportQueueForTests()
    enqueueMock.mockClear()
    createModuleQueueMock.mockClear()
  })

  it('creates one queue that keeps the default attempts and tolerates one stall', async () => {
    await enqueueContactsImportJob(PAYLOAD)
    await enqueueContactsImportJob(PAYLOAD)

    expect(createModuleQueueMock).toHaveBeenCalledTimes(1)
    expect(createModuleQueueMock).toHaveBeenCalledWith(CONTACTS_IMPORT_QUEUE, {
      concurrency: resolveContactsImportConcurrency(),
      maxStalledCount: 1,
    })
    const [, options] = createModuleQueueMock.mock.calls[0] as unknown as [string, Record<string, unknown>]
    expect(options).not.toHaveProperty('attempts')
  })

  it('enqueues ids only, dropping any extra payload fields', async () => {
    await enqueueContactsImportJob({ ...PAYLOAD, items: [{ name: 'Jan' }] } as unknown as typeof PAYLOAD)

    expect(enqueueMock).toHaveBeenCalledWith(PAYLOAD, { jobType: CONTACTS_IMPORT_JOB_TYPE })
  })

  it('enqueues the one delayed re-check flagged as a re-check', async () => {
    await enqueueContactsImportRecheck(PAYLOAD)

    expect(enqueueMock).toHaveBeenCalledWith(
      { ...PAYLOAD, recheck: true },
      { jobType: CONTACTS_IMPORT_JOB_TYPE, delayMs: CONTACTS_IMPORT_RECHECK_DELAY_MS },
    )
    expect(CONTACTS_IMPORT_RECHECK_DELAY_MS).toBe(60_000)
  })

  it('rejects payloads without a full scope', async () => {
    await expect(enqueueContactsImportJob({ ...PAYLOAD, scope: { ...PAYLOAD.scope, userId: 'nope' } }))
      .rejects.toThrow()
    expect(contactsImportJobPayloadSchema.safeParse({ importId: PAYLOAD.importId }).success).toBe(false)
  })

  it('reads the concurrency from the environment with a default of 4 and a cap of 20', () => {
    expect(resolveContactsImportConcurrency(undefined)).toBe(CONTACTS_IMPORT_DEFAULT_CONCURRENCY)
    expect(resolveContactsImportConcurrency('abc')).toBe(4)
    expect(resolveContactsImportConcurrency('0')).toBe(4)
    expect(resolveContactsImportConcurrency('2')).toBe(2)
    expect(resolveContactsImportConcurrency('50')).toBe(20)
  })
})
