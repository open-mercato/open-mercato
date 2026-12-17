import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Worker } from 'node:worker_threads'
import { Client } from 'pg'
import { hasIncompleteInitialization } from '../../init-existing-database'
import type { ReleaseStage } from './release'
import { REDIS_CACHE_PROVIDER_ID, checkPreviewRedisCache } from './redis-cache'
import { assertRemoteEncryptionCompatible } from './release-preflight'

function stage(value: ReleaseStage): Promise<void> {
  return new Promise((resolve, reject) => process.send!(value, (error: Error | null) => error ? reject(error) : resolve()))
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
  const client = new Client({ connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: 10_000, keepAlive: true })
  client.on('error', () => process.exit(1))
  client.on('end', () => process.exit(1))
  await client.connect()
  await stage('lock')
  await client.query("SET lock_timeout = '2min'")
  await client.query("SELECT pg_advisory_lock(hashtextextended('open-mercato:vercel-preview-release', 0))")

  await stage('state')
  const result = await client.query<{ users: string | null; tenants: string | null; organizations: string | null; pending: boolean; occupied: boolean }>(`
    SELECT to_regclass('public.users')::text AS users, to_regclass('public.tenants')::text AS tenants,
      to_regclass('public.organizations')::text AS organizations,
      to_regnamespace('open_mercato_vercel_pending_init') IS NOT NULL AS pending, EXISTS (
        SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
          AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass
            AND d.objid = c.oid AND d.deptype = 'e')
      ) AS occupied`)
  const state = result.rows[0]
  if (!state || state.pending || (state.occupied && !(state.users && state.tenants && state.organizations))) throw new Error()
  const existing = Boolean(state.users && (await client.query('SELECT 1 FROM public.users LIMIT 1')).rowCount)
  if (existing && await hasIncompleteInitialization(client)) throw new Error()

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
    await client.query('CREATE SCHEMA open_mercato_vercel_pending_init')
    const code = await new Promise<number>((resolve, reject) => {
      const init = new Worker(cli, { argv: args, execArgv: [] })
      init.once('error', reject)
      init.once('exit', resolve)
    })
    if (code !== 0) process.exit(code)
    await client.query('DROP SCHEMA open_mercato_vercel_pending_init RESTRICT')
    process.exit(0)
  }
  process.argv = [process.execPath, cli, ...args]
  await import(pathToFileURL(cli).href)
}

void main().catch(() => process.exit(1))
