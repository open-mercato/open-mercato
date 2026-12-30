import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { MikroORM } from '@mikro-orm/core'
import { dbMigrate } from '../commands'
import type { ModuleEntry, PackageResolver } from '../../resolver'
import type { RequestQueryIndexReindexDeps } from '../migration-reindex'

const bootstrapFromAppRoot = jest.fn<Promise<void>, [string | undefined]>()
const createRequestContainer = jest.fn<Promise<{ resolve: jest.Mock; dispose: jest.Mock }>, []>()

jest.mock('@open-mercato/shared/lib/bootstrap/dynamicLoader', () => ({
  bootstrapFromAppRoot: (appRoot?: string) => bootstrapFromAppRoot(appRoot),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: () => createRequestContainer(),
}))

const collectQueryIndexReindexEntityTypes = jest.fn<Promise<string[]>, [any, any]>()
const requestQueryIndexReindex = jest.fn<Promise<{ requested: string[]; queued: boolean }>, [any, any]>()
const isMigrationReindexEnabled = jest.fn<boolean, []>()
const beforeMigrate = jest.fn<Promise<void>, []>()
const afterMigrate = jest.fn<Promise<void>, []>()
const recoverHistory = jest.fn<boolean, []>()

jest.mock('@open-mercato/shared/lib/db/runtime', () => ({
  beforeDatabaseMigrate: () => beforeMigrate(),
  afterDatabaseMigrate: () => afterMigrate(),
  shouldRecoverDatabaseMigrationReindex: () => recoverHistory(),
  resolveDatabaseConnectionUrl: (_purpose: string, defaultUrl: string) => recoverHistory() ? 'postgres://maintenance@localhost:5432/test' : defaultUrl,
  runWithDatabaseExecutionContext: (_context: unknown, callback: () => unknown) => callback(),
}))

jest.mock('../migration-reindex', () => ({
  collectQueryIndexReindexEntityTypes: (...args: any[]) => collectQueryIndexReindexEntityTypes(...(args as [any, any])),
  requestQueryIndexReindex: (...args: any[]) => requestQueryIndexReindex(...(args as [any, any])),
  isMigrationReindexEnabled: () => isMigrationReindexEnabled(),
}))

// `MikroORM.init` is stubbed with a spy rather than a module mock: `@mikro-orm/sql` extends the
// real `MikroORM` class at import time, so replacing the module export breaks the driver import.
const ormInit = jest.fn()

type PendingPlan = { pending: string[]; executed?: string[]; failOn?: string }

const tempDirs: string[] = []
const ormCloses: string[] = []

function createTempModule(id: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `mercato-migrate-${id}-`))
  tempDirs.push(dir)
  fs.mkdirSync(path.join(dir, 'data'), { recursive: true })
  fs.mkdirSync(path.join(dir, 'migrations'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'data', 'entities.ts'), `export class TestEntity_${id} {}\n`, 'utf8')
  return dir
}

function createMockResolver(modules: { id: string; dir: string }[]): PackageResolver {
  const entries: ModuleEntry[] = modules.map((m) => ({ id: m.id, from: '@app' as const }))
  const byId = new Map(modules.map((m) => [m.id, m.dir]))
  return {
    isMonorepo: () => true,
    getRootDir: () => '/tmp/test-root',
    getAppDir: () => '/tmp/test-app',
    getOutputDir: () => '/tmp/test-out',
    getModulesConfigPath: () => '/tmp/test-root/modules.ts',
    discoverPackages: () => [],
    loadEnabledModules: () => entries,
    getModulePaths: (entry: ModuleEntry) => {
      const dir = byId.get(entry.id) ?? '/nonexistent'
      return { appBase: dir, pkgBase: dir }
    },
    getModuleImportBase: (entry: ModuleEntry) => ({
      appBase: `@/modules/${entry.id}`,
      pkgBase: `@open-mercato/core/modules/${entry.id}`,
    }),
    getPackageOutputDir: () => '/tmp/test-out',
    getPackageRoot: () => '/tmp/test-root',
  }
}

/**
 * `dbMigrate` calls `MikroORM.init` once per module, in `sortModules` order. Each fake ORM serves
 * that module's plan and records its own `close()`, so a test can assert both the discharge wiring
 * and that no connection pool leaks when a migration throws.
 */
function stubOrmsFor(plans: Record<string, PendingPlan>): void {
  ormInit.mockImplementation(async (config: any) => {
    const moduleId = Object.keys(plans).find((id) => String(config.migrations.path).includes(`-${id}-`))
    const plan = moduleId ? plans[moduleId] : { pending: [] }
    return {
      migrator: {
        getExecuted: async () => (plan.executed ?? []).map((name) => ({ name })),
        getPending: async () => plan.pending.map((name) => ({ name, path: null })),
        up: async (options: { migrations?: string[] } = {}) => {
          const name = options.migrations?.[0]
          if (plan.failOn && name === plan.failOn) throw new Error(`migration ${name} failed`)
        },
      },
      close: async () => {
        if (moduleId) ormCloses.push(moduleId)
      },
    }
  })
}

describe('dbMigrate discharges query-index reindex declarations', () => {
  let logSpy: jest.SpyInstance
  let warnSpy: jest.SpyInstance
  let initSpy: jest.SpyInstance
  let stdoutSpy: jest.SpyInstance

  beforeEach(() => {
    process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgres://noop@localhost:5432/test'
    beforeMigrate.mockReset().mockResolvedValue(undefined)
    afterMigrate.mockReset().mockResolvedValue(undefined)
    recoverHistory.mockReset().mockReturnValue(false)
    ormCloses.length = 0
    ormInit.mockReset()
    initSpy = jest.spyOn(MikroORM, 'init').mockImplementation((...args: any[]) => ormInit(...args))
    collectQueryIndexReindexEntityTypes.mockReset()
    requestQueryIndexReindex.mockReset()
    bootstrapFromAppRoot.mockReset()
    bootstrapFromAppRoot.mockResolvedValue(undefined)
    createRequestContainer.mockReset()
    isMigrationReindexEnabled.mockReset()
    isMigrationReindexEnabled.mockReturnValue(true)
    collectQueryIndexReindexEntityTypes.mockResolvedValue(['customers:customer_dictionary_entry'])
    requestQueryIndexReindex.mockResolvedValue({
      requested: ['customers:customer_dictionary_entry'],
      queued: true,
    })
    logSpy = jest.spyOn(console, 'log').mockImplementation(() => {})
    warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {})
    stdoutSpy = jest.spyOn(process.stdout, 'write').mockImplementation(() => true)
  })

  afterEach(() => {
    initSpy.mockRestore()
    logSpy.mockRestore()
    warnSpy.mockRestore()
    stdoutSpy.mockRestore()
    for (const dir of tempDirs.splice(0)) {
      try { fs.rmSync(dir, { recursive: true, force: true }) } catch {}
    }
  })

  it('applies existing migrations without writing temporary entity modules into package sources', async () => {
    const module = { id: 'alpha', dir: createTempModule('alpha') }
    const resolver = createMockResolver([module])
    resolver.loadEnabledModules = () => [{ id: 'alpha', from: '@open-mercato/core' }]
    stubOrmsFor({ alpha: { pending: ['Migration20260901120000_reindex_alpha'] } })
    const writeFile = fs.writeFileSync.bind(fs)
    const writeSpy = jest.spyOn(fs, 'writeFileSync').mockImplementation((file, data, options) => {
      if (String(file).includes('.mercato-db-generate-')) {
        throw Object.assign(new Error('[internal] Package sources are read-only'), { code: 'EACCES' })
      }
      writeFile(file, data, options)
    })

    try {
      await expect(dbMigrate(resolver)).resolves.toBeUndefined()

      expect(ormCloses).toEqual(['alpha'])
      expect(collectQueryIndexReindexEntityTypes.mock.calls[0][0]).toEqual([
        expect.objectContaining({ moduleId: 'alpha', name: 'Migration20260901120000_reindex_alpha' }),
      ])
    } finally {
      writeSpy.mockRestore()
    }
  })

  it('queues a reindex for the migrations it applied, after every module closed its ORM', async () => {
    const moduleA = { id: 'alpha', dir: createTempModule('alpha') }
    const moduleB = { id: 'beta', dir: createTempModule('beta') }
    stubOrmsFor({
      alpha: { pending: ['Migration20260901120000_reindex_alpha'] },
      beta: { pending: [] },
    })

    await dbMigrate(createMockResolver([moduleA, moduleB]))

    expect(ormCloses).toEqual(['alpha', 'beta'])
    const [applied] = collectQueryIndexReindexEntityTypes.mock.calls[0]
    expect(applied).toEqual([
      expect.objectContaining({ moduleId: 'alpha', name: 'Migration20260901120000_reindex_alpha' }),
    ])
    expect(applied[0].migrationsPath).toContain('migrations')
    expect(requestQueryIndexReindex).toHaveBeenCalledTimes(1)
    expect(requestQueryIndexReindex.mock.calls[0][0]).toEqual(['customers:customer_dictionary_entry'])
  })

  it('still discharges the declarations it already collected when a later migration throws', async () => {
    // The failure this guards: `customers` applies and commits, `sales` then fails. Without an
    // unconditional discharge the customers declaration is lost for good — a re-run never sees it
    // again, because that migration is no longer pending.
    const moduleA = { id: 'alpha', dir: createTempModule('alpha') }
    const moduleB = { id: 'beta', dir: createTempModule('beta') }
    stubOrmsFor({
      alpha: { pending: ['Migration20260901120000_reindex_alpha'] },
      beta: { pending: ['Migration20260901130000_broken'], failOn: 'Migration20260901130000_broken' },
    })

    await expect(dbMigrate(createMockResolver([moduleA, moduleB]))).rejects.toThrow(
      'migration Migration20260901130000_broken failed',
    )

    expect(collectQueryIndexReindexEntityTypes).toHaveBeenCalledTimes(1)
    expect(collectQueryIndexReindexEntityTypes.mock.calls[0][0]).toEqual([
      expect.objectContaining({ moduleId: 'alpha', name: 'Migration20260901120000_reindex_alpha' }),
    ])
    expect(requestQueryIndexReindex).toHaveBeenCalledTimes(1)
    // Both ORMs must have been closed even though the second module threw.
    expect(ormCloses).toEqual(['alpha', 'beta'])
  })

  it('never lets a discharge failure replace the migration error the operator needs to see', async () => {
    const moduleA = { id: 'alpha', dir: createTempModule('alpha') }
    stubOrmsFor({
      alpha: {
        pending: ['Migration20260901120000_reindex_alpha', 'Migration20260901130000_broken'],
        failOn: 'Migration20260901130000_broken',
      },
    })
    collectQueryIndexReindexEntityTypes.mockRejectedValue(new Error('container refused to build'))

    await expect(dbMigrate(createMockResolver([moduleA]))).rejects.toThrow(
      'migration Migration20260901130000_broken failed',
    )
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('container refused to build'))
  })

  it('skips the discharge entirely when the opt-out is set', async () => {
    const moduleA = { id: 'alpha', dir: createTempModule('alpha') }
    stubOrmsFor({ alpha: { pending: ['Migration20260901120000_reindex_alpha'] } })
    isMigrationReindexEnabled.mockReturnValue(false)

    await dbMigrate(createMockResolver([moduleA]))

    expect(collectQueryIndexReindexEntityTypes).not.toHaveBeenCalled()
    expect(requestQueryIndexReindex).not.toHaveBeenCalled()
  })

  describe('OM_DB_DEFAULT_TIMEZONE', () => {
    const originalTimeZone = process.env.OM_DB_DEFAULT_TIMEZONE

    afterEach(() => {
      if (originalTimeZone === undefined) delete process.env.OM_DB_DEFAULT_TIMEZONE
      else process.env.OM_DB_DEFAULT_TIMEZONE = originalTimeZone
    })

    it('opens migration connections with the configured session time zone', async () => {
      process.env.OM_DB_DEFAULT_TIMEZONE = 'Europe/Warsaw'
      stubOrmsFor({ alpha: { pending: [] } })

      await dbMigrate(createMockResolver([{ id: 'alpha', dir: createTempModule('alpha') }]))

      expect(ormInit.mock.calls[0][0].driverOptions).toEqual(
        expect.objectContaining({ options: '-c TimeZone=Europe/Warsaw' }),
      )
    })

    it('leaves the connection options untouched when the variable is unset', async () => {
      delete process.env.OM_DB_DEFAULT_TIMEZONE
      stubOrmsFor({ alpha: { pending: [] } })

      await dbMigrate(createMockResolver([{ id: 'alpha', dir: createTempModule('alpha') }]))

      expect(ormInit.mock.calls[0][0].driverOptions).not.toHaveProperty('options')
    })
  })

  it('does not resolve the application directory when no migrations ran', async () => {
    const moduleA = { id: 'alpha', dir: createTempModule('alpha') }
    stubOrmsFor({ alpha: { pending: [] } })
    const resolver = createMockResolver([moduleA])
    const getAppDir = jest.spyOn(resolver, 'getAppDir').mockImplementation(() => {
      throw new Error('application directory unavailable')
    })

    await expect(dbMigrate(resolver)).resolves.toBeUndefined()

    expect(getAppDir).not.toHaveBeenCalled()
    expect(bootstrapFromAppRoot).not.toHaveBeenCalled()
    expect(requestQueryIndexReindex).not.toHaveBeenCalled()
  })

  it('bootstraps DI after migrations and reconciliation, before creating the reindex container', async () => {
    const moduleA = { id: 'alpha', dir: createTempModule('alpha') }
    stubOrmsFor({ alpha: { pending: ['Migration20260901120000_reindex_alpha'] } })
    recoverHistory.mockReturnValue(true)
    let bootstrapped = false
    bootstrapFromAppRoot.mockImplementation(async () => {
      expect(ormCloses).toEqual(['alpha'])
      expect(afterMigrate).toHaveBeenCalledTimes(1)
      bootstrapped = true
    })
    const emitEvent = jest.fn().mockResolvedValue(undefined)
    const dispose = jest.fn().mockResolvedValue(undefined)
    createRequestContainer.mockImplementation(async () => {
      if (!bootstrapped) throw new Error('[Bootstrap] DI registrars not registered.')
      return { resolve: jest.fn().mockReturnValue({ emitEvent }), dispose }
    })
    const actual = jest.requireActual<typeof import('../migration-reindex')>('../migration-reindex')
    requestQueryIndexReindex.mockImplementationOnce((entityTypes: string[], deps: RequestQueryIndexReindexDeps) =>
      actual.requestQueryIndexReindex(entityTypes, deps),
    )

    await dbMigrate(createMockResolver([moduleA]))

    expect(bootstrapFromAppRoot).toHaveBeenCalledTimes(1)
    expect(bootstrapFromAppRoot).toHaveBeenCalledWith('/tmp/test-app')
    expect(emitEvent).toHaveBeenCalledWith(
      'query_index.reindex',
      { entityType: 'customers:customer_dictionary_entry', allowAllTenants: true, force: false },
      { persistent: true, tenantId: null, allowAllTenants: true },
    )
    expect(dispose).toHaveBeenCalledTimes(1)
    expect(warnSpy).not.toHaveBeenCalled()
  })

  it('keeps manual reindex instructions when bootstrap fails without failing migrations', async () => {
    const moduleA = { id: 'alpha', dir: createTempModule('alpha') }
    stubOrmsFor({ alpha: { pending: ['Migration20260901120000_reindex_alpha'] } })
    bootstrapFromAppRoot.mockRejectedValue(new Error('generated registry unavailable'))
    const actual = jest.requireActual<typeof import('../migration-reindex')>('../migration-reindex')
    requestQueryIndexReindex.mockImplementationOnce((entityTypes: string[], deps: RequestQueryIndexReindexDeps) =>
      actual.requestQueryIndexReindex(entityTypes, deps),
    )

    await expect(dbMigrate(createMockResolver([moduleA]))).resolves.toBeUndefined()

    expect(createRequestContainer).not.toHaveBeenCalled()
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('generated registry unavailable'))
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining(
      'mercato query_index rebuild --entity customers:customer_dictionary_entry --global',
    ))
  })

  it('preflights before opening module ORMs and reconciles even with no pending migrations', async () => {
    recoverHistory.mockReturnValue(true)
    const module = { id: 'alpha', dir: createTempModule('alpha') }
    stubOrmsFor({ alpha: { pending: [], executed: ['MigrationCommittedBeforeRetry'] } })
    beforeMigrate.mockImplementation(async () => { expect(ormInit).not.toHaveBeenCalled() })
    afterMigrate.mockImplementation(async () => {
      expect(ormCloses).toEqual(['alpha'])
      expect(requestQueryIndexReindex).not.toHaveBeenCalled()
    })
    await dbMigrate(createMockResolver([module]))
    expect(afterMigrate).toHaveBeenCalledTimes(1)
    expect(ormInit.mock.calls[0][0].clientUrl).toBe('postgres://maintenance@localhost:5432/test')
    expect(collectQueryIndexReindexEntityTypes.mock.calls[0][0]).toEqual([
      expect.objectContaining({ moduleId: 'alpha', name: 'MigrationCommittedBeforeRetry' }),
    ])
    expect(requestQueryIndexReindex).toHaveBeenCalledTimes(1)
  })

  it('recovers committed history together with newly applied declarations after reconciliation', async () => {
    recoverHistory.mockReturnValue(true)
    const module = { id: 'alpha', dir: createTempModule('alpha') }
    stubOrmsFor({ alpha: { pending: ['MigrationNew'], executed: ['MigrationCommitted'] } })
    await dbMigrate(createMockResolver([module]))
    expect(collectQueryIndexReindexEntityTypes.mock.calls[0][0].map((migration: { name: string }) => migration.name))
      .toEqual(['MigrationCommitted', 'MigrationNew'])
  })

  it('dispatches no protected reindex after a partial schema failure', async () => {
    recoverHistory.mockReturnValue(true)
    const module = { id: 'alpha', dir: createTempModule('alpha') }
    stubOrmsFor({ alpha: { pending: ['MigrationCommitted', 'MigrationBroken'], failOn: 'MigrationBroken' } })
    await expect(dbMigrate(createMockResolver([module]))).rejects.toThrow('MigrationBroken')
    expect(afterMigrate).not.toHaveBeenCalled()
    expect(collectQueryIndexReindexEntityTypes).not.toHaveBeenCalled()
    expect(requestQueryIndexReindex).not.toHaveBeenCalled()
    expect(ormCloses).toEqual(['alpha'])
  })

  it('propagates reconciliation failure without dispatching protected reindex', async () => {
    recoverHistory.mockReturnValue(true)
    const module = { id: 'alpha', dir: createTempModule('alpha') }
    stubOrmsFor({ alpha: { pending: [] } })
    afterMigrate.mockRejectedValue(new Error('[internal] policy reconciliation failed'))
    await expect(dbMigrate(createMockResolver([module]))).rejects.toThrow('policy reconciliation failed')
    expect(requestQueryIndexReindex).not.toHaveBeenCalled()
    expect(ormCloses).toEqual(['alpha'])
  })

  it('opens no module ORM if privileged preflight fails', async () => {
    beforeMigrate.mockRejectedValue(new Error('[internal] unsafe maintenance role'))
    const module = { id: 'alpha', dir: createTempModule('alpha') }
    await expect(dbMigrate(createMockResolver([module]))).rejects.toThrow('unsafe maintenance role')
    expect(ormInit).not.toHaveBeenCalled()
    expect(requestQueryIndexReindex).not.toHaveBeenCalled()
  })
})
