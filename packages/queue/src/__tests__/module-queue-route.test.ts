import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import * as driverRuntime from '../driver-runtime'
import { QueueDriverError, QueueProducerRouteError } from '../driver'
import { createModuleQueue, createRoutedQueueProducer } from '../factory'

const queueName = 'catalog-product-bulk-delete'
const originalEnv = { ...process.env }

function routeExternally() {
  process.env.QUEUE_STRATEGY = 'npm:@partner/example-queue'
  process.env.QUEUE_ROUTES = JSON.stringify({ baseline: 'local', queues: { [queueName]: {} } })
}

describe('createModuleQueue with QUEUE_ROUTES', () => {
  let baseDir: string
  let jobsFile: string

  beforeEach(() => {
    baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'module-queue-route-'))
    jobsFile = path.join(baseDir, queueName, 'queue.json')
    process.env.QUEUE_BASE_DIR = baseDir
    delete process.env.QUEUE_STRATEGY
    delete process.env.QUEUE_ROUTES
  })

  afterEach(() => {
    jest.restoreAllMocks()
    process.env = { ...originalEnv }
    fs.rmSync(baseDir, { recursive: true, force: true })
  })

  const baselineJobs = () => (fs.existsSync(jobsFile) ? JSON.parse(fs.readFileSync(jobsFile, 'utf8')) : [])

  it('rejects enqueue for an externally routed queue and writes nothing to the baseline', async () => {
    routeExternally()
    const queue = createModuleQueue(queueName)

    const failure = await queue.enqueue({ id: 'job' }).then(() => null, (error: unknown) => error)

    expect(failure).toBeInstanceOf(QueueProducerRouteError)
    expect(failure).toBeInstanceOf(QueueDriverError)
    expect(failure).toMatchObject({ code: 'invalid_route' })
    expect((failure as Error).message).toMatch(/^\[internal\] .*catalog-product-bulk-delete.*createRoutedQueueProducer.*QUEUE_ROUTES/)
    expect(baselineJobs()).toEqual([])
    await expect(queue.getJobCounts()).resolves.toMatchObject({ waiting: 0 })
    await queue.close()
  })

  it('enqueues to the baseline when the queue is not routed', async () => {
    const queue = createModuleQueue(queueName)

    await queue.enqueue({ id: 'job' })

    expect(baselineJobs()).toHaveLength(1)
    await queue.close()
  })

  it('sends a routed producer to the external driver without an error', async () => {
    routeExternally()
    const enqueue = jest.fn(async () => 'external-job')
    const external = jest.spyOn(driverRuntime, 'createExternalQueueProducer')
      .mockReturnValue({ name: queueName, enqueue })

    await expect(createRoutedQueueProducer(queueName).enqueue({ id: 'job' })).resolves.toBe('external-job')

    expect(external).toHaveBeenCalledWith(queueName)
    expect(baselineJobs()).toEqual([])
  })

  it('does not block a routed producer for a queue that stays on the baseline', async () => {
    routeExternally()
    const queue = createRoutedQueueProducer('unrouted-queue')

    await expect(queue.enqueue({ id: 'job' })).resolves.toEqual(expect.any(String))
  })
})
