import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from 'pg'
import { ensureVercelProductionDatabase } from '../production-database'

jest.mock('pg', () => ({ ...jest.requireActual('pg'), Client: jest.fn() }))

let cwd: string
beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), 'mercato-production-db-'))
  await writeFile(join(cwd, 'vercel.json'), JSON.stringify({ regions: ['fra1'] }))
})
afterEach(async () => { await rm(cwd, { force: true, recursive: true }) })

function fixture() {
  const orgId = 'team_fixture'
  const projectId = 'prj_test'
  const projectName = 'standalone'
  const context = { cwd, orgId, projectId, projectName }
  const state = { name: '', storeId: 'store_prod', boundStoreId: 'store_prod', branch: 'br-production',
    shared: false, otherProject: false, unrelatedProductionBindings: false, cancelAdd: false, adds: 0 }
  const env = (target: string, key: string) => ({
    target: state.shared && target === 'production' ? ['production', 'development'] : [target],
    id: target + key, key, type: 'encrypted', decrypted: true,
    value: `postgres://owner:dummy@ep-${target}-abc${key === 'DATABASE_URL' ? '-pooler' : ''}.example.neon.tech/app?sslmode=require`,
    contentHint: { type: 'integration-store-secret', storeId: target === 'production' ? state.boundStoreId : 'store_preview' },
  })
  const run = jest.fn(async (_command: string, args: string[], directory: string) => {
    expect(directory).toBe(cwd)
    expect(args.slice(-2)).toEqual(['--scope', orgId])
    if (args[0] === 'api') {
      const [path, query] = args[1].split('?')
      expect(query).toBe(`teamId=${orgId}`)
      if (path === `/v9/projects/${projectId}`) return JSON.stringify({ accountId: orgId, name: projectName, id: projectId })
      const targets = state.name || state.unrelatedProductionBindings ? ['preview', 'production'] : ['preview']
      const inventory = targets.flatMap(target => ['DATABASE_URL', 'DATABASE_URL_UNPOOLED'].map(key => env(target, key)))
      if (path === `/v10/projects/${projectId}/env`) return JSON.stringify({ envs: inventory })
      const record = inventory.find(record => path === `/v1/projects/${projectId}/env/${record.id}`)
      if (record) return JSON.stringify(record)
    }
    if (args[0] === 'integration' && args[1] === 'add') {
      state.adds++
      expect(args).toEqual(expect.arrayContaining(['free_v3', 'region=fra1']))
      expect(args[args.indexOf('--environment') + 1]).toBe('production')
      state.name = args[args.indexOf('--name') + 1]
      if (state.cancelAdd) throw new Error('connection lost')
      return '{}'
    }
    if (args[0] === 'integration' && args[1] === 'list') {
      return JSON.stringify({ resources: state.name ? [{ id: state.storeId, name: state.name, projects: [state.otherProject ? 'another' : projectName] }] : [] })
    }
    throw new Error('Unexpected Vercel command')
  })
  jest.mocked(Client).mockImplementation(options => {
    const { hostname } = new URL(String((options as {connectionString: string}).connectionString))
    const endpoint = hostname.split('.')[0]
    return { connect: jest.fn(), end: jest.fn(), query: async (sql: string) => {
      if (sql.includes('neon.branch_id')) return { rows: [{ endpoint, branch: endpoint === 'ep-preview-abc' ? 'br-preview' : state.branch, replica: false }] }
      expect(['BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY', 'SET LOCAL search_path TO pg_catalog, public', 'COMMIT']).toContain(sql)
      return {}
    } } as unknown as Client
  })
  return { state, deploy: (preview = 'ep-preview-abc') => ensureVercelProductionDatabase(context, preview, run, cwd) }
}

it('creates one Production-only resource, pins its identity without URLs and reuses it', async () => {
  const { state, deploy } = fixture()
  const first = await deploy()
  expect(first.expectedNeonEndpointId).toBe('ep-production-abc')
  expect(first.directDatabaseUrl).toContain('@ep-production-abc.')
  await writeFile(join(cwd, 'vercel.json'), JSON.stringify({ regions: ['fra1', 'iad1'] }))
  expect(await deploy()).toEqual(first)
  expect(state.adds).toBe(1)
  expect(JSON.parse(await readFile(join(cwd, '.vercel', 'mercato-production-prj_test.json'), 'utf8'))).toEqual({
    orgId: 'team_fixture', projectId: 'prj_test', storeId: 'store_prod', endpoint: 'ep-production-abc',
  })
  state.storeId = state.boundStoreId = 'store_replacement'
  await expect(deploy()).rejects.toThrow('original Production Neon resource')
})

it('recovers the exact resource after a provisioning response is lost', async () => {
  const { state, deploy } = fixture()
  state.cancelAdd = true
  await expect(deploy()).rejects.toThrow('did not complete')
  await expect(deploy()).resolves.toMatchObject({ expectedNeonEndpointId: 'ep-production-abc' })
  expect(state.adds).toBe(1)
})

it('refuses existing unmanaged resources and stale Preview metadata before provisioning', async () => {
  const { state, deploy } = fixture()
  await expect(deploy('ep-another-preview')).rejects.toThrow('Preview database binding has changed')
  state.unrelatedProductionBindings = true
  await expect(deploy()).rejects.toThrow('original provisioning checkpoint')
  expect(state.adds).toBe(0)
})

it('refuses shared branches, multi-target bindings, and unexpected store or project connections', async () => {
  const { state, deploy } = fixture()
  state.branch = 'br-preview'
  await expect(deploy()).rejects.toThrow('independent Neon branches')
  state.shared = true
  await expect(deploy()).rejects.toThrow('dedicated')
  state.shared = false
  state.boundStoreId = 'store_other'
  await expect(deploy()).rejects.toThrow('different resource')
  state.otherProject = true
  await expect(deploy()).rejects.toThrow('another project')
  expect(state.adds).toBe(1)
})
