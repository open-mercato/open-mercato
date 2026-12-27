import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'

type DatabaseState = {
  users: number
  tenants: number
  incomplete: boolean
}

type VaultPreflight = { ok: true } | { ok: false; code: string; check: string; status?: number }

const ENV_KEYS = [
  'DATABASE_URL',
  'NODE_ENV',
  'LC_ALL',
  'REDIS_URL',
  'REDIS_KEY_PREFIX',
  'TENANT_DATA_ENCRYPTION',
  'TENANT_DATA_ENCRYPTION_FALLBACK_KEY',
  'TENANT_DATA_ENCRYPTION_KEY',
  'ALLOW_DERIVED_KMS_FALLBACK',
  'VAULT_ADDR',
  'VAULT_TOKEN',
  'OM_KMS_DRIVER',
  'OM_ENCRYPTION_UNAVAILABLE_POLICY',
  'OM_SEARCH_ENABLED',
  'OM_SEARCH_TOKEN_INSTANCE_KEY',
  'OM_INIT_FLOW',
  'OM_INIT_REINSTALL',
  'OM_INIT_SUPERADMIN_PASSWORD',
] as const

const ENV_FILE_LINES = [
  '# app env',
  'DATABASE_URL=postgres://postgres:secret@127.0.0.1:5432/open_mercato',
  'TENANT_DATA_ENCRYPTION_FALLBACK_KEY=',
  'OTHER_SETTING=keep-me',
  '',
]

describe('mercato init tenant encryption gate', () => {
  const saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]))
  let directory: string
  let envPath: string
  let database: DatabaseState
  let vaultPreflight: jest.Mock<Promise<VaultPreflight>, []>
  const statements: string[] = []
  const generatorBoundary = jest.fn()
  const errors: string[] = []
  const events: string[] = []
  let databaseMissing: boolean
  const redisSelect = jest.fn()
  const redisScan = jest.fn()
  const redisUnlink = jest.fn()
  const redisFlush = jest.fn()
  const redisConstructor = jest.fn()

  function mockPg() {
    jest.doMock('pg', () => ({
      Client: jest.fn().mockImplementation(({ connectionString }: { connectionString: string }) => ({
        on: jest.fn(),
        connect: jest.fn(async () => {
          if (databaseMissing && !connectionString.endsWith('/postgres')) {
            throw Object.assign(new Error('Database does not exist'), { code: '3D000' })
          }
        }),
        end: jest.fn().mockResolvedValue(undefined),
        query: jest.fn(async (sql: string) => {
          statements.push(sql)
          events.push(sql)
          if (sql.includes('pg_database')) return { rows: databaseMissing ? [] : [{ exists: 1 }] }
          if (sql.startsWith('CREATE DATABASE')) databaseMissing = false
          if (sql.includes('current_database()')) return { rows: [{ database: 'open_mercato', schema: 'app_fixture' }] }
          if (sql.includes("to_regclass('users')")) return { rows: [{ regclass: database.users > 0 ? 'users' : null }] }
          if (sql.includes('COUNT(*)::text AS count FROM users')) return { rows: [{ count: String(database.users) }] }
          if (sql.includes("to_regclass('app_initializations')")) return { rows: [{ regclass: database.incomplete ? 'app_initializations' : null }] }
          if (sql.includes('completed_at IS NULL AS pending')) return { rows: [{ pending: database.incomplete }] }
          if (sql.includes("to_regclass('tenants')")) return { rows: [{ regclass: database.tenants > 0 ? 'tenants' : null }] }
          if (sql.includes('FROM tenants')) return { rows: database.tenants > 0 ? [{ '?column?': 1 }] : [] }
          if (sql.includes('FROM pg_tables')) return { rows: database.users ? [{ tablename: 'users' }] : [] }
          return { rows: [] }
        }),
      })),
    }))
  }

  beforeEach(() => {
    jest.resetModules()
    jest.restoreAllMocks()
    directory = mkdtempSync(path.join(os.tmpdir(), 'init-encryption-gate-'))
    envPath = path.join(directory, '.env')
    writeFileSync(envPath, ENV_FILE_LINES.join('\n'))
    for (const key of ENV_KEYS) delete process.env[key]
    process.env.DATABASE_URL = 'postgres://postgres:secret@127.0.0.1:5432/open_mercato'
    process.env.REDIS_URL = ''
    process.env.NODE_ENV = 'development'
    process.env.OM_INIT_SUPERADMIN_PASSWORD = 'Gate-Test-Password-2026!'
    process.env.LC_ALL = 'en'
    databaseMissing = false
    database = { users: 0, tenants: 0, incomplete: false }
    statements.length = 0
    errors.length = 0
    events.length = 0
    jest.spyOn(process, 'stdin', 'get').mockReturnValue(Readable.from([]) as typeof process.stdin)
    redisSelect.mockReset().mockResolvedValue('OK')
    redisScan.mockReset()
    redisUnlink.mockReset()
    redisFlush.mockReset().mockResolvedValue(undefined)
    redisConstructor.mockReset().mockImplementation(() => ({ on: jest.fn(), connect: jest.fn(), select: redisSelect, scan: redisScan, unlink: redisUnlink, flushdb: redisFlush, disconnect: jest.fn() }))
    jest.doMock('ioredis', () => ({ __esModule: true, default: redisConstructor }))
    vaultPreflight = jest.fn(async () => ({ ok: false, code: 'unavailable', check: 'health' }) as VaultPreflight)
    mockPg()
    jest.doMock('../lib/resolver', () => ({ createResolver: () => ({ getAppDir: () => directory }) }))
    jest.doMock('../lib/resolver.js', () => ({ createResolver: () => ({ getAppDir: () => directory }) }), { virtual: true })
    generatorBoundary.mockReset().mockRejectedValue(new Error('[internal] Test boundary after the encryption gate.'))
    jest.doMock('../lib/generators', () => ({ generateEntityIds: generatorBoundary, generateKmsDrivers: jest.fn(), generateOcrProviders: jest.fn() }))
    jest.doMock('../lib/db', () => ({ dbMigrate: jest.fn().mockRejectedValue(new Error('[internal] Test boundary prevents migrations.')) }))
    jest.doMock('@open-mercato/shared/lib/encryption/kms', () => ({
      HashicorpVaultKmsService: jest.fn().mockImplementation(() => ({
        isConfigured: () => true,
        preflight: vaultPreflight,
      })),
    }))
    jest.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { events.push(args.map(String).join(' ')) })
    jest.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => { events.push(args.map(String).join(' ')) })
    jest.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { errors.push(args.map(String).join(' ')) })
  })

  afterEach(() => {
    for (const name of ['pg', 'ioredis', '../lib/resolver', '../lib/resolver.js', '../lib/generators', '../lib/db', '@open-mercato/shared/lib/encryption/kms']) jest.dontMock(name)
    jest.restoreAllMocks()
    rmSync(directory, { recursive: true, force: true })
    for (const key of ENV_KEYS) {
      const value = saved[key]
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })

  async function runInit(...args: string[]): Promise<number> {
    const { run } = await import('../mercato')
    return run(['node', 'mercato', 'init', ...args])
  }

  function droppedAnything(): boolean {
    return statements.some((sql) => sql.startsWith('DROP TABLE'))
  }

  function readKeyLine(): string {
    return readFileSync(envPath, 'utf8').split('\n').find((line) => line.startsWith('TENANT_DATA_ENCRYPTION_FALLBACK_KEY=')) ?? ''
  }

  it('fills an empty key on a fresh install, changes no other line and continues', async () => {
    await expect(runInit()).resolves.toBe(1)
    expect(generatorBoundary).toHaveBeenCalledTimes(1)
    const lines = readFileSync(envPath, 'utf8').split('\n')
    expect(lines[2]).toMatch(/^TENANT_DATA_ENCRYPTION_FALLBACK_KEY=[0-9a-f]{64}$/)
    expect(lines.filter((_line, index) => index !== 2)).toEqual(ENV_FILE_LINES.filter((_line, index) => index !== 2))
    expect(process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY).toBe(lines[2].split('=')[1])
  })

  it('writes nothing and exits 0 on an initialized database with --skip-if-initialized and Vault down', async () => {
    process.env.VAULT_ADDR = 'http://vault.invalid'
    process.env.VAULT_TOKEN = 'token'
    database = { users: 2, tenants: 1, incomplete: false }
    await expect(runInit('--skip-if-initialized')).resolves.toBe(0)
    expect(vaultPreflight).not.toHaveBeenCalled()
    expect(readKeyLine()).toBe('TENANT_DATA_ENCRYPTION_FALLBACK_KEY=')
  })

  it('still aborts on existing users without the flag, before the key check', async () => {
    database = { users: 2, tenants: 1, incomplete: false }
    await expect(runInit()).resolves.toBe(1)
    expect(readKeyLine()).toBe('TENANT_DATA_ENCRYPTION_FALLBACK_KEY=')
  })

  it('exits 1 for an unfinished first run with Vault down, before the key check', async () => {
    process.env.VAULT_ADDR = 'http://vault.invalid'
    process.env.VAULT_TOKEN = 'token'
    database = { users: 1, tenants: 1, incomplete: true }
    await expect(runInit()).resolves.toBe(1)
    expect(vaultPreflight).not.toHaveBeenCalled()
  })

  it('exits 78 with the failed check when Vault is down on the normal path', async () => {
    process.env.VAULT_ADDR = 'http://vault.invalid'
    process.env.VAULT_TOKEN = 'token'
    await expect(runInit()).resolves.toBe(78)
    expect(errors.join('\n')).toContain('Vault is not reachable')
    expect(generatorBoundary).not.toHaveBeenCalled()
    expect(readKeyLine()).toBe('TENANT_DATA_ENCRYPTION_FALLBACK_KEY=')
  })

  it('exits 78 when Vault is down under the plaintext policy while search is enabled without a search-token key', async () => {
    process.env.VAULT_ADDR = 'http://vault.invalid'
    process.env.VAULT_TOKEN = 'token'
    process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY = 'plaintext'
    await expect(runInit()).resolves.toBe(78)
    expect(errors.join('\n')).toContain('Keyed search token hashing cannot fall back to plaintext')
    expect(generatorBoundary).not.toHaveBeenCalled()
  })

  it('warns and continues when Vault is down under the plaintext policy with search disabled', async () => {
    process.env.VAULT_ADDR = 'http://vault.invalid'
    process.env.VAULT_TOKEN = 'token'
    process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY = 'plaintext'
    process.env.OM_SEARCH_ENABLED = 'false'
    await expect(runInit()).resolves.toBe(1)
    expect(generatorBoundary).toHaveBeenCalledTimes(1)
  })

  it('exits 78 with the reinstall remedy for a tenant without users and fills nothing', async () => {
    database = { users: 0, tenants: 1, incomplete: false }
    await expect(runInit()).resolves.toBe(78)
    expect(errors.join('\n')).toContain('init --reinstall')
    expect(readKeyLine()).toBe('TENANT_DATA_ENCRYPTION_FALLBACK_KEY=')
  })

  it('appends nothing to a .env without the key line and exits 78', async () => {
    const content = 'DATABASE_URL=postgres://postgres:secret@127.0.0.1:5432/open_mercato\n'
    writeFileSync(envPath, content)
    await expect(runInit()).resolves.toBe(78)
    expect(readFileSync(envPath, 'utf8')).toBe(content)
  })

  it('uses a key set in the file and writes nothing', async () => {
    writeFileSync(envPath, ENV_FILE_LINES.join('\n').replace('TENANT_DATA_ENCRYPTION_FALLBACK_KEY=', 'TENANT_DATA_ENCRYPTION_FALLBACK_KEY=file-key'))
    await expect(runInit()).resolves.toBe(1)
    expect(generatorBoundary).toHaveBeenCalledTimes(1)
    expect(readKeyLine()).toBe('TENANT_DATA_ENCRYPTION_FALLBACK_KEY=file-key')
  })


  it('preserves legacy unattended reinstall with a warning before mutation during the minor bridge', async () => {
    database.users = 2
    process.env.TENANT_DATA_ENCRYPTION = 'off'
    process.env.OM_SEARCH_ENABLED = 'false'
    process.env.REDIS_URL = 'redis://127.0.0.1:6533/3'

    await expect(runInit('--reinstall')).resolves.toBe(1)

    expect(events).toContain('Database reset target: "127.0.0.1:5432/open_mercato", schema: "app_fixture", tables: 1.')
    expect(events.filter((event) => event.startsWith('Database reset target')).join(' ')).not.toContain('secret')
    const preview = events.findIndex((event) => event.startsWith('Database reset target'))
    const warning = events.findIndex((event) => event.includes('earliest removal: 0.13.0'))
    const drop = events.indexOf('DROP TABLE IF EXISTS "app_fixture"."users" CASCADE')
    expect(warning).toBeGreaterThan(preview)
    expect(drop).toBeGreaterThan(warning)
    expect(droppedAnything()).toBe(true)
    expect(redisSelect).toHaveBeenCalledWith(3)
    expect(redisFlush).toHaveBeenCalledTimes(1)
    expect(generatorBoundary).toHaveBeenCalledTimes(1)
    expect(readKeyLine()).toBe('TENANT_DATA_ENCRYPTION_FALLBACK_KEY=')
  })

  it.each([
    ['open_mercato\n', true],
    ['other_database\n', false],
    ['open_mercato \n', false],
    ['', false],
  ])('requires an exact database name from interactive input %j', async (input, approved) => {
    database.users = 2
    const stdin = Object.assign(Readable.from(input ? [input] : []), { isTTY: true })
    jest.spyOn(process, 'stdin', 'get').mockReturnValue(stdin as typeof process.stdin)
    const prompt = jest.spyOn(process.stderr, 'write').mockImplementation(() => true)

    await expect(runInit('--reinstall')).resolves.toBe(1)

    expect(prompt).toHaveBeenCalledWith(expect.stringContaining('Type the database name "open_mercato"'))
    expect(droppedAnything()).toBe(approved)
    expect(generatorBoundary).toHaveBeenCalledTimes(approved ? 1 : 0)
  })

  it.each(['', 'operator-fixture'])('skips all Redis cleanup when SELECT fails with prefix %j', async (prefix) => {
    database.users = 2
    process.env.REDIS_URL = 'redis://127.0.0.1:6533/3'
    process.env.REDIS_KEY_PREFIX = prefix
    redisSelect.mockRejectedValue(new Error('ERR DB index is out of range'))

    await expect(runInit('--reinstall', '--yes')).resolves.toBe(1)

    expect(redisSelect).toHaveBeenCalledWith(3)
    expect(redisFlush).not.toHaveBeenCalled()
    expect(redisScan).not.toHaveBeenCalled()
    expect(redisUnlink).not.toHaveBeenCalled()
    expect(events.join('\n')).toContain('Redis flush skipped (ERR DB index is out of range).')
  })

  it.each(['invalid-url', 'http://127.0.0.1:6533/3', 'redis://127.0.0.1:6533/3junk'])('rejects invalid Redis target %j before connecting', async (target) => {
    database.users = 2
    process.env.REDIS_URL = target
    await expect(runInit('--reinstall', '--yes')).resolves.toBe(1)
    expect(redisConstructor).not.toHaveBeenCalled()
    expect(redisFlush).not.toHaveBeenCalled()
  })

  it('prints the target before DROP and flushes the Redis database selected by the URL with --yes', async () => {
    database.users = 2
    process.env.REDIS_URL = 'redis://127.0.0.1:6533/3'
    await expect(runInit('--reinstall', '--yes')).resolves.toBe(1)

    const preview = events.findIndex((event) => event.startsWith('Database reset target'))
    const drop = events.indexOf('DROP TABLE IF EXISTS "app_fixture"."users" CASCADE')
    expect(preview).toBeGreaterThanOrEqual(0)
    expect(drop).toBeGreaterThan(preview)
    expect(redisConstructor).toHaveBeenCalledWith(expect.objectContaining({ db: 3 }))
    expect(redisSelect).toHaveBeenCalledWith(3)
    expect(redisSelect.mock.invocationCallOrder[0]).toBeLessThan(redisFlush.mock.invocationCallOrder[0])
    expect(redisFlush).toHaveBeenCalledTimes(1)
    expect(events).toContain('   Redis logical database 3 flushed.')
  })

  it('does not create a missing database without consent', async () => {
    databaseMissing = true
    const stdin = Object.assign(Readable.from([]), { isTTY: true })
    jest.spyOn(process, 'stdin', 'get').mockReturnValue(stdin as typeof process.stdin)
    jest.spyOn(process.stderr, 'write').mockImplementation(() => true)
    await expect(runInit('--reinstall')).resolves.toBe(1)

    expect(events).toContain('Database reset target: "127.0.0.1:5432/open_mercato", schema: —, tables: 0.')
    expect(statements).toEqual([])
    expect(readKeyLine()).toBe('TENANT_DATA_ENCRYPTION_FALLBACK_KEY=')
  })

  it('keeps the encryption gate before mutation on legacy unattended reinstall', async () => {
    database.users = 2
    process.env.VAULT_ADDR = 'http://vault.invalid'
    process.env.VAULT_TOKEN = 'token'

    await expect(runInit('--reinstall')).resolves.toBe(78)

    expect(droppedAnything()).toBe(false)
    expect(redisConstructor).not.toHaveBeenCalled()
    expect(readKeyLine()).toBe('TENANT_DATA_ENCRYPTION_FALLBACK_KEY=')
  })

  it('decodes the missing database name consistently before the approved creation', async () => {
    databaseMissing = true
    process.env.DATABASE_URL = 'postgres://postgres:secret@127.0.0.1:5432/%6fpen_mercato'

    await expect(runInit('--reinstall', '--yes')).resolves.toBe(1)

    expect(statements).toContain('CREATE DATABASE "open_mercato"')
    expect(events.join('\n')).not.toContain('earliest removal: 0.13.0')
  })

  it('previews a missing database before creating it with --yes', async () => {
    databaseMissing = true
    await expect(runInit('--reinstall', '--yes')).resolves.toBe(1)

    const preview = events.indexOf('Database reset target: "127.0.0.1:5432/open_mercato", schema: —, tables: 0.')
    const creation = events.indexOf('CREATE DATABASE "open_mercato"')
    expect(preview).toBeGreaterThanOrEqual(0)
    expect(creation).toBeGreaterThan(preview)
    expect(droppedAnything()).toBe(false)
    expect(generatorBoundary).toHaveBeenCalledTimes(1)
  })

  it('exits 78 before any table is dropped when Vault is down on reinstall', async () => {
    process.env.VAULT_ADDR = 'http://vault.invalid'
    process.env.VAULT_TOKEN = 'token'
    database = { users: 2, tenants: 1, incomplete: false }
    await expect(runInit('--reinstall', '--yes')).resolves.toBe(78)
    expect(droppedAnything()).toBe(false)
  })

  it('fills an empty key on reinstall outside production and then drops (D40)', async () => {
    database = { users: 2, tenants: 1, incomplete: false }
    await expect(runInit('--reinstall', '--yes')).resolves.toBe(1)
    expect(readKeyLine()).toMatch(/^TENANT_DATA_ENCRYPTION_FALLBACK_KEY=[0-9a-f]{64}$/)
    expect(droppedAnything()).toBe(true)
  })

  it('exits 78 before the drop on a keyless reinstall in production, with the remedy', async () => {
    process.env.NODE_ENV = 'production'
    database = { users: 2, tenants: 1, incomplete: false }
    await expect(runInit('--reinstall', '--yes')).resolves.toBe(78)
    expect(droppedAnything()).toBe(false)
    expect(errors.join('\n')).toContain('init never generates a key in production')
    expect(readKeyLine()).toBe('TENANT_DATA_ENCRYPTION_FALLBACK_KEY=')
  })
})
