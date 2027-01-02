import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assertManagedProductionKeys, prepareVercelProductionRelease } from '../production-release'
import { vercelCredentialStore } from '../preview-credentials'
import type { VercelPreviewReleaseOptions } from '../release'

const target = { orgId: 'team_one', projectId: 'prj_one' }
const endpoint = 'ep-production-one'
const keys = ['TENANT_DATA_ENCRYPTION_FALLBACK_KEY', 'LOOKUP_HASH_PEPPER', 'OM_INIT_SUPERADMIN_PASSWORD'] as const
const originalEnv = process.env
let directory: string
let app: string
type Variable = { key: string; type: string; target: string[]; value: string; id: string; decrypted: boolean }

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'om-production-release-'))
  app = join(directory, 'app')
  const home = join(directory, 'home')
  await Promise.all([mkdir(home), mkdir(app)])
  process.env = { ...originalEnv, HOME: home }
  for (const key of Object.keys(process.env)) if (key.startsWith('OM_VERCEL_PRODUCTION_')) delete process.env[key]
})
afterEach(async () => {
  process.env = originalEnv
  await rm(directory, { force: true, recursive: true })
})

function fixture() {
  const inventory: Variable[] = []
  const run = jest.fn(async (_command: string, args: string[], cwd: string, input?: string) => {
    expect(args).toEqual(expect.arrayContaining(['api', '--scope', target.orgId]))
    expect(args[1]).toContain(`/projects/${target.projectId}/env`)
    expect(args[1]).toContain(`?teamId=${target.orgId}`)
    expect(cwd).toBe(app)
    if (args.includes('POST')) {
      const body = JSON.parse(input!)
      expect(body.target).toEqual(['production'])
      expect(inventory.some(record => record.key === body.key && record.target.includes('production'))).toBe(false)
      expect(args.join(' ')).not.toContain(body.value)
      inventory.push({ ...body, id: 'id_' + body.key, decrypted: body.type === 'encrypted' })
      return '{}'
    }
    const path = args[1].split('?')[0]
    if (path.endsWith('/env')) return JSON.stringify({ envs: inventory })
    const record = inventory.find(item => path.endsWith('/' + item.id))
    expect(record?.type).not.toBe('sensitive')
    return JSON.stringify(record)
  })
  const state = { existing: false, occupied: false }
  const release = jest.fn(async (_input: VercelPreviewReleaseOptions) => undefined)
  const inspectDatabase = jest.fn(async () => state)
  const options = { ...target, cwd: app, app: join(app, 'prepared'), expectedNeonEndpointId: endpoint,
    directDatabaseUrl: `postgresql://test:fixture@${endpoint}.eu.neon.tech/app?sslmode=require`,
    databaseUrl: `postgresql://test:fixture@${endpoint}-pooler.eu.neon.tech/app?sslmode=require`,
    requestAdminEmail: jest.fn(async () => 'admin@example.test') }
  const prepare = () => prepareVercelProductionRelease(options, run, { inspectDatabase, release })
  return { inventory, run, prepare, release, state, options }
}

it('generates independent Production keys, initializes once and migrates without an administrator password', async () => {
  const { inventory, prepare, release, state, options, run } = fixture()
  const preview = await vercelCredentialStore(app, target, 'Preview').provision({}, async () => 'preview@example.test')
  Object.assign(process.env, preview)
  await prepare()
  const saved = await vercelCredentialStore(app, target, 'Production').read()
  expect(saved).toBeDefined()
  for (const key of keys) expect(saved![key]).not.toBe(preview[key])
  const first = release.mock.calls[0][0]
  expect(first).toMatchObject({ environment: 'Production', cwd: options.app, runtimeEnv: saved })
  expect(inventory.some(record => record.key.startsWith('OM_INIT_'))).toBe(false)
  const signing = inventory.find(record => record.key === 'JWT_SECRET')!
  expect(signing.type).toBe('sensitive')
  state.existing = state.occupied = true
  await prepare()
  expect(release.mock.calls[1][0].runtimeEnv.OM_INIT_SUPERADMIN_PASSWORD).toBeUndefined()
  expect(inventory.find(record => record.key === 'JWT_SECRET')).toBe(signing)
  expect(options.requestAdminEmail).toHaveBeenCalledTimes(1)
  const readyHash = await assertManagedProductionKeys(options, run)
  expect(readyHash).toMatch(/^[a-f0-9]{64}$/)
  inventory.find(record => record.key === 'LOOKUP_HASH_PEPPER')!.value = 'X'.repeat(64)
  await expect(assertManagedProductionKeys(options, run)).rejects.toThrow('differ from the original release')
  await expect(prepare()).rejects.toThrow('differ from the original release')
  expect(release).toHaveBeenCalledTimes(2)
})

it('recovers the original keys after a partial binding write', async () => {
  const { run, prepare, release, options } = fixture()
  const orig = run.getMockImplementation()!
  let failed = false
  run.mockImplementation(async (...args) => {
    if (!failed && args[3] && JSON.parse(args[3]).key === 'LOOKUP_HASH_PEPPER') {
      failed = true
      throw new Error('test network error')
    }
    return orig(...args)
  })
  await expect(prepare()).rejects.toThrow('network')
  expect(release).not.toHaveBeenCalled()
  const saved = await vercelCredentialStore(app, target, 'Production').read()
  await prepare()
  expect(release.mock.calls[0][0].runtimeEnv).toMatchObject(saved!)
  expect(options.requestAdminEmail).toHaveBeenCalledTimes(1)
})

it('refuses to create missing application keys once an installation exists', async () => {
  const { state, prepare, run, release } = fixture()
  state.occupied = state.existing = true
  await expect(prepare()).rejects.toThrow('Restore the original Production')
  expect(run.mock.calls.some(([, args]) => args.includes('POST'))).toBe(false)
  expect(release).not.toHaveBeenCalled()
})

it('rejects shared application bindings before changing either environment', async () => {
  const { inventory, prepare, release } = fixture()
  inventory.push({ key: 'LOOKUP_HASH_PEPPER', type: 'encrypted', target: ['production', 'preview'], value: 'shared',
    id: 'id_shared', decrypted: true })
  await expect(prepare()).rejects.toThrow('dedicated')
  expect(release).not.toHaveBeenCalled()
  expect(inventory).toHaveLength(1)
})
