import { createLazyModuleWorkerConcurrencyResolver } from '@open-mercato/shared/modules/registry'
import { registerTelemetryErrorReporter } from '@open-mercato/shared/lib/telemetry/runtime'
import { resolveQueueConcurrency } from '../mercato'

describe('resolveQueueConcurrency', () => {
  it('uses runtime metadata concurrency from resolveConcurrency when no CLI override is passed', async () => {
    const warn = jest.fn()
    const concurrency = await resolveQueueConcurrency(
      'workflow-invoke-agent',
      [
        {
          id: 'workflows:workflow-invoke-agent',
          concurrency: 1,
          resolveConcurrency: createLazyModuleWorkerConcurrencyResolver(async () => ({
            metadata: { queue: 'workflow-invoke-agent', concurrency: 5 },
          })),
        },
      ],
      undefined,
      warn,
    )

    expect(concurrency).toBe(5)
    expect(warn).not.toHaveBeenCalled()
  })

  it('reflects runtime environment variables evaluated when the worker module loads', async () => {
    const envKey = 'WORKERS_TEST_DYNAMIC_CONCURRENCY'
    const previous = process.env[envKey]
    try {
      delete process.env[envKey]
      const defaultWorker = {
        id: 'test:worker',
        concurrency: 1,
        resolveConcurrency: createLazyModuleWorkerConcurrencyResolver(async () => {
          const raw = process.env[envKey]
          return { metadata: { concurrency: raw ? Number.parseInt(raw, 10) : 5 } }
        }),
      }
      expect(await resolveQueueConcurrency('test-queue', [defaultWorker])).toBe(5)

      process.env[envKey] = '9'
      const envWorker = {
        id: 'test:worker',
        concurrency: 1,
        resolveConcurrency: createLazyModuleWorkerConcurrencyResolver(async () => {
          const raw = process.env[envKey]
          return { metadata: { concurrency: raw ? Number.parseInt(raw, 10) : 5 } }
        }),
      }
      expect(await resolveQueueConcurrency('test-queue', [envWorker])).toBe(9)
    } finally {
      if (previous === undefined) delete process.env[envKey]
      else process.env[envKey] = previous
    }
  })

  it('prefers the explicit --concurrency CLI override without invoking worker resolvers', async () => {
    const resolveConcurrency = jest.fn(async () => 5)
    const concurrency = await resolveQueueConcurrency(
      'workflow-invoke-agent',
      [{ id: 'workflows:workflow-invoke-agent', concurrency: 1, resolveConcurrency }],
      3,
    )

    expect(concurrency).toBe(3)
    expect(resolveConcurrency).not.toHaveBeenCalled()
  })

  it('takes the maximum across static and dynamic workers sharing a queue', async () => {
    const concurrency = await resolveQueueConcurrency('shared-queue', [
      { id: 'worker:static', concurrency: 2 },
      { id: 'worker:dynamic', concurrency: 1, resolveConcurrency: async () => 6 },
    ])

    expect(concurrency).toBe(6)
  })

  it('falls back to static registry concurrency when resolveConcurrency returns undefined or invalid numbers', async () => {
    const warn = jest.fn()
    for (const badValue of [undefined, 0, -4, Number.NaN, Number.POSITIVE_INFINITY]) {
      const concurrency = await resolveQueueConcurrency(
        'fallback-queue',
        [{ id: 'worker:bad', concurrency: 3, resolveConcurrency: async () => badValue }],
        undefined,
        warn,
      )
      expect(concurrency).toBe(3)
    }
    expect(warn).not.toHaveBeenCalled()
  })

  it('warns, reports telemetry error, and falls back to static registry concurrency when resolveConcurrency throws', async () => {
    const warn = jest.fn()
    const reportError = jest.fn()
    const unregister = registerTelemetryErrorReporter(reportError)
    const failure = new Error('module load failed')
    try {
      const concurrency = await resolveQueueConcurrency(
        'broken-queue',
        [
          {
            id: 'worker:broken',
            concurrency: 2,
            resolveConcurrency: async () => {
              throw failure
            },
          },
        ],
        undefined,
        warn,
      )

      expect(concurrency).toBe(2)
      expect(warn).toHaveBeenCalledTimes(1)
      expect(warn.mock.calls[0][0]).toContain('worker:broken')
      expect(warn.mock.calls[0][0]).toContain('broken-queue')
      expect(warn.mock.calls[0][0]).toContain('module load failed')
      expect(reportError).toHaveBeenCalledWith(failure, {
        module: 'cli',
        code: 'cli.worker_concurrency_resolve_failed',
        attributes: { queueName: 'broken-queue', workerId: 'worker:broken' },
      })
    } finally {
      unregister()
    }
  })

  it('remains compatible with older registry entries that have no resolveConcurrency field', async () => {
    const concurrency = await resolveQueueConcurrency('legacy-queue', [
      { id: 'worker:legacy', concurrency: 4 },
    ])

    expect(concurrency).toBe(4)
  })
})
