import { ChildProcess, fork } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { PassThrough } from 'node:stream'
import { initLockLostExit, observeInitPhases } from '../release-init-diagnostics'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { previewReleaseEnvironment, runVercelPreviewRelease, type VercelPreviewReleaseOptions } from '../release'

jest.mock('node:child_process', () => ({
  ...jest.requireActual('node:child_process'), fork: jest.fn(),
}))

function options(): VercelPreviewReleaseOptions {
  return {
    cwd: '.', expectedNeonEndpointId: 'ep-preview-a123',
    directDatabaseUrl: 'postgresql://test:secret@ep-preview-a123.eu-west-1.aws.neon.tech/app?sslmode=require',
    databaseUrl: 'postgresql://test:secret@ep-preview-a123-pooler.eu-west-1.aws.neon.tech/app?sslmode=require',
    runtimeEnv: { TENANT_DATA_ENCRYPTION_FALLBACK_KEY: 'test-fixture', LOOKUP_HASH_PEPPER: 'fixture-pepper' },
  }
}

it('uses only Preview release secrets, the direct TLS connection and production-safe init settings', () => {
  const input = options()
  input.runtimeEnv = { ...input.runtimeEnv, JWT_SECRET: '[SENSITIVE]', NODE_OPTIONS: '--inspect', PGHOST: 'foreign', VERCEL_TOKEN: 'ignored', DATABASE_URL: 'foreign' }
  const env = previewReleaseEnvironment(input)
  expect(env.DATABASE_URL).toBe(input.directDatabaseUrl.replace('sslmode=require', 'sslmode=verify-full'))
  expect(env).toMatchObject({ NODE_ENV: 'production', TENANT_DATA_ENCRYPTION_FALLBACK_KEY: 'test-fixture', LOOKUP_HASH_PEPPER: 'fixture-pepper' })
  for (const name of ['JWT_SECRET', 'NODE_OPTIONS', 'PGHOST', 'VERCEL_TOKEN']) expect(env[name]).toBeUndefined()
})

it('forwards the database time zone to the release worker without allowing arbitrary Postgres options', () => {
  const input = options()
  input.runtimeEnv = { ...input.runtimeEnv, OM_DB_DEFAULT_TIMEZONE: 'Europe/Warsaw', PGOPTIONS: '-c TimeZone=UTC' }
  const env = previewReleaseEnvironment(input)
  expect(env.OM_DB_DEFAULT_TIMEZONE).toBe('Europe/Warsaw')
  expect(env.PGOPTIONS).toBeUndefined()
})

it('passes the namespaced Redis provider binding into the isolated Preview release', () => {
  const input = options()
  const profile = { CACHE_PROVIDER: 'open-mercato/redis', CACHE_PROVIDER_NAMESPACE: 'shop-preview', REDIS_URL: 'rediss://default:fixture@cache.test:6379' }
  input.runtimeEnv = { ...input.runtimeEnv, ...profile, UNRELATED_SECRET: 'ignored' }
  const release = previewReleaseEnvironment(input)
  expect(release).toMatchObject(profile)
  expect(release.UNRELATED_SECRET).toBeUndefined()
  for (const key of ['CACHE_PROVIDER_NAMESPACE', 'REDIS_URL']) {
    expect(() => previewReleaseEnvironment({ ...input, runtimeEnv: { ...input.runtimeEnv, [key]: '' } })).toThrow(/REDIS_URL and CACHE_PROVIDER_NAMESPACE/)
    expect(() => previewReleaseEnvironment({ ...input, runtimeEnv: { ...input.runtimeEnv, [key]: '[SENSITIVE]' } })).toThrow(/actual value/)
  }
})

it.each([
  ['different endpoint with the same database name', (input: VercelPreviewReleaseOptions) => { input.databaseUrl = input.databaseUrl.replace('ep-preview', 'ep-another') }],
  ['unconfirmed endpoint', (input: VercelPreviewReleaseOptions) => { input.expectedNeonEndpointId = 'ep-another-a123' }],
  ['different database', (input: VercelPreviewReleaseOptions) => { input.databaseUrl = input.databaseUrl.replace('/app?', '/other?') }],
  ['different role', (input: VercelPreviewReleaseOptions) => { input.directDatabaseUrl = input.directDatabaseUrl.replace('test:', 'other:') }],
  ['redirect in driver options', (input: VercelPreviewReleaseOptions) => { input.directDatabaseUrl += '&host=other.example' }],
  ['missing TLS', (input: VercelPreviewReleaseOptions) => { input.databaseUrl = input.databaseUrl.split('?')[0] }],
  ['weak TLS', (input: VercelPreviewReleaseOptions) => { input.directDatabaseUrl = input.directDatabaseUrl.replace('require', 'disable') }],
  ['masked key', (input: VercelPreviewReleaseOptions) => { input.runtimeEnv = { TENANT_DATA_ENCRYPTION_FALLBACK_KEY: '[SENSITIVE]' } }],
  ['missing keys', (input: VercelPreviewReleaseOptions) => { input.runtimeEnv = {} }],
] as const)('rejects %s without printing connection strings', (_description, change) => {
  const input = options()
  change(input)
  expect(() => previewReleaseEnvironment(input)).toThrow()
  expect(() => previewReleaseEnvironment(input)).not.toThrow(/postgresql:|test:secret/)
})

it('rejects a release directory containing local dotenv configuration', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'om-release-env-'))
  try {
    await writeFile(join(cwd, '.env.production.local'), 'DATABASE_URL=sentinel')
    await expect(runVercelPreviewRelease({ ...options(), cwd })).rejects.toThrow('dotenv')
  } finally { await rm(cwd, { force: true, recursive: true }) }
})

it.each([
  ['init', 'success', 'Preview database initialization'],
  ['migration', 'exit', 'Preview database migration'],
  ['init', 'error', 'Preview database initialization'],
])('reports safe worker stages and stops the %s heartbeat on %s', async (stage, outcome, operation) => {
  const cwd = await mkdtemp(join(tmpdir(), 'om-release-progress-'))
  const child = new ChildProcess()
  const forked = new Promise<void>((resolveFork) => {
    jest.mocked(fork).mockImplementationOnce(() => { resolveFork(); return child })
  })
  const log = jest.spyOn(console, 'log').mockImplementation(() => undefined)
  jest.useFakeTimers()
  try {
    const release = runVercelPreviewRelease({ ...options(), cwd })
    await forked
    child.emit('message', 'lock')
    child.emit('message', 'preflight')
    child.emit('message', options().directDatabaseUrl)
    expect(log.mock.calls.flat()).toEqual([
      'Connecting to the Preview database…', 'Acquiring the Preview database release lock…', 'Checking encryption compatibility…',
    ])
    expect(jest.getTimerCount()).toBe(0)
    child.emit('message', stage)
    const phaseMessages = log.mock.calls.length
    jest.advanceTimersByTime(59_999)
    child.emit('message', stage)
    expect(log).toHaveBeenCalledTimes(phaseMessages)
    jest.advanceTimersByTime(60_001)
    expect(log.mock.calls.slice(phaseMessages).flat()).toEqual([
      `${operation} is still running (1 min elapsed).`, `${operation} is still running (2 min elapsed).`,
    ])
    if (outcome === 'error') child.emit('error', new Error('private worker output'))
    else child.emit('exit', outcome === 'success' ? 0 : 1)
    if (outcome === 'success') await expect(release).resolves.toBeUndefined()
    else await expect(release).rejects.toThrow(stage === 'init' ? 'Preview initialization failed' : 'Preview database migrations failed')
    expect(jest.getTimerCount()).toBe(0)
    child.emit('message', stage === 'init' ? 'migration' : 'init')
    jest.advanceTimersByTime(120_000)
    expect(log).toHaveBeenCalledTimes(phaseMessages + 2)
  } finally {
    jest.useRealTimers()
    log.mockRestore()
    await rm(cwd, { force: true, recursive: true })
  }
})

it('recognizes only known initializer output across stream boundaries', () => {
  const stream = new PassThrough()
  const observe = jest.fn()
  observeInitPhases(stream, observe)
  stream.write('🧠 Building search ')
  stream.write('indexes...\n')
  stream.write('x'.repeat(256))
  stream.write('🔍 Rebuilding query indexes...\n')
  stream.write('password: secret\n🔍 Rebuilding query indexes... secret\n🔍 Rebuilding query indexes...\r\n')
  stream.end()
  expect(observe.mock.calls.flat()).toEqual([{ initPhase: 'search indexing' }, { initPhase: 'query indexing' }])
})

it.each([
  [undefined, initLockLostExit, null, 'connection holding the release lock was lost'],
  ['worker-error', 1, null, 'initializer worker raised an error'],
  ['worker-exit', initLockLostExit, null, `initializer exited with code ${initLockLostExit}`],
  ['create-marker', 1, null, 'create the initialization marker'],
  ['finalize-marker', 1, null, 'database marker could not be finalized'],
  [undefined, null, 'SIGKILL', 'terminated by SIGKILL'],
] as const)('reports a secret-free reason for init failure %s/%s/%s', async (initFailure, code, signal, reason) => {
  const cwd = await mkdtemp(join(tmpdir(), 'om-init-diagnostic-'))
  const child = new ChildProcess()
  const forked = new Promise<void>(resolve => {
    jest.mocked(fork).mockImplementationOnce(() => { resolve(); return child })
  })
  try {
    const release = runVercelPreviewRelease({ ...options(), cwd, environment: 'Production' })
    await forked
    child.emit('message', 'init')
    child.emit('message', { initPhase: 'query indexing' })
    child.emit('message', { initPhase: 'secret' })
    if (initFailure) child.emit('message', { initFailure, error: 'password' })
    child.emit('exit', code, signal)
    await expect(release).rejects.toThrow(reason)
    await expect(release).rejects.toThrow('Last reported step: query indexing')
    await expect(release).rejects.not.toThrow(/password|secret|postgresql:/)
  } finally { await rm(cwd, { force: true, recursive: true }) }
})

const workerBindings = {
  QUEUE_STRATEGY: 'async', NEXT_PUBLIC_QUEUE_STRATEGY: 'async',
  QUEUE_REDIS_URL: 'rediss://worker:p%40ss@broker.test:6380/2?family=6', REDIS_KEY_PREFIX: '{shop-preview}',
  AUTO_SPAWN_WORKERS: 'false', OM_AUTO_SPAWN_WORKERS: 'false',
}

it('uses the dedicated worker bindings in the isolated release only when requested', () => {
  const input = options()
  input.runtimeEnv = { ...input.runtimeEnv, ...workerBindings, REDIS_URL: 'rediss://:cache@other.test' }
  expect(previewReleaseEnvironment({ ...input, withWorker: true })).toMatchObject(workerBindings)
  expect(previewReleaseEnvironment(input).QUEUE_REDIS_URL).toBeUndefined()
})

it.each([
  { QUEUE_STRATEGY: 'local' }, { QUEUE_ROUTES: '{}' }, { NEXT_PUBLIC_QUEUE_STRATEGY: 'local' },
  { AUTO_SPAWN_WORKERS: 'true' }, { OM_AUTO_SPAWN_WORKERS: '' }, { REDIS_KEY_PREFIX: 'bull:reserved' },
  { REDIS_KEY_PREFIX: '' }, { QUEUE_REDIS_URL: undefined }, { QUEUE_REDIS_URL: '[SENSITIVE]' },
  { QUEUE_REDIS_URL: 'redis://:private@broker.test' }, { QUEUE_REDIS_URL: 'rediss://broker.test' },
  { QUEUE_REDIS_URL: 'rediss://:%zz@broker.test' }, { QUEUE_REDIS_URL: 'rediss://:private@broker.test/wrong' },
  { QUEUE_REDIS_URL: 'rediss://:private@broker.test/?tls=false' }, { QUEUE_REDIS_URL: 'rediss://:private@broker.test/?family=3' },
])('refuses incompatible worker bindings with a redacted diagnostic %#', (overrides) => {
  const input = options()
  input.runtimeEnv = { ...input.runtimeEnv, ...workerBindings, REDIS_URL: workerBindings.QUEUE_REDIS_URL, ...overrides }
  expect(() => previewReleaseEnvironment({ ...input, withWorker: true })).toThrow()
  expect(() => previewReleaseEnvironment({ ...input, withWorker: true })).not.toThrow(/rediss?:|private|broker\.test|p%40ss/)
})
