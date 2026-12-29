import { spawnSync } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'
import {
  registerDeferredShutdownHook,
  resetDeferredShutdownForTests,
} from '@open-mercato/shared/lib/runtime/deferred-shutdown'
import {
  registerTelemetryRuntime,
  resetTelemetryRuntime,
} from '@open-mercato/shared/lib/telemetry/runtime'
import { flushBeforeExit, type ExitFlushSteps } from '../flush-before-exit'

describe('flushBeforeExit', () => {
  let warn: jest.SpyInstance

  beforeEach(() => {
    warn = jest.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    warn.mockRestore()
    resetDeferredShutdownForTests()
    resetTelemetryRuntime()
  })

  it('runs broadcasts, deferred shutdown hooks, and telemetry in order', async () => {
    const order: string[] = []
    await flushBeforeExit({
      flushBroadcasts: async () => { order.push('broadcasts') },
      runShutdownHooks: async () => { order.push('shutdown-hooks') },
      flushTelemetry: async () => { order.push('telemetry') },
    })
    expect(order).toEqual(['broadcasts', 'shutdown-hooks', 'telemetry'])
  })

  it('accepts legacy two-step ExitFlushSteps callers without runShutdownHooks and still runs default hooks', async () => {
    const order: string[] = []
    registerDeferredShutdownHook('cli:legacy-steps', async () => { order.push('hook:default') })
    const legacySteps: ExitFlushSteps = {
      flushBroadcasts: async () => { order.push('broadcasts') },
      flushTelemetry: async () => { order.push('telemetry') },
    }
    await flushBeforeExit(legacySteps)
    expect(order).toEqual(['broadcasts', 'hook:default', 'telemetry'])
  })

  it('runs registered deferred shutdown hooks once by default before flushing telemetry', async () => {
    const order: string[] = []
    const reportError = jest.fn(() => { order.push('telemetry:report') })
    registerTelemetryRuntime({
      canUseGlobalTracePropagation: () => false,
      captureTraceContext: () => ({}),
      continueTrace: (_carrier, _name, fn) => fn(),
      recordHttpDuration: () => {},
      reportError,
      shutdown: async () => { order.push('telemetry:shutdown') },
    })

    const regularHook = jest.fn(async () => { order.push('hook:regular') })
    registerDeferredShutdownHook('cli:regular', regularHook)
    registerDeferredShutdownHook('cli:hung', () => new Promise<void>(() => {}), { deadlineMs: 20 })

    await expect(flushBeforeExit({
      flushBroadcasts: async () => { order.push('broadcasts') },
      flushTelemetry: async () => { order.push('telemetry:flush') },
    })).resolves.toBeUndefined()

    expect(regularHook).toHaveBeenCalledTimes(1)
    expect(reportError).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({
        module: 'runtime',
        code: 'runtime.deferred_shutdown_timeout',
        attributes: { hookId: 'cli:hung', deadlineMs: 20 },
      }),
    )
    expect(order).toEqual([
      'broadcasts',
      'hook:regular',
      'telemetry:report',
      'telemetry:flush',
    ])

    // Calling flushBeforeExit again does not re-run already drained hooks.
    await flushBeforeExit({
      flushBroadcasts: async () => {},
      flushTelemetry: async () => {},
    })
    expect(regularHook).toHaveBeenCalledTimes(1)
  })

  it('still runs shutdown hooks and flushes telemetry, with a warning, when the broadcast flush fails', async () => {
    const runShutdownHooks = jest.fn().mockResolvedValue(undefined)
    const flushTelemetry = jest.fn().mockResolvedValue(undefined)
    await expect(flushBeforeExit({
      flushBroadcasts: async () => { throw new Error('connection terminated') },
      runShutdownHooks,
      flushTelemetry,
    })).resolves.toBeUndefined()
    expect(runShutdownHooks).toHaveBeenCalledTimes(1)
    expect(flushTelemetry).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('connection terminated'))
  })

  it('still flushes telemetry, with a warning and error report, when the shutdown hooks step rejects', async () => {
    const reportError = jest.fn()
    registerTelemetryRuntime({
      canUseGlobalTracePropagation: () => false,
      captureTraceContext: () => ({}),
      continueTrace: (_carrier, _name, fn) => fn(),
      recordHttpDuration: () => {},
      reportError,
      shutdown: async () => {},
    })
    const flushTelemetry = jest.fn().mockResolvedValue(undefined)
    await expect(flushBeforeExit({
      flushBroadcasts: async () => {},
      runShutdownHooks: async () => { throw new Error('shutdown step boom') },
      flushTelemetry,
    })).resolves.toBeUndefined()
    expect(flushTelemetry).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('shutdown step boom'))
    expect(reportError).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({
        module: 'cli',
        code: 'cli.deferred_shutdown_exit_failed',
      }),
    )
  })
})

describe('CLI bin natural-exit deferred shutdown integration', () => {
  let directory: string
  let binary: string

  beforeAll(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'om-cli-exit-hooks-'))
    binary = path.join(directory, 'bin.mjs')
    const sharedDeferredPath = path.resolve(__dirname, '../../../../shared/src/lib/runtime/deferred-shutdown.ts')
    const sharedTelemetryPath = path.resolve(__dirname, '../../../../shared/src/lib/telemetry/runtime.ts')
    const fixtures: Record<string, string> = {
      '@open-mercato/telemetry': `
        import { registerTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
        export const initTelemetry = async () => {
          registerTelemetryRuntime({
            canUseGlobalTracePropagation: () => false,
            captureTraceContext: () => ({}),
            continueTrace: (_carrier, _name, fn) => fn(),
            recordHttpDuration: () => {},
            reportError: (_err, ctx) => { console.log('telemetry:report:' + (ctx?.code ?? 'unknown')) },
            shutdown: async () => { console.log('telemetry:shutdown') },
          })
        }
      `,
      '@open-mercato/events/broadcast-coalescer': `
        export const BROADCAST_FLUSH_DEADLINE_MS = 3000
        export const flushPendingBroadcasts = async () => { console.log('flush:broadcasts') }
      `,
      '@open-mercato/events/transport': 'export const closeEventTransports = async () => { console.log("close:event-transports") }',
      '@open-mercato/queue/driver-runtime': 'export const closeQueueProviders = async () => { console.log("close:queue-providers") }',
      '@open-mercato/scheduler/trigger-provider': 'export const closeSchedulerTriggerProviders = async () => { console.log("close:scheduler-providers") }',
      '@open-mercato/shared/lib/bootstrap/next-subpath-resolve-hook': 'export const installNextSubpathResolveHook = () => {}',
      '@open-mercato/shared/lib/bootstrap/dynamicLoader': 'export const bootstrapFromAppRoot = async () => ({ modules: [] })',
      '@open-mercato/shared/lib/encryption/kms-driver': 'export const closeKmsDriver = async () => {}',
      './lib/queue-provider-manifest.js': 'export const bootstrapQueueProviders = async () => {}',
      './lib/scheduler-provider-manifest.js': 'export const bootstrapSchedulerTriggerProviders = async () => {}',
      './lib/event-transport-manifest.js': 'export const bootstrapEventTransportProviders = async () => {}',
      './lib/vector-provider-manifest.js': 'export const bootstrapVectorStoreProviders = async () => {}',
      './lib/dev-supervisor-manifest.js': 'export const canUseLightweightDevSupervisor = () => false; export const loadDevSupervisorManifest = () => ({}); export const registerDevSupervisorManifest = () => {}',
      './lib/load-env.js': 'export const loadAppEnv = async () => {}',
      './lib/resolver.js': 'export const createResolver = () => ({ getAppDir: () => "/fixture-app" })',
      './lib/rotation-kms-warning-presentation.js': 'export const runWithRotationKmsWarningPresentation = (_argv, main) => main()',
      './mercato.js': `
        import { registerDeferredShutdownHook } from '@open-mercato/shared/lib/runtime/deferred-shutdown'
        export const registerCliModules = () => {}
        export const getServerStartDiscovery = () => ({ workers: [], schedulerStartStatus: 'ok' })
        export const run = async () => {
          registerDeferredShutdownHook('fixture:regular', async () => {
            console.log('hook:regular')
          })
          registerDeferredShutdownHook('fixture:hung', () => new Promise(() => {
            if (process.env.TEST_HUNG_MODE !== 'no-handle') {
              // Active handle simulating an unreachable I/O call that would hang exit without deadlineMs.
              setTimeout(() => {}, 60_000)
            }
          }), { deadlineMs: 30 })
          console.log('command:done')
          return Number(process.env.TEST_EXIT_CODE ?? '0')
        }
      `,
    }
    await build({
      entryPoints: [path.resolve(__dirname, '../../bin.ts')],
      outfile: binary,
      bundle: true,
      platform: 'node',
      format: 'esm',
      plugins: [{
        name: 'fixture-cli-exit',
        setup(builder) {
          builder.onResolve({ filter: /.*/ }, ({ path: specifier }) => {
            if (specifier in fixtures) return { path: specifier, namespace: 'fixture' }
            if (specifier === '@open-mercato/shared/lib/runtime/deferred-shutdown') {
              return { path: sharedDeferredPath }
            }
            if (specifier === '@open-mercato/shared/lib/telemetry/runtime') {
              return { path: sharedTelemetryPath }
            }
            if (specifier === '@open-mercato/shared/lib/boolean') {
              return { path: path.resolve(__dirname, '../../../../shared/src/lib/boolean.ts') }
            }
          })
          builder.onLoad({ filter: /.*/, namespace: 'fixture' }, ({ path: specifier }) => ({
            contents: fixtures[specifier],
            loader: 'js',
          }))
        },
      }],
    })
  })

  afterAll(() => rm(directory, { recursive: true, force: true }))

  it('runs registered deferred hooks before telemetry flush, bounds hung hooks, and preserves exit code', () => {
    const result = spawnSync(process.execPath, [binary, 'customers', 'seed'], {
      env: { ...process.env, TELEMETRY_BACKEND: 'console', TEST_EXIT_CODE: '2' },
      encoding: 'utf8',
      timeout: 5000,
    })

    expect(result.status).toBe(2)
    const lines = result.stdout.trim().split('\n')
    const timeoutWarnLines = lines.filter(
      (line) => line.includes('Deferred shutdown hook timed out') && line.includes('fixture:hung'),
    )
    expect(timeoutWarnLines).toHaveLength(1)
    expect(lines.filter((line) => !line.includes('Deferred shutdown hook timed out'))).toEqual([
      'command:done',
      'close:scheduler-providers',
      'close:queue-providers',
      'flush:broadcasts',
      'hook:regular',
      'telemetry:report:runtime.deferred_shutdown_timeout',
      'telemetry:shutdown',
      'close:event-transports',
    ])
  })

  it('keeps the deadline timer referenced for a hanging hook with no active handle so telemetry flushes and nonzero exit code is preserved', () => {
    const result = spawnSync(process.execPath, [binary, 'customers', 'seed'], {
      env: {
        ...process.env,
        TELEMETRY_BACKEND: 'console',
        TEST_EXIT_CODE: '2',
        TEST_HUNG_MODE: 'no-handle',
      },
      encoding: 'utf8',
      timeout: 5000,
    })

    expect(result.status).toBe(2)
    const lines = result.stdout.trim().split('\n')
    const timeoutWarnLines = lines.filter(
      (line) => line.includes('Deferred shutdown hook timed out') && line.includes('fixture:hung'),
    )
    expect(timeoutWarnLines).toHaveLength(1)
    expect(lines.filter((line) => !line.includes('Deferred shutdown hook timed out'))).toEqual([
      'command:done',
      'close:scheduler-providers',
      'close:queue-providers',
      'flush:broadcasts',
      'hook:regular',
      'telemetry:report:runtime.deferred_shutdown_timeout',
      'telemetry:shutdown',
      'close:event-transports',
    ])
  })
})
