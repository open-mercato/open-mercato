import { fork } from 'node:child_process'
import { readdir } from 'node:fs/promises'
import { dirname } from 'node:path'
import { initDiagnostic, initLockLostExit, type InitFailure } from './release-init-diagnostics'
import { z } from 'zod'
import { requiredVercelWorkerBindings, validateVercelWorkerBindings } from './queue-worker'
import { REDIS_CACHE_PROVIDER_ID } from './redis-cache'
import { parseBooleanToken } from '@open-mercato/shared/lib/boolean'

export type VercelDatabaseReleaseOptions = {
  cwd: string
  environment?: 'Preview' | 'Production'
  withWorker?: boolean
  databaseUrl: string
  directDatabaseUrl: string
  expectedNeonEndpointId: string
  runtimeEnv: Readonly<Record<string, string | undefined>>
}

export type VercelPreviewReleaseOptions = VercelDatabaseReleaseOptions

export function readNeonUrl(value: string) {
  try {
    const url = new URL(value)
    if (!['postgres:', 'postgresql:'].includes(url.protocol) || !url.username || !url.password || url.hash
      || !url.hostname.endsWith('.neon.tech') || (url.port && url.port !== '5432')
      || !/^\/[A-Za-z0-9_-]+$/.test(url.pathname)
      || url.searchParams.getAll('sslmode').length !== 1
      || [...url.searchParams].some(([name, setting]) =>
        !(name === 'sslmode' && ['require', 'verify-full'].includes(setting))
        && !(name === 'channel_binding' && setting === 'require'))) throw new Error()
    return url
  } catch {
    throw new Error('Provide valid TLS PostgreSQL URLs for the confirmed Neon endpoint.')
  }
}

export function resolveNeonDatabasePair(pooledValue: string, directValue: string) {
  const pooled = readNeonUrl(pooledValue)
  const direct = readNeonUrl(directValue)
  const [endpoint, ...suffix] = direct.hostname.split('.')
  if (!/^ep-[a-z0-9]+(?:-[a-z0-9]+)+$/.test(endpoint) || endpoint.endsWith('-pooler')
    || pooled.hostname !== [endpoint + '-pooler', ...suffix].join('.')
    || pooled.pathname !== direct.pathname || pooled.username !== direct.username) {
    throw new Error('The URLs must identify the same Neon endpoint, database, and role.')
  }
  direct.searchParams.set('sslmode', 'verify-full')
  return { endpoint, direct }
}

const releaseKey = /^(LOOKUP_HASH_PEPPER|TENANT_DATA_ENCRYPTION(?:_KEY|_FALLBACK_KEY)?|FORMS_ENCRYPTION_MASTER_KEY|OM_INIT_SUPERADMIN_(?:EMAIL|PASSWORD)|OM_SEARCH_(?:ENABLED|TOKEN_INSTANCE_KEY)|OM_ENABLE_ENTERPRISE_MODULES|OM_DB_DEFAULT_TIMEZONE|OM_KMS_DRIVER|VAULT_(?:ADDR|TOKEN|KV_PATH)|REDIS_URL|CACHE_PROVIDER(?:_NAMESPACE)?|QUEUE_PROVIDER)$/

export function isVercelReleaseKey(key: string) {
  return releaseKey.test(key)
}

export function vercelReleaseEnvironment(options: VercelDatabaseReleaseOptions): NodeJS.ProcessEnv {
  const environment = options.environment ?? 'Preview'
  const { endpoint, direct } = resolveNeonDatabasePair(options.databaseUrl, options.directDatabaseUrl)
  if (endpoint !== options.expectedNeonEndpointId) throw new Error(`Verify the confirmed ${environment} Neon endpoint.`)
  const source = options.runtimeEnv
  if (source.OM_TENANT_RLS && parseBooleanToken(source.OM_TENANT_RLS) !== false) {
    throw new Error('Enterprise tenant RLS needs a separate deployment profile.')
  }
  const env: NodeJS.ProcessEnv = {}
  for (const [name, value] of Object.entries(source)) {
    if (!value) continue
    if (isVercelReleaseKey(name)) {
      if (/^(?:\[sensitive\]|\[redacted\]|\*+)$/i.test(value.trim())) throw new Error(`The ${environment} release needs an actual value for ${name}.`)
      env[name] = value
    }
  }
  if (options.withWorker) {
    validateVercelWorkerBindings(source)
    for (const key of [...requiredVercelWorkerBindings, 'NEXT_PUBLIC_QUEUE_STRATEGY']) {
      if (source[key] !== undefined) env[key] = source[key]
    }
  }
  if (env.CACHE_PROVIDER?.trim() === REDIS_CACHE_PROVIDER_ID && (!env.REDIS_URL || !env.CACHE_PROVIDER_NAMESPACE?.trim())) {
    throw new Error(`The Redis ${environment} release needs REDIS_URL and CACHE_PROVIDER_NAMESPACE in its environment.`)
  }
  if (!(env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY || env.TENANT_DATA_ENCRYPTION_KEY || (env.VAULT_ADDR && env.VAULT_TOKEN))) {
    throw new Error(`Configure the same stable encryption key or Vault credentials for the ${environment} application and its release.`)
  }
  return {
    ...env, DATABASE_URL: direct.toString(), DB_SSL: 'true', NODE_ENV: 'production',
    PATH: dirname(process.execPath), CI: '1', OM_CLI_QUIET: '1',
  }
}

export const releaseFailureSchema = z.enum(['queue', 'cache', 'connection', 'lock', 'state', 'credentials', 'preflight', 'init', 'migration'])
export type ReleaseStage = z.infer<typeof releaseFailureSchema>

function stageMessage(environment: string): Record<ReleaseStage, string> {
  return {
    queue: `Checking the selected ${environment} BullMQ broker connection…`,
    cache: `Checking the selected ${environment} Redis cache provider…`,
    connection: `Connecting to the ${environment} database…`,
    lock: `Acquiring the ${environment} database release lock…`,
    state: `Checking the ${environment} database installation…`,
    credentials: 'Checking initialization credentials…',
    preflight: 'Checking encryption compatibility…',
    init: `Initializing the ${environment} database…`,
    migration: `Applying ${environment} database migrations…`,
  }
}

function failureMessage(environment: string): Record<ReleaseStage, string> {
  return {
    queue: `Could not verify the stock ${environment} BullMQ registration and TLS broker connection.`,
    cache: `Could not verify the ${environment} Redis cache. Check the standalone registration, namespace, TLS binding and connectivity.`,
    connection: `Could not connect to the confirmed direct ${environment} database.`,
    lock: `Could not acquire or retain the ${environment} database release lock. Retry after the active release finishes.`,
    state: `The ${environment} database contains an unrecognized or incomplete installation. Inspect it before retrying.`,
    credentials: `Fresh ${environment} initialization requires OM_INIT_SUPERADMIN_EMAIL and OM_INIT_SUPERADMIN_PASSWORD.`,
    preflight: `The encryption compatibility check failed. Verify the ${environment} keys, KMS access and standalone preflight script.`,
    init: `${environment} initialization failed. Check the bootstrap credentials, database privileges and enabled modules.`,
    migration: `${environment} database migrations failed. Check the database privileges and enabled modules.`,
  }
}

export async function runVercelDatabaseRelease(options: VercelDatabaseReleaseOptions): Promise<void> {
  const environment = options.environment ?? 'Preview'
  const env = vercelReleaseEnvironment(options)
  const files = await readdir(options.cwd)
  if (files.some((file) => ['.env', '.env.local', '.env.production', '.env.production.local'].includes(file))) {
    throw new Error(`Run the ${environment} release from prepared standalone source without local dotenv files.`)
  }

  await new Promise<void>((resolve, reject) => {
    const child = fork(new URL('./release-worker.js', import.meta.url), [], {
      cwd: options.cwd, env, execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    })
    let stage: ReleaseStage = env.CACHE_PROVIDER?.trim() === REDIS_CACHE_PROVIDER_ID ? 'cache' : options.withWorker ? 'queue' : 'connection'
    console.log(stageMessage(environment)[stage])
    let heartbeat: NodeJS.Timeout | undefined
    let initFailure: InitFailure | undefined
    let initPhase: string | undefined
    const onMessage = (message: unknown) => {
      if (stage === 'init' && typeof message === 'object') {
        const diagnostic = initDiagnostic.safeParse(message)
        if (diagnostic.success) {
          if ('initPhase' in diagnostic.data) initPhase = diagnostic.data.initPhase
          else initFailure = diagnostic.data.initFailure
        }
        return
      }
      const result = releaseFailureSchema.safeParse(message)
      if (!result.success || result.data === stage) return
      clearInterval(heartbeat)
      stage = result.data
      console.log(stageMessage(environment)[stage])
      if (stage === 'init' || stage === 'migration') {
        const operation = stage === 'init' ? `${environment} database initialization` : `${environment} database migration`
        const startedAt = performance.now()
        heartbeat = setInterval(() => {
          const minutes = Math.round((performance.now() - startedAt) / 60_000)
          console.log(`${operation} is still running (${minutes} min elapsed).`)
        }, 60_000)
        heartbeat.unref()
      }
    }
    const finish = (code: number | null, signal?: NodeJS.Signals | null) => {
      clearInterval(heartbeat)
      child.off('message', onMessage)
      if (code === 0 && (stage === 'init' || stage === 'migration')) resolve()
      else if (stage === 'init') {
        const reasons: Record<InitFailure, string> = {
          'create-marker': 'Could not create the initialization marker.',
          'worker-error': 'The standalone initializer worker raised an error.',
          'worker-exit': `The standalone initializer exited with code ${code}.`,
          'finalize-marker': 'The initializer completed, but its database marker could not be finalized.',
        }
        const reason = initFailure ? reasons[initFailure]
          : code === initLockLostExit ? 'The database connection holding the release lock was lost.'
          : signal ? `The release process was terminated by ${signal}.` : 'The release process stopped unexpectedly.'
        const progress = initPhase ? ` Last reported step: ${initPhase}.` : ''
        reject(new Error(`${environment} initialization failed. ${reason}${progress} Inspect the installation state before retrying.`))
      } else reject(new Error(failureMessage(environment)[stage]))
    }
    child.on('message', onMessage)
    child.once('error', () => finish(null))
    child.once('exit', finish)
  })
}

export const previewReleaseEnvironment = vercelReleaseEnvironment
export const runVercelPreviewRelease = runVercelDatabaseRelease
