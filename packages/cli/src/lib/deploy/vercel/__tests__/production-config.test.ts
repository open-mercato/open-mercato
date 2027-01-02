import { Client } from 'pg'
import { checkVercelDatabaseIsolation, checkVercelProductionReadiness } from '../production-config'

jest.mock('pg', () => ({ ...jest.requireActual('pg'), Client: jest.fn() }))

const ctx = { cwd: '/fixture', projectId: 'prj_example', orgId: 'team_example' }
type Env = { id: string; key: string; target: string[]; type: string; value: string; decrypted: boolean; gitBranch?: string }

function fixture() {
  const inventory: Env[] = []
  for (const target of ['preview', 'production']) {
    for (const key of ['DATABASE_URL', 'DATABASE_URL_UNPOOLED']) {
      const pool = key === 'DATABASE_URL' ? '-pooler' : ''
      inventory.push({ id: target + key, key, target: [target], type: 'encrypted', decrypted: true,
        value: `postgres://owner:dummy@ep-${target}-abc${pool}.example.neon.tech/app?sslmode=require` })
    }
  }
  for (const key of ['TENANT_DATA_ENCRYPTION_FALLBACK_KEY', 'LOOKUP_HASH_PEPPER', 'JWT_SECRET']) {
    inventory.push({ key, id: key, target: ['production'], type: 'sensitive', decrypted: false, value: '' })
  }
  const run = jest.fn(async (command: string, args: string[], cwd: string) => {
    expect(command).toBe('vercel')
    expect(cwd).toBe(ctx.cwd)
    expect(args[0]).toBe('api')
    expect(args.slice(2)).toEqual(['--scope', ctx.orgId])
    const [path, query] = args[1].split('?')
    expect(query).toBe('teamId=team_example')
    if (path === '/v10/projects/prj_example/env') return JSON.stringify({ envs: inventory })
    expect(path).toMatch(/^\/v1\/projects\/prj_example\/env\//)
    const env = inventory.find(item => path.endsWith('/' + item.id))
    expect(env?.type).not.toBe('sensitive')
    return JSON.stringify(env)
  })
  const db = {
    productionBranch: 'br-production', isReplica: false, interrupted: false, installed: true,
    productionTable: 'mikro_orm_migrations_auth', productionMigrations: ['Migration1', 'Migration2'],
  }
  const statements: string[] = []
  jest.mocked(Client).mockImplementation((options) => {
    const url = new URL(String((options as {connectionString: string}).connectionString))
    expect(url.searchParams.get('sslmode')).toBe('verify-full')
    const endpoint = url.hostname.split('.')[0]
    const prod = endpoint.includes('production')
    const table = prod ? db.productionTable : 'mikro_orm_migrations_auth'
    return { connect: jest.fn(), end: jest.fn(), query: async (sql: string) => {
      statements.push(sql)
      if (sql.includes('neon.branch_id')) return { rows: [{ endpoint, branch: prod ? db.productionBranch : 'br-preview', replica: prod && db.isReplica }] }
      if (sql.includes('FROM public.users')) return { rows: [{ready: !prod || db.installed}] }
      if (sql.includes('to_regclass')) return { rows: [{ regclass: 'app_initializations' }] }
      if (sql.includes('completed_at')) return { rows: [{pending: prod && db.interrupted}] }
      if (sql.includes('pg_catalog.pg_tables')) return { rowCount: 1, rows: [{ tablename: table }] }
      if (sql.includes('AS journal')) {
        const names = prod ? db.productionMigrations : ['Migration1']
        return { rowCount: names.length, rows: names.map(name => ({ journal: table, name })) }
      }
      if (['BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY', 'SET LOCAL search_path TO pg_catalog, public', 'COMMIT'].includes(sql)) return {}
      throw new Error('Unexpected SQL')
    } } as unknown as Client
  })
  return { inventory, run, db, statements }
}

describe('Vercel Production configuration and database gates', () => {
  it('uses only project/team scoped reads and accepts additive migration histories', async () => {
    const { run, statements } = fixture()
    await expect(checkVercelProductionReadiness(ctx, run)).resolves.toEqual({
      previewEndpoint: 'ep-preview-abc', productionEndpoint: 'ep-production-abc',
    })
    expect(run).toHaveBeenCalledTimes(5)
    expect(statements.filter(sql => sql.endsWith('READ ONLY'))).toHaveLength(2)
  })
  it('checks scoped worker settings and detects rotated credentials without exposing them', async () => {
    const { run, inventory } = fixture()
    for (const target of ['preview', 'production']) {
      const env = { QUEUE_STRATEGY: 'async', QUEUE_REDIS_URL: `rediss://default:password@${target}.example.com`,
        REDIS_KEY_PREFIX: target, AUTO_SPAWN_WORKERS: 'false', OM_AUTO_SPAWN_WORKERS: 'false' }
      for (const [key, value] of Object.entries(env)) {
        inventory.push({ key, value, id: target + key, target: [target], type: key === 'QUEUE_REDIS_URL' ? 'encrypted' : 'plain', decrypted: true })
      }
    }
    const before = await checkVercelProductionReadiness(ctx, run, true)
    expect(before.workerBindingFingerprint).toMatch(/^[a-f0-9]{64}$/)
    const broker = inventory.find(env => env.id === 'productionQUEUE_REDIS_URL')!
    broker.value = broker.value.replace('password', 'rotated')
    expect((await checkVercelProductionReadiness(ctx, run, true)).workerBindingFingerprint).not.toEqual(before.workerBindingFingerprint)
    broker.value = broker.value.replace('production.example', 'preview.example')
    await expect(checkVercelProductionReadiness(ctx, run, true)).rejects.toThrow('independent Preview and Production Redis hosts')
    broker.target.push('preview')
    await expect(checkVercelProductionReadiness(ctx, run, true)).rejects.toThrow('QUEUE_REDIS_URL')
  })
  it('isolation inspects both branch identities without needing a migrated database or reading signing keys', async () => {
    const { inventory, db, run, statements } = fixture()
    inventory.splice(4)
    db.installed = false
    await expect(checkVercelDatabaseIsolation(ctx, run)).resolves.toBeDefined()
    expect(statements.some(sql => sql.includes('public.users'))).toBe(false)
    db.productionBranch = 'br-preview'
    await expect(checkVercelDatabaseIsolation(ctx, run)).rejects.toThrow('independent Neon branches')
    db.productionBranch = 'br-other'
    db.isReplica = true
    await expect(checkVercelDatabaseIsolation(ctx, run)).rejects.toThrow('production Neon')
  })
  it('accepts explicitly disabled Production RLS and refuses enabled, masked or ambiguous flags', async () => {
    const { inventory, run } = fixture()
    const flag = { key: 'OM_TENANT_RLS', id: 'rls', target: ['production', 'development'], type: 'plain', value: 'false', decrypted: false }
    inventory.push(flag)
    await expect(checkVercelProductionReadiness(ctx, run)).resolves.toBeDefined()
    for (const value of ['true', '[sensitive]']) {
      flag.value = value
      await expect(checkVercelProductionReadiness(ctx, run)).rejects.toThrow('enterprise tenant RLS')
    }
    flag.value = 'false'
    inventory.push({ ...flag, id: 'another' })
    await expect(checkVercelProductionReadiness(ctx, run)).rejects.toThrow('enterprise tenant RLS')
  })
  it('rejects shared or branch-specific bindings and masked database credentials', async () => {
    const { inventory, run } = fixture()
    inventory[4].target.push('preview')
    await expect(checkVercelProductionReadiness(ctx, run)).rejects.toThrow('TENANT_DATA_ENCRYPTION_FALLBACK_KEY')
    inventory[4].target.pop()
    inventory[1].gitBranch = 'feature'
    await expect(checkVercelProductionReadiness(ctx, run)).rejects.toThrow('preview secret')
    delete inventory[1].gitBranch
    inventory[2].decrypted = false
    await expect(checkVercelProductionReadiness(ctx, run)).rejects.toThrow('value masking')
    inventory[2].decrypted = true
    inventory[2].value = inventory[0].value
    await expect(checkVercelProductionReadiness(ctx, run)).rejects.toThrow('same Neon endpoint')
    inventory[3].value = inventory[1].value
    await expect(checkVercelProductionReadiness(ctx, run)).rejects.toThrow('independent Neon endpoints')
  })
  it('rejects missing installations, interrupted initialization, and absent journals or migration entries', async () => {
    const { db, run } = fixture()
    db.installed = false
    await expect(checkVercelProductionReadiness(ctx, run)).rejects.toThrow('production Neon installation')
    db.installed = true
    db.interrupted = true
    await expect(checkVercelProductionReadiness(ctx, run)).rejects.toThrow('production Neon installation')
    db.interrupted = false
    db.productionTable = 'mikro_orm_migrations_legacy'
    await expect(checkVercelProductionReadiness(ctx, run)).rejects.toThrow('missing Preview migration history')
    db.productionTable = 'mikro_orm_migrations_auth'
    db.productionMigrations = ['Migration2']
    await expect(checkVercelProductionReadiness(ctx, run)).rejects.toThrow('missing Preview migration history')
    db.productionMigrations = []
    await expect(checkVercelProductionReadiness(ctx, run)).rejects.toThrow('production Neon installation')
  })
})

const postgresTests = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip
postgresTests('Vercel Production readiness on PostgreSQL', () => {
  const { Client: PostgresClient } = jest.requireActual<typeof import('pg')>('pg')
  let container: import('testcontainers').StartedTestContainer
  let preview: Client
  let production: Client
  function database(target: string) {
    return new PostgresClient({ host: container.getHost(), port: container.getMappedPort(5432), user: 'postgres',
      password: 'fixture', database: target, options: `-c neon.branch_id=br-${target} -c neon.endpoint_id=ep-${target}-abc` })
  }
  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    container = await new GenericContainer('postgres:16')
      .withEnvironment({ POSTGRES_PASSWORD: 'fixture' }).withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2)).start()
    const admin = database('postgres')
    try {
      await admin.connect()
      await admin.query('CREATE DATABASE preview')
      await admin.query('CREATE DATABASE production')
    } finally { await admin.end() }
    preview = database('preview')
    production = database('production')
    for (const client of [preview, production]) {
      await client.connect()
      for (const table of ['users', 'tenants', 'organizations']) {
        await client.query(`CREATE TABLE ${table} (id int); INSERT INTO ${table} VALUES (1)`)
      }
      await client.query("CREATE TABLE mikro_orm_migrations_auth (name text); INSERT INTO mikro_orm_migrations_auth VALUES ('MigrationA')")
    }
  }, 120_000)
  afterAll(async () => {
    try { await Promise.all([preview?.end(), production?.end()]) } finally { await container?.stop() }
  })
  it('compares real journals across independent databases and detects interrupted initialization', async () => {
    const { run } = fixture()
    jest.mocked(Client).mockImplementation(options => {
      const url = new URL(String((options as {connectionString: string}).connectionString))
      return database(url.hostname.includes('ep-preview-') ? 'preview' : 'production')
    })
    await expect(checkVercelProductionReadiness(ctx, run)).resolves.toBeDefined()
    await preview.query("CREATE TABLE mikro_orm_migrations_sales(name text); INSERT INTO mikro_orm_migrations_sales VALUES ('MigrationB')")
    await expect(checkVercelProductionReadiness(ctx, run)).rejects.toThrow('missing Preview migration history')
    await production.query('CREATE TABLE mikro_orm_migrations_sales(name text)')
    await expect(checkVercelProductionReadiness(ctx, run)).rejects.toThrow('missing Preview migration history')
    await production.query("INSERT INTO mikro_orm_migrations_sales VALUES ('MigrationB'), ('MigrationC')")
    await expect(checkVercelProductionReadiness(ctx, run)).resolves.toBeDefined()
    await production.query('CREATE SCHEMA open_mercato_vercel_pending_init')
    await expect(checkVercelProductionReadiness(ctx, run)).rejects.toThrow('production Neon installation')
    await production.query('DROP SCHEMA open_mercato_vercel_pending_init')
    await production.query("CREATE TABLE app_initializations (name text, completed_at timestamptz); INSERT INTO app_initializations VALUES ('mercato-init', null)")
    await expect(checkVercelProductionReadiness(ctx, run)).rejects.toThrow('production Neon installation')
    await production.query('UPDATE app_initializations SET completed_at = now()')
    await expect(checkVercelProductionReadiness(ctx, run)).resolves.toBeDefined()
  })
})
