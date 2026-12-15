import { execFileSync } from 'node:child_process'
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { copyPreviewSource, runVercelPreview, verifyLinkedVercelPreview } from '../live'

const serverProject = { id: 'prj_123', name: 'shop', accountId: 'team_456' }
const team = { id: 'team_456', slug: 'commerce' }
const ep = 'ep-shop-test'
const database = {
  DATABASE_URL: `postgresql://one:private@${ep}-pooler.us.neon.tech/app?sslmode=require`,
  DATABASE_URL_UNPOOLED: `postgresql://one:private@${ep}.us.neon.tech/app?sslmode=require`,
}
const secrets = { JWT_SECRET: 'jwt', TENANT_DATA_ENCRYPTION_FALLBACK_KEY: 'encryption', LOOKUP_HASH_PEPPER: 'pepper' }
const url = 'https://shop-123.vercel.app'
let cwd: string

beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), 'mercato-provider-test-'))
  jest.replaceProperty(process, 'env', {
    ...process.env, TENANT_DATA_ENCRYPTION_FALLBACK_KEY: 'test-encryption-key'.repeat(3), LOOKUP_HASH_PEPPER: 'test-pepper-key'.repeat(3),
    OM_INIT_SUPERADMIN_EMAIL: 'admin@example.test', OM_INIT_SUPERADMIN_PASSWORD: 'Fixture-Only-Password1!',
  })
  jest.spyOn(console, 'log').mockImplementation(() => undefined)
})
afterEach(async () => { jest.restoreAllMocks(); await rm(cwd, { force: true, recursive: true }) })

function setup(fresh = false, exists = true) {
  const history: { uid: string }[] = exists ? [{ uid: 'dpl_initial' }] : []
  let bound = !fresh
  const provision = { interrupted: false }
  const bindings: Record<string, string> = fresh ? {} : { ...database, ...secrets }
  const prod: string[] = []
  const previewRecords: Record<string, { target?: string[]; type?: string; customEnvironmentIds?: string[] }> = {}
  const resources: { name: string; id: string; projects: string[] }[] = []
  const deployment: { url: string; readyState: string; target: string | null; environment?: string } = { url, readyState: 'READY', target: null, environment: 'preview' }
  const release = jest.fn(async () => {})
  const fetch = jest.fn(async () => Response.json({ status: 'ok' }))
  const stageSource = jest.fn(async () => 'a'.repeat(64))
  const run = jest.fn(async (_command: string, args: string[], _app: string, input?: string) => {
    const [verb, sub] = args
    if (verb === 'api' && sub.startsWith('/v2/teams/')) return JSON.stringify(team)
    if (verb === 'api' && /\/v9\/projects\?/.test(sub)) return JSON.stringify({ projects: exists ? [serverProject] : [] })
    if (verb === 'api' && sub.startsWith('/v9/projects/prj_123')) return JSON.stringify(serverProject)
    if (verb === 'api' && sub.startsWith('/v11/projects')) { exists = true; return JSON.stringify(serverProject) }
    if (verb === 'api' && sub.startsWith('/v6/deployments?')) {
      const query = new URLSearchParams(sub.split('?')[1])
      expect(Object.fromEntries(query)).toEqual({ projectId: serverProject.id, teamId: team.id, limit: '1' })
      return JSON.stringify({ deployments: history })
    }
    if (verb === 'env' && sub === 'ls') return JSON.stringify({
      envs: (args.includes('production') ? prod : Object.keys(bindings)).map(key => ({
        key, type: 'encrypted', target: [args.includes('production') ? 'production' : 'preview'], ...previewRecords[key],
      })),
    })
    if (verb === 'env' && sub === 'pull') {
      expect(args).toContain('preview')
      await writeFile(args[2], Object.entries(bindings).map(([key, value]) => `${key}="${value}"`).join('\n'))
      return ''
    }
    if (verb === 'integration' && sub === 'list') return JSON.stringify({ resources })
    if (verb === 'integration' && sub === 'add') {
      if (provision.interrupted) throw new Error('provisioning interrupted')
      expect(bound).toBe(false)
      expect(args).toEqual(expect.arrayContaining(['free_v3', 'region=iad1', 'auth=false', 'preview', '--no-env-pull']))
      bound = true
      resources.push({ name: args[args.indexOf('--name') + 1], id: 'store_1', projects: [serverProject.name] })
      Object.assign(bindings, database)
      return JSON.stringify({ connected: true, billingPlan: { id: 'free_v3' }, resource: { id: 'store_1' } })
    }
    if (verb === 'env' && sub === 'add') {
      if (args[2] === 'OM_VERCEL_PREVIEW_KEYS_SHA256') {
        expect(input).toMatch(/^[a-f0-9]{64}$/)
        expect(args).not.toContain('--sensitive')
        bindings[args[2]] = input!
        return ''
      }
      expect(args).toContain('--sensitive')
      if (args[2] === 'JWT_SECRET') expect(input).toHaveLength(64)
      else expect(input).toBe(process.env[args[2]])
      expect(args).not.toContain(input)
      expect(bindings[args[2]]).toBeUndefined()
      bindings[args[2]] = '[SENSITIVE]'
      return ''
    }
    if (verb === 'deploy') {
      expect(args).toEqual(expect.arrayContaining(['--environment', 'preview', '--build-env', 'OM_TYPES_VERIFIED=1']))
      expect(args).not.toContain('--prod')
      expect(args).toContain(`omSourceDigest=${'a'.repeat(64)}`)
      expect(args).toContain(`omPreviewEndpoint=${new URL(bindings.DATABASE_URL_UNPOOLED).hostname.split('.')[0]}`)
      return JSON.stringify({ status: 'ok', deployment })
    }
    if (verb === 'curl') {
      await writeFile(args[args.indexOf('--output') + 1], JSON.stringify({ status: 'ok' }))
      return '200'
    }
    throw new Error(`Unexpected command ${verb} ${sub}`)
  })
  const deps = { run, release, fetch, stageSource }
  const opts = { cwd, project: 'shop', scope: 'commerce', expectedNeonEndpointId: fresh ? undefined : ep }
  return { deps, opts, bindings, prod, previewRecords, resources, deployment, provision, history }
}

it('releases with the explicit Preview Redis profile and keeps the URL out of deployment arguments', async () => {
  const { deps, opts, bindings } = setup()
  const profile = { CACHE_PROVIDER: 'open-mercato/redis', CACHE_PROVIDER_NAMESPACE: 'shop-preview', REDIS_URL: 'rediss://default:private@cache.test' }
  Object.assign(bindings, profile)
  await runVercelPreview(opts, deps)
  expect(deps.release).toHaveBeenCalledWith(expect.objectContaining({ runtimeEnv: expect.objectContaining(profile) }))
  expect(JSON.stringify(deps.run.mock.calls)).not.toContain(profile.REDIS_URL)
})

it.each([
  { target: ['preview', 'production'] },
  { customEnvironmentIds: ['env_test'] },
  { type: 'plain' },
  { type: 'sensitive' },
])('stops before database release if the Redis credential has incompatible scope or visibility %j', async override => {
  const { deps, opts, bindings, previewRecords } = setup()
  Object.assign(bindings, { CACHE_PROVIDER: 'open-mercato/redis', CACHE_PROVIDER_NAMESPACE: 'shop-preview', REDIS_URL: 'rediss://default:private@cache.test' })
  previewRecords.REDIS_URL = override
  await expect(runVercelPreview(opts, deps)).rejects.toThrow(/Preview binding|encrypted Preview secret/)
  expect(deps.release).not.toHaveBeenCalled()
  expect(deps.run.mock.calls.some(([, args]) => args.includes('deploy'))).toBe(false)
})

it('does not provision a different project for an existing endpoint', async () => {
  const { deps, opts } = setup(true, false)
  await expect(runVercelPreview({ ...opts, expectedNeonEndpointId: ep }, deps)).rejects.toThrow('project does not exist')
  expect(deps.run.mock.calls.some(([, args]) => args.includes('POST') || args.includes('add'))).toBe(false)
})

it.each([false, true])('links an empty project and stops before all Preview operations (existing=%s)', async (exists) => {
  const { deps, opts, history } = setup(true, exists)
  history.length = 0
  await expect(runVercelPreview(opts, deps)).rejects.toThrow('first deployment of commerce/shop to target Production')
  expect(JSON.parse(await readFile(join(cwd, '.vercel/project.json'), 'utf8'))).toMatchObject({ projectId: serverProject.id, orgId: team.id })
  expect(deps.run.mock.calls.every(([, args]) => args[0] === 'api')).toBe(true)
  expect(deps.run.mock.calls.filter(([, args]) => args.includes('POST'))).toHaveLength(exists ? 0 : 1)
  expect(deps.release).not.toHaveBeenCalled()
  expect(deps.fetch).not.toHaveBeenCalled()
})

it('provisions free Neon on a previously deployed project and reuses stable secrets on the next release', async () => {
  const { deps, opts, bindings } = setup(true)
  expect(await runVercelPreview(opts, deps)).toEqual({ url, orgId: team.id, projectId: serverProject.id })
  const link = JSON.parse(await readFile(join(cwd, '.vercel/project.json'), 'utf8'))
  expect(link).toEqual({ orgId: team.id, projectId: serverProject.id, projectName: 'shop' })
  const firstKeys = { ...bindings }
  const record = JSON.parse(await readFile(join(cwd, '.vercel/mercato-preview.json'), 'utf8'))
  expect(record).toEqual({ orgId: team.id, projectId: serverProject.id, endpointId: ep })
  await runVercelPreview({ ...opts, link }, deps)
  expect(bindings).toEqual(firstKeys)
  expect(deps.run.mock.calls.filter(([, args]) => args.includes('free_v3'))).toHaveLength(1)
  expect(deps.release).toHaveBeenCalledTimes(2)
  expect(deps.release).toHaveBeenCalledWith(expect.objectContaining({
    runtimeEnv: expect.objectContaining({ LOOKUP_HASH_PEPPER: process.env.LOOKUP_HASH_PEPPER, TENANT_DATA_ENCRYPTION_FALLBACK_KEY: process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY }),
  }))
  expect(deps.release).not.toHaveBeenCalledWith(expect.objectContaining({ runtimeEnv: expect.objectContaining({ JWT_SECRET: '[SENSITIVE]' }) }))
})

it('requires explicit reconfirmation when the bound endpoint changes and updates the record only after health succeeds', async () => {
  const { deps, opts, bindings } = setup()
  await runVercelPreview(opts, deps)
  const recordPath = join(cwd, '.vercel/mercato-preview.json')
  const link = { projectId: serverProject.id, orgId: team.id }
  const changed = 'ep-new-preview'
  bindings.DATABASE_URL = database.DATABASE_URL.replace(ep, changed)
  bindings.DATABASE_URL_UNPOOLED = database.DATABASE_URL_UNPOOLED.replace(ep, changed)
  await expect(runVercelPreview({ ...opts, link, expectedNeonEndpointId: undefined }, deps)).rejects.toThrow('--existing-neon-endpoint')
  expect(deps.release).toHaveBeenCalledTimes(1)
  deps.fetch.mockResolvedValueOnce(Response.json({ status: 'degraded' }))
  await expect(runVercelPreview({ ...opts, link, expectedNeonEndpointId: changed }, deps)).rejects.toThrow('did not pass /api/healthz')
  expect(JSON.parse(await readFile(recordPath, 'utf8')).endpointId).toBe(ep)
  await runVercelPreview({ ...opts, link, expectedNeonEndpointId: changed }, deps)
  expect(JSON.parse(await readFile(recordPath, 'utf8')).endpointId).toBe(changed)
})

it.each([['team_old', 'prj_123'], ['team_456', 'prj_old']])('ignores a recorded endpoint from a different target (%s/%s)', async (orgId, projectId) => {
  const { deps, opts } = setup()
  const link = { projectId: serverProject.id, orgId: team.id }
  await mkdir(join(cwd, '.vercel'))
  await writeFile(join(cwd, '.vercel/mercato-preview.json'), JSON.stringify({ orgId, projectId, endpointId: ep }))
  await expect(runVercelPreview({ ...opts, link, expectedNeonEndpointId: undefined }, deps)).rejects.toThrow('--existing-neon-endpoint')
  expect(deps.release).not.toHaveBeenCalled()
})

it('requires operator-owned keys and bootstrap credentials before creating any new resource', async () => {
  const { deps, opts } = setup(true, false)
  delete process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY
  await expect(runVercelPreview(opts, deps)).rejects.toThrow('Set TENANT_DATA_ENCRYPTION_FALLBACK_KEY')
  expect(deps.run.mock.calls.some(([, args]) => args.includes('POST') || args.includes('add'))).toBe(false)
})

it.each(['password', 'long-but-lowercase'])('rejects invalid production passwords before provisioning (%s)', async (password) => {
  const { deps, opts } = setup(true, false)
  process.env.OM_INIT_SUPERADMIN_PASSWORD = password
  await expect(runVercelPreview(opts, deps)).rejects.toThrow()
  expect(deps.run.mock.calls.some(([, args]) => args.includes('POST') || args.includes('add'))).toBe(false)
})

it('requires the original masked release keys after interrupted provisioning and on linked redeploy', async () => {
  const { deps, opts, provision } = setup(true)
  provision.interrupted = true
  await expect(runVercelPreview(opts, deps)).rejects.toThrow('provisioning did not complete')
  const original = process.env.LOOKUP_HASH_PEPPER
  process.env.LOOKUP_HASH_PEPPER = 'different-operator-secret'.repeat(2)
  provision.interrupted = false
  await expect(runVercelPreview(opts, deps)).rejects.toThrow('original provisioning values')
  expect(deps.release).not.toHaveBeenCalled()
  expect(deps.run.mock.calls.filter(([, args]) => args.includes('free_v3'))).toHaveLength(1)
  process.env.LOOKUP_HASH_PEPPER = original
  await expect(runVercelPreview(opts, deps)).resolves.toMatchObject({ url })
  process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY = 'different-operator-secret'.repeat(2)
  const link = { projectId: serverProject.id, orgId: team.id }
  await expect(runVercelPreview({ ...opts, link }, deps)).rejects.toThrow('original provisioning values')
  expect(deps.release).toHaveBeenCalledTimes(1)
})

it('refuses to infer key ownership from masked legacy settings on an unbound project', async () => {
  const { deps, opts, bindings } = setup(true)
  bindings.LOOKUP_HASH_PEPPER = '[SENSITIVE]'
  await expect(runVercelPreview(opts, deps)).rejects.toThrow('without a provisioning fingerprint')
  expect(deps.run.mock.calls.some(([, args]) => args.includes('add'))).toBe(false)
})

it('requires manual verification before connecting an orphan even when an endpoint was supplied', async () => {
  const { deps, opts, resources } = setup(true)
  resources.push({ name: 'mercato-preview-123', id: 'store_old', projects: [] })
  const link = { projectId: serverProject.id, orgId: team.id }
  await expect(runVercelPreview({ ...opts, link, expectedNeonEndpointId: 'ep-wrong-test' }, deps)).rejects.toThrow('Verify its ownership')
  expect(deps.run.mock.calls.some(([, args]) => args.includes('connect') || args.includes('add'))).toBe(false)
})

it('stops before release for mismatched scope, project or existing endpoint', async () => {
  const { deps, opts } = setup()
  await expect(runVercelPreview({ ...opts, scope: 'another' }, deps)).rejects.toThrow('selected team')
  await expect(runVercelPreview({ ...opts, project: 'other', link: { orgId: team.id, projectId: serverProject.id } }, deps)).rejects.toThrow('identity')
  await expect(runVercelPreview({ ...opts, expectedNeonEndpointId: undefined }, deps)).rejects.toThrow('--existing-neon-endpoint')
  await expect(runVercelPreview({ ...opts, expectedNeonEndpointId: 'ep-other-test' }, deps)).rejects.toThrow('--existing-neon-endpoint')
  expect(deps.release).not.toHaveBeenCalled()
  expect(deps.run.mock.calls.some(([, args]) => args[0] === 'deploy')).toBe(false)
})

it('requires independently verified branches before touching an existing Preview on a Production-configured project', async () => {
  const { deps, opts, prod } = setup()
  prod.push('DATABASE_URL')
  const config = await import('../production-config')
  const check = jest.spyOn(config, 'checkVercelDatabaseIsolation')
  try {
    check.mockResolvedValueOnce({ previewEndpoint: 'ep-other', productionEndpoint: 'ep-production' })
    await expect(runVercelPreview({ ...opts, checkProductionIsolation: true }, deps)).rejects.toThrow('differs')
    expect(deps.release).not.toHaveBeenCalled()
    check.mockResolvedValueOnce({ previewEndpoint: ep, productionEndpoint: 'ep-production' })
    await runVercelPreview({ ...opts, checkProductionIsolation: true }, deps)
    expect(deps.release).toHaveBeenCalledTimes(1)
  } finally { check.mockRestore() }
})

it('stops at Production metadata and leaves its secrets unread', async () => {
  const { deps, opts, prod } = setup()
  prod.push('DATABASE_URL')
  await expect(runVercelPreview(opts, deps)).rejects.toThrow('Production database bindings exist')
  expect(deps.run.mock.calls.some(([, args]) => args[1] === 'pull')).toBe(false)
})

it('aborts on an ambiguous partial resource without provisioning duplicates', async () => {
  const { deps, opts, resources } = setup(true)
  resources.push({ name: 'mercato-preview-123', id: 'store_old', projects: ['elsewhere'] })
  await expect(runVercelPreview(opts, deps)).rejects.toThrow('Verify its ownership')
  expect(deps.run.mock.calls.some(([, args]) => args.includes('free_v3'))).toBe(false)
})

it('never creates a missing stable secret for an existing database or deploys after a failed release', async () => {
  const { deps, opts, bindings } = setup()
  delete bindings.LOOKUP_HASH_PEPPER
  await expect(runVercelPreview(opts, deps)).rejects.toThrow('Restore its stable value')
  expect(deps.run.mock.calls.some(([, args]) => args[1] === 'add')).toBe(false)
  bindings.LOOKUP_HASH_PEPPER = 'existing'
  deps.release.mockRejectedValueOnce(new Error('release failed'))
  await expect(runVercelPreview(opts, deps)).rejects.toThrow('release failed')
  expect(deps.run.mock.calls.some(([, args]) => args[0] === 'deploy')).toBe(false)
})

it.each([undefined, 'production'])('rejects ambiguous or wrong deployment environments before sending health requests (%s)', async (environment) => {
  const { deps, opts, deployment } = setup()
  deployment.environment = environment
  await expect(runVercelPreview(opts, deps)).rejects.toThrow('Unexpected deployment response')
  expect(deps.fetch).not.toHaveBeenCalled()
})

it('uses protection bypass only on opt-in and verifies semantic health', async () => {
  const { deps, opts } = setup()
  deps.fetch.mockResolvedValueOnce(new Response(null, { status: 401 }))
  await expect(runVercelPreview(opts, deps)).rejects.toThrow('--allow-protection-bypass')
  expect(deps.run.mock.calls.some(([, args]) => args[0] === 'curl')).toBe(false)
  deps.fetch.mockResolvedValueOnce(new Response(null, { status: 401 }))
  await expect(runVercelPreview({ ...opts, allowProtectionBypass: true }, deps)).resolves.toMatchObject({ url })
  deps.fetch.mockResolvedValueOnce(Response.json({ status: 'degraded' }))
  await expect(runVercelPreview(opts, deps)).rejects.toThrow('did not pass /api/healthz')
})

const linked = { projectId: serverProject.id, orgId: team.id }
const verifiedDeployment = {
  id: 'dpl_preview', url: new URL(url).hostname, projectId: linked.projectId, ownerId: linked.orgId,
  readyState: 'READY', target: null,
}

it('recovers a failed deployment health check without repeating staging, release or deployment', async () => {
  const { deps, opts } = setup()
  deps.fetch.mockResolvedValueOnce(new Response(null, { status: 401 }))
  await expect(runVercelPreview(opts, deps)).rejects.toThrow(`mercato deploy vercel --verify ${url}`)
  const before = deps.run.mock.calls.length
  deps.run.mockResolvedValueOnce(JSON.stringify(verifiedDeployment))
  deps.fetch.mockResolvedValueOnce(new Response(null, { status: 401 }))
  await expect(verifyLinkedVercelPreview(cwd, linked, url, true, deps)).resolves.toBe(url)
  const recovery = deps.run.mock.calls.slice(before).map(([, args]) => args)
  expect(recovery.map(args => args[0])).toEqual(['api', 'curl'])
  expect(recovery[0]).toEqual(['api', `/v13/deployments/${verifiedDeployment.url}?teamId=${team.id}`, '--scope', team.id])
  expect(deps.run.mock.calls.filter(([, args]) => args[0] === 'deploy')).toHaveLength(1)
  expect(deps.release).toHaveBeenCalledTimes(1)
  expect(deps.stageSource).toHaveBeenCalledTimes(1)
})

it.each([
  { url: 'an-alias.vercel.app' }, { projectId: 'prj_other' }, { ownerId: 'team_other' },
  { target: 'production' }, { target: 'staging' }, { target: undefined }, { readyState: 'BUILDING' },
  { environment: 'development' }, { customEnvironmentId: 'env_staging' }, { customEnvironment: { slug: 'staging' } },
])('rejects mismatched or ineligible deployment metadata before health verification: %j', async (changes) => {
  const { deps } = setup()
  deps.run.mockResolvedValueOnce(JSON.stringify({ ...verifiedDeployment, ...changes }))
  await expect(verifyLinkedVercelPreview(cwd, linked, url, true, deps)).rejects.toThrow()
  expect(deps.run).toHaveBeenCalledTimes(1)
  expect(deps.fetch).not.toHaveBeenCalled()
})

it.each(['https://external.test', `${url}/admin`, `${url}?token=test`, 'http://shop-123.vercel.app', 'https://user@shop-123.vercel.app'])('rejects an invalid deployment URL before provider requests', async (invalid) => {
  const { deps } = setup()
  await expect(verifyLinkedVercelPreview(cwd, linked, invalid, true, deps)).rejects.toThrow('immutable HTTPS')
  expect(deps.run).not.toHaveBeenCalled()
  expect(deps.fetch).not.toHaveBeenCalled()
})

it.each([false, true])('stages local edits, ignores local secrets and preserves nested source directories (git=%s)', async (git) => {
  const app = join(cwd, 'app')
  const scratch = join(cwd, 'scratch')
  const stage = join(scratch, 'app')
  await mkdir(join(app, 'src', 'storage'), { recursive: true })
  await mkdir(stage, { recursive: true })
  await writeFile(join(app, 'src', 'storage', 'index.ts'), 'old')
  if (git) {
    execFileSync('git', ['init', '--quiet'], { cwd: app })
    execFileSync('git', ['add', 'src'], { cwd: app })
  }
  await writeFile(join(app, 'src', 'storage', 'index.ts'), 'local edit')
  await writeFile(join(app, '.env.local'), 'secret')
  await writeFile(join(app, '.env'), 'secret')
  await writeFile(join(app, '.gitignore'), 'developer-only\n')
  await writeFile(join(app, '.vercelignore'), 'excluded-from-cloud\n')
  await writeFile(join(app, 'developer-only'), 'secret')
  await writeFile(join(app, 'excluded-from-cloud'), 'excluded')
  await copyPreviewSource(app, scratch, stage)
  expect(await readFile(join(stage, 'src', 'storage', 'index.ts'), 'utf8')).toBe('local edit')
  expect((await readdir(stage)).sort()).toEqual(['.gitignore', '.vercelignore', 'src'])
})

const previewWorker = {
  QUEUE_STRATEGY: 'async', QUEUE_REDIS_URL: 'rediss://:worker-fixture@broker.test/0',
  REDIS_KEY_PREFIX: '{shop-preview}', AUTO_SPAWN_WORKERS: 'false', OM_AUTO_SPAWN_WORKERS: 'false',
}

it('checks an existing Production queue before releasing the Preview worker', async () => {
  const { deps, opts, bindings, prod } = setup()
  Object.assign(bindings, previewWorker)
  prod.push('QUEUE_REDIS_URL')
  await expect(runVercelPreview({ ...opts, withWorker: true }, deps)).rejects.toThrow('--check-production-isolation')
  const config = await import('../production-config')
  const check = jest.spyOn(config, 'checkVercelPreviewQueueIsolation').mockRejectedValue(new Error('shared Redis host'))
  try {
    await expect(runVercelPreview({ ...opts, withWorker: true, checkProductionIsolation: true }, deps)).rejects.toThrow('shared Redis host')
    expect(deps.release).not.toHaveBeenCalled()
  } finally { check.mockRestore() }
})

it('forwards the environment-scoped worker bindings before Preview deployment', async () => {
  const { deps, opts, bindings } = setup()
  Object.assign(bindings, previewWorker)
  await runVercelPreview({ ...opts, withWorker: true }, deps)
  expect(deps.release).toHaveBeenCalledWith(expect.objectContaining({ withWorker: true, runtimeEnv: expect.objectContaining(previewWorker) }))
  expect(JSON.stringify(deps.run.mock.calls)).not.toContain(previewWorker.QUEUE_REDIS_URL)
})

it.each<[string, { type?: string; target?: string[]; customEnvironmentIds?: string[] }]>([
  ['QUEUE_REDIS_URL', { type: 'plain' }], ['QUEUE_REDIS_URL', { type: 'sensitive' }],
  ['REDIS_KEY_PREFIX', { target: ['preview', 'production'] }], ['QUEUE_STRATEGY', { customEnvironmentIds: ['env_other'] }],
])('rejects an incompatible worker binding for %s before the database release', async (key, override) => {
  const { deps, opts, bindings, previewRecords } = setup()
  Object.assign(bindings, previewWorker)
  previewRecords[key] = override
  await expect(runVercelPreview({ ...opts, withWorker: true }, deps)).rejects.toThrow(/Preview binding|encrypted Preview secret/)
  expect(deps.release).not.toHaveBeenCalled()
  expect(deps.run.mock.calls.some(([, args]) => args.includes('deploy'))).toBe(false)
})
