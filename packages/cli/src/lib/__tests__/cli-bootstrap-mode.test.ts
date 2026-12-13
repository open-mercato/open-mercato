import { spawn, spawnSync } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'
import { requiresDatabaseRuntimeForMigration, resolveApmProcessRole, resolveCliBootstrapMode } from '../cli-bootstrap-mode'

describe('resolveCliBootstrapMode', () => {
  it('uses the lightweight manifest only for the exact server dev command', () => {
    expect(resolveCliBootstrapMode(['node', 'mercato', 'server', 'dev'])).toBe('dev-supervisor')
    expect(resolveCliBootstrapMode(['node', 'mercato', 'server', 'dev', '--port', '4000'])).toBe('dev-supervisor')
  })

  it('isolates production startup and keeps worker, scheduler and module commands on the full bootstrap', () => {
    expect(resolveCliBootstrapMode(['node', 'mercato', 'server', 'start'])).toBe('server-start')
    expect(resolveCliBootstrapMode(['node', 'mercato', 'queue', 'worker', '--all'])).toBe('full')
    expect(resolveCliBootstrapMode(['node', 'mercato', 'scheduler', 'start'])).toBe('full')
    expect(resolveCliBootstrapMode(['node', 'mercato', 'customers', 'seed'])).toBe('full')
  })

  it('preserves existing bootstrap-free commands', () => {
    expect(resolveCliBootstrapMode(['node', 'mercato', 'generate'])).toBe('none')
    expect(resolveCliBootstrapMode(['node', 'mercato', 'db', 'generate'])).toBe('none')
    expect(resolveCliBootstrapMode(['node', 'mercato', 'db', 'migrate', '--help'])).toBe('none')
    expect(resolveCliBootstrapMode(['node', 'mercato', 'db', 'migrate', '-h'])).toBe('none')
    expect(resolveCliBootstrapMode(['node', 'mercato', 'help'])).toBe('none')
    expect(resolveCliBootstrapMode(['node', 'mercato', 'theme', 'init'])).toBe('none')
    expect(resolveCliBootstrapMode(['node', 'mercato', 'test:ephemeral', '--detach'])).toBe('none')
    expect(resolveCliBootstrapMode(['node', 'mercato', 'test:ephemeral:stop'])).toBe('none')
    expect(resolveCliBootstrapMode(['node', 'mercato'])).toBe('none')
  })

  it('routes migration through environment loading before deciding whether to bootstrap', () => {
    expect(resolveCliBootstrapMode(['node', 'mercato', 'db', 'migrate'])).toBe('database-migrate')
  })
})

describe('resolveApmProcessRole', () => {
  it('names the long-running queue worker and scheduler processes', () => {
    expect(resolveApmProcessRole(['node', 'mercato', 'queue', 'worker', '--all'])).toBe('worker')
    expect(resolveApmProcessRole(['node', 'mercato', 'queue', 'worker', 'events'])).toBe('worker')
    expect(resolveApmProcessRole(['node', 'mercato', 'scheduler', 'start'])).toBe('scheduler')
  })

  it('leaves short-lived commands without an APM role', () => {
    expect(resolveApmProcessRole(['node', 'mercato', 'db', 'migrate'])).toBeNull()
    expect(resolveApmProcessRole(['node', 'mercato', 'auth', 'sync-role-acls'])).toBeNull()
    expect(resolveApmProcessRole(['node', 'mercato', 'queue', 'status'])).toBeNull()
    expect(resolveApmProcessRole(['node', 'mercato', 'scheduler', 'run'])).toBeNull()
    expect(resolveApmProcessRole(['node', 'mercato', 'server', 'start'])).toBeNull()
    expect(resolveApmProcessRole(['node', 'mercato', 'server', 'dev'])).toBeNull()
    expect(resolveApmProcessRole(['node', 'mercato', 'queue', 'worker', '--help'])).toBeNull()
    expect(resolveApmProcessRole(['node', 'mercato'])).toBeNull()
  })
})

describe('requiresDatabaseRuntimeForMigration', () => {
  it.each([undefined, ' ', 'off', 'FALSE', '0'])('preserves ordinary migration with %s', (value) => {
    expect(requiresDatabaseRuntimeForMigration({ OM_TENANT_RLS: value })).toBe(false)
  })

  it.each(['on', ' YES ', 'invalid'])('requires registration for configured mode %s', (value) => {
    expect(requiresDatabaseRuntimeForMigration({ OM_TENANT_RLS: value })).toBe(true)
  })
})

describe('CLI binary bootstrap', () => {
  let directory: string
  let binary: string
  beforeAll(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'om-cli-bootstrap-'))
    binary = path.join(directory, 'bin.mjs')
    const fixtures: Record<string, string> = {
      '@open-mercato/telemetry': 'export const initTelemetry = async () => {}',
      '@open-mercato/shared/lib/encryption/kms-driver': 'export const closeKmsDriver = async () => { await new Promise(resolve => setTimeout(resolve, 10)); console.log("closed KMS driver") }',
      '@open-mercato/queue/driver-runtime': `
        export const closeQueueProviders = async () => { console.log("closed queue providers") }
        export const isExternalQueueSelected = () => false
      `,
      './lib/queue-provider-manifest.js': 'export const bootstrapQueueProviders = async () => { console.log("registered queue providers") }',
      '@open-mercato/shared/lib/telemetry/runtime': `
        export const isTelemetryBackendEnabled = () => false
        export const getTelemetryRuntime = () => undefined
        export const recordTelemetryMetric = () => false
        export const registerTelemetryMetricObserver = () => () => {}
        export const readTelemetryMetricObserverErrorCount = () => 0
      `,
      '@open-mercato/shared/lib/observability/apmStubFlag': `
        export const isApmEnabled = () => process.env.TEST_APM === "1"
        export const isApmStubEnabled = () => false
      `,
      '@open-mercato/telemetry/perf/apm-runtime': 'export const registerApm = (role) => { console.log("registered apm " + role) }',
      '@open-mercato/shared/lib/bootstrap/next-subpath-resolve-hook': 'export const installNextSubpathResolveHook = () => {}',
      '@open-mercato/shared/lib/bootstrap/dynamicLoader': `
        export const bootstrapFromAppRoot = async () => {
          console.log("registered runtime")
          if (process.env.TEST_DISCOVERY_FAILURE) throw new Error("broken registry")
          if (process.env.TEST_DISCOVERY_WAIT && process.send) {
            console.log("discovering", process.pid)
            await new Promise(() => {})
          }
          return { modules: [] }
        }`,
      './lib/dev-supervisor-manifest.js': 'export const canUseLightweightDevSupervisor = () => process.env.TEST_LIGHTWEIGHT_DEV === "1"; export const loadDevSupervisorManifest = () => ({ version: 1, workers: [], schedulerStartStatus: "ok", requiresFullBootstrap: false }); export const registerDevSupervisorManifest = () => { console.log("registered dev supervisor manifest") }',
      './lib/flush-before-exit.js': 'export const flushBeforeExit = async () => {}',
      './lib/load-env.js': 'export const loadAppEnv = async () => { process.env.OM_TENANT_RLS = process.env.TEST_APP_RLS; console.log("loaded env") }',
      './lib/resolver.js': 'export const createResolver = () => ({ getAppDir: () => "/fixture-app" })',
      './lib/rotation-kms-warning-presentation.js': 'export const runWithRotationKmsWarningPresentation = (argv, main) => main()',
      './mercato.js': `
        export const registerCliModules = () => {}
        export const getServerStartDiscovery = () => process.env.TEST_CUSTOM_SERVER ? "full" : { workers: [], schedulerStartStatus: "ok" }
        export const run = async (_argv, services) => {
          console.log(services ? "dispatched " + services.schedulerStartStatus : "dispatched")
          if (process.env.TEST_DISPATCH_ERROR) throw new Error("dispatch failed")
          return 0
        }`,
    }
    await build({
      entryPoints: [path.resolve(__dirname, '../../bin.ts')],
      outfile: binary,
      bundle: true,
      platform: 'node',
      format: 'esm',
      plugins: [{
        name: 'fixture-bootstrap',
        setup(builder) {
          builder.onResolve({ filter: /.*/ }, ({ path: specifier }) => {
            if (specifier in fixtures) return { path: specifier, namespace: 'fixture' }
            if (specifier === '@open-mercato/shared/lib/boolean') {
              return { path: path.resolve(__dirname, '../../../../shared/src/lib/boolean.ts') }
            }
          })
          builder.onLoad({ filter: /.*/, namespace: 'fixture' }, ({ path: specifier }) => ({ contents: fixtures[specifier], loader: 'js' }))
        },
      }],
    })
  })

  afterAll(() => rm(directory, { recursive: true, force: true }))

  it('loads the RLS opt-in before bootstrapping and dispatching migration', () => {
    const on = spawnSync(process.execPath, [binary, 'db', 'migrate'], {
      env: { ...process.env, TEST_APP_RLS: 'on', OM_KMS_DRIVER: 'fixture/key-store' }, encoding: 'utf8', timeout: 5000,
    })
    expect(on.stderr).toBe('')
    expect(on.status).toBe(0)
    expect(on.stdout.trim().split('\n')).toEqual([
      'loaded env', 'registered queue providers', 'registered runtime', 'dispatched', 'closed queue providers', 'closed KMS driver',
    ])

    const failed = spawnSync(process.execPath, [binary, 'db', 'migrate'], {
      env: { ...process.env, TEST_APP_RLS: 'on', TEST_DISPATCH_ERROR: '1', OM_KMS_DRIVER: 'fixture/key-store' },
      encoding: 'utf8', timeout: 5000,
    })
    expect(failed.status).toBe(1)
    expect(failed.stderr).toContain('dispatch failed')
    expect(failed.stdout.trim().split('\n').at(-1)).toBe('closed KMS driver')

    const off = spawnSync(process.execPath, [binary, 'db', 'migrate'], {
      env: { ...process.env, TEST_APP_RLS: 'off' }, encoding: 'utf8', timeout: 5000,
    })
    expect(off.stderr).toBe('')
    expect(off.status).toBe(0)
    expect(off.stdout.trim().split('\n')).toEqual(['loaded env', 'dispatched'])
  })

  it.each([
    [['db', 'migrate'], null],
    [['auth', 'sync-role-acls'], null],
    [['queue', 'worker', '--all'], 'worker'],
    [['scheduler', 'start'], 'scheduler'],
  ])('registers APM only for long-running processes: %j', (command, role) => {
    const result = spawnSync(process.execPath, [binary, ...command], {
      env: { ...process.env, TEST_APP_RLS: 'on', TEST_APM: '1' }, encoding: 'utf8', timeout: 5000,
    })
    expect(result.stderr).toBe('')
    expect(result.status).toBe(0)
    const registrations = result.stdout.trim().split('\n').filter((line) => line.startsWith('registered apm'))
    expect(registrations).toEqual(role ? [`registered apm ${role}`] : [])
  })

  function start(env: Record<string, string> = {}) {
    return spawnSync(process.execPath, [binary, 'server', 'start'], {
      env: { ...process.env, TEST_APP_RLS: 'off', ...env }, encoding: 'utf8', timeout: 5000,
    })
  }

  it('waits for full discovery and child cleanup, then dispatches with just the service descriptors', () => {
    const result = start()
    expect(result.stderr).toBe('')
    expect(result.status).toBe(0)
    expect(result.stdout.trim().split('\n')).toEqual([
      'loaded env', 'loaded env', 'registered queue providers', 'registered runtime', 'closed queue providers',
      'registered queue providers', 'dispatched ok', 'closed queue providers',
    ])
  })

  it('stops startup when the child cannot bootstrap the registry', () => {
    const result = start({ TEST_DISCOVERY_FAILURE: '1' })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('broken registry')
    expect(result.stdout).not.toContain('dispatched')
  })

  it('falls back to full in-process dispatch for custom server commands', () => {
    const result = start({ TEST_CUSTOM_SERVER: '1' })
    expect(result.status).toBe(0)
    expect(result.stdout.trim().split('\n').slice(-4)).toEqual([
      'registered queue providers', 'registered runtime', 'dispatched', 'closed queue providers',
    ])
  })

  it('preserves the registered database runtime for RLS', () => {
    const result = start({ TEST_APP_RLS: 'on' })
    expect(result.status).toBe(0)
    expect(result.stdout.trim().split('\n')).toEqual([
      'loaded env', 'registered queue providers', 'registered runtime', 'dispatched', 'closed queue providers',
    ])
  })

  it('keeps server dev lightweight when RLS is off and upgrades to full bootstrap when RLS is on', () => {
    const off = spawnSync(process.execPath, [binary, 'server', 'dev'], {
      env: { ...process.env, TEST_LIGHTWEIGHT_DEV: '1', TEST_APP_RLS: 'off' }, encoding: 'utf8', timeout: 5000,
    })
    expect(off.stderr).toBe('')
    expect(off.status).toBe(0)
    expect(off.stdout.trim().split('\n')).toEqual([
      'loaded env', 'registered queue providers', 'registered dev supervisor manifest', 'dispatched', 'closed queue providers',
    ])

    const on = spawnSync(process.execPath, [binary, 'server', 'dev'], {
      env: { ...process.env, TEST_LIGHTWEIGHT_DEV: '1', TEST_APP_RLS: 'on' }, encoding: 'utf8', timeout: 5000,
    })
    expect(on.stderr).toBe('')
    expect(on.status).toBe(0)
    expect(on.stdout.trim().split('\n')).toEqual([
      'loaded env', 'registered queue providers', 'registered runtime', 'dispatched', 'closed queue providers',
    ])
  })

  const posixTest = process.platform === 'win32' ? it.skip : it
  posixTest('forwards SIGTERM during discovery and exits before dispatching', async () => {
    const parent = spawn(process.execPath, [binary, 'server', 'start'], {
      env: { ...process.env, TEST_APP_RLS: 'off', TEST_DISCOVERY_WAIT: '1' }, timeout: 5000,
    })
    let output = ''
    let childPid: number | undefined
    parent.stdout.on('data', (data) => {
      output += data.toString()
      const match = /discovering (\d+)\r?\n/.exec(output)
      if (!childPid && match) {
        childPid = Number(match[1])
        parent.kill('SIGTERM')
      }
    })
    const code = await new Promise((resolve, reject) => {
      parent.once('error', reject)
      parent.once('close', resolve)
    })
    expect(code).toBe(143)
    expect(childPid).toBeDefined()
    expect(() => process.kill(childPid!, 0)).toThrow()
    expect(output).not.toContain('dispatched')
  })
})
