import path from 'node:path'
import {
  CONCURRENT_BOOT_ENV_VAR,
  executeEphemeralBootPipeline,
  resolveConcurrentBootEnabled,
  resolvePrebuiltArtifactRequirements,
  runTimedStep,
} from '../integration'

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('ephemeral boot pipeline orchestration', () => {
  describe('resolveConcurrentBootEnabled', () => {
    it('defaults to enabled when unset', () => {
      expect(resolveConcurrentBootEnabled({})).toBe(true)
    })

    it.each(['1', 'true', 'yes', 'on'])('is enabled for %s', (value) => {
      expect(resolveConcurrentBootEnabled({ [CONCURRENT_BOOT_ENV_VAR]: value })).toBe(true)
    })

    it.each(['0', 'false', 'no', 'off'])('is disabled for %s', (value) => {
      expect(resolveConcurrentBootEnabled({ [CONCURRENT_BOOT_ENV_VAR]: value })).toBe(false)
    })
  })

  describe('resolvePrebuiltArtifactRequirements', () => {
    it('requires core generated entity IDs in addition to core/ui dist', () => {
      const requirements = resolvePrebuiltArtifactRequirements()
      const entityIdsReq = requirements.find((req) => req.label === 'core generated entity IDs')
      expect(entityIdsReq).toBeDefined()
      expect(
        entityIdsReq?.anyOf.some((candidate) =>
          candidate.endsWith(path.join('dist', 'generated', 'entities.ids.generated.js')),
        ),
      ).toBe(true)
    })
  })

  describe('executeEphemeralBootPipeline', () => {
    it('runs Postgres startup and package build concurrently, then initialize and app build concurrently', async () => {
      const events: string[] = []
      const dbDeferred = createDeferred<{ url: string }>()
      const pkgDeferred = createDeferred<void>()
      const initDeferred = createDeferred<void>()
      const buildDeferred = createDeferred<void>()

      const pipelinePromise = executeEphemeralBootPipeline({
        buildMode: 'rebuild',
        concurrentBoot: true,
        startDatabase: async () => {
          events.push('db:start')
          const db = await dbDeferred.promise
          events.push('db:done')
          return db
        },
        onDatabaseReady: (db) => {
          events.push(`db:ready:${db.url}`)
        },
        runPackageBuildPipeline: async () => {
          events.push('pkg:start')
          await pkgDeferred.promise
          events.push('pkg:done')
        },
        runInitialize: async (db) => {
          events.push(`init:start:${db.url}`)
          await initDeferred.promise
          events.push('init:done')
        },
        runAppBuild: async () => {
          events.push('appBuild:start')
          await buildDeferred.promise
          events.push('appBuild:done')
        },
      })

      // Stage 1: both DB and package build start concurrently; Stage 2 has not started
      await Promise.resolve()
      expect(events).toEqual(['db:start', 'pkg:start'])

      // DB finishes before package build: Stage 2 still waits for package build
      dbDeferred.resolve({ url: 'postgres://local/test' })
      await new Promise((r) => setImmediate(r))
      expect(events).toEqual(['db:start', 'pkg:start', 'db:done', 'db:ready:postgres://local/test'])

      // Package build finishes: Stage 2 starts both initialize and app build concurrently
      pkgDeferred.resolve()
      await new Promise((r) => setImmediate(r))
      expect(events).toEqual([
        'db:start',
        'pkg:start',
        'db:done',
        'db:ready:postgres://local/test',
        'pkg:done',
        'init:start:postgres://local/test',
        'appBuild:start',
      ])

      initDeferred.resolve()
      buildDeferred.resolve()
      const result = await pipelinePromise
      expect(result).toEqual({ url: 'postgres://local/test' })
      expect(events).toEqual([
        'db:start',
        'pkg:start',
        'db:done',
        'db:ready:postgres://local/test',
        'pkg:done',
        'init:start:postgres://local/test',
        'appBuild:start',
        'init:done',
        'appBuild:done',
      ])
    })

    it('runs package build before initialize sequentially when concurrentBoot is disabled', async () => {
      const events: string[] = []
      const result = await executeEphemeralBootPipeline({
        buildMode: 'rebuild',
        concurrentBoot: false,
        startDatabase: async () => {
          events.push('db:start')
          return { url: 'postgres://local/seq' }
        },
        onDatabaseReady: (db) => {
          events.push(`db:ready:${db.url}`)
        },
        runPackageBuildPipeline: async () => {
          events.push('pkg:run')
        },
        runInitialize: async (db) => {
          events.push(`init:${db.url}`)
        },
        runAppBuild: async () => {
          events.push('appBuild:run')
        },
      })

      expect(result).toEqual({ url: 'postgres://local/seq' })
      expect(events).toEqual([
        'pkg:run',
        'db:start',
        'db:ready:postgres://local/seq',
        'init:postgres://local/seq',
        'appBuild:run',
      ])
    })

    it.each(['cached', 'prebuilt'] as const)(
      'skips build pipeline in %s mode and only starts DB + initialize',
      async (buildMode) => {
        const events: string[] = []
        const runPackageBuildPipeline = jest.fn(async () => {
          events.push('pkg:run')
        })
        const runAppBuild = jest.fn(async () => {
          events.push('appBuild:run')
        })

        const result = await executeEphemeralBootPipeline({
          buildMode,
          concurrentBoot: true,
          startDatabase: async () => {
            events.push('db:start')
            return { url: `postgres://local/${buildMode}` }
          },
          onDatabaseReady: () => {
            events.push('db:ready')
          },
          runPackageBuildPipeline,
          runInitialize: async () => {
            events.push('init:run')
          },
          runAppBuild,
        })

        expect(result).toEqual({ url: `postgres://local/${buildMode}` })
        expect(events).toEqual(['db:start', 'db:ready', 'init:run'])
        expect(runPackageBuildPipeline).not.toHaveBeenCalled()
        expect(runAppBuild).not.toHaveBeenCalled()
      },
    )

    it('aborts app build and waits for it to settle when initialize fails first', async () => {
      const initError = new Error('initialize failed')
      const appBuildSettled = createDeferred<void>()
      let appBuildAborted = false
      let appBuildFinishedBeforeReject = false

      const pipelinePromise = executeEphemeralBootPipeline({
        buildMode: 'rebuild',
        concurrentBoot: true,
        startDatabase: async () => ({ url: 'postgres://local/test' }),
        runPackageBuildPipeline: async () => undefined,
        runInitialize: async () => {
          throw initError
        },
        runAppBuild: async (signal) => {
          await new Promise<void>((resolve, reject) => {
            signal?.addEventListener(
              'abort',
              () => {
                appBuildAborted = true
                appBuildSettled.promise.then(() => {
                  appBuildFinishedBeforeReject = true
                  reject(new Error('app build aborted'))
                })
              },
              { once: true },
            )
            void resolve
          })
        },
      })

      await new Promise((r) => setImmediate(r))
      expect(appBuildAborted).toBe(true)

      appBuildSettled.resolve()
      await expect(pipelinePromise).rejects.toBe(initError)
      expect(appBuildFinishedBeforeReject).toBe(true)
    })

    it('aborts initialize and waits for it to settle when app build fails first', async () => {
      const buildError = new Error('next build failed')
      const initSettled = createDeferred<void>()
      let initAborted = false
      let initFinishedBeforeReject = false

      const pipelinePromise = executeEphemeralBootPipeline({
        buildMode: 'rebuild',
        concurrentBoot: true,
        startDatabase: async () => ({ url: 'postgres://local/test' }),
        runPackageBuildPipeline: async () => undefined,
        runInitialize: async (_db, signal) => {
          await new Promise<void>((resolve, reject) => {
            signal?.addEventListener(
              'abort',
              () => {
                initAborted = true
                initSettled.promise.then(() => {
                  initFinishedBeforeReject = true
                  reject(new Error('init aborted'))
                })
              },
              { once: true },
            )
            void resolve
          })
        },
        runAppBuild: async () => {
          throw buildError
        },
      })

      await new Promise((r) => setImmediate(r))
      expect(initAborted).toBe(true)

      initSettled.resolve()
      await expect(pipelinePromise).rejects.toBe(buildError)
      expect(initFinishedBeforeReject).toBe(true)
    })

    it('waits for in-flight database startup to settle when package build fails so teardown can stop it', async () => {
      const pkgError = new Error('package build failed')
      const dbDeferred = createDeferred<{ stop: () => Promise<void> }>()
      const stopMock = jest.fn(async () => undefined)
      const runInitialize = jest.fn(async () => undefined)
      const runAppBuild = jest.fn(async () => undefined)
      let startedDb: { stop: () => Promise<void> } | null = null

      const pipelinePromise = executeEphemeralBootPipeline({
        buildMode: 'rebuild',
        concurrentBoot: true,
        startDatabase: async () => {
          const db = await dbDeferred.promise
          startedDb = db
          return db
        },
        runPackageBuildPipeline: async () => {
          throw pkgError
        },
        runInitialize,
        runAppBuild,
      })

      let settled = false
      pipelinePromise.catch(() => {
        settled = true
      })
      await new Promise((r) => setImmediate(r))
      expect(settled).toBe(false)

      dbDeferred.resolve({ stop: stopMock })
      await expect(pipelinePromise).rejects.toBe(pkgError)
      expect(startedDb).not.toBeNull()
      expect(runInitialize).not.toHaveBeenCalled()
      expect(runAppBuild).not.toHaveBeenCalled()
    })

    it('aborts package build when database startup fails first and skips Stage 2', async () => {
      const dbError = new Error('docker start failed')
      let pkgAborted = false
      const runInitialize = jest.fn(async () => undefined)
      const runAppBuild = jest.fn(async () => undefined)

      const pipelinePromise = executeEphemeralBootPipeline({
        buildMode: 'rebuild',
        concurrentBoot: true,
        startDatabase: async () => {
          throw dbError
        },
        runPackageBuildPipeline: async (signal) => {
          await new Promise<void>((_resolve, reject) => {
            signal?.addEventListener(
              'abort',
              () => {
                pkgAborted = true
                reject(new Error('pkg aborted'))
              },
              { once: true },
            )
          })
        },
        runInitialize,
        runAppBuild,
      })

      await expect(pipelinePromise).rejects.toBe(dbError)
      expect(pkgAborted).toBe(true)
      expect(runInitialize).not.toHaveBeenCalled()
      expect(runAppBuild).not.toHaveBeenCalled()
    })
  })

  describe('runTimedStep', () => {
    beforeEach(() => {
      jest.useFakeTimers()
      jest.setSystemTime(new Date('2026-12-11T00:00:00Z'))
    })

    afterEach(() => {
      jest.useRealTimers()
      jest.restoreAllMocks()
    })

    it('prints progress every 2s when stdout is a TTY and omits ~0s left once expectedSeconds is reached', async () => {
      const logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined)
      const deferred = createDeferred<string>()

      const stepPromise = runTimedStep(
        'ephemeral',
        'Building application',
        { expectedSeconds: 4, isTTY: true },
        () => deferred.promise,
      )

      jest.advanceTimersByTime(6_000)
      deferred.resolve('ok')
      await expect(stepPromise).resolves.toBe('ok')

      expect(logSpy.mock.calls.map((call) => call[0])).toEqual([
        '[ephemeral] Building application... 2s elapsed, ~2s left',
        '[ephemeral] Building application... 4s elapsed',
        '[ephemeral] Building application... 6s elapsed',
        '[ephemeral] Building application completed in 6s.',
      ])
    })

    it('prints progress every 30s when stdout is not a TTY', async () => {
      const logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined)
      const deferred = createDeferred<void>()

      const stepPromise = runTimedStep(
        'ephemeral',
        'Building application',
        { expectedSeconds: 140, isTTY: false },
        () => deferred.promise,
      )

      jest.advanceTimersByTime(28_000)
      expect(logSpy).not.toHaveBeenCalled()

      jest.advanceTimersByTime(32_000)
      deferred.resolve()
      await expect(stepPromise).resolves.toBeUndefined()

      expect(logSpy.mock.calls.map((call) => call[0])).toEqual([
        '[ephemeral] Building application... 30s elapsed, ~110s left',
        '[ephemeral] Building application... 60s elapsed, ~80s left',
        '[ephemeral] Building application completed in 60s.',
      ])
    })

    it('respects an explicit updateIntervalSeconds override regardless of TTY', async () => {
      const logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined)
      const deferred = createDeferred<void>()

      const stepPromise = runTimedStep(
        'ephemeral',
        'Initializing application data',
        { expectedSeconds: 60, updateIntervalSeconds: 5, isTTY: false },
        () => deferred.promise,
      )

      jest.advanceTimersByTime(10_000)
      deferred.resolve()
      await expect(stepPromise).resolves.toBeUndefined()

      expect(logSpy.mock.calls.map((call) => call[0])).toEqual([
        '[ephemeral] Initializing application data... 5s elapsed, ~55s left',
        '[ephemeral] Initializing application data... 10s elapsed, ~50s left',
        '[ephemeral] Initializing application data completed in 10s.',
      ])
    })

    it('falls back to process.stdout.isTTY when options.isTTY is omitted', async () => {
      const logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined)
      const originalDescriptor = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY')
      Object.defineProperty(process.stdout, 'isTTY', { value: false, configurable: true })

      try {
        const deferred = createDeferred<void>()
        const stepPromise = runTimedStep(
          'ephemeral',
          'Waiting for application readiness',
          { expectedSeconds: 12 },
          () => deferred.promise,
        )

        jest.advanceTimersByTime(29_000)
        expect(logSpy).not.toHaveBeenCalled()

        jest.advanceTimersByTime(1_000)
        deferred.resolve()
        await expect(stepPromise).resolves.toBeUndefined()

        expect(logSpy.mock.calls.map((call) => call[0])).toEqual([
          '[ephemeral] Waiting for application readiness... 30s elapsed',
          '[ephemeral] Waiting for application readiness completed in 30s.',
        ])
      } finally {
        if (originalDescriptor) {
          Object.defineProperty(process.stdout, 'isTTY', originalDescriptor)
        } else {
          delete (process.stdout as { isTTY?: boolean }).isTTY
        }
      }
    })

    it('clears the progress timer when the task rejects', async () => {
      const logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined)
      const deferred = createDeferred<void>()

      const stepPromise = runTimedStep(
        'ephemeral',
        'Building packages',
        { expectedSeconds: 20, isTTY: true },
        () => deferred.promise,
      )

      jest.advanceTimersByTime(2_000)
      deferred.reject(new Error('build boom'))
      await expect(stepPromise).rejects.toThrow('build boom')

      const callsAtReject = logSpy.mock.calls.length
      jest.advanceTimersByTime(10_000)
      expect(logSpy.mock.calls.length).toBe(callsAtReject)
    })
  })
})
