import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Worker } from 'node:worker_threads'
import { Client } from 'pg'
import { getPgSessionConfig } from '@open-mercato/shared/lib/db/session'
import { initLockLostExit, observeInitPhases, type InitDiagnostic, type InitFailure } from './release-init-diagnostics'
import { inspectReleaseDatabase } from './release-state'
import type { ReleaseStage } from './release'
import { REDIS_CACHE_PROVIDER_ID, checkPreviewRedisCache } from './redis-cache'
import { assertRemoteEncryptionCompatible } from './release-preflight'

function stage(value: ReleaseStage | InitDiagnostic): Promise<void> {
  return new Promise((resolve, reject) => process.send!(value, (error: Error | null) => error ? reject(error) : resolve()))
}

async function failInit(initFailure: InitFailure, code = 1): Promise<never> {
  await stage({ initFailure })
  process.exit(code)
}

async function main() {
  if (!process.send || !process.env.DATABASE_URL) throw new Error()
  process.once('disconnect', () => process.exit(1))
  const checkCache = process.env.CACHE_PROVIDER?.trim() === REDIS_CACHE_PROVIDER_ID
  const checkQueue = process.env.QUEUE_STRATEGY === 'async'
  if (checkCache) {
    await stage('cache')
    await checkPreviewRedisCache(process.cwd())
  }
  if (checkQueue) {
    await stage('queue')
    const { checkPreviewQueueBroker } = await import('./queue-broker')
    await checkPreviewQueueBroker(process.cwd())
  }
  if (checkQueue || checkCache) await stage('connection')
  const client = new Client({
    connectionString: process.env.DATABASE_URL,
    ...getPgSessionConfig(),
    connectionTimeoutMillis: 10_000,
    keepAlive: true,
  })
  let initializing = false
  const connectionLost = () => process.exit(initializing ? initLockLostExit : 1)
  client.on('error', connectionLost)
  client.on('end', connectionLost)
  await client.connect()
  await stage('lock')
  await client.query("SET lock_timeout = '2min'")
  await client.query("SELECT pg_advisory_lock(hashtextextended('open-mercato:vercel-preview-release', 0))")

  await stage('state')
  const { existing } = await inspectReleaseDatabase(client)

  if (!existing) {
    await stage('credentials')
    if (!process.env.OM_INIT_SUPERADMIN_EMAIL?.trim() || !process.env.OM_INIT_SUPERADMIN_PASSWORD?.trim()) throw new Error()
  }
  await stage('preflight')
  const app = process.cwd()
  await assertRemoteEncryptionCompatible(app, process.env)
  const cli = createRequire(join(app, 'package.json')).resolve('@open-mercato/cli/bin')
  const args = existing ? ['db', 'migrate'] : ['init', '--no-examples', '--no-demo-users']
  await stage(existing ? 'migration' : 'init')
  if (!existing) {
    initializing = true
    await client.query('CREATE SCHEMA open_mercato_vercel_pending_init').catch(() => failInit('create-marker'))
    const code = await new Promise<number>((resolve, reject) => {
      const init = new Worker(cli, { argv: args, execArgv: [], stdout: true })
      observeInitPhases(init.stdout, message => { process.send!(message) })
      init.once('error', reject)
      init.once('exit', resolve)
    }).catch(() => failInit('worker-error'))
    if (code !== 0) await failInit('worker-exit', code)
    await client.query('DROP SCHEMA open_mercato_vercel_pending_init RESTRICT').catch(() => failInit('finalize-marker'))
    process.exit(0)
  }
  process.argv = [process.execPath, cli, ...args]
  await import(pathToFileURL(cli).href)
}

void main().catch(() => process.exit(1))
