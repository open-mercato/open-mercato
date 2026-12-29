import { asValue, createContainer } from 'awilix'
import { createQueue } from '@open-mercato/queue'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import type { ModuleWorker } from '@open-mercato/shared/modules/registry'
import { drainQueueFromAppRoot } from '../queue-runner'

const mockCalls: string[] = []
let mockWorkers: ModuleWorker[] = []

jest.mock('@open-mercato/shared/lib/bootstrap/next-subpath-resolve-hook', () => ({
  installNextSubpathResolveHook: () => { mockCalls.push('install-hook') },
}))
jest.mock('@open-mercato/shared/lib/bootstrap/dynamicLoader', () => ({
  bootstrapFromAppRoot: async () => {
    mockCalls.push('bootstrap')
    return { modules: [{ workers: mockWorkers }] }
  },
}))
jest.mock('@open-mercato/shared/lib/di/container', () => ({ createRequestContainer: jest.fn() }))
jest.mock('@open-mercato/queue', () => ({ createQueue: jest.fn() }))

describe('drainQueueFromAppRoot', () => {
  beforeEach(() => {
    mockCalls.length = 0
    mockWorkers = []
    jest.clearAllMocks()
  })

  it('installs the next/<subpath> resolve hook before bootstrapping the app', async () => {
    await drainQueueFromAppRoot('events', { appRoot: '/tmp/queue-runner-app', jobLimit: 1 })

    expect(mockCalls).toEqual(['install-hook', 'bootstrap'])
  })
})


it('forwards the exact producer container and bound resolver until the worker completes', async () => {
  const container = createContainer()
  const em = { marker: 'same-scope-em' }
  container.register({ em: asValue(em) })
  const dispose = jest.spyOn(container, 'dispose')
  let release: () => void = () => undefined
  let entered: () => void = () => undefined
  const held = new Promise<void>((resolve) => { release = resolve })
  const started = new Promise<void>((resolve) => { entered = resolve })
  const worker = jest.fn(async (_job: unknown, context: unknown) => {
    const ctx = context as { container: typeof container; resolve: <T>(name: string) => T }
    expect(ctx.container).toBe(container)
    expect(ctx.resolve('em')).toBe(em)
    expect(ctx.container.hasRegistration('commandOperationLedger')).toBe(false)
    expect(dispose).not.toHaveBeenCalled()
    entered()
    await held
  })
  mockWorkers = [{ id: 'scope-forwarding', moduleId: 'communication_channels', queue: 'scope-forwarding', concurrency: 1, handler: worker }]
  jest.mocked(createRequestContainer).mockResolvedValue(container)
  const job = { id: 'scoped-job', createdAt: '2026-12-19T00:00:00.000Z', payload: {} }
  const jobContext = { jobId: job.id, attemptNumber: 1, queueName: 'scope-forwarding' }
  let processed = false
  const close = jest.fn(async () => undefined)
  const process = jest.fn(async (handler: typeof worker) => {
    if (processed) return { processed: 0, failed: 0 }
    processed = true
    await handler(job, jobContext)
    return { processed: 1, failed: 0 }
  })
  jest.mocked(createQueue).mockReturnValue({ process, close } as unknown as ReturnType<typeof createQueue>)
  const pending = drainQueueFromAppRoot('scope-forwarding', { appRoot: '/tmp/queue-runner-scope', jobLimit: 1 })
  try {
    await Promise.race([started, pending])
    expect(close).not.toHaveBeenCalled()
    expect(dispose).not.toHaveBeenCalled()
  } finally {
    release()
    try { await pending } finally { await container.dispose() }
  }
  expect(worker).toHaveBeenCalledTimes(1)
  expect(close).toHaveBeenCalledTimes(1)
  expect(dispose).toHaveBeenCalledTimes(1)
  expect(jest.mocked(createQueue)).toHaveBeenCalledWith('scope-forwarding', 'local', { baseDir: '/tmp/queue-runner-scope/.mercato/queue', concurrency: 1 })
})
