import { fork } from 'node:child_process'
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Client } from 'pg'
import type { StartedTestContainer } from 'testcontainers'

const postgresTests = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip
postgresTests('Vercel Preview release worker', () => {
  let postgres: StartedTestContainer
  let cwd: string
  let databaseUrl: string
  let database: Client
  let mockCli: string

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({ POSTGRES_PASSWORD: 'test' }).withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2)).start()
    databaseUrl = `postgres://postgres:test@${postgres.getHost()}:${postgres.getMappedPort(5432)}/postgres`
    database = new Client({ connectionString: databaseUrl })
    await database.connect()
    cwd = await mkdtemp(join(tmpdir(), 'om-preview-release-'))
    const cliDir = join(cwd, 'node_modules', '@open-mercato', 'cli')
    mockCli = join(cliDir, 'bin.mjs')
    await mkdir(cliDir, { recursive: true })
    await mkdir(join(cwd, 'scripts'))
    await writeFile(join(cliDir, 'package.json'), JSON.stringify({ exports: { './bin': './bin.mjs' } }))
    await writeFile(join(cwd, 'scripts', 'dev-encryption-preflight.mjs'), 'export async function assertEncryptionCompatible() {}')
  }, 120_000)

  beforeEach(async () => {
    await database.query('drop table if exists users, tenants, organizations, app_initializations, foreign_records')
    await database.query('drop schema if exists open_mercato_vercel_pending_init restrict')
  })

  afterAll(async () => {
    try { await database?.end() } finally {
      try { await postgres?.stop() } finally { if (cwd) await rm(cwd, { recursive: true, force: true }) }
    }
  })

  function runWorker(credentials = true, cacheEnv: NodeJS.ProcessEnv = {}) {
    const stages: string[] = []
    const diagnostics: unknown[] = []
    const worker = fork(resolve(__dirname, '../release-worker.ts'), [], {
      cwd, execArgv: ['--import', require.resolve('tsx')], stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      env: { DATABASE_URL: databaseUrl, ...cacheEnv, ...(credentials ? { OM_INIT_SUPERADMIN_EMAIL: 'owner@example.test', OM_INIT_SUPERADMIN_PASSWORD: 'fixture' } : {}) },
    })
    worker.on('message', message => {
      if (typeof message === 'string') stages.push(message)
      else diagnostics.push(message)
    })
    return new Promise<{ code: number | null; stages: string[]; diagnostics?: unknown[] }>((resolveWorker, reject) => {
      worker.once('error', reject)
      worker.once('exit', (code) => resolveWorker({ code, stages, ...(diagnostics.length ? { diagnostics } : {}) }))
    })
  }

  it('serializes competing releases and rechecks DB state under lock before invoking the installed CLI', async () => {
    await writeFile(mockCli, `
      import { appendFile } from 'node:fs/promises'
      import pg from ${JSON.stringify(require.resolve('pg'))}
      const args = process.argv.slice(2)
      await appendFile('commands', JSON.stringify(args) + '\\n')
      if (args[0] === 'init') {
        const db = new pg.Client({ connectionString: process.env.DATABASE_URL })
        await db.connect()
        await db.query('select pg_sleep(0.3)')
        await db.query('create table users(id int); create table tenants(id int); create table organizations(id int); insert into users values (1)')
        await db.end()
      }
      process.exit(0)
    `)
    const releases = await Promise.all([runWorker(), runWorker()])
    expect(releases.map((release) => release.code)).toEqual([0, 0])
    expect((await readFile(join(cwd, 'commands'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line))).toEqual([
      ['init', '--no-examples', '--no-demo-users'], ['db', 'migrate'],
    ])
  }, 30_000)

  it('requires fresh credentials, refuses unrelated or interrupted installations, and propagates command failure', async () => {
    expect(await runWorker(false)).toMatchObject({ code: 1, stages: expect.arrayContaining(['credentials']) })
    await database.query('create table foreign_records (id int)')
    expect(await runWorker()).toMatchObject({ code: 1, stages: ['lock', 'state'] })
    await database.query('drop table foreign_records; create table users (id int); create table tenants(id int); create table organizations(id int); insert into users values (1); create table app_initializations(name text, completed_at timestamptz); insert into app_initializations values (\'mercato-init\', null)')
    expect(await runWorker(false)).toMatchObject({ code: 1, stages: ['lock', 'state'] })
    await database.query('update app_initializations set completed_at=now()')
    await writeFile(mockCli, 'process.exit(17)')
    expect(await runWorker(false)).toMatchObject({ code: 17, stages: expect.arrayContaining(['migration']) })
  }, 30_000)

  it('probes the installed app cache registration and aborts unreachable or mismatched bindings before touching the database', async () => {
    const generated = join(cwd, '.mercato', 'generated')
    await mkdir(generated, { recursive: true })
    await writeFile(join(cwd, 'tsconfig.json'), '{}')
    const modulesDir = resolve(__dirname, '../../../../../../../packages')
    for (const name of ['shared', 'cache']) {
      await symlink(join(modulesDir, name), join(cwd, 'node_modules', '@open-mercato', name), 'junction')
    }
    await writeFile(join(generated, 'cache-providers.generated.ts'), `
      export const cacheProviders = [{
        id: 'open-mercato/redis',
        settings: () => ({ host: 'cache.test', port: 6379, db: 0, password: 'fixture', tls: { rejectUnauthorized: true } }),
        load: async () => ({
          apiVersion: 1, id: 'open-mercato/redis',
          settings: { safeParse: (data) => ({ success: true, data }) },
          capability: () => ({ placement: 'shared' }),
          create: () => ({
            get() {}, set() {}, has() {}, delete() {}, deleteByTags() {}, keys() {}, stats() {}, clear() {},
            healthcheck() { if (process.env.TEST_REDIS_UNREACHABLE) throw new Error('redacted') },
            close() {},
          }),
        }),
      }]
    `)
    const selected = { CACHE_PROVIDER: 'open-mercato/redis', CACHE_PROVIDER_NAMESPACE: 'shop-preview', REDIS_URL: 'rediss://:fixture@cache.test' }
    for (const override of [{ REDIS_URL: 'redis://:fixture@cache.test' }, { REDIS_URL: 'rediss://:fixture@wrong.test' }, { TEST_REDIS_UNREACHABLE: '1' }]) {
      expect(await runWorker(true, { ...selected, ...override })).toEqual({ code: 1, stages: ['cache'] })
    }
    await writeFile(mockCli, 'process.exit(0)')
    expect(await runWorker(true, selected)).toEqual({ code: 0, stages: ['cache', 'connection', 'lock', 'state', 'credentials', 'preflight', 'init'] })
  }, 30_000)

  it('refuses another release after legacy init created users and exited before seeding completed', async () => {
    await writeFile(mockCli, `
      import pg from ${JSON.stringify(require.resolve('pg'))}
      const client = new pg.Client({ connectionString: process.env.DATABASE_URL })
      await client.connect()
      await client.query('create table users(id int); create table tenants(id int); create table organizations(id int); insert into users values (1)')
      await client.end()
      console.log('🔍 Rebuilding query indexes...')
      console.log('private fixture output')
      process.exit(23)
    `)
    expect(await runWorker()).toMatchObject({
      code: 23, stages: expect.arrayContaining(['init']),
      diagnostics: [{ initPhase: 'query indexing' }, { initFailure: 'worker-exit' }],
    })
    const pending = await database.query("select to_regnamespace('open_mercato_vercel_pending_init') is not null as pending")
    expect(pending.rows[0].pending).toBe(true)
    await writeFile(mockCli, 'process.exit(0)')
    expect(await runWorker(false)).toEqual({ code: 1, stages: ['lock', 'state'] })
    expect((await database.query('select id from users')).rows).toEqual([{ id: 1 }])
  }, 30_000)
})
