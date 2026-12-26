import { Meilisearch } from 'meilisearch'
import { createMeilisearchDriver } from '../driver'

jest.mock('meilisearch', () => ({ Meilisearch: jest.fn() }))

const TENANT_ID = '11111111-1111-4111-8111-111111111111'

function setupMockClient() {
  const deleteDocuments = jest.fn().mockResolvedValue({ taskUid: 101, status: 'enqueued' })
  const deleteAllDocuments = jest.fn().mockResolvedValue({ taskUid: 102, status: 'enqueued' })
  const deleteDocument = jest.fn().mockResolvedValue({ taskUid: 103, status: 'enqueued' })
  const waitForTask = jest.fn().mockResolvedValue({ uid: 101, status: 'succeeded' })

  jest.mocked(Meilisearch).mockImplementation(
    () =>
      ({
        index: jest.fn(() => ({
          deleteDocuments,
          deleteAllDocuments,
          deleteDocument,
        })),
        tasks: { waitForTask },
      }) as unknown as Meilisearch,
  )

  return { deleteDocuments, deleteAllDocuments, deleteDocument, waitForTask }
}

describe('Meilisearch driver request vs task-wait timeouts', () => {
  const originalRequestTimeout = process.env.MEILISEARCH_REQUEST_TIMEOUT_MS
  const originalTaskTimeout = process.env.MEILISEARCH_TASK_TIMEOUT_MS

  beforeEach(() => {
    jest.clearAllMocks()
    delete process.env.MEILISEARCH_REQUEST_TIMEOUT_MS
    delete process.env.MEILISEARCH_TASK_TIMEOUT_MS
  })

  afterEach(() => {
    if (originalRequestTimeout === undefined) delete process.env.MEILISEARCH_REQUEST_TIMEOUT_MS
    else process.env.MEILISEARCH_REQUEST_TIMEOUT_MS = originalRequestTimeout
    if (originalTaskTimeout === undefined) delete process.env.MEILISEARCH_TASK_TIMEOUT_MS
    else process.env.MEILISEARCH_TASK_TIMEOUT_MS = originalTaskTimeout
  })

  it('uses 300_000 ms for waitForTask while keeping 30_000 ms for HTTP client requests by default', async () => {
    const { waitForTask } = setupMockClient()
    const driver = createMeilisearchDriver({ host: 'http://meilisearch.test' })

    await driver.purge!('catalog:catalog_option_schema_template', TENANT_ID)
    await driver.clearOrganization!(TENANT_ID, 'org-1')
    await driver.clearIndex!(TENANT_ID)
    await driver.deleteAndWait!('record-1', TENANT_ID)

    expect(Meilisearch).toHaveBeenCalledWith({
      host: 'http://meilisearch.test',
      apiKey: '',
      timeout: 30_000,
    })
    expect(waitForTask.mock.calls).toEqual([
      [101, { timeout: 300_000 }],
      [101, { timeout: 300_000 }],
      [102, { timeout: 300_000 }],
      [103, { timeout: 300_000 }],
    ])
  })

  it('decouples MEILISEARCH_TASK_TIMEOUT_MS from MEILISEARCH_REQUEST_TIMEOUT_MS', async () => {
    process.env.MEILISEARCH_REQUEST_TIMEOUT_MS = '12000'
    process.env.MEILISEARCH_TASK_TIMEOUT_MS = '480000'

    const { waitForTask } = setupMockClient()
    const driver = createMeilisearchDriver({ host: 'http://meilisearch.test' })

    await driver.purge!('catalog:catalog_product', TENANT_ID)
    await driver.deleteAndWait!('record-2', TENANT_ID)

    expect(Meilisearch).toHaveBeenCalledWith({
      host: 'http://meilisearch.test',
      apiKey: '',
      timeout: 12_000,
    })
    expect(waitForTask).toHaveBeenNthCalledWith(1, 101, { timeout: 480_000 })
    expect(waitForTask).toHaveBeenNthCalledWith(2, 103, { timeout: 480_000 })
  })

  it('keeps default 300_000 ms task timeout even when MEILISEARCH_REQUEST_TIMEOUT_MS or options.timeoutMs is lowered', async () => {
    process.env.MEILISEARCH_REQUEST_TIMEOUT_MS = '15000'

    const { waitForTask } = setupMockClient()
    const driver = createMeilisearchDriver({ host: 'http://meilisearch.test', timeoutMs: 10_000 })

    await driver.purge!('catalog:catalog_product', TENANT_ID)
    await driver.deleteAndWait!('record-3', TENANT_ID)

    expect(Meilisearch).toHaveBeenCalledWith({
      host: 'http://meilisearch.test',
      apiKey: '',
      timeout: 10_000,
    })
    expect(waitForTask).toHaveBeenNthCalledWith(1, 101, { timeout: 300_000 })
    expect(waitForTask).toHaveBeenNthCalledWith(2, 103, { timeout: 300_000 })
  })

  it('prefers explicit options.taskTimeoutMs over MEILISEARCH_TASK_TIMEOUT_MS', async () => {
    process.env.MEILISEARCH_TASK_TIMEOUT_MS = '480000'

    const { waitForTask } = setupMockClient()
    const driver = createMeilisearchDriver({
      host: 'http://meilisearch.test',
      timeoutMs: 20_000,
      taskTimeoutMs: 600_000,
    })

    await driver.purge!('catalog:catalog_product', TENANT_ID)
    await driver.deleteAndWait!('record-4', TENANT_ID)

    expect(Meilisearch).toHaveBeenCalledWith({
      host: 'http://meilisearch.test',
      apiKey: '',
      timeout: 20_000,
    })
    expect(waitForTask).toHaveBeenNthCalledWith(1, 101, { timeout: 600_000 })
    expect(waitForTask).toHaveBeenNthCalledWith(2, 103, { timeout: 600_000 })
  })

  it.each(['', '   ', '0', '-5', 'abc', '10ms', 'NaN', 'Infinity'])(
    'falls back to 300_000 ms when MEILISEARCH_TASK_TIMEOUT_MS is invalid (%j)',
    async (badValue) => {
      process.env.MEILISEARCH_TASK_TIMEOUT_MS = badValue

      const { waitForTask } = setupMockClient()
      const driver = createMeilisearchDriver({ host: 'http://meilisearch.test' })

      await driver.purge!('catalog:catalog_product', TENANT_ID)
      await driver.deleteAndWait!('record-5', TENANT_ID)

      expect(waitForTask).toHaveBeenNthCalledWith(1, 101, { timeout: 300_000 })
      expect(waitForTask).toHaveBeenNthCalledWith(2, 103, { timeout: 300_000 })
    },
  )

  it.each([0, -100, Number.NaN, Number.POSITIVE_INFINITY])(
    'falls back to 300_000 ms when options.taskTimeoutMs is non-positive or non-finite (%s)',
    async (badValue) => {
      const { waitForTask } = setupMockClient()
      const driver = createMeilisearchDriver({
        host: 'http://meilisearch.test',
        taskTimeoutMs: badValue,
      })

      await driver.clearIndex!(TENANT_ID)

      expect(waitForTask).toHaveBeenCalledWith(102, { timeout: 300_000 })
    },
  )
})
