import { Meilisearch } from 'meilisearch'
import { createMeilisearchDriver } from '../fulltext/drivers/meilisearch'
import { FullTextSearchStrategy } from '../strategies/fulltext.strategy'

jest.mock('meilisearch', () => ({ Meilisearch: jest.fn() }))

const TENANT_TARGET = '11111111-1111-4111-8111-111111111111'
const TENANT_CONTROL = '99999999-9999-4999-8999-999999999999'

describe('Meilisearch driver clearIndex completion acknowledgement', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('does not resolve until tasks.waitForTask acknowledges the deleteAllDocuments task', async () => {
    let resolveTask!: (value: { uid: number; status: string }) => void
    const taskPromise = new Promise<{ uid: number; status: string }>((resolve) => {
      resolveTask = resolve
    })

    const deleteAllDocuments = jest.fn().mockResolvedValue({ taskUid: 101, status: 'enqueued' })
    const waitForTask = jest.fn().mockReturnValue(taskPromise)
    const indexFn = jest.fn(() => ({ deleteAllDocuments }))

    jest.mocked(Meilisearch).mockImplementation(
      () =>
        ({
          index: indexFn,
          tasks: { waitForTask },
        }) as unknown as Meilisearch,
    )

    const strategy = new FullTextSearchStrategy(
      createMeilisearchDriver({
        host: 'http://meilisearch.test',
        indexPrefix: 'om',
        taskTimeoutMs: 12_345,
      }),
    )

    let settled = false
    const pendingClear = strategy.clearIndex(TENANT_TARGET).then(() => {
      settled = true
    })

    await Promise.resolve()
    await Promise.resolve()

    expect(indexFn).toHaveBeenCalledTimes(1)
    expect(indexFn).toHaveBeenCalledWith(`om_${TENANT_TARGET}`)
    expect(deleteAllDocuments).toHaveBeenCalledTimes(1)
    expect(waitForTask).toHaveBeenCalledWith(101, { timeout: 12_345 })
    expect(settled).toBe(false)

    resolveTask({ uid: 101, status: 'succeeded' })
    await pendingClear

    expect(settled).toBe(true)
    expect(indexFn).not.toHaveBeenCalledWith(`om_${TENANT_CONTROL}`)
  })

  it('propagates waitForTask timeout and non-succeeded task failures so durable purge retries cleanly', async () => {
    const deleteAllDocuments = jest
      .fn()
      .mockResolvedValueOnce({ taskUid: 201, status: 'enqueued' })
      .mockResolvedValueOnce({ taskUid: 202, status: 'enqueued' })
      .mockResolvedValueOnce({ taskUid: 203, status: 'enqueued' })
      .mockResolvedValueOnce({ taskUid: 204, status: 'enqueued' })
    const waitForTask = jest
      .fn()
      .mockRejectedValueOnce(new Error('timeout of 5000ms has exceeded on task 201'))
      .mockResolvedValueOnce({ uid: 202, status: 'failed', error: { code: 'internal' } })
      .mockResolvedValueOnce({ uid: 203, status: 'canceled' })
      .mockResolvedValueOnce({ uid: 204, status: 'succeeded' })

    jest.mocked(Meilisearch).mockImplementation(
      () =>
        ({
          index: jest.fn(() => ({ deleteAllDocuments })),
          tasks: { waitForTask },
        }) as unknown as Meilisearch,
    )

    const driver = createMeilisearchDriver({ host: 'http://meilisearch.test', taskTimeoutMs: 5_000 })

    await expect(driver.clearIndex!(TENANT_TARGET)).rejects.toThrow('timeout of 5000ms has exceeded on task 201')
    await expect(driver.clearIndex!(TENANT_TARGET)).rejects.toThrow(
      '[internal] Meilisearch clearIndex task 202 ended with status failed (internal)',
    )
    await expect(driver.clearIndex!(TENANT_TARGET)).rejects.toThrow(
      '[internal] Meilisearch clearIndex task 203 ended with status canceled',
    )
    await expect(driver.clearIndex!(TENANT_TARGET)).resolves.toBeUndefined()

    expect(waitForTask.mock.calls.map(([uid, opts]) => [uid, opts])).toEqual([
      [201, { timeout: 5_000 }],
      [202, { timeout: 5_000 }],
      [203, { timeout: 5_000 }],
      [204, { timeout: 5_000 }],
    ])
  })

  it('propagates enqueue errors and fails closed when deleteAllDocuments returns no taskUid', async () => {
    const deleteAllDocuments = jest
      .fn()
      .mockRejectedValueOnce(new Error('Service Unavailable'))
      .mockResolvedValueOnce({})
    const waitForTask = jest.fn()

    jest.mocked(Meilisearch).mockImplementation(
      () =>
        ({
          index: jest.fn(() => ({ deleteAllDocuments })),
          tasks: { waitForTask },
        }) as unknown as Meilisearch,
    )

    const driver = createMeilisearchDriver({ host: 'http://meilisearch.test' })

    await expect(driver.clearIndex!(TENANT_TARGET)).rejects.toThrow('Service Unavailable')
    await expect(driver.clearIndex!(TENANT_TARGET)).rejects.toThrow(
      '[internal] Meilisearch clearIndex did not return a taskUid',
    )
    expect(waitForTask).not.toHaveBeenCalled()
  })

  it('remains idempotent when the tenant index does not exist (sync flat code, SDK v0.60 cause.code, or async task error)', async () => {
    const deleteAllDocuments = jest
      .fn()
      .mockRejectedValueOnce({ code: 'index_not_found' })
      .mockRejectedValueOnce(Object.assign(new Error('Index not found'), { cause: { code: 'index_not_found' } }))
      .mockResolvedValueOnce({ taskUid: 301, status: 'enqueued' })
    const waitForTask = jest
      .fn()
      .mockResolvedValueOnce({ uid: 301, status: 'failed', error: { code: 'index_not_found' } })

    jest.mocked(Meilisearch).mockImplementation(
      () =>
        ({
          index: jest.fn(() => ({ deleteAllDocuments })),
          tasks: { waitForTask },
        }) as unknown as Meilisearch,
    )

    const driver = createMeilisearchDriver({ host: 'http://meilisearch.test' })

    await expect(driver.clearIndex!(TENANT_TARGET)).resolves.toBeUndefined()
    await expect(driver.clearIndex!(TENANT_TARGET)).resolves.toBeUndefined()
    await expect(driver.clearIndex!(TENANT_TARGET)).resolves.toBeUndefined()

    expect(deleteAllDocuments).toHaveBeenCalledTimes(3)
    expect(waitForTask).toHaveBeenCalledTimes(1)
    expect(waitForTask).toHaveBeenCalledWith(301, { timeout: 300_000 })
  })

  it('rejects empty or blank tenantId without calling Meilisearch', async () => {
    const deleteAllDocuments = jest.fn()
    const indexFn = jest.fn(() => ({ deleteAllDocuments }))

    jest.mocked(Meilisearch).mockImplementation(
      () =>
        ({
          index: indexFn,
          tasks: { waitForTask: jest.fn() },
        }) as unknown as Meilisearch,
    )

    const driver = createMeilisearchDriver({ host: 'http://meilisearch.test' })

    await expect(driver.clearIndex!('')).rejects.toThrow('Meilisearch clearIndex requires a non-empty tenantId')
    await expect(driver.clearIndex!('   ')).rejects.toThrow('Meilisearch clearIndex requires a non-empty tenantId')
    expect(indexFn).not.toHaveBeenCalled()
    expect(deleteAllDocuments).not.toHaveBeenCalled()
  })

  it('awaits Meilisearch task completion in purge and clearOrganization and throws when deletion fails (#9074)', async () => {
    const deleteDocuments = jest
      .fn()
      .mockResolvedValueOnce({ taskUid: 401, status: 'enqueued' })
      .mockResolvedValueOnce({ taskUid: 402, status: 'enqueued' })
      .mockResolvedValueOnce({ taskUid: 403, status: 'enqueued' })
    const waitForTask = jest
      .fn()
      .mockResolvedValueOnce({ uid: 401, status: 'failed', error: { code: 'invalid_search_filter' } })
      .mockResolvedValueOnce({ uid: 402, status: 'succeeded' })
      .mockResolvedValueOnce({ uid: 403, status: 'failed', error: { code: 'index_not_found' } })

    jest.mocked(Meilisearch).mockImplementation(
      () =>
        ({
          index: jest.fn(() => ({ deleteDocuments })),
          tasks: { waitForTask },
        }) as unknown as Meilisearch,
    )

    const driver = createMeilisearchDriver({ host: 'http://meilisearch.test', taskTimeoutMs: 8_000 })

    await expect(driver.purge!('customers:customer_entity', TENANT_TARGET, 'org-1')).rejects.toThrow(
      '[internal] Meilisearch deleteByFilter task 401 ended with status failed (invalid_search_filter)',
    )
    await expect(driver.clearOrganization!(TENANT_TARGET, 'org-1')).resolves.toBeUndefined()
    await expect(driver.purge!('customers:customer_entity', TENANT_TARGET, 'org-1')).resolves.toBeUndefined()

    expect(waitForTask).toHaveBeenNthCalledWith(1, 401, { timeout: 8_000 })
    expect(waitForTask).toHaveBeenNthCalledWith(2, 402, { timeout: 8_000 })
    expect(waitForTask).toHaveBeenNthCalledWith(3, 403, { timeout: 8_000 })
  })
})
