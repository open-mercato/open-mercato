import { createHash } from 'node:crypto'
import { Client, escapeIdentifier, escapeLiteral } from 'pg'
import { z } from 'zod'
import { parseBooleanToken } from '@open-mercato/shared/lib/boolean'
import { getPgSessionConfig } from '@open-mercato/shared/lib/db/session'
import { hasIncompleteInitialization } from '../../init-existing-database'
import { resolveNeonDatabasePair } from './release'
import { requiredVercelWorkerBindings, validateVercelWorkerBindings } from './queue-worker'

type Project = { cwd: string; orgId: string; projectId: string }
type Run = (command: string, args: string[], cwd: string, input?: string, signal?: AbortSignal) => Promise<string>
type Target = 'preview' | 'production'
const variable = z.object({
  key: z.string(), id: z.string().optional(), type: z.string(), contentHint: z.unknown().optional(), target: z.array(z.string()).nullish(),
  gitBranch: z.string().nullish(), customEnvironmentIds: z.array(z.string()).nullish(),
})
type Variable = z.infer<typeof variable>

export function binding(inventory: Variable[], target: Target, key: string, secret = true) {
  const matches = inventory.filter(item => item.key === key && item.target?.includes(target))
  const [record] = matches
  if (matches.length !== 1 || record.target?.length !== 1 || record.gitBranch || record.customEnvironmentIds?.length
    || !record.id || !(secret ? ['sensitive', 'encrypted'] : ['plain', 'encrypted', 'sensitive']).includes(record.type)) {
    throw new Error(`Configure one dedicated, unambiguous ${target} ${secret ? 'secret' : 'binding'} for ${key}.`)
  }
  return record
}

export async function projectBindings(ctx: Project, run: Run) {
  if (!/^prj_[\w-]+$/.test(ctx.projectId) || !/^team_[\w-]+$/.test(ctx.orgId)) throw new Error('Invalid Vercel project or team ID.')
  async function get(path: string): Promise<unknown> {
    try {
      const output = await run('vercel', ['api', `${path}?teamId=${ctx.orgId}`, '--scope', ctx.orgId], ctx.cwd, undefined, AbortSignal.timeout(30_000))
      return JSON.parse(output)
    } catch { throw new Error('Could not read the linked Vercel project environment configuration.') }
  }
  const path = `/v10/projects/${ctx.projectId}/env`
  const result = z.object({ envs: z.array(variable) }).safeParse(await get(path))
  if (!result.success) throw new Error('Unexpected Vercel environment inventory.')
  const inventory = result.data.envs
  async function readValue(record: Variable, target: Target, expectedStoreId?: string) {
    if (!record.id) throw new Error(`Missing Vercel environment variable ID for ${record.key}.`)
    const data = await get(`/v1/projects/${ctx.projectId}/env/${encodeURIComponent(record.id)}`)
    const env = variable.extend({ value: z.string().min(1), decrypted: z.boolean().optional() }).safeParse(data)
    if (!env.success || env.data.id !== record.id || env.data.key !== record.key || env.data.type !== record.type
      || (env.data.type !== 'plain' && env.data.decrypted !== true)
      || (expectedStoreId && storeHint.safeParse(env.data.contentHint).data?.storeId !== expectedStoreId)
      || !env.data.target?.includes(target) || env.data.target.length !== record.target?.length
      || env.data.gitBranch || env.data.customEnvironmentIds?.length) {
      throw new Error(`Cannot verify the actual ${target} ${record.key} binding. Check Vercel access and value masking.`)
    }
    return env.data.value
  }
  return { inventory, readValue }
}

const storeHint = z.object({ type: z.literal('integration-store-secret'), storeId: z.string() })

export async function verifyNeonPreviewBindings(ctx: Project, run: Run, storeId: string, expected: Record<string, string>) {
  const { inventory, readValue } = await projectBindings(ctx, run)
  for (const [key, url] of Object.entries(expected)) {
    const record = binding(inventory, 'preview', key)
    const hint = storeHint.safeParse(record.contentHint)
    if (!hint.success || hint.data.storeId !== storeId || await readValue(record, 'preview', storeId) !== url) {
      throw new Error(`The Preview ${key} binding does not match the Neon resource created for this project.`)
    }
  }
}

function requireIndependentQueueHosts(preview: string, production: string) {
  const host = (raw: string) => {
    if (!URL.canParse(raw)) return undefined
    const url = new URL(raw)
    if (!['redis:', 'rediss:'].includes(url.protocol)) return undefined
    return url.hostname.toLowerCase().replace(/\.$/, '')
  }
  const previewHost = host(preview)
  const productionHost = host(production)
  if (!previewHost || !productionHost || previewHost === productionHost) {
    throw new Error('Use independent Preview and Production Redis hosts for the Vercel worker.')
  }
}

export async function checkVercelPreviewQueueIsolation(ctx: Project, run: Run, previewUrl: string) {
  const { inventory, readValue } = await projectBindings(ctx, run)
  const record = binding(inventory, 'production', 'QUEUE_REDIS_URL')
  requireIndependentQueueHosts(previewUrl, await readValue(record, 'production'))
}

async function checkProject(ctx: Project, run: Run, readiness: boolean, withWorker = false) {
  const { inventory, readValue } = await projectBindings(ctx, run)
  if (readiness) {
    for (const key of ['TENANT_DATA_ENCRYPTION_FALLBACK_KEY', 'LOOKUP_HASH_PEPPER', 'JWT_SECRET']) binding(inventory, 'production', key)
    const flags = inventory.filter(item => item.key === 'OM_TENANT_RLS' && item.target?.includes('production'))
    if (flags.length && (flags.length !== 1 || parseBooleanToken(await readValue(flags[0], 'production')) !== false)) {
      throw new Error('Production enterprise tenant RLS needs a separate deployment profile.')
    }
  }

  async function workerBindings(target: Target) {
    const optional = ['QUEUE_ROUTES', 'NEXT_PUBLIC_QUEUE_STRATEGY'].filter(key =>
      inventory.some(item => item.key === key && item.target?.includes(target)))
    const keys = [...requiredVercelWorkerBindings, ...optional]
    const values = await Promise.all(keys.map(async key => {
      const record = binding(inventory, target, key, key === 'QUEUE_REDIS_URL')
      return [key, await readValue(record, target)] as const
    }))
    const env = Object.fromEntries(values)
    validateVercelWorkerBindings(env)
    return env
  }
  let workerBindingFingerprint: string | undefined
  if (withWorker) {
    const [previewWorker, productionWorker] = await Promise.all([workerBindings('preview'), workerBindings('production')])
    requireIndependentQueueHosts(previewWorker.QUEUE_REDIS_URL, productionWorker.QUEUE_REDIS_URL)
    workerBindingFingerprint = createHash('sha256').update(JSON.stringify([previewWorker, productionWorker])).digest('hex')
  }
  async function pair(target: Target) {
    const directKey = inventory.some(item => item.key === 'DATABASE_URL_UNPOOLED' && item.target?.includes(target))
      ? 'DATABASE_URL_UNPOOLED' : 'POSTGRES_URL_NON_POOLING'
    const records = ['DATABASE_URL', directKey].map(key => binding(inventory, target, key))
    const [pooled, direct] = await Promise.all(records.map(record => readValue(record, target)))
    return resolveNeonDatabasePair(pooled, direct)
  }
  const [preview, production] = await Promise.all([pair('preview'), pair('production')])
  if (preview.endpoint === production.endpoint) throw new Error('Preview and Production must use independent Neon endpoints.')
  const [reference, candidate] = await Promise.all([inspect(preview, readiness, 'preview'), inspect(production, readiness, 'production')])
  if (reference.branch === candidate.branch) throw new Error('Preview and Production must use independent Neon branches.')
  for (const [table, migrations] of reference.journals) {
    const applied = candidate.journals.get(table)
    if (!applied || [...migrations].some(name => !applied.has(name))) {
      throw new Error(`Production is missing Preview migration history for ${table}. Apply the release migrations before promotion.`)
    }
  }
  return { previewEndpoint: preview.endpoint, productionEndpoint: production.endpoint, ...(workerBindingFingerprint && { workerBindingFingerprint }) }
}

async function inspect(pair: ReturnType<typeof resolveNeonDatabasePair>, readiness: boolean, target: Target) {
  const client = new Client({
    connectionString: pair.direct.toString(),
    ...getPgSessionConfig(),
    connectionTimeoutMillis: 10_000,
    statement_timeout: 15_000,
  })
  const journals = new Map<string, Set<string>>()
  try {
    await client.connect()
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
    await client.query('SET LOCAL search_path TO pg_catalog, public')
    const identity = await client.query<{ branch: string; endpoint: string; replica: boolean }>(
      "SELECT current_setting('neon.branch_id', true) AS branch, current_setting('neon.endpoint_id', true) AS endpoint, pg_is_in_recovery() AS replica",
    )
    const { branch, endpoint, replica } = identity.rows[0]
    if (!branch?.startsWith('br-') || endpoint !== pair.endpoint || replica !== false) throw new Error()
    if (readiness) {
      const installed = await client.query<{ ready: boolean }>(`SELECT EXISTS (SELECT 1 FROM public.users)
        AND EXISTS (SELECT 1 FROM public.tenants) AND EXISTS (SELECT 1 FROM public.organizations)
        AND to_regnamespace('open_mercato_vercel_pending_init') IS NULL AS ready`)
      if (!installed.rows[0].ready || await hasIncompleteInitialization(client)) throw new Error()
      const tables = await client.query<{ tablename: string }>(
        "SELECT tablename FROM pg_catalog.pg_tables WHERE schemaname = 'public' AND tablename ~ '^mikro_orm_migrations(_[a-zA-Z0-9_]+)?$' ORDER BY tablename",
      )
      if (!tables.rowCount) throw new Error()
      const statements = tables.rows.map(({ tablename }) => `SELECT ${escapeLiteral(tablename)} AS journal, name FROM public.${escapeIdentifier(tablename)}`)
      for (const { tablename } of tables.rows) journals.set(tablename, new Set())
      const entries = await client.query<{ journal: string; name: string }>(statements.join(' UNION ALL '))
      if (!entries.rowCount) throw new Error()
      for (const { journal, name } of entries.rows) {
        const applied = journals.get(journal)
        if (!applied || typeof name !== 'string' || !name.trim()) throw new Error()
        applied.add(name)
      }
    }
    await client.query('COMMIT')
    return { branch, journals }
  } catch {
    throw new Error(`Could not verify the ${target} Neon ${readiness ? 'installation, migration journals and branch identity' : 'branch identity'} using the dedicated direct connection.`)
  } finally {
    try { await client.end() } catch { throw new Error(`Could not close the ${target} database connection.`) }
  }
}

export function checkVercelDatabaseIsolation(ctx: Project, run: Run) {
  return checkProject(ctx, run, false)
}

export function checkVercelProductionReadiness(ctx: Project, run: Run, withWorker = false) {
  return checkProject(ctx, run, true, withWorker)
}
