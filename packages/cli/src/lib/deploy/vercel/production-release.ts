import { createHash, randomBytes } from 'node:crypto'
import { Client } from 'pg'
import { getPgSessionConfig } from '@open-mercato/shared/lib/db/session'
import { binding, checkVercelPreviewQueueIsolation, projectBindings } from './production-config'
import { vercelCredentialStore } from './preview-credentials'
import { requiredVercelWorkerBindings } from './queue-worker'
import { isVercelReleaseKey, resolveNeonDatabasePair, runVercelDatabaseRelease } from './release'
import { inspectReleaseDatabase } from './release-state'
import type { run as runCommand } from './live'

type Options = {
  cwd: string
  app: string
  orgId: string
  projectId: string
  databaseUrl: string
  directDatabaseUrl: string
  expectedNeonEndpointId: string
  requestAdminEmail?: () => Promise<string>
  withWorker?: boolean
}

const keys = ['TENANT_DATA_ENCRYPTION_FALLBACK_KEY', 'LOOKUP_HASH_PEPPER'] as const
const fingerprintKey = 'OM_VERCEL_PRODUCTION_KEYS_SHA256'
const workerKeys: readonly string[] = [...requiredVercelWorkerBindings, 'NEXT_PUBLIC_QUEUE_STRATEGY', 'QUEUE_ROUTES']
const secretKeys = new Set(['LOOKUP_HASH_PEPPER', 'TENANT_DATA_ENCRYPTION_FALLBACK_KEY', 'TENANT_DATA_ENCRYPTION_KEY',
  'FORMS_ENCRYPTION_MASTER_KEY', 'VAULT_TOKEN', 'OM_SEARCH_TOKEN_INSTANCE_KEY', 'REDIS_URL', 'QUEUE_REDIS_URL'])

async function inspectDatabase(url: URL) {
  const client = new Client({
    connectionString: url.toString(),
    ...getPgSessionConfig(),
    connectionTimeoutMillis: 10_000,
    statement_timeout: 15_000,
  })
  try {
    await client.connect()
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
    await client.query('SET LOCAL search_path TO pg_catalog, public')
    const state = await inspectReleaseDatabase(client)
    await client.query('COMMIT')
    return state
  } catch {
    throw new Error('Could not verify the Production installation before preparing release credentials. Check the connection and any interrupted initialization.')
  } finally {
    try { await client.end() } catch { throw new Error('Could not close the Production database inspection connection.') }
  }
}

function confirmKeys(runtimeEnv: Record<string, string>, fingerprint?: string) {
  const actual = createHash('sha256').update(JSON.stringify(keys.map(key => runtimeEnv[key]))).digest('hex')
  if (fingerprint !== undefined && fingerprint !== actual) {
    throw new Error('Production encryption or lookup settings differ from the original release. Restore the original keys before retrying.')
  }
  return actual
}

export async function assertManagedProductionKeys(
  ctx: Pick<Options, 'cwd' | 'orgId' | 'projectId'>, run: typeof runCommand,
) {
  const { inventory, readValue } = await projectBindings(ctx, run)
  const read = (key: string) => readValue(binding(inventory, 'production', key, key !== fingerprintKey), 'production')
  const [fingerprint, encryption, pepper] = await Promise.all([read(fingerprintKey), ...keys.map(read)])
  return confirmKeys({ TENANT_DATA_ENCRYPTION_FALLBACK_KEY: encryption, LOOKUP_HASH_PEPPER: pepper }, fingerprint)
}

export async function prepareVercelProductionRelease(options: Options, run: typeof runCommand, dependencies = {
  inspectDatabase, release: runVercelDatabaseRelease,
}) {
  const { databaseUrl, directDatabaseUrl, expectedNeonEndpointId, withWorker } = options
  const pair = resolveNeonDatabasePair(databaseUrl, directDatabaseUrl)
  if (pair.endpoint !== expectedNeonEndpointId) throw new Error('The confirmed Production Neon endpoint has changed.')
  const state = await dependencies.inspectDatabase(pair.direct)
  const { inventory, readValue } = await projectBindings(options, run)
  const records = inventory.filter(item => item.target?.includes('production'))
  const present = new Set(records.map(item => item.key))
  const stable = [...keys, 'JWT_SECRET']
  const fingerprint = present.has(fingerprintKey)
    ? await readValue(binding(inventory, 'production', fingerprintKey, false), 'production') : undefined
  const add = (key: string, value: string, type: 'sensitive' | 'encrypted') => run('vercel', [
    'api', `/v10/projects/${options.projectId}/env?teamId=${options.orgId}`, '-X', 'POST', '--input', '-', '--scope', options.orgId,
  ], options.cwd, JSON.stringify({ key, value, type, target: ['production'] }), AbortSignal.timeout(30_000))
  if (state.occupied && (!fingerprint || stable.some(key => !present.has(key)))) {
    throw new Error('Restore the original Production encryption, lookup and signing secrets before releasing to an existing database.')
  }
  if (present.has('JWT_SECRET')) binding(inventory, 'production', 'JWT_SECRET')
  const runtimeEnv: Record<string, string> = {}
  for (const key of present) {
    if (key.startsWith('OM_INIT_SUPERADMIN_')) throw new Error('Keep initial Production administrator credentials in the operator environment or private recovery file.')
    if (!isVercelReleaseKey(key) && key !== 'OM_TENANT_RLS' && !(withWorker && workerKeys.includes(key))) continue
    const record = binding(inventory, 'production', key, secretKeys.has(key))
    runtimeEnv[key] = await readValue(record, 'production')
  }
  if (withWorker) {
    const preview = binding(inventory, 'preview', 'QUEUE_REDIS_URL')
    await checkVercelPreviewQueueIsolation(options, run, await readValue(preview, 'preview'))
  }
  if (state.existing) confirmKeys(runtimeEnv, fingerprint)
  else {
    const store = vercelCredentialStore(options.cwd, options, 'Production')
    const saved = await store.read()
    const inputs: NodeJS.ProcessEnv = { ...saved }
    for (const key of [...keys, 'OM_INIT_SUPERADMIN_EMAIL', 'OM_INIT_SUPERADMIN_PASSWORD'] as const) {
      const explicit = process.env[`OM_VERCEL_PRODUCTION_${key.replace(/^OM_INIT_/, '')}`]
      if (explicit !== undefined && saved && explicit !== saved[key]) {
        throw new Error('The supplied Production credentials differ from the saved project credentials.')
      }
      const value = explicit ?? saved?.[key]
      if (value !== undefined && runtimeEnv[key] !== undefined && value !== runtimeEnv[key]) {
        throw new Error(`The supplied Production ${key} differs from its existing Vercel binding.`)
      }
      if (runtimeEnv[key] !== undefined || value !== undefined) inputs[key] = runtimeEnv[key] ?? value
    }
    if (fingerprint && keys.some(key => !inputs[key])) {
      throw new Error('Restore the original Production credentials before resuming the interrupted release.')
    }
    const credentials = await store.provision(inputs, options.requestAdminEmail)
    Object.assign(runtimeEnv, credentials)
    const actual = confirmKeys(runtimeEnv, fingerprint)
    if (!fingerprint) await add(fingerprintKey, actual, 'encrypted')
    for (const key of stable) {
      if (present.has(key)) continue
      const value = key === 'JWT_SECRET' ? randomBytes(32).toString('hex') : runtimeEnv[key]
      await add(key, value, key === 'JWT_SECRET' ? 'sensitive' : 'encrypted')
    }
    const verified = await projectBindings(options, run)
    if (await verified.readValue(binding(verified.inventory, 'production', fingerprintKey, false), 'production') !== actual) {
      throw new Error('The Production release-key fingerprint changed during provisioning.')
    }
    binding(verified.inventory, 'production', 'JWT_SECRET')
    for (const key of keys) {
      if (await verified.readValue(binding(verified.inventory, 'production', key), 'production') !== credentials[key]) {
        throw new Error(`The Production ${key} binding changed while preparing the release.`)
      }
    }
  }
  await dependencies.release({ cwd: options.app, databaseUrl, directDatabaseUrl, expectedNeonEndpointId, runtimeEnv, withWorker, environment: 'Production' })
}
