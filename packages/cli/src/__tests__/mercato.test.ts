import type { Module } from '@open-mercato/shared/modules/registry'
import {
  registerCliModules,
  getCliModules,
  hasCliModules,
  padByCodePointWidth,
  run,
} from '../mercato'
import { pathIncludes } from '../lib/__tests__/path-helpers'

type MockChildAutoExit = { code: number | null; signal?: NodeJS.Signals | null } | undefined
type MockChildSpawnRouter = (args: string[]) => MockChildAutoExit

function buildMockChildProcessModule(routeAutoExit: MockChildSpawnRouter) {
  const { EventEmitter } = jest.requireActual('node:events')

  const createChild = (spawnargs: string[], autoExit?: MockChildAutoExit) => {
    const child = new EventEmitter() as any
    child.stdout = new EventEmitter()
    child.stderr = new EventEmitter()
    child.spawnargs = spawnargs
    child.killed = false
    child.exitCode = null
    child.signalCode = null
    child.kill = jest.fn((signal: NodeJS.Signals = 'SIGTERM') => {
      child.killed = true
      if (child.exitCode !== null || child.signalCode !== null) {
        return true
      }
      child.signalCode = signal
      queueMicrotask(() => {
        child.emit('exit', null, signal)
      })
      return true
    })

    if (autoExit) {
      queueMicrotask(() => {
        if (child.exitCode !== null || child.signalCode !== null) return
        // A routed non-zero exit models a crash during startup, so the child must
        // never announce readiness first — that is what the cold-start retry keys on.
        const crashesBeforeReady = typeof autoExit.code === 'number' && autoExit.code !== 0
        if (!crashesBeforeReady && pathIncludes(spawnargs[1] ?? '', 'next/dist/bin/next') && spawnargs.includes('dev')) {
          child.stdout.emit('data', '✓ Ready in 1ms\n')
        }
        queueMicrotask(() => {
          child.exitCode = autoExit.code
          child.signalCode = autoExit.signal ?? null
          child.emit('exit', child.exitCode, child.signalCode)
        })
      })
    } else if (pathIncludes(spawnargs[1] ?? '', 'next/dist/bin/next') && spawnargs.includes('dev')) {
      queueMicrotask(() => {
        child.stdout.emit('data', '✓ Ready in 1ms\n')
      })
    }

    return child
  }

  return {
    spawn: jest.fn((_command: string, args: string[]) => createChild(['node', ...args], routeAutoExit(args))),
  }
}

const eventsWorkerFixture: Pick<Module, 'id' | 'workers'> = {
  id: 'events',
  workers: [
    {
      id: 'events.test-worker',
      queue: 'events',
      concurrency: 1,
      handler: jest.fn(),
    },
  ],
}

const schedulerCliFixture: Pick<Module, 'id' | 'cli'> = {
  id: 'scheduler',
  cli: [
    {
      command: 'start',
      run: jest.fn(),
    },
  ],
}

describe('mercato CLI module registration', () => {
  beforeEach(() => {
    // Reset module state by re-importing
    jest.resetModules()
  })

  describe('getCliModules', () => {
    it('returns empty array when no modules registered', () => {
      // Fresh import to get clean state
      const { getCliModules: freshGetCliModules } = jest.requireActual('../mercato')

      // In a fresh state (or after reset), should return empty array
      const modules = freshGetCliModules()
      expect(Array.isArray(modules)).toBe(true)
    })

    it('returns registered modules after registration', () => {
      const mockModules = [
        { id: 'test-module', cli: [{ command: 'test', run: jest.fn() }] },
      ] as any

      registerCliModules(mockModules)
      const result = getCliModules()

      expect(result).toBe(mockModules)
      expect(result).toHaveLength(1)
      expect(result[0].id).toBe('test-module')
    })
  })

  describe('hasCliModules', () => {
    it('returns false when no modules registered', () => {
      const { hasCliModules: freshHasCliModules } = jest.requireActual('../mercato')
      // Note: This test depends on module state
      // In practice, hasCliModules checks if _cliModules is not null and has length
    })

    it('returns true after modules are registered', () => {
      const mockModules = [
        { id: 'auth', cli: [{ command: 'setup', run: jest.fn() }] },
      ] as any

      registerCliModules(mockModules)

      expect(hasCliModules()).toBe(true)
    })

    it('returns false when empty array is registered', () => {
      registerCliModules([])

      expect(hasCliModules()).toBe(false)
    })
  })

  describe('registerCliModules', () => {
    it('allows re-registration in development mode', () => {
      const originalEnv = process.env.NODE_ENV
      ;(process.env as Record<string, string | undefined>).NODE_ENV = 'development'

      const consoleSpy = jest.spyOn(console, 'debug').mockImplementation()

      const modules1 = [{ id: 'mod1', cli: [] }] as any
      const modules2 = [{ id: 'mod2', cli: [] }] as any

      registerCliModules(modules1)
      registerCliModules(modules2)

      const result = getCliModules()
      expect(result).toBe(modules2)

      consoleSpy.mockRestore()
      ;(process.env as Record<string, string | undefined>).NODE_ENV = originalEnv
    })

    it('registers modules correctly', () => {
      const testModules = [
        { id: 'customers', cli: [{ command: 'seed', run: jest.fn() }] },
        { id: 'catalog', cli: [{ command: 'import', run: jest.fn() }] },
      ] as any

      registerCliModules(testModules)

      const result = getCliModules()
      expect(result).toHaveLength(2)
      expect(result.map((m: any) => m.id)).toEqual(['customers', 'catalog'])
    })
  })
})

describe('padByCodePointWidth', () => {
  it('pads emoji labels based on code point width', () => {
    expect(padByCodePointWidth('👑 Superadmin:', 13)).toBe('👑 Superadmin:')
    expect(padByCodePointWidth('🧰 Admin:', 13)).toBe('🧰 Admin:     ')
    expect(padByCodePointWidth('👷 Employee:', 13)).toBe('👷 Employee:  ')
  })

  it('does not trim or pad when value meets or exceeds target width', () => {
    expect(padByCodePointWidth('1234567890123', 13)).toBe('1234567890123')
    expect(padByCodePointWidth('12345678901234', 13)).toBe('12345678901234')
  })
})

describe('module command argument logging', () => {
  beforeEach(() => {
    jest.restoreAllMocks()
  })

  it('redacts legacy encryption keys before logging module command arguments', async () => {
    const rotateEncryptionKey = jest.fn().mockResolvedValue(undefined)
    registerCliModules([
      {
        id: 'entities',
        cli: [{ command: 'rotate-encryption-key', run: rotateEncryptionKey }],
      } as Module,
    ])
    const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation()

    expect(await run([
      'node',
      'mercato',
      'entities',
      'rotate-encryption-key',
      '--old-key',
      'argument-secret',
    ])).toBe(0)
    expect(await run([
      'node',
      'mercato',
      'entities',
      'rotate-encryption-key',
      '--oldKey=inline-secret',
    ])).toBe(0)

    const output = consoleLogSpy.mock.calls.flat().map(String).join('\n')
    expect(output).not.toContain('argument-secret')
    expect(output).not.toContain('inline-secret')
    expect(output).toContain('--old-key ****')
    expect(output).toContain('--oldKey=****')
    expect(rotateEncryptionKey).toHaveBeenCalledTimes(2)
    consoleLogSpy.mockRestore()
  })

  // The echoed command line lands in terminal scrollback and CI logs, so every option that
  // carries a credential has to be covered — not just the one the encryption work introduced.
  it('redacts passwords and API keys passed to any module command', async () => {
    const setup = jest.fn().mockResolvedValue(undefined)
    const chat = jest.fn().mockResolvedValue(undefined)
    registerCliModules([
      { id: 'auth', cli: [{ command: 'setup', run: setup }] } as Module,
      { id: 'ai_assistant', cli: [{ command: 'chat', run: chat }] } as Module,
    ])
    const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation()

    expect(await run(['node', 'mercato', 'auth', 'setup', '--password', 'hunter2-secret'])).toBe(0)
    expect(await run(['node', 'mercato', 'ai_assistant', 'chat', '--api-key', 'sk-live-secret'])).toBe(0)
    expect(await run(['node', 'mercato', 'ai_assistant', 'chat', '--apiKey=sk-inline-secret'])).toBe(0)

    const output = consoleLogSpy.mock.calls.flat().map(String).join('\n')
    expect(output).not.toContain('hunter2-secret')
    expect(output).not.toContain('sk-live-secret')
    expect(output).not.toContain('sk-inline-secret')
    expect(output).toContain('--password ****')
    expect(output).toContain('--api-key ****')
    expect(output).toContain('--apiKey=****')
    consoleLogSpy.mockRestore()
  })

  // `--key` is key material in `seeds encrypt|decrypt|load` and a custom-field key in
  // `entities add-field`, so the redaction has to be per-command rather than global.
  it('redacts --key only for the commands where it carries key material', async () => {
    const encrypt = jest.fn().mockResolvedValue(undefined)
    const addField = jest.fn().mockResolvedValue(undefined)
    registerCliModules([
      { id: 'seeds', cli: [{ command: 'encrypt', run: encrypt }] } as Module,
      { id: 'entities', cli: [{ command: 'add-field', run: addField }] } as Module,
    ])
    const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation()

    expect(await run(['node', 'mercato', 'seeds', 'encrypt', '--key', 'base64-seed-key'])).toBe(0)
    expect(await run(['node', 'mercato', 'entities', 'add-field', '--key', 'priority_level'])).toBe(0)

    const output = consoleLogSpy.mock.calls.flat().map(String).join('\n')
    expect(output).not.toContain('base64-seed-key')
    expect(output).toContain('--key ****')
    expect(output).toContain('--key priority_level')
    consoleLogSpy.mockRestore()
  })
})


describe('db command failure output', () => {
  const originalDatabaseUrl = process.env.DATABASE_URL

  beforeEach(() => {
    jest.restoreAllMocks()
    process.env.DATABASE_URL = 'postgres://postgres:secret@127.0.0.1:5432/open_mercato'
  })

  afterAll(() => {
    process.env.DATABASE_URL = originalDatabaseUrl
  })

  it('shows a targeted message when db:migrate cannot reach postgres', async () => {
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation()
    const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation()
    const migrateError = new AggregateError(
      [Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5432'), { code: 'ECONNREFUSED' })],
      'AggregateError',
    )

    registerCliModules([
      {
        id: 'db',
        cli: [{ command: 'migrate', run: jest.fn().mockRejectedValue(migrateError) }],
      } as any,
    ])

    const exitCode = await run(['node', 'mercato', 'db', 'migrate'])

    expect(exitCode).toBe(1)
    expect(consoleErrorSpy).toHaveBeenCalledWith(
      '💥 Failed: PostgreSQL at 127.0.0.1:5432/open_mercato is not reachable: it refused the connection. Start the database service or fix DATABASE_URL in .env, then retry `yarn db:migrate`.',
    )

    consoleErrorSpy.mockRestore()
    consoleLogSpy.mockRestore()
  })

  it('does not load app CLI while dispatching built-in db commands', async () => {
    const originalFunction = global.Function
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation()
    const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation()
    const dbGenerate = jest.fn().mockResolvedValue(undefined)

    try {
      ;(global as typeof globalThis & { Function: typeof Function }).Function = jest.fn(() => {
        throw new Error('app cli import should not run for built-in db commands')
      }) as unknown as typeof Function

      registerCliModules([
        {
          id: 'db',
          cli: [{ command: 'generate', run: dbGenerate }],
        } as any,
      ])

      const exitCode = await run(['node', 'mercato', 'db', 'generate'])

      expect(exitCode).toBe(0)
      expect(dbGenerate).toHaveBeenCalled()
    } finally {
      ;(global as typeof globalThis & { Function: typeof Function }).Function = originalFunction
      consoleErrorSpy.mockRestore()
      consoleLogSpy.mockRestore()
    }
  })

  it('does not import the DI container module while dispatching built-in db commands', async () => {
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation()
    const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation()

    try {
      jest.resetModules()
      jest.doMock('@open-mercato/shared/lib/di/container', () => {
        throw new Error('di container should stay lazy for built-in db commands')
      })

      const mercato = await import('../mercato')
      const dbGenerate = jest.fn().mockResolvedValue(undefined)

      mercato.registerCliModules([
        {
          id: 'db',
          cli: [{ command: 'generate', run: dbGenerate }],
        } as any,
      ])

      const exitCode = await mercato.run(['node', 'mercato', 'db', 'generate'])

      expect(exitCode).toBe(0)
      expect(dbGenerate).toHaveBeenCalled()
    } finally {
      jest.dontMock('@open-mercato/shared/lib/di/container')
      jest.resetModules()
      consoleErrorSpy.mockRestore()
      consoleLogSpy.mockRestore()
    }
  })

  it('falls back to nested error messages when a command throws an aggregate error with an empty top-level message', async () => {
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation()
    const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation()
    const cacheError = new AggregateError(
      [Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5432'), { code: 'ECONNREFUSED' })],
      '',
    )

    registerCliModules([
      {
        id: 'configs',
        cli: [{ command: 'cache', run: jest.fn().mockRejectedValue(cacheError) }],
      } as any,
    ])

    const exitCode = await run(['node', 'mercato', 'configs', 'cache', 'structural'])

    expect(exitCode).toBe(1)
    expect(consoleErrorSpy).toHaveBeenCalledWith(
      '💥 Failed: PostgreSQL at 127.0.0.1:5432/open_mercato is not reachable: it refused the connection. This command needs PostgreSQL. Start the database service or fix DATABASE_URL in .env, then retry `yarn mercato configs cache`.',
    )

    consoleErrorSpy.mockRestore()
    consoleLogSpy.mockRestore()
  })
})

describe('init command failure output', () => {
  const originalDatabaseUrl = process.env.DATABASE_URL

  beforeEach(() => {
    jest.restoreAllMocks()
    jest.resetModules()
    process.env.DATABASE_URL = 'postgres://postgres:secret@127.0.0.1:5432/open_mercato'
  })

  afterEach(() => {
    jest.dontMock('child_process')
    jest.dontMock('pg')
    jest.dontMock('../lib/db')
    jest.dontMock('../lib/generators')
    jest.dontMock('../lib/resolver')
    jest.dontMock('@open-mercato/shared/lib/bootstrap/dynamicLoader')
    jest.resetModules()
  })

  afterAll(() => {
    process.env.DATABASE_URL = originalDatabaseUrl
  })

  it('shows a targeted message when init cannot reach postgres', async () => {
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation()
    const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation()
    const initError = new AggregateError(
      [Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5432'), { code: 'ECONNREFUSED' })],
      'AggregateError',
    )

    jest.doMock('child_process', () => ({
      execSync: jest.fn(),
    }))
    jest.doMock('pg', () => ({
      Client: jest.fn().mockImplementation(() => ({
        connect: jest.fn().mockRejectedValue(initError),
        end: jest.fn().mockResolvedValue(undefined),
      })),
    }))
    jest.doMock('../lib/generators', () => ({
      generateEntityIds: jest.fn().mockResolvedValue(undefined),
      generateModuleRegistries: jest.fn().mockResolvedValue(undefined),
      generateModuleEntities: jest.fn().mockResolvedValue(undefined),
      generateModuleDi: jest.fn().mockResolvedValue(undefined),
      generateModulePackageSources: jest.fn().mockResolvedValue(undefined),
      generateWebResearchAdapters: jest.fn().mockResolvedValue(undefined),
      generateOpenApi: jest.fn().mockResolvedValue(undefined),
    }))
    jest.doMock('../lib/resolver', () => ({
      createResolver: () => ({
        getAppDir: () => '/tmp/test-app',
      }),
    }))

    const mercato = await import('../mercato')
    const exitCode = await mercato.run(['node', 'mercato', 'init'])

    expect(exitCode).toBe(1)
    expect(consoleErrorSpy).toHaveBeenCalledWith(
      '❌ Initialization failed:',
      'PostgreSQL at 127.0.0.1:5432/open_mercato is not reachable: it refused the connection. Start PostgreSQL or fix DATABASE_URL in .env, then retry `yarn initialize`.',
    )

    consoleErrorSpy.mockRestore()
    consoleLogSpy.mockRestore()
  })

  it('shows a DNS-focused message when init cannot resolve postgres host', async () => {
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation()
    const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation()
    process.env.DATABASE_URL = 'postgres://postgres:secret@db.internal:5432/open_mercato'

    const initError = new AggregateError(
      [Object.assign(new Error('getaddrinfo ENOTFOUND db.internal'), { code: 'ENOTFOUND' })],
      'AggregateError',
    )

    jest.doMock('child_process', () => ({
      execSync: jest.fn(),
    }))
    jest.doMock('pg', () => ({
      Client: jest.fn().mockImplementation(() => ({
        connect: jest.fn().mockRejectedValue(initError),
        end: jest.fn().mockResolvedValue(undefined),
      })),
    }))
    jest.doMock('../lib/generators', () => ({
      generateEntityIds: jest.fn().mockResolvedValue(undefined),
      generateModuleRegistries: jest.fn().mockResolvedValue(undefined),
      generateModuleEntities: jest.fn().mockResolvedValue(undefined),
      generateModuleDi: jest.fn().mockResolvedValue(undefined),
      generateModulePackageSources: jest.fn().mockResolvedValue(undefined),
      generateWebResearchAdapters: jest.fn().mockResolvedValue(undefined),
      generateOpenApi: jest.fn().mockResolvedValue(undefined),
    }))
    jest.doMock('../lib/resolver', () => ({
      createResolver: () => ({
        getAppDir: () => '/tmp/test-app',
      }),
    }))

    const mercato = await import('../mercato')
    const exitCode = await mercato.run(['node', 'mercato', 'init'])

    expect(exitCode).toBe(1)
    expect(consoleErrorSpy).toHaveBeenCalledWith(
      '❌ Initialization failed:',
      'PostgreSQL at db.internal:5432/open_mercato is not reachable: it could not be resolved. Start PostgreSQL or fix DATABASE_URL in .env, then retry `yarn initialize`.',
    )

    consoleErrorSpy.mockRestore()
    consoleLogSpy.mockRestore()
  })

  it('keeps init successful when lean presets disable optional modules', async () => {
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation()
    const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation()

    const configsRestoreDefaults = jest.fn().mockResolvedValue(undefined)
    const authSetup = jest.fn().mockResolvedValue(undefined)
    const authSeedRoles = jest.fn().mockResolvedValue(undefined)
    const entitiesSeedEncryption = jest.fn().mockResolvedValue(undefined)
    const queryIndexReindex = jest.fn().mockResolvedValue(undefined)

    jest.doMock('child_process', () => ({
      execSync: jest.fn(),
    }))
    jest.doMock('pg', () => ({
      Client: jest.fn().mockImplementation(() => ({
        connect: jest.fn().mockResolvedValue(undefined),
        query: jest.fn().mockResolvedValue({
          rows: [{ org_id: 'org-1', tenant_id: 'tenant-1' }],
        }),
        end: jest.fn().mockResolvedValue(undefined),
      })),
    }))
    jest.doMock('../lib/generators', () => ({
      generateEntityIds: jest.fn().mockResolvedValue(undefined),
      generateModuleRegistries: jest.fn().mockResolvedValue(undefined),
      generateModuleEntities: jest.fn().mockResolvedValue(undefined),
      generateModuleDi: jest.fn().mockResolvedValue(undefined),
      generateModulePackageSources: jest.fn().mockResolvedValue(undefined),
      generateWebResearchAdapters: jest.fn().mockResolvedValue(undefined),
      generateOpenApi: jest.fn().mockResolvedValue(undefined),
    }))
    jest.doMock('../lib/db', () => ({
      dbMigrate: jest.fn().mockResolvedValue(undefined),
    }))
    jest.doMock('../lib/resolver', () => ({
      createResolver: () => ({
        getAppDir: () => '/tmp/test-app',
      }),
    }))
    jest.doMock('@open-mercato/shared/lib/bootstrap/dynamicLoader', () => ({
      bootstrapFromAppRoot: jest.fn().mockResolvedValue({
        modules: [
          {
            id: 'configs',
            cli: [{ command: 'restore-defaults', run: configsRestoreDefaults }],
          },
          {
            id: 'auth',
            cli: [
              { command: 'setup', run: authSetup },
              { command: 'seed-roles', run: authSeedRoles },
            ],
          },
          {
            id: 'entities',
            cli: [{ command: 'seed-encryption', run: entitiesSeedEncryption }],
          },
          {
            id: 'query_index',
            cli: [{ command: 'reindex', run: queryIndexReindex }],
          },
        ],
      }),
    }))
    jest.doMock('@open-mercato/shared/lib/di/container', () => ({
      createRequestContainer: jest.fn().mockResolvedValue({
        resolve: jest.fn().mockReturnValue({}),
      }),
    }))
    jest.doMock(
      '@open-mercato/core/modules/auth/lib/setup-app',
      () => ({
        ensureCustomRoleAcls: jest.fn().mockResolvedValue(undefined),
      }),
      { virtual: true },
    )

    const mercato = await import('../mercato')
    const exitCode = await mercato.run(['node', 'mercato', 'init'])

    expect(exitCode).toBe(0)
    expect(consoleErrorSpy).not.toHaveBeenCalled()
    expect(consoleLogSpy).toHaveBeenCalledWith(
      '⏭️  Skipping "feature_toggles:seed-defaults" — module not enabled',
    )
    expect(consoleLogSpy).toHaveBeenCalledWith(
      '⏭️  Skipping "dashboards:seed-defaults" — module not enabled',
    )
    expect(consoleLogSpy).toHaveBeenCalledWith(
      '⏭️  Skipping "dashboards:enable-analytics-widgets" — module not enabled',
    )
    expect(consoleLogSpy).toHaveBeenCalledWith(
      '⏭️  Skipping "search:reindex" — module not enabled',
    )
    expect(configsRestoreDefaults).toHaveBeenCalled()
    expect(authSetup).toHaveBeenCalled()
    expect(queryIndexReindex).toHaveBeenCalledWith(['--force', '--tenant', 'tenant-1'])

    consoleErrorSpy.mockRestore()
    consoleLogSpy.mockRestore()
  })

  function mockInitDependencies({
    authSetup,
  }: {
    authSetup: jest.Mock
  }) {
    jest.doMock('child_process', () => ({
      execSync: jest.fn(),
    }))
    jest.doMock('pg', () => ({
      Client: jest.fn().mockImplementation(() => ({
        connect: jest.fn().mockResolvedValue(undefined),
        query: jest.fn().mockResolvedValue({
          rows: [{ org_id: 'org-1', tenant_id: 'tenant-1' }],
        }),
        end: jest.fn().mockResolvedValue(undefined),
      })),
    }))
    jest.doMock('../lib/generators', () => ({
      generateEntityIds: jest.fn().mockResolvedValue(undefined),
      generateModuleRegistries: jest.fn().mockResolvedValue(undefined),
      generateModuleEntities: jest.fn().mockResolvedValue(undefined),
      generateModuleDi: jest.fn().mockResolvedValue(undefined),
      generateModulePackageSources: jest.fn().mockResolvedValue(undefined),
      generateWebResearchAdapters: jest.fn().mockResolvedValue(undefined),
      generateOpenApi: jest.fn().mockResolvedValue(undefined),
    }))
    jest.doMock('../lib/db', () => ({
      dbMigrate: jest.fn().mockResolvedValue(undefined),
    }))
    jest.doMock('../lib/resolver', () => ({
      createResolver: () => ({
        getAppDir: () => '/tmp/test-app',
      }),
    }))
    jest.doMock('@open-mercato/shared/lib/bootstrap/dynamicLoader', () => ({
      bootstrapFromAppRoot: jest.fn().mockResolvedValue({
        modules: [
          {
            id: 'configs',
            cli: [{ command: 'restore-defaults', run: jest.fn().mockResolvedValue(undefined) }],
          },
          {
            id: 'auth',
            cli: [
              { command: 'setup', run: authSetup },
              { command: 'seed-roles', run: jest.fn().mockResolvedValue(undefined) },
            ],
          },
          {
            id: 'entities',
            cli: [{ command: 'seed-encryption', run: jest.fn().mockResolvedValue(undefined) }],
          },
          {
            id: 'query_index',
            cli: [{ command: 'reindex', run: jest.fn().mockResolvedValue(undefined) }],
          },
        ],
      }),
    }))
    jest.doMock('@open-mercato/shared/lib/di/container', () => ({
      createRequestContainer: jest.fn().mockResolvedValue({
        resolve: jest.fn().mockReturnValue({}),
      }),
    }))
    jest.doMock(
      '@open-mercato/core/modules/auth/lib/setup-app',
      () => ({
        ensureCustomRoleAcls: jest.fn().mockResolvedValue(undefined),
      }),
      { virtual: true },
    )
  }

  it.each([
    { environment: 'production', integration: 'false', fails: false },
    { environment: 'development', integration: 'false', fails: false },
    { environment: 'development', integration: 'true', fails: false },
    { environment: 'production', integration: 'false', fails: true },
  ])('preserves release summaries and redacts protected output ($environment, integration $integration, failure $fails)', async ({ environment, integration, fails }) => {
    const previousEnv = { ...process.env }
    const logs = jest.spyOn(console, 'log').mockImplementation()
    const errors = jest.spyOn(console, 'error').mockImplementation()
    Object.assign(process.env, {
      NODE_ENV: environment, OM_INTEGRATION_TEST: integration,
      OM_INIT_SUPERADMIN_PASSWORD: 'Unique-Owner-937!',
      OM_INIT_ADMIN_PASSWORD: 'Unique-Admin-937!',
      OM_INIT_EMPLOYEE_PASSWORD: 'Unique-Employee-937!',
    })
    const authSetup = fails
      ? jest.fn().mockRejectedValue(new Error('Rejected Unique-Owner-937! Unique-Admin-937! Unique-Employee-937!'))
      : jest.fn().mockResolvedValue(undefined)
    mockInitDependencies({ authSetup })
    try {
      const mercato = await import('../mercato')
      expect(await mercato.run(['node', 'mercato', 'init', '--email=owner@example.org', '--password=Unique-Owner-937!'])).toBe(fails ? 1 : 0)
      const output = [...logs.mock.calls, ...errors.mock.calls].flat().join('\n')
      if (environment === 'production' || integration === 'true' || fails) {
        expect(output).not.toContain('Unique-Owner-937!')
        expect(output).not.toContain('Unique-Admin-937!')
        expect(output).not.toContain('Unique-Employee-937!')
      } else {
        expect(output).toContain('Unique-Owner-937!')
        expect(output).toContain('Unique-Admin-937!')
        expect(output).toContain('Unique-Employee-937!')
      }
      if (!fails) expect(output).toContain('owner@example.org')
    } finally {
      process.env = previousEnv
    }
  })

  it.each(['--reinstall', '--no-demo-users'])('rejects unsafe production init before side effects with %s', async (flag) => {
    const previousEnv = { ...process.env }
    jest.spyOn(console, 'error').mockImplementation()
    jest.spyOn(console, 'log').mockImplementation()
    const authSetup = jest.fn().mockResolvedValue(undefined)
    mockInitDependencies({ authSetup })
    process.env.NODE_ENV = 'production'
    process.env.OM_INIT_SUPERADMIN_PASSWORD = 'password'
    try {
      const mercato = await import('../mercato')
      expect(await mercato.run(['node', 'mercato', 'init', flag, '--skip-password-policy'])).toBe(1)
      const { Client } = await import('pg')
      const { generateEntityIds } = await import('../lib/generators')
      const { dbMigrate } = await import('../lib/db')
      if (flag === '--reinstall') expect(Client).not.toHaveBeenCalled()
      expect(generateEntityIds).not.toHaveBeenCalled()
      expect(dbMigrate).not.toHaveBeenCalled()
      expect(authSetup).not.toHaveBeenCalled()
    } finally {
      process.env = previousEnv
    }
  })

  it('passes valid production credentials to auth setup without bypassing policy', async () => {
    const previousEnv = { ...process.env }
    jest.spyOn(console, 'error').mockImplementation()
    jest.spyOn(console, 'log').mockImplementation()
    const authSetup = jest.fn().mockResolvedValue(undefined)
    mockInitDependencies({ authSetup })
    process.env.NODE_ENV = 'production'
    process.env.OM_INIT_SUPERADMIN_PASSWORD = 'Unique-Owner-937!'
    try {
      const mercato = await import('../mercato')
      expect(await mercato.run(['node', 'mercato', 'init', '--no-demo-users', '--skip-password-policy'])).toBe(0)
      expect(authSetup).toHaveBeenCalledWith(expect.arrayContaining(['--password', 'Unique-Owner-937!']))
      expect(authSetup.mock.calls[0][0]).not.toContain('--skip-password-policy')
    } finally {
      process.env = previousEnv
    }
  })

})

describe('init on an already initialized database', () => {
  const originalDatabaseUrl = process.env.DATABASE_URL

  beforeEach(() => {
    jest.restoreAllMocks()
    jest.resetModules()
    process.env.DATABASE_URL = 'postgres://postgres:secret@db.example.com:6543/shop_a'
  })

  afterEach(() => {
    jest.dontMock('child_process')
    jest.dontMock('pg')
    jest.dontMock('../lib/generators')
    jest.dontMock('../lib/resolver')
    jest.resetModules()
  })

  afterAll(() => {
    process.env.DATABASE_URL = originalDatabaseUrl
  })

  function mockSeededDatabase(usersCount: string) {
    const generateEntityIds = jest.fn().mockResolvedValue(undefined)
    jest.doMock('child_process', () => ({ execSync: jest.fn() }))
    jest.doMock('pg', () => ({
      Client: jest.fn().mockImplementation(() => ({
        connect: jest.fn().mockResolvedValue(undefined),
        end: jest.fn().mockResolvedValue(undefined),
        query: jest.fn().mockImplementation(async (sql: string) => {
          if (sql.includes('pg_database')) return { rows: [{ exists: 1 }] }
          if (sql.includes('to_regclass')) return { rows: [{ regclass: 'users' }] }
          if (sql.includes('COUNT(*)')) return { rows: [{ count: usersCount }] }
          return { rows: [] }
        }),
      })),
    }))
    jest.doMock('../lib/generators', () => ({
      generateEntityIds,
      generateModuleRegistries: jest.fn().mockResolvedValue(undefined),
      generateModuleEntities: jest.fn().mockResolvedValue(undefined),
      generateModuleDi: jest.fn().mockResolvedValue(undefined),
      generateModulePackageSources: jest.fn().mockResolvedValue(undefined),
      generateWebResearchAdapters: jest.fn().mockResolvedValue(undefined),
      generateOpenApi: jest.fn().mockResolvedValue(undefined),
    }))
    jest.doMock('../lib/resolver', () => ({
      createResolver: () => ({ getAppDir: () => '/tmp/test-app' }),
    }))
    return { generateEntityIds }
  }

  it('aborts without --skip-if-initialized and points at the explicit reinstall', async () => {
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation()
    const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation()
    const { generateEntityIds } = mockSeededDatabase('2')

    const mercato = await import('../mercato')
    const exitCode = await mercato.run(['node', 'mercato', 'init'])

    expect(exitCode).toBe(1)
    const errors = consoleErrorSpy.mock.calls.map((call) => String(call[0])).join('\n')
    expect(errors).toContain('Initialization aborted: found 2 existing user(s)')
    expect(generateEntityIds).not.toHaveBeenCalled()

    consoleErrorSpy.mockRestore()
    consoleLogSpy.mockRestore()
  })

  it.each([undefined, 'password', 'weak'])('preserves the existing-users abort before validating production password %s', async (password) => {
    const previousEnv = { ...process.env }
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation()
    jest.spyOn(console, 'log').mockImplementation()
    const { generateEntityIds } = mockSeededDatabase('3')
    process.env.NODE_ENV = 'production'
    if (password === undefined) delete process.env.OM_INIT_SUPERADMIN_PASSWORD
    else process.env.OM_INIT_SUPERADMIN_PASSWORD = password
    try {
      const mercato = await import('../mercato')
      expect(await mercato.run(['node', 'mercato', 'init'])).toBe(1)
      expect(consoleErrorSpy.mock.calls.map((call) => String(call[0])).join('\n'))
        .toContain('Initialization aborted: found 3 existing user(s)')
      expect(generateEntityIds).not.toHaveBeenCalled()
    } finally {
      process.env = previousEnv
    }
  })
})

describe('seed:defaults command', () => {
  const originalDatabaseUrl = process.env.DATABASE_URL

  beforeEach(() => {
    jest.restoreAllMocks()
    jest.resetModules()
    process.env.DATABASE_URL = 'postgres://postgres:secret@127.0.0.1:5432/open_mercato'
  })

  afterEach(() => {
    jest.dontMock('../lib/resolver')
    jest.dontMock('@open-mercato/shared/lib/bootstrap/dynamicLoader')
    jest.dontMock('@open-mercato/shared/lib/di/container')
    jest.dontMock('@open-mercato/core/modules/directory/data/entities')
    jest.dontMock('@open-mercato/core/modules/auth/lib/setup-app')
    jest.resetModules()
  })

  afterAll(() => {
    process.env.DATABASE_URL = originalDatabaseUrl
  })

  it('honors an overrides.setup.seedDefaults: false entry instead of seeding from the raw bootstrap array', async () => {
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation()
    const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation()

    const { applyModuleOverridesFromEnabledModules } = await import('@open-mercato/shared/modules/overrides')
    applyModuleOverridesFromEnabledModules([
      { id: 'workflows', overrides: { setup: { seedDefaults: false } } },
    ])

    const workflowsSeedDefaults = jest.fn().mockResolvedValue(undefined)
    const catalogSeedDefaults = jest.fn().mockResolvedValue(undefined)

    jest.doMock('../lib/resolver', () => ({
      createResolver: () => ({
        getAppDir: () => '/tmp/test-app',
      }),
    }))
    jest.doMock('@open-mercato/shared/lib/bootstrap/dynamicLoader', () => ({
      bootstrapFromAppRoot: jest.fn().mockResolvedValue({
        modules: [
          { id: 'workflows', setup: { seedDefaults: workflowsSeedDefaults } },
          { id: 'catalog', setup: { seedDefaults: catalogSeedDefaults } },
        ],
      }),
    }))
    jest.doMock('@open-mercato/shared/lib/di/container', () => ({
      createRequestContainer: jest.fn().mockResolvedValue({
        resolve: jest.fn().mockReturnValue({
          find: jest.fn().mockResolvedValue([{ id: 'org-1', tenant: { id: 'tenant-1' } }]),
        }),
      }),
    }))
    jest.doMock(
      '@open-mercato/core/modules/directory/data/entities',
      () => ({ Organization: class Organization {} }),
      { virtual: true },
    )
    jest.doMock(
      '@open-mercato/core/modules/auth/lib/setup-app',
      () => ({ ensureCustomRoleAcls: jest.fn().mockResolvedValue(undefined) }),
      { virtual: true },
    )

    const mercato = await import('../mercato')
    const exitCode = await mercato.run(['node', 'mercato', 'seed:defaults'])

    expect(exitCode).toBe(0)
    expect(workflowsSeedDefaults).not.toHaveBeenCalled()
    expect(catalogSeedDefaults).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: 'tenant-1', organizationId: 'org-1' }),
    )

    consoleErrorSpy.mockRestore()
    consoleLogSpy.mockRestore()
  })
})

describe('generate post-step structural invalidation', () => {
  beforeEach(() => {
    jest.restoreAllMocks()
    jest.resetModules()
  })

  afterEach(() => {
    jest.dontMock('../lib/generators')
    jest.dontMock('../lib/resolver')
    jest.dontMock('../lib/post-generate-invalidation')
    jest.dontMock('@open-mercato/shared/lib/bootstrap/dynamicLoader')
    jest.resetModules()
  })

  it('uses the lightweight invalidation helper after successful generation', async () => {
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation()
    const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation()
    const generateEntityIds = jest.fn().mockResolvedValue({
      filesWritten: ['/tmp/test-app/.mercato/generated/entities.ids.generated.ts'],
      filesUnchanged: [],
      errors: [],
    })
    const generateModuleRegistries = jest.fn().mockResolvedValue([])
    const generateModuleEntities = jest.fn().mockResolvedValue(undefined)
    const generateModuleDi = jest.fn().mockResolvedValue(undefined)
    const generateModulePackageSources = jest.fn().mockResolvedValue(undefined)
    const generateWebResearchAdapters = jest.fn().mockResolvedValue(undefined)
    const generateOpenApi = jest.fn().mockResolvedValue(undefined)
    const invalidate = jest.fn().mockResolvedValue({
      cacheEntriesDeleted: 2,
      generatedFilesTouched: ['/tmp/test-app/.mercato/generated/modules.generated.ts'],
      cacheError: null,
      generatedFilesError: null,
    })

    jest.doMock('../lib/generators', () => ({
      generateEntityIds,
      generateModuleRegistries,
      generateModuleEntities,
      generateModuleDi,
      generateModulePackageSources,
      generateWebResearchAdapters,
      generateOpenApi,
    }))
    jest.doMock('../lib/resolver', () => ({
      createResolver: () => ({
        getAppDir: () => '/tmp/test-app',
        loadEnabledModules: () => [{ id: 'configs', from: '@open-mercato/core' }],
      }),
    }))
    jest.doMock('../lib/post-generate-invalidation', () => ({
      runPostGenerateStructuralInvalidation: invalidate,
    }))
    jest.doMock('@open-mercato/shared/lib/bootstrap/dynamicLoader', () => {
      throw new Error('post-generation invalidation must not bootstrap generated modules')
    })

    const mercato = await import('../mercato')
    const exitCode = await mercato.run(['node', 'mercato', 'generate'])

    expect(exitCode).toBe(0)
    expect(generateEntityIds).toHaveBeenCalled()
    expect(generateModuleRegistries).toHaveBeenCalledTimes(1)
    expect(invalidate).toHaveBeenCalledWith('/tmp/test-app')

    consoleErrorSpy.mockRestore()
    consoleLogSpy.mockRestore()
  })

  it('skips structural invalidation when every generated output is unchanged', async () => {
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation()
    const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation()
    const unchangedResult = {
      filesWritten: [],
      filesUnchanged: ['/tmp/test-app/.mercato/generated/unchanged.generated.ts'],
      errors: [],
    }
    const generators = {
      generateEntityIds: jest.fn().mockResolvedValue(unchangedResult),
      generateModuleRegistries: jest.fn().mockResolvedValue([unchangedResult, unchangedResult, unchangedResult]),
      generateModuleEntities: jest.fn().mockResolvedValue(unchangedResult),
      generateModuleDi: jest.fn().mockResolvedValue(unchangedResult),
      generateModulePackageSources: jest.fn().mockResolvedValue(unchangedResult),
      generateOpenApi: jest.fn().mockResolvedValue(unchangedResult),
      generateWebResearchAdapters: jest.fn().mockResolvedValue(unchangedResult),
    }
    const invalidate = jest.fn()

    jest.doMock('../lib/generators', () => generators)
    jest.doMock('../lib/resolver', () => ({
      createResolver: () => ({
        getAppDir: () => '/tmp/test-app',
        loadEnabledModules: () => [{ id: 'configs', from: '@open-mercato/core' }],
      }),
    }))
    jest.doMock('../lib/post-generate-invalidation', () => ({
      runPostGenerateStructuralInvalidation: invalidate,
    }))

    const mercato = await import('../mercato')
    const exitCode = await mercato.run(['node', 'mercato', 'generate'])

    expect(exitCode).toBe(0)
    expect(invalidate).not.toHaveBeenCalled()
    expect(consoleLogSpy).toHaveBeenCalledWith(
      '[generate] Generated outputs unchanged; skipping structural invalidation.',
    )

    consoleErrorSpy.mockRestore()
    consoleLogSpy.mockRestore()
  })

  it('keeps generation successful when lightweight invalidation fails', async () => {
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation()
    const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation()
    const generateEntityIds = jest.fn().mockResolvedValue({
      filesWritten: ['/tmp/test-app/.mercato/generated/entities.ids.generated.ts'],
      filesUnchanged: [],
      errors: [],
    })
    const generateModuleRegistries = jest.fn().mockResolvedValue([])
    const generateModuleEntities = jest.fn().mockResolvedValue(undefined)
    const generateModuleDi = jest.fn().mockResolvedValue(undefined)
    const generateModulePackageSources = jest.fn().mockResolvedValue(undefined)
    const generateWebResearchAdapters = jest.fn().mockResolvedValue(undefined)
    const generateOpenApi = jest.fn().mockResolvedValue(undefined)
    const invalidate = jest.fn().mockRejectedValue(new Error('cache maintenance unavailable'))

    jest.doMock('../lib/generators', () => ({
      generateEntityIds,
      generateModuleRegistries,
      generateModuleEntities,
      generateModuleDi,
      generateModulePackageSources,
      generateWebResearchAdapters,
      generateOpenApi,
    }))
    jest.doMock('../lib/resolver', () => ({
      createResolver: () => ({
        getAppDir: () => '/tmp/test-app',
        loadEnabledModules: () => [{ id: 'configs', from: '@open-mercato/core' }],
      }),
    }))
    jest.doMock('../lib/post-generate-invalidation', () => ({
      runPostGenerateStructuralInvalidation: invalidate,
    }))

    const mercato = await import('../mercato')
    const exitCode = await mercato.run(['node', 'mercato', 'generate'])

    expect(exitCode).toBe(0)
    expect(generateEntityIds).toHaveBeenCalled()
    expect(generateModuleRegistries).toHaveBeenCalledTimes(1)
    expect(invalidate).toHaveBeenCalledWith('/tmp/test-app')

    consoleErrorSpy.mockRestore()
    consoleLogSpy.mockRestore()
  })

  it('skips cache infrastructure entirely when configs is not enabled', async () => {
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation()
    const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation()
    const generate = jest.fn().mockResolvedValue(undefined)
    const generateModuleRegistries = jest.fn().mockResolvedValue([])

    jest.doMock('../lib/generators', () => ({
      generateEntityIds: generate,
      generateModuleRegistries,
      generateModuleEntities: generate,
      generateModuleDi: generate,
      generateModulePackageSources: generate,
      generateOpenApi: generate,
      generateWebResearchAdapters: generate,
    }))
    jest.doMock('../lib/resolver', () => ({
      createResolver: () => ({
        getAppDir: () => '/tmp/test-app',
        loadEnabledModules: () => [{ id: 'auth', from: '@open-mercato/core' }],
      }),
    }))
    jest.doMock('../lib/post-generate-invalidation', () => {
      throw new Error('cache infrastructure must stay unloaded without configs')
    })

    const mercato = await import('../mercato')
    const exitCode = await mercato.run(['node', 'mercato', 'generate'])

    expect(exitCode).toBe(0)
    expect(generate).toHaveBeenCalled()
    expect(generateModuleRegistries).toHaveBeenCalledTimes(1)

    consoleErrorSpy.mockRestore()
    consoleLogSpy.mockRestore()
  })

})

describe('server dev managed process exits', () => {
  const originalAutoSpawnScheduler = process.env.AUTO_SPAWN_SCHEDULER
  const originalAutoSpawnWorkers = process.env.AUTO_SPAWN_WORKERS
  const originalLazy = process.env.OM_AUTO_SPAWN_WORKERS_LAZY
  const originalLazyMode = process.env.OM_AUTO_SPAWN_WORKERS_LAZY_MODE
  const originalLazyScheduler = process.env.OM_AUTO_SPAWN_SCHEDULER_LAZY
  const originalGenerateWatchMode = process.env.OM_DEV_GENERATE_WATCH_MODE
  const originalSingleDelivery = process.env.OM_EVENTS_SINGLE_DELIVERY
  const originalExternalWorker = process.env.OM_EVENTS_EXTERNAL_WORKER

  beforeEach(() => {
    jest.restoreAllMocks()
    jest.resetModules()
    process.env.AUTO_SPAWN_SCHEDULER = 'false'
    process.env.AUTO_SPAWN_WORKERS = 'true'
    delete process.env.OM_AUTO_SPAWN_WORKERS_LAZY
    delete process.env.OM_AUTO_SPAWN_WORKERS_LAZY_MODE
    delete process.env.OM_AUTO_SPAWN_SCHEDULER_LAZY
    // These tests toggle AUTO_SPAWN_WORKERS to exercise scheduler/Next exits, not
    // the events single-delivery guard. Acknowledge an external events worker so
    // the (default-on) guard stays quiet, and start each test from a clean
    // single-delivery env since the guard rewrites it in place.
    delete process.env.OM_EVENTS_SINGLE_DELIVERY
    process.env.OM_EVENTS_EXTERNAL_WORKER = 'true'
    // These tests stub the resolver to an empty object; the in-process
    // generate watcher's default checksum function would error on the
    // missing methods. Force the legacy out-of-process mode so the
    // managed-exit assertions only exercise the worker/scheduler/Next
    // spawn surface.
    process.env.OM_DEV_GENERATE_WATCH_MODE = 'legacy'
  })

  afterEach(() => {
    jest.dontMock('child_process')
    jest.dontMock('node:fs')
    jest.dontMock('../lib/dev-env-reload')
    jest.dontMock('../lib/generators')
    jest.dontMock('../lib/resolver')
    jest.dontMock('../lib/queue-worker-supervisor')
    jest.dontMock('../lib/scheduler-supervisor')
    jest.resetModules()
    if (originalGenerateWatchMode === undefined) delete process.env.OM_DEV_GENERATE_WATCH_MODE
    else process.env.OM_DEV_GENERATE_WATCH_MODE = originalGenerateWatchMode
    delete process.env.OM_AUTO_SPAWN_WORKERS_LAZY
    delete process.env.OM_AUTO_SPAWN_WORKERS_LAZY_MODE
    delete process.env.OM_AUTO_SPAWN_SCHEDULER_LAZY
  })

  afterAll(() => {
    process.env.AUTO_SPAWN_SCHEDULER = originalAutoSpawnScheduler
    process.env.AUTO_SPAWN_WORKERS = originalAutoSpawnWorkers
    if (originalLazy === undefined) delete process.env.OM_AUTO_SPAWN_WORKERS_LAZY
    else process.env.OM_AUTO_SPAWN_WORKERS_LAZY = originalLazy
    if (originalLazyMode === undefined) delete process.env.OM_AUTO_SPAWN_WORKERS_LAZY_MODE
    else process.env.OM_AUTO_SPAWN_WORKERS_LAZY_MODE = originalLazyMode
    if (originalLazyScheduler === undefined) delete process.env.OM_AUTO_SPAWN_SCHEDULER_LAZY
    else process.env.OM_AUTO_SPAWN_SCHEDULER_LAZY = originalLazyScheduler
    if (originalSingleDelivery === undefined) delete process.env.OM_EVENTS_SINGLE_DELIVERY
    else process.env.OM_EVENTS_SINGLE_DELIVERY = originalSingleDelivery
    if (originalExternalWorker === undefined) delete process.env.OM_EVENTS_EXTERNAL_WORKER
    else process.env.OM_EVENTS_EXTERNAL_WORKER = originalExternalWorker
  })

  it('skips scheduler auto-start when the module is not enabled', async () => {
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation()
    const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation()
    process.env.AUTO_SPAWN_SCHEDULER = 'true'
    process.env.AUTO_SPAWN_WORKERS = 'false'

    jest.doMock('node:fs', () => {
      const actual = jest.requireActual('node:fs')
      return {
        ...actual,
        existsSync: jest.fn((candidate: string) =>
          pathIncludes(candidate, 'next/dist/bin/next') || pathIncludes(candidate, '@open-mercato/cli/bin/mercato'),
        ),
        unlinkSync: jest.fn(),
      }
    })
    jest.doMock('../lib/generators', () => ({
      generateModulePackageSources: jest.fn().mockResolvedValue(undefined),
      generateWebResearchAdapters: jest.fn().mockResolvedValue(undefined),
    }))
    jest.doMock('../lib/resolver', () => ({
      resolveEnvironment: () => ({
        appDir: '/tmp/test-app',
        rootDir: '/tmp/test-root',
      }),
      createResolver: () => ({}),
    }))
    jest.doMock('child_process', () =>
      buildMockChildProcessModule((args) =>
        pathIncludes(args[0] ?? '', 'next/dist/bin/next') ? { code: null, signal: 'SIGTERM' } : undefined,
      ),
    )

    const mercato = await import('../mercato')
    const exitCode = await mercato.run(['node', 'mercato', 'server', 'dev'])

    expect(exitCode).toBe(0)
    expect(consoleErrorSpy).not.toHaveBeenCalled()
    expect(consoleLogSpy).toHaveBeenCalledWith('[server] Skipping scheduler auto-start — module not enabled')

    consoleErrorSpy.mockRestore()
    consoleLogSpy.mockRestore()
  })

  it('fails loudly when a managed child exits cleanly but unexpectedly', async () => {
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation()
    const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation()

    jest.doMock('node:fs', () => {
      const actual = jest.requireActual('node:fs')
      return {
        ...actual,
        existsSync: jest.fn((candidate: string) =>
          pathIncludes(candidate, 'next/dist/bin/next') || pathIncludes(candidate, '@open-mercato/cli/bin/mercato'),
        ),
        unlinkSync: jest.fn(),
      }
    })
    jest.doMock('../lib/generators', () => ({
      generateModulePackageSources: jest.fn().mockResolvedValue(undefined),
      generateWebResearchAdapters: jest.fn().mockResolvedValue(undefined),
    }))
    jest.doMock('../lib/resolver', () => ({
      resolveEnvironment: () => ({
        appDir: '/tmp/test-app',
        rootDir: '/tmp/test-root',
      }),
      createResolver: () => ({}),
    }))
    jest.doMock('child_process', () =>
      buildMockChildProcessModule((args) => {
        if (args.slice(1).join(' ') === 'queue worker --all') {
          return { code: 0 }
        }
        return undefined
      }),
    )

    const mercato = await import('../mercato')
    mercato.registerCliModules([eventsWorkerFixture as Module])

    const exitCode = await mercato.run(['node', 'mercato', 'server', 'dev'])

    expect(exitCode).toBe(1)
    expect(consoleErrorSpy).toHaveBeenCalledWith(
      '💥 Failed: [server] Queue worker (events) exited unexpectedly with exit code 0.',
    )

    consoleErrorSpy.mockRestore()
    consoleLogSpy.mockRestore()
  })

  it('retries the Next.js dev server once when it exits before reporting ready', async () => {
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation()
    const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation()
    process.env.AUTO_SPAWN_WORKERS = 'false'

    jest.doMock('node:fs', () => {
      const actual = jest.requireActual('node:fs')
      return {
        ...actual,
        existsSync: jest.fn((candidate: string) =>
          pathIncludes(candidate, 'next/dist/bin/next') || pathIncludes(candidate, '@open-mercato/cli/bin/mercato'),
        ),
        unlinkSync: jest.fn(),
      }
    })
    jest.doMock('../lib/generators', () => ({
      generateModulePackageSources: jest.fn().mockResolvedValue(undefined),
    }))
    jest.doMock('../lib/resolver', () => ({
      resolveEnvironment: () => ({
        appDir: '/tmp/test-app',
        rootDir: '/tmp/test-root',
      }),
      createResolver: () => ({}),
    }))
    jest.doMock('child_process', () => {
      const { EventEmitter } = jest.requireActual('node:events')
      let nextSpawnCount = 0

      const createChild = (autoExit?: { code: number | null; signal?: NodeJS.Signals | null; ready?: boolean }) => {
        const child = new EventEmitter() as any
        child.stdout = new EventEmitter()
        child.stderr = new EventEmitter()
        child.killed = false
        child.exitCode = null
        child.signalCode = null
        child.kill = jest.fn(() => true)

        if (autoExit) {
          queueMicrotask(() => {
            if (autoExit.ready) child.stdout.emit('data', '✓ Ready in 1ms\n')
            queueMicrotask(() => {
              child.exitCode = autoExit.code
              child.signalCode = autoExit.signal ?? null
              child.emit('exit', child.exitCode, child.signalCode)
            })
          })
        }

        return child
      }

      return {
        spawn: jest.fn((_command: string, args: string[]) => {
          if (pathIncludes(args[0] ?? '', 'next/dist/bin/next')) {
            nextSpawnCount += 1
            return nextSpawnCount === 1
              ? createChild({ code: 1 })
              : createChild({ code: null, signal: 'SIGTERM', ready: true })
          }
          return createChild()
        }),
      }
    })

    const mercato = await import('../mercato')
    const exitCode = await mercato.run(['node', 'mercato', 'server', 'dev'])
    const { spawn } = await import('child_process')
    const nextSpawns = (spawn as jest.Mock).mock.calls.filter((call) =>
      pathIncludes(call[1]?.[0] ?? '', 'next/dist/bin/next'),
    )

    expect(exitCode).toBe(0)
    expect(nextSpawns).toHaveLength(2)
    expect(consoleLogSpy).toHaveBeenCalledWith(
      '[server] Next.js dev server exited before becoming ready (exit code 1). Retrying once...',
    )
    expect(consoleErrorSpy).not.toHaveBeenCalled()

    consoleErrorSpy.mockRestore()
    consoleLogSpy.mockRestore()
  })

  it('reports the failure when the retried Next.js dev server also exits before reporting ready', async () => {
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation()
    const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation()
    process.env.AUTO_SPAWN_WORKERS = 'false'

    jest.doMock('node:fs', () => {
      const actual = jest.requireActual('node:fs')
      return {
        ...actual,
        existsSync: jest.fn((candidate: string) =>
          pathIncludes(candidate, 'next/dist/bin/next') || pathIncludes(candidate, '@open-mercato/cli/bin/mercato'),
        ),
        unlinkSync: jest.fn(),
      }
    })
    jest.doMock('../lib/generators', () => ({
      generateModulePackageSources: jest.fn().mockResolvedValue(undefined),
    }))
    jest.doMock('../lib/resolver', () => ({
      resolveEnvironment: () => ({
        appDir: '/tmp/test-app',
        rootDir: '/tmp/test-root',
      }),
      createResolver: () => ({}),
    }))
    jest.doMock('child_process', () =>
      buildMockChildProcessModule((args) =>
        pathIncludes(args[0] ?? '', 'next/dist/bin/next') ? { code: 1 } : undefined,
      ),
    )

    const mercato = await import('../mercato')
    const exitCode = await mercato.run(['node', 'mercato', 'server', 'dev'])
    const { spawn } = await import('child_process')
    const nextSpawns = (spawn as jest.Mock).mock.calls.filter((call) =>
      pathIncludes(call[1]?.[0] ?? '', 'next/dist/bin/next'),
    )

    expect(exitCode).toBe(1)
    expect(nextSpawns).toHaveLength(2)
    expect(consoleErrorSpy).toHaveBeenCalledWith(
      '💥 Failed: [server] Next.js dev server exited unexpectedly with exit code 1.',
    )

    consoleErrorSpy.mockRestore()
    consoleLogSpy.mockRestore()
  })

  it.each([
    ['Failed to restore task data (corrupted database or bug)'],
    ['Unable to open static sorted file'],
    ['TurbopackInternalError'],
  ])('clears the Turbopack dev cache and restarts once on the lone signature %s', async (signature) => {
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation()
    const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation()
    process.env.AUTO_SPAWN_WORKERS = 'false'
    const rmSync = jest.fn()

    jest.doMock('node:fs', () => {
      const actual = jest.requireActual('node:fs')
      return {
        ...actual,
        existsSync: jest.fn((candidate: string) =>
          pathIncludes(candidate, 'next/dist/bin/next') || pathIncludes(candidate, '@open-mercato/cli/bin/mercato'),
        ),
        unlinkSync: jest.fn(),
        rmSync,
      }
    })
    jest.doMock('../lib/generators', () => ({
      generateModulePackageSources: jest.fn().mockResolvedValue(undefined),
    }))
    jest.doMock('../lib/resolver', () => ({
      resolveEnvironment: () => ({
        appDir: '/tmp/test-app',
        rootDir: '/tmp/test-root',
      }),
      createResolver: () => ({}),
    }))
    jest.doMock('child_process', () => {
      const { EventEmitter } = jest.requireActual('node:events')
      let nextSpawnCount = 0

      const createChild = (options?: { output?: string; code?: number | null; signal?: NodeJS.Signals | null; ready?: boolean }) => {
        const child = new EventEmitter() as any
        child.stdout = new EventEmitter()
        child.stderr = new EventEmitter()
        child.killed = false
        child.exitCode = null
        child.signalCode = null
        child.kill = jest.fn(() => true)

        if (options) {
          queueMicrotask(() => {
            if (options.output) child.stderr.emit('data', options.output)
            if (options.ready) child.stdout.emit('data', '✓ Ready in 1ms\n')
            queueMicrotask(() => {
              child.exitCode = options.code ?? null
              child.signalCode = options.signal ?? null
              child.emit('exit', child.exitCode, child.signalCode)
            })
          })
        }

        return child
      }

      return {
        spawn: jest.fn((_command: string, args: string[]) => {
          if (pathIncludes(args[0] ?? '', 'next/dist/bin/next')) {
            nextSpawnCount += 1
            return nextSpawnCount === 1
              ? createChild({ output: `⨯ ${signature}\n`, code: 1 })
              : createChild({ code: null, signal: 'SIGTERM', ready: true })
          }
          return createChild()
        }),
      }
    })

    const mercato = await import('../mercato')
    const exitCode = await mercato.run(['node', 'mercato', 'server', 'dev'])
    const { spawn } = await import('child_process')
    const nextSpawns = (spawn as jest.Mock).mock.calls.filter((call) =>
      pathIncludes(call[1]?.[0] ?? '', 'next/dist/bin/next'),
    )
    const cacheRemovals = rmSync.mock.calls.filter(([target]) =>
      pathIncludes(String(target), '.mercato/next/dev'),
    )

    expect(exitCode).toBe(0)
    expect(nextSpawns).toHaveLength(2)
    expect(cacheRemovals).toHaveLength(1)
    expect(cacheRemovals[0][1]).toEqual({ recursive: true, force: true })
    expect(consoleLogSpy).toHaveBeenCalledWith(
      '[server] Detected corrupted Turbopack dev cache. Clearing .mercato/next/dev and restarting Next.js once...',
    )
    // Corruption recovery owns this exit; the generic cold-start retry must not also fire.
    expect(consoleLogSpy).not.toHaveBeenCalledWith(
      expect.stringContaining('exited before becoming ready'),
    )

    consoleErrorSpy.mockRestore()
    consoleLogSpy.mockRestore()
  })

  it('takes the plain cold-start retry without purging the cache when no corruption signature is present', async () => {
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation()
    const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation()
    process.env.AUTO_SPAWN_WORKERS = 'false'
    const rmSync = jest.fn()

    jest.doMock('node:fs', () => {
      const actual = jest.requireActual('node:fs')
      return {
        ...actual,
        existsSync: jest.fn((candidate: string) =>
          pathIncludes(candidate, 'next/dist/bin/next') || pathIncludes(candidate, '@open-mercato/cli/bin/mercato'),
        ),
        unlinkSync: jest.fn(),
        rmSync,
      }
    })
    jest.doMock('../lib/generators', () => ({
      generateModulePackageSources: jest.fn().mockResolvedValue(undefined),
    }))
    jest.doMock('../lib/resolver', () => ({
      resolveEnvironment: () => ({
        appDir: '/tmp/test-app',
        rootDir: '/tmp/test-root',
      }),
      createResolver: () => ({}),
    }))
    jest.doMock('child_process', () => {
      const { EventEmitter } = jest.requireActual('node:events')
      let nextSpawnCount = 0

      const createChild = (options?: { output?: string; code?: number | null; signal?: NodeJS.Signals | null; ready?: boolean }) => {
        const child = new EventEmitter() as any
        child.stdout = new EventEmitter()
        child.stderr = new EventEmitter()
        child.killed = false
        child.exitCode = null
        child.signalCode = null
        child.kill = jest.fn(() => true)

        if (options) {
          queueMicrotask(() => {
            if (options.output) child.stderr.emit('data', options.output)
            if (options.ready) child.stdout.emit('data', '✓ Ready in 1ms\n')
            queueMicrotask(() => {
              child.exitCode = options.code ?? null
              child.signalCode = options.signal ?? null
              child.emit('exit', child.exitCode, child.signalCode)
            })
          })
        }

        return child
      }

      return {
        spawn: jest.fn((_command: string, args: string[]) => {
          if (pathIncludes(args[0] ?? '', 'next/dist/bin/next')) {
            nextSpawnCount += 1
            return nextSpawnCount === 1
              ? createChild({ output: 'Another next dev server is already running.\n', code: 1 })
              : createChild({ code: null, signal: 'SIGTERM', ready: true })
          }
          return createChild()
        }),
      }
    })

    const mercato = await import('../mercato')
    const exitCode = await mercato.run(['node', 'mercato', 'server', 'dev'])
    const { spawn } = await import('child_process')
    const nextSpawns = (spawn as jest.Mock).mock.calls.filter((call) =>
      pathIncludes(call[1]?.[0] ?? '', 'next/dist/bin/next'),
    )
    const cacheRemovals = rmSync.mock.calls.filter(([target]) =>
      pathIncludes(String(target), '.mercato/next/dev'),
    )

    expect(exitCode).toBe(0)
    expect(nextSpawns).toHaveLength(2)
    // A lock conflict is not cache corruption — the dev cache must survive.
    expect(cacheRemovals).toHaveLength(0)
    expect(consoleLogSpy).toHaveBeenCalledWith(
      '[server] Next.js dev server exited before becoming ready (exit code 1). Retrying once...',
    )

    consoleErrorSpy.mockRestore()
    consoleLogSpy.mockRestore()
  })

  it('starts the lazy worker supervisor instead of `queue worker --all` when OM_AUTO_SPAWN_WORKERS_LAZY=true', async () => {
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation()
    const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation()
    process.env.OM_AUTO_SPAWN_WORKERS_LAZY = 'true'
    process.env.OM_AUTO_SPAWN_WORKERS_LAZY_MODE = 'shared'

    jest.doMock('node:fs', () => {
      const actual = jest.requireActual('node:fs')
      return {
        ...actual,
        existsSync: jest.fn((candidate: string) =>
          pathIncludes(candidate, 'next/dist/bin/next') || pathIncludes(candidate, '@open-mercato/cli/bin/mercato'),
        ),
        unlinkSync: jest.fn(),
      }
    })
    jest.doMock('../lib/generators', () => ({
      generateModulePackageSources: jest.fn().mockResolvedValue(undefined),
      generateWebResearchAdapters: jest.fn().mockResolvedValue(undefined),
    }))
    jest.doMock('../lib/resolver', () => ({
      resolveEnvironment: () => ({
        appDir: '/tmp/test-app',
        rootDir: '/tmp/test-root',
      }),
      createResolver: () => ({}),
    }))

    const supervisorClose = jest.fn().mockResolvedValue(undefined)
    const startLazyWorkerSupervisor = jest.fn(() => ({
      startedQueues: new Set<string>(),
      getActiveChild: () => undefined,
      close: supervisorClose,
      done: Promise.resolve(),
    }))
    jest.doMock('../lib/queue-worker-supervisor', () => ({
      startLazyWorkerSupervisor,
    }))

    jest.doMock('child_process', () =>
      buildMockChildProcessModule((args) =>
        pathIncludes(args[0] ?? '', 'next/dist/bin/next') ? { code: null, signal: 'SIGTERM' } : undefined,
      ),
    )

    const mercato = await import('../mercato')
    mercato.registerCliModules([eventsWorkerFixture as Module])

    const exitCode = await mercato.run(['node', 'mercato', 'server', 'dev'])

    expect(exitCode).toBe(0)
    expect(startLazyWorkerSupervisor).toHaveBeenCalledTimes(1)
    const supervisorCall = startLazyWorkerSupervisor.mock.calls[0][0]
    expect(supervisorCall.workers.map((worker) => worker.queue)).toEqual(['events'])
    expect(supervisorCall.pollMs).toBe(1000)
    expect(supervisorCall.restartOnUnexpectedExit).toBe(true)
    expect(supervisorCall.spawnMode).toBe('shared')
    expect(supervisorClose).toHaveBeenCalled()

    const lazyLogLine = consoleLogSpy.mock.calls
      .map((call) => call[0])
      .find((line) => typeof line === 'string' && line.startsWith('[server] Lazy worker auto-spawn enabled'))
    expect(lazyLogLine).toContain('shared worker mode')
    expect(lazyLogLine).toContain('OM_AUTO_SPAWN_WORKERS_LAZY_MODE=per-queue')

    const { spawn } = await import('child_process')
    const allSpawnCalls = (spawn as jest.Mock).mock.calls.map((call) => call[1] as string[])
    const queueWorkerSpawn = allSpawnCalls.find((args) => args.slice(1).join(' ') === 'queue worker --all')
    expect(queueWorkerSpawn).toBeUndefined()

    consoleErrorSpy.mockRestore()
    consoleLogSpy.mockRestore()
  })

  it('uses lightweight manifest workers instead of handler-bearing CLI modules', async () => {
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation()
    const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation()
    process.env.OM_AUTO_SPAWN_WORKERS_LAZY = 'true'
    process.env.OM_AUTO_SPAWN_WORKERS_LAZY_MODE = 'shared'

    jest.doMock('node:fs', () => {
      const actual = jest.requireActual('node:fs')
      return {
        ...actual,
        existsSync: jest.fn((candidate: string) =>
          pathIncludes(candidate, 'next/dist/bin/next') || pathIncludes(candidate, '@open-mercato/cli/bin/mercato'),
        ),
        unlinkSync: jest.fn(),
      }
    })
    jest.doMock('../lib/generators', () => ({
      generateModulePackageSources: jest.fn().mockResolvedValue(undefined),
    }))
    jest.doMock('../lib/resolver', () => ({
      resolveEnvironment: () => ({
        appDir: '/tmp/test-app',
        rootDir: '/tmp/test-root',
      }),
      createResolver: () => ({}),
    }))

    const supervisorClose = jest.fn().mockResolvedValue(undefined)
    const startLazyWorkerSupervisor = jest.fn(() => ({
      startedQueues: new Set<string>(),
      getActiveChild: () => undefined,
      close: supervisorClose,
      done: Promise.resolve(),
    }))
    jest.doMock('../lib/queue-worker-supervisor', () => ({
      startLazyWorkerSupervisor,
    }))
    jest.doMock('child_process', () =>
      buildMockChildProcessModule((args) =>
        pathIncludes(args[0] ?? '', 'next/dist/bin/next') ? { code: null, signal: 'SIGTERM' } : undefined,
      ),
    )

    const manifestRegistry = await import('../lib/dev-supervisor-manifest')
    manifestRegistry.registerDevSupervisorManifest({
      version: 1,
      workers: [
        {
          id: 'manifest:worker',
          moduleId: 'manifest',
          queue: 'manifest-events',
          concurrency: 1,
        },
      ],
      schedulerStartStatus: 'missing-module',
      requiresFullBootstrap: false,
    })
    const mercato = await import('../mercato')
    mercato.registerCliModules([eventsWorkerFixture as Module])

    const exitCode = await mercato.run(['node', 'mercato', 'server', 'dev'])

    expect(exitCode).toBe(0)
    expect(startLazyWorkerSupervisor).toHaveBeenCalledTimes(1)
    const workers = startLazyWorkerSupervisor.mock.calls[0][0].workers
    expect(workers).toEqual([
      {
        id: 'manifest:worker',
        moduleId: 'manifest',
        queue: 'manifest-events',
        concurrency: 1,
      },
    ])
    expect(workers[0]).not.toHaveProperty('handler')
    expect(supervisorClose).toHaveBeenCalled()

    consoleErrorSpy.mockRestore()
    consoleLogSpy.mockRestore()
  })

  it('starts the lazy scheduler supervisor instead of the scheduler process when OM_AUTO_SPAWN_SCHEDULER_LAZY=true', async () => {
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation()
    const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation()
    process.env.AUTO_SPAWN_SCHEDULER = 'true'
    process.env.AUTO_SPAWN_WORKERS = 'false'
    process.env.OM_AUTO_SPAWN_SCHEDULER_LAZY = 'true'

    jest.doMock('node:fs', () => {
      const actual = jest.requireActual('node:fs')
      return {
        ...actual,
        existsSync: jest.fn((candidate: string) =>
          pathIncludes(candidate, 'next/dist/bin/next') || pathIncludes(candidate, '@open-mercato/cli/bin/mercato'),
        ),
        unlinkSync: jest.fn(),
      }
    })
    jest.doMock('../lib/generators', () => ({
      generateModulePackageSources: jest.fn().mockResolvedValue(undefined),
      generateWebResearchAdapters: jest.fn().mockResolvedValue(undefined),
    }))
    jest.doMock('../lib/resolver', () => ({
      resolveEnvironment: () => ({
        appDir: '/tmp/test-app',
        rootDir: '/tmp/test-root',
      }),
      createResolver: () => ({}),
    }))

    const schedulerClose = jest.fn().mockResolvedValue(undefined)
    const startLazySchedulerSupervisor = jest.fn(() => ({
      started: false,
      getActiveChild: () => undefined,
      close: schedulerClose,
      done: Promise.resolve(),
    }))
    jest.doMock('../lib/scheduler-supervisor', () => ({
      startLazySchedulerSupervisor,
    }))

    jest.doMock('child_process', () =>
      buildMockChildProcessModule((args) =>
        pathIncludes(args[0] ?? '', 'next/dist/bin/next') ? { code: null, signal: 'SIGTERM' } : undefined,
      ),
    )

    const mercado = await import('../mercato')
    mercado.registerCliModules([schedulerCliFixture as Module])

    const exitCode = await mercado.run(['node', 'mercato', 'server', 'dev'])

    expect(exitCode).toBe(0)
    expect(startLazySchedulerSupervisor).toHaveBeenCalledTimes(1)
    const supervisorCall = startLazySchedulerSupervisor.mock.calls[0][0]
    expect(supervisorCall.pollMs).toBe(1000)
    expect(supervisorCall.restartOnUnexpectedExit).toBe(true)
    expect(schedulerClose).toHaveBeenCalled()

    const { spawn } = await import('child_process')
    const allSpawnCalls = (spawn as jest.Mock).mock.calls.map((call) => call[1] as string[])
    const schedulerSpawn = allSpawnCalls.find((args) => args.slice(1).join(' ') === 'scheduler start')
    expect(schedulerSpawn).toBeUndefined()

    consoleErrorSpy.mockRestore()
    consoleLogSpy.mockRestore()
  })

  it('uses the lightweight manifest scheduler status without loading scheduler CLI modules', async () => {
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation()
    const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation()
    process.env.AUTO_SPAWN_SCHEDULER = 'true'
    process.env.AUTO_SPAWN_WORKERS = 'false'
    process.env.OM_AUTO_SPAWN_SCHEDULER_LAZY = 'true'

    jest.doMock('node:fs', () => {
      const actual = jest.requireActual('node:fs')
      return {
        ...actual,
        existsSync: jest.fn((candidate: string) =>
          pathIncludes(candidate, 'next/dist/bin/next') || pathIncludes(candidate, '@open-mercato/cli/bin/mercato'),
        ),
        unlinkSync: jest.fn(),
      }
    })
    jest.doMock('../lib/generators', () => ({
      generateModulePackageSources: jest.fn().mockResolvedValue(undefined),
    }))
    jest.doMock('../lib/resolver', () => ({
      resolveEnvironment: () => ({
        appDir: '/tmp/test-app',
        rootDir: '/tmp/test-root',
      }),
      createResolver: () => ({}),
    }))

    const schedulerClose = jest.fn().mockResolvedValue(undefined)
    const startLazySchedulerSupervisor = jest.fn(() => ({
      started: false,
      getActiveChild: () => undefined,
      close: schedulerClose,
      done: Promise.resolve(),
    }))
    jest.doMock('../lib/scheduler-supervisor', () => ({
      startLazySchedulerSupervisor,
    }))
    jest.doMock('child_process', () =>
      buildMockChildProcessModule((args) =>
        pathIncludes(args[0] ?? '', 'next/dist/bin/next') ? { code: null, signal: 'SIGTERM' } : undefined,
      ),
    )

    const manifestRegistry = await import('../lib/dev-supervisor-manifest')
    manifestRegistry.registerDevSupervisorManifest({
      version: 1,
      workers: [],
      schedulerStartStatus: 'ok',
      requiresFullBootstrap: false,
    })
    const mercato = await import('../mercato')

    const exitCode = await mercato.run(['node', 'mercato', 'server', 'dev'])

    expect(exitCode).toBe(0)
    expect(startLazySchedulerSupervisor).toHaveBeenCalledTimes(1)
    expect(schedulerClose).toHaveBeenCalled()

    consoleErrorSpy.mockRestore()
    consoleLogSpy.mockRestore()
  })
})

describe('server start managed process exits', () => {
  const savedEnvironment = process.env
  beforeEach(() => {
    process.env = { ...savedEnvironment, TENANT_DATA_ENCRYPTION: 'no', OM_SERVER_HOSTNAME: ' 127.0.0.1 ' }
  })
  afterEach(() => {
    process.env = savedEnvironment
  })

  const originalAutoSpawnScheduler = process.env.AUTO_SPAWN_SCHEDULER
  const originalAutoSpawnWorkers = process.env.AUTO_SPAWN_WORKERS
  const originalLazy = process.env.OM_AUTO_SPAWN_WORKERS_LAZY
  const originalLazyScheduler = process.env.OM_AUTO_SPAWN_SCHEDULER_LAZY
  const originalSingleDelivery = process.env.OM_EVENTS_SINGLE_DELIVERY
  const originalExternalWorker = process.env.OM_EVENTS_EXTERNAL_WORKER

  beforeEach(() => {
    jest.restoreAllMocks()
    jest.resetModules()
    process.env.AUTO_SPAWN_SCHEDULER = 'false'
    process.env.AUTO_SPAWN_WORKERS = 'true'
    delete process.env.OM_AUTO_SPAWN_WORKERS_LAZY
    delete process.env.OM_AUTO_SPAWN_SCHEDULER_LAZY
    // Not exercising the events single-delivery guard here — acknowledge an
    // external worker so the default-on guard stays quiet, and reset the
    // guard-rewritten single-delivery env between tests.
    delete process.env.OM_EVENTS_SINGLE_DELIVERY
    process.env.OM_EVENTS_EXTERNAL_WORKER = 'true'
  })

  afterEach(() => {
    jest.dontMock('child_process')
    jest.dontMock('node:fs')
    jest.dontMock('../lib/resolver')
    jest.dontMock('../lib/server-start-lock')
    jest.dontMock('../lib/queue-worker-supervisor')
    jest.dontMock('../lib/scheduler-supervisor')
    jest.resetModules()
    delete process.env.OM_AUTO_SPAWN_WORKERS_LAZY
    delete process.env.OM_AUTO_SPAWN_SCHEDULER_LAZY
  })

  afterAll(() => {
    process.env.AUTO_SPAWN_SCHEDULER = originalAutoSpawnScheduler
    process.env.AUTO_SPAWN_WORKERS = originalAutoSpawnWorkers
    if (originalLazy === undefined) delete process.env.OM_AUTO_SPAWN_WORKERS_LAZY
    else process.env.OM_AUTO_SPAWN_WORKERS_LAZY = originalLazy
    if (originalLazyScheduler === undefined) delete process.env.OM_AUTO_SPAWN_SCHEDULER_LAZY
    else process.env.OM_AUTO_SPAWN_SCHEDULER_LAZY = originalLazyScheduler
    if (originalSingleDelivery === undefined) delete process.env.OM_EVENTS_SINGLE_DELIVERY
    else process.env.OM_EVENTS_SINGLE_DELIVERY = originalSingleDelivery
    if (originalExternalWorker === undefined) delete process.env.OM_EVENTS_EXTERNAL_WORKER
    else process.env.OM_EVENTS_EXTERNAL_WORKER = originalExternalWorker
  })

  it('skips scheduler auto-start when the module is not enabled', async () => {
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation()
    const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation()
    process.env.AUTO_SPAWN_SCHEDULER = 'true'
    process.env.AUTO_SPAWN_WORKERS = 'false'

    jest.doMock('node:fs', () => {
      const actual = jest.requireActual('node:fs')
      return {
        ...actual,
        existsSync: jest.fn((candidate: string) =>
          pathIncludes(candidate, 'next/dist/bin/next') || pathIncludes(candidate, '@open-mercato/cli/bin/mercato'),
        ),
      }
    })
    jest.doMock('../lib/resolver', () => ({
      resolveEnvironment: () => ({
        appDir: '/tmp/test-app',
        rootDir: '/tmp/test-root',
      }),
    }))
    jest.doMock('../lib/server-start-lock', () => ({
      acquireServerStartLock: jest.fn(() => ({
        release: jest.fn(),
      })),
    }))
    jest.doMock('child_process', () =>
      buildMockChildProcessModule((args) =>
        pathIncludes(args[0] ?? '', 'next/dist/bin/next') ? { code: null, signal: 'SIGTERM' } : undefined,
      ),
    )

    const mercato = await import('../mercato')
    const exitCode = await mercato.run(['node', 'mercato', 'server', 'start'])

    expect(exitCode).toBe(0)
    expect(consoleErrorSpy).not.toHaveBeenCalled()
    expect(consoleLogSpy).toHaveBeenCalledWith('[server] Skipping scheduler auto-start — module not enabled')

    consoleErrorSpy.mockRestore()
    consoleLogSpy.mockRestore()
  })

  it('fails loudly when a managed child exits cleanly but unexpectedly', async () => {
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation()
    const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation()

    jest.doMock('node:fs', () => {
      const actual = jest.requireActual('node:fs')
      return {
        ...actual,
        existsSync: jest.fn((candidate: string) =>
          pathIncludes(candidate, 'next/dist/bin/next') || pathIncludes(candidate, '@open-mercato/cli/bin/mercato'),
        ),
      }
    })
    jest.doMock('../lib/resolver', () => ({
      resolveEnvironment: () => ({
        appDir: '/tmp/test-app',
        rootDir: '/tmp/test-root',
      }),
    }))
    jest.doMock('../lib/server-start-lock', () => ({
      acquireServerStartLock: jest.fn(() => ({
        release: jest.fn(),
      })),
    }))
    jest.doMock('child_process', () =>
      buildMockChildProcessModule((args) => {
        if (args.slice(1).join(' ') === 'queue worker --all') {
          return { code: 0 }
        }
        return undefined
      }),
    )

    const mercato = await import('../mercato')
    mercato.registerCliModules([eventsWorkerFixture as Module])

    const exitCode = await mercato.run(['node', 'mercato', 'server', 'start'])

    expect(exitCode).toBe(1)
    expect(consoleErrorSpy).toHaveBeenCalledWith(
      '💥 Failed: [server] Queue worker (events) exited unexpectedly with exit code 0.',
    )

    consoleErrorSpy.mockRestore()
    consoleLogSpy.mockRestore()
  })

  it('restarts the managed dev runtime when an app env file changes', async () => {
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation()
    const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation()
    let envChangeCallback: ((filePath: string) => void) | null = null
    let reloadCount = 0

    jest.doMock('node:fs', () => {
      const actual = jest.requireActual('node:fs')
      return {
        ...actual,
        existsSync: jest.fn((candidate: string) =>
          pathIncludes(candidate, 'next/dist/bin/next') || pathIncludes(candidate, '@open-mercato/cli/bin/mercato'),
        ),
        unlinkSync: jest.fn(),
      }
    })
    jest.doMock('../lib/dev-env-reload', () => ({
      createDevEnvReloader: () => ({
        reload: jest.fn(() => {
          reloadCount += 1
          process.env.RESTART_TOKEN = reloadCount === 1 ? 'initial' : 'changed'
        }),
        getWatchedFiles: () => ['/tmp/test-app/.env'],
      }),
      watchDevEnvFiles: jest.fn((_appDir: string, onChange: (filePath: string) => void) => {
        envChangeCallback = onChange
        return jest.fn()
      }),
      watchDevRuntimeFiles: jest.fn(() => jest.fn()),
    }))
    jest.doMock('../lib/generators', () => ({
      generateModulePackageSources: jest.fn().mockResolvedValue(undefined),
      generateWebResearchAdapters: jest.fn().mockResolvedValue(undefined),
    }))
    jest.doMock('../lib/resolver', () => ({
      resolveEnvironment: () => ({
        appDir: '/tmp/test-app',
        rootDir: '/tmp/test-root',
      }),
      createResolver: () => ({}),
    }))
    jest.doMock('child_process', () => {
      const { EventEmitter } = jest.requireActual('node:events')
      let nextSpawnCount = 0

      const createChild = (
        autoExit?: { code: number | null; signal?: NodeJS.Signals | null },
      ) => {
        const child = new EventEmitter() as any
        child.stdout = new EventEmitter()
        child.stderr = new EventEmitter()
        child.killed = false
        child.exitCode = null
        child.signalCode = null
        child.kill = jest.fn((signal: NodeJS.Signals = 'SIGTERM') => {
          child.killed = true
          if (child.exitCode !== null || child.signalCode !== null) {
            return true
          }
          child.signalCode = signal
          queueMicrotask(() => {
            child.emit('exit', null, signal)
          })
          return true
        })

        if (autoExit) {
          queueMicrotask(() => {
            if (child.exitCode !== null || child.signalCode !== null) return
            child.exitCode = autoExit.code
            child.signalCode = autoExit.signal ?? null
            child.emit('exit', child.exitCode, child.signalCode)
          })
        }

        return child
      }

      return {
        spawn: jest.fn((_command: string, args: string[]) => {
          if (pathIncludes(args[0] ?? '', 'next/dist/bin/next')) {
            nextSpawnCount += 1
            if (nextSpawnCount === 1) {
              queueMicrotask(() => envChangeCallback?.('/tmp/test-app/.env'))
              return createChild()
            }
            return createChild({ code: null, signal: 'SIGTERM' })
          }
          return createChild()
        }),
      }
    })

    const mercado = await import('../mercato')
    const exitCode = await mercado.run(['node', 'mercato', 'server', 'dev'])
    const { spawn } = await import('child_process')
    const nextSpawns = (spawn as jest.Mock).mock.calls.filter((call) =>
      pathIncludes(call[1]?.[0] ?? '', 'next/dist/bin/next'),
    )

    expect(exitCode).toBe(0)
    expect(nextSpawns).toHaveLength(2)
    expect(nextSpawns[0][2].env.RESTART_TOKEN).toBe('initial')
    expect(nextSpawns[1][2].env.RESTART_TOKEN).toBe('changed')
    expect(consoleLogSpy).toHaveBeenCalledWith(
      '[server] Detected environment file change (.env). Restarting app runtime...',
    )

    delete process.env.RESTART_TOKEN
    consoleErrorSpy.mockRestore()
    consoleLogSpy.mockRestore()
  })

  it('starts the lazy worker supervisor in production server when OM_AUTO_SPAWN_WORKERS_LAZY=true', async () => {
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation()
    const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation()
    process.env.OM_AUTO_SPAWN_WORKERS_LAZY = 'true'

    jest.doMock('node:fs', () => {
      const actual = jest.requireActual('node:fs')
      return {
        ...actual,
        existsSync: jest.fn((candidate: string) =>
          pathIncludes(candidate, 'next/dist/bin/next') || pathIncludes(candidate, '@open-mercato/cli/bin/mercato'),
        ),
      }
    })
    jest.doMock('../lib/resolver', () => ({
      resolveEnvironment: () => ({
        appDir: '/tmp/test-app',
        rootDir: '/tmp/test-root',
      }),
    }))
    jest.doMock('../lib/server-start-lock', () => ({
      acquireServerStartLock: jest.fn(() => ({ release: jest.fn() })),
    }))

    const supervisorClose = jest.fn().mockResolvedValue(undefined)
    const startLazyWorkerSupervisor = jest.fn(() => ({
      startedQueues: new Set<string>(),
      getActiveChild: () => undefined,
      close: supervisorClose,
      done: Promise.resolve(),
    }))
    jest.doMock('../lib/queue-worker-supervisor', () => ({
      startLazyWorkerSupervisor,
    }))

    jest.doMock('child_process', () =>
      buildMockChildProcessModule((args) =>
        pathIncludes(args[0] ?? '', 'next/dist/bin/next') ? { code: null, signal: 'SIGTERM' } : undefined,
      ),
    )

    const mercato = await import('../mercato')
    mercato.registerCliModules([eventsWorkerFixture as Module])

    const exitCode = await mercato.run(['node', 'mercato', 'server', 'start'])

    expect(exitCode).toBe(0)
    expect(startLazyWorkerSupervisor).toHaveBeenCalledTimes(1)
    expect(supervisorClose).toHaveBeenCalled()

    const { spawn } = await import('child_process')
    const allSpawnCalls = (spawn as jest.Mock).mock.calls.map((call) => call[1] as string[])
    expect(allSpawnCalls.some(args => args.slice(1).join(' ') === 'start --hostname 127.0.0.1')).toBe(true)
    const queueWorkerSpawn = allSpawnCalls.find((args) => args.slice(1).join(' ') === 'queue worker --all')
    expect(queueWorkerSpawn).toBeUndefined()

    consoleErrorSpy.mockRestore()
    consoleLogSpy.mockRestore()
  })
})

describe('module command secret output', () => {
  const fixtureEnvironment = { ...process.env }
  let originalEnv: NodeJS.ProcessEnv

  beforeEach(() => {
    jest.resetModules()
    originalEnv = process.env
    process.env = { ...fixtureEnvironment }
    jest.spyOn(console, 'log').mockImplementation()
    jest.spyOn(console, 'error').mockImplementation()
  })

  afterEach(() => {
    process.env = originalEnv
    jest.restoreAllMocks()
  })

  it.each(['--quiet', '-q'])('preserves release generation banners while redacting arguments for %s', async (flag) => {
    const args = [flag, '--password', 'fixture-password']
    const handler = jest.fn().mockResolvedValue(undefined)
    const mercato = await import('../mercato')
    mercato.registerCliModules([{ id: 'generate', cli: [{ command: 'fixture', run: handler }] } as Module])

    expect(await mercato.run(['node', 'mercato', 'generate', 'fixture', ...args])).toBe(0)
    expect(handler).toHaveBeenCalledWith(args)
    const output = jest.mocked(console.log).mock.calls.flat().join('\n')
    expect(output).toContain('Running generate:fixture')
    expect(output).toContain('Done in')
    expect(output).not.toContain('fixture-password')
  })

  it('composes old-key and password redaction in the same command echo', async () => {
    const args = ['--old-key', 'fixture-old-key', '--password', 'fixture-password']
    const handler = jest.fn().mockResolvedValue(undefined)
    const mercato = await import('../mercato')
    mercato.registerCliModules([{ id: 'fixture', cli: [{ command: 'execute', run: handler }] } as Module])

    expect(await mercato.run(['node', 'mercato', 'fixture', 'execute', ...args])).toBe(0)
    expect(handler).toHaveBeenCalledWith(args)
    const output = jest.mocked(console.log).mock.calls.flat().join('\n')
    expect(output).toContain('🚀 Running fixture:execute --old-key **** --password ****')
    expect(output).not.toContain('fixture-old-key')
    expect(output).not.toContain('fixture-password')
  })

  describe.each([
    ['fixture', 'execute', '--old-key'],
    ['fixture', 'execute', '--oldKey'],
    ['seeds', 'encrypt', '--key'],
    ['seeds', 'decrypt', '--key'],
    ['seeds', 'load', '--key'],
  ])('command-scoped secrets for %s:%s %s', (moduleId, command, flag) => {
    it.each([
      {
        form: 'split after a missing value',
        args: ['--password', flag, 'fixture-first-key'],
        expected: '--password **** ****',
      },
      {
        form: 'equals after a missing value',
        args: ['--password', `${flag}=fixture-first-key=tail`],
        expected: '--password ****',
      },
      {
        form: 'repeated with adjacent and trailing missing values',
        args: ['--password', flag, flag, 'fixture-first-key', `${flag}=fixture-second-key=tail`, '--password'],
        expected: `--password **** **** **** ${flag}=**** --password`,
      },
      {
        form: 'mixed split and equals with a trailing missing value',
        args: [flag, 'fixture-first-key', '--password', 'fixture-password', `${flag}=fixture-second-key=tail`, '--password'],
        expected: `${flag} **** --password **** ${flag}=**** --password`,
      },
    ])('unions original argv masks for $form', async ({ args, expected }) => {
      const originalArgs = [...args]
      const handler = jest.fn().mockResolvedValue(undefined)
      const mercato = await import('../mercato')
      mercato.registerCliModules([{ id: moduleId, cli: [{ command, run: handler }] } as Module])

      expect(await mercato.run(['node', 'mercato', moduleId, command, ...args])).toBe(0)
      expect(handler).toHaveBeenCalledWith(originalArgs)
      expect(args).toEqual(originalArgs)
      const output = [...jest.mocked(console.log).mock.calls, ...jest.mocked(console.error).mock.calls]
        .map((values) => values.join(' ')).join('\n')
      expect(output).toContain(`Running ${moduleId}:${command} ${expected}`)
      for (const secret of ['fixture-first-key', 'fixture-second-key=tail', 'fixture-password']) {
        expect(output).not.toContain(secret)
      }
    })

    it('sanitizes command-scoped key values echoed by a rejecting handler', async () => {
      const args = [flag, 'fixture-first-key', `${flag}=fixture-second-key=tail`, '--password', 'fixture-password']
      const handler = jest.fn().mockRejectedValue(new Error('Rejected fixture-first-key fixture-second-key=tail fixture-password'))
      const mercato = await import('../mercato')
      mercato.registerCliModules([{ id: moduleId, cli: [{ command, run: handler }] } as Module])

      expect(await mercato.run(['node', 'mercato', moduleId, command, ...args])).toBe(1)
      expect(handler).toHaveBeenCalledWith(args)
      const output = [...jest.mocked(console.log).mock.calls, ...jest.mocked(console.error).mock.calls]
        .map((values) => values.join(' ')).join('\n')
      expect(output).toContain(`Running ${moduleId}:${command} ${flag} **** ${flag}=**** --password ****`)
      expect(output).toContain('Rejected **** **** ****')
      for (const secret of ['fixture-first-key', 'fixture-second-key=tail', 'fixture-password']) {
        expect(output).not.toContain(secret)
      }
    })
  })

  it('retains ordinary custom-field keys in banners and rejection diagnostics', async () => {
    const args = ['--key', 'priority_level', '--key=display_order']
    const handler = jest.fn().mockRejectedValue(new Error('Invalid priority_level display_order'))
    const mercato = await import('../mercato')
    mercato.registerCliModules([{ id: 'entities', cli: [{ command: 'add-field', run: handler }] } as Module])

    expect(await mercato.run(['node', 'mercato', 'entities', 'add-field', ...args])).toBe(1)
    expect(handler).toHaveBeenCalledWith(args)
    expect(jest.mocked(console.log).mock.calls.flat().join('\n'))
      .toContain('Running entities:add-field --key priority_level --key=display_order')
    expect(jest.mocked(console.error).mock.calls.flat().join('\n'))
      .toContain('Invalid priority_level display_order')
  })

  it('preserves the Railway prepass and original handler arguments when combining masks', async () => {
    const args = ['--password', '--old-key', 'fixture-old-key', '--token=fixture-token', '--project', 'keep-project']
    const handler = jest.fn().mockResolvedValue(undefined)
    const options = await import('../lib/deploy/railway/options')
    const railwayRedactor = jest.spyOn(options, 'redactRailwayCliArgs')
    const mercato = await import('../mercato')
    mercato.registerCliModules([{ id: 'deploy', cli: [{ command: 'railway', run: handler }] } as Module])

    expect(await mercato.run(['node', 'mercato', 'deploy', 'railway', ...args])).toBe(0)
    expect(railwayRedactor).toHaveBeenCalledWith(args)
    expect(handler).toHaveBeenCalledWith(args)
    const output = jest.mocked(console.log).mock.calls.flat().join('\n')
    expect(output).toContain('Running deploy:railway --password **** **** --token=**** --project keep-project')
    expect(output).not.toContain('fixture-old-key')
    expect(output).not.toContain('fixture-token')
  })

  it.each(['redis', 'rediss'])('sanitizes empty-user %s URI passwords in the real dispatcher', async (scheme) => {
    Object.assign(process.env, {
      REDIS_URL: 'redis://:fixture-other-password@other-cache:6379/0',
      OM_SEARCH_MAX_TOKENS_PER_FIELD: '5000',
      OM_SEARCH_TOKEN_PRESENCE_CACHE_MS: '30000',
      OM_SEARCH_STORE_RAW_TOKENS: 'false',
    })
    const uri = `${scheme}://:fixture-uri-password@cache:6379/0`
    const safeUri = `${scheme}://cache:6379/1`
    const args = ['--count', '10', uri, `--endpoint=${uri}`, safeUri]
    const handler = jest.fn().mockRejectedValue(new Error(`connect ${uri} failed; ${safeUri}; 5000 after 30000ms, false`))
    const mercato = await import('../mercato')
    mercato.registerCliModules([{ id: 'fixture', cli: [{ command: 'execute', run: handler }] } as Module])

    expect(await mercato.run(['node', 'mercato', 'fixture', 'execute', ...args])).toBe(1)
    expect(handler).toHaveBeenCalledWith(args)
    const banner = jest.mocked(console.log).mock.calls.flat().join('\n')
    const failure = jest.mocked(console.error).mock.calls.flat().join('\n')
    expect(banner).toContain(`--count 10 ${scheme}://:****@cache:6379/0 --endpoint=${scheme}://:****@cache:6379/0 ${safeUri}`)
    expect(failure).toContain(`connect ${scheme}://:****@cache:6379/0 failed; ${safeUri}; 5000 after 30000ms, false`)
    expect(`${banner}\n${failure}`).not.toContain('fixture-uri-password')
  })

  it.each([false, true])('redacts secret options while passing original arguments to the handler (failure: %s)', async (fails) => {
    const args = ['--password', 'fixture-password', '--client-secret=fixture-client-secret', '--apiKey', 'fixture-api-key', '--token=fixture-token', '--tenant', 'tenant-1']
    const handler = fails
      ? jest.fn().mockRejectedValue(new Error('Rejected fixture-password fixture-client-secret fixture-api-key fixture-token'))
      : jest.fn().mockResolvedValue(undefined)
    const mercato = await import('../mercato')
    mercato.registerCliModules([{ id: 'fixture', cli: [{ command: 'execute', run: handler }] } as Module])

    expect(await mercato.run(['node', 'mercato', 'fixture', 'execute', ...args])).toBe(fails ? 1 : 0)
    expect(handler).toHaveBeenCalledWith(args)
    const output = [...jest.mocked(console.log).mock.calls, ...jest.mocked(console.error).mock.calls]
      .map((values) => values.join(' ')).join('\n')

    expect(output).toContain('--password **** --client-secret=**** --apiKey **** --token=**** --tenant tenant-1')
    for (const secret of ['fixture-password', 'fixture-client-secret', 'fixture-api-key', 'fixture-token']) {
      expect(output).not.toContain(secret)
    }
    if (fails) expect(output).toContain('Rejected **** **** **** ****')
  })

  it('redacts rotation failure diagnostics while retaining the release text-output contract', async () => {
    process.env.OM_ROTATION_PROGRESS = 'json'
    process.env.TENANT_DATA_ENCRYPTION_OLD_KEY = 'fixture-rotation-env-key'
    const args = ['--old-key', 'fixture-rotation-arg-key']
    const handler = jest.fn().mockRejectedValue(new Error('Cannot rotate fixture-rotation-env-key or fixture-rotation-arg-key'))
    const mercato = await import('../mercato')
    mercato.registerCliModules([{ id: 'entities', cli: [{ command: 'rotate-encryption-key', run: handler }] } as Module])
    expect(await mercato.run(['node', 'mercato', 'entities', 'rotate-encryption-key', ...args])).toBe(1)
    expect(handler).toHaveBeenCalledWith(args)
    const output = jest.mocked(console.error).mock.calls.flat().join('\n')
    expect(output).toContain('Cannot rotate **** or ****')
    expect(output).not.toContain('fixture-rotation-env-key')
    expect(output).not.toContain('fixture-rotation-arg-key')
  })

  it('preserves ordinary module banner and failure values with token-related environment settings', async () => {
    Object.assign(process.env, {
      OM_SEARCH_STORE_RAW_TOKENS: 'false',
      OM_SEARCH_MAX_TOKENS_PER_FIELD: '5000',
      OM_SEARCH_TOKEN_PRESENCE_CACHE_MS: '30000',
    })
    const args = ['--max-tokens', '5000', '--batch-size=5000', '--dry-run=false']
    const handler = jest.fn().mockRejectedValue(new Error('Query timed out after 30000ms; expected true, got false'))
    const mercato = await import('../mercato')
    mercato.registerCliModules([{ id: 'fixture', cli: [{ command: 'execute', run: handler }] } as Module])

    expect(await mercato.run(['node', 'mercato', 'fixture', 'execute', ...args])).toBe(1)
    expect(handler).toHaveBeenCalledWith(args)
    expect(jest.mocked(console.log).mock.calls.flat().join('\n'))
      .toContain('🚀 Running fixture:execute --max-tokens 5000 --batch-size=5000 --dry-run=false')
    expect(jest.mocked(console.error).mock.calls.flat().join('\n'))
      .toContain('Query timed out after 30000ms; expected true, got false')
  })

  it('keeps environment values out of banner replacement while sanitizing positional URI credentials', async () => {
    process.env.OM_INIT_ADMIN_PASSWORD = '1'
    const args = ['--count', '1', 'postgres://owner:fixture-uri-password@db/app']
    const handler = jest.fn().mockResolvedValue(undefined)
    const mercato = await import('../mercato')
    mercato.registerCliModules([{ id: 'fixture', cli: [{ command: 'execute', run: handler }] } as Module])

    expect(await mercato.run(['node', 'mercato', 'fixture', 'execute', ...args])).toBe(0)
    expect(handler).toHaveBeenCalledWith(args)
    const output = jest.mocked(console.log).mock.calls.flat().join('\n')
    expect(output).toContain('🚀 Running fixture:execute --count 1 postgres://owner:****@db/app')
    expect(output).not.toContain('fixture-uri-password')
  })
})
