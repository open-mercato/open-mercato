import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { Module } from '@open-mercato/shared/modules/registry'
import {
  emitCreatedEnvNotice,
  registerCliModules,
  getCliModules,
  hasCliModules,
  isHelpRequest,
  padByCodePointWidth,
  resolveEnvBootstrapOptions,
  run,
} from '../mercato'
import { pathIncludes } from '../lib/__tests__/path-helpers'

type MockChildAutoExit = { code: number | null; signal?: NodeJS.Signals | null } | undefined
type MockChildSpawnRouter = (args: string[]) => MockChildAutoExit
type MockChildKillExitCodeRouter = (args: string[]) => number | undefined

function buildMockChildProcessModule(
  routeAutoExit: MockChildSpawnRouter,
  routeKillExitCode: MockChildKillExitCodeRouter = () => undefined,
) {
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
      const handledExitCode = routeKillExitCode(spawnargs.slice(1))
      if (typeof handledExitCode === 'number') {
        child.exitCode = handledExitCode
        queueMicrotask(() => {
          child.emit('exit', handledExitCode, null)
        })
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

const nextExitsWithCodeWhenKilled = (exitCode: number): MockChildKillExitCodeRouter => (args) =>
  pathIncludes(args[0] ?? '', 'next/dist/bin/next') ? exitCode : undefined

async function runServerAndSendSignal(
  mercato: typeof import('../mercato'),
  command: 'start' | 'dev',
  signal: 'SIGINT' | 'SIGTERM',
): Promise<number> {
  const listenersBefore = new Set(process.listeners(signal))
  try {
    const pending = mercato.run(['node', 'mercato', 'server', command])
    const { spawn } = await import('child_process')
    const nextSpawned = () => (spawn as jest.Mock).mock.calls.some((call) =>
      pathIncludes(call[1]?.[0] ?? '', 'next/dist/bin/next') && call[1]?.includes(command),
    )
    for (let attempt = 0; attempt < 1000 && !nextSpawned(); attempt += 1) {
      await new Promise((resolve) => setImmediate(resolve))
    }
    expect(nextSpawned()).toBe(true)
    for (let attempt = 0; attempt < 20; attempt += 1) {
      await new Promise((resolve) => setImmediate(resolve))
    }
    process.emit(signal, signal)
    return await pending
  } finally {
    for (const listener of process.listeners(signal)) {
      if (!listenersBefore.has(listener)) process.removeListener(signal, listener)
    }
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

function mockServerFileSystem(extra: Record<string, unknown> = {}) {
  jest.doMock('node:fs', () => {
    const actual = jest.requireActual('node:fs')
    return {
      ...actual,
      existsSync: jest.fn((candidate: string) =>
        pathIncludes(candidate, 'next/dist/bin/next') || pathIncludes(candidate, '@open-mercato/cli/bin/mercato'),
      ),
      ...extra,
    }
  })
}

function mockDevServerEnvironment() {
  mockServerFileSystem({ unlinkSync: jest.fn() })
  jest.doMock('../lib/generators', () => ({
    generateModulePackageSources: jest.fn().mockResolvedValue(undefined),
    generateWebResearchAdapters: jest.fn().mockResolvedValue(undefined),
    generateCacheProviders: jest.fn().mockResolvedValue(undefined),
    generateKmsDrivers: jest.fn().mockResolvedValue(undefined),
    generateOcrProviders: jest.fn().mockResolvedValue(undefined),
    generateQueueProviders: jest.fn().mockResolvedValue(undefined),
    generateBackupStorageProviders: jest.fn().mockResolvedValue(undefined),
    generateStorageProviders: jest.fn().mockResolvedValue(undefined),
    generateSearchTokenProviders: jest.fn().mockResolvedValue(undefined),
    generateSchedulerProviders: jest.fn().mockResolvedValue(undefined),
    generateRateLimitAdmissionProviders: jest.fn().mockResolvedValue(undefined),
    generateRateLimitProviders: jest.fn().mockResolvedValue(undefined),
    generateEventTransportProviders: jest.fn().mockResolvedValue(undefined),
    generateVectorProviders: jest.fn().mockResolvedValue(undefined),
    generateFulltextProviders: jest.fn().mockResolvedValue(undefined),
  }))
  jest.doMock('../lib/resolver', () => ({
    resolveEnvironment: () => ({ appDir: '/tmp/test-app', rootDir: '/tmp/test-root' }),
    createResolver: () => ({}),
  }))
}

function mockStartServerEnvironment() {
  mockServerFileSystem()
  jest.doMock('../lib/resolver', () => ({
    resolveEnvironment: () => ({ appDir: '/tmp/test-app', rootDir: '/tmp/test-root' }),
  }))
  jest.doMock('../lib/server-start-lock', () => ({
    acquireServerStartLock: jest.fn(() => ({ release: jest.fn() })),
  }))
}

function registerShutdownExitCodeTests(command: 'start' | 'dev', mockEnvironment: () => void) {
  it.each([
    ['SIGTERM', 143],
    ['SIGINT', 130],
  ] as const)('exits cleanly when Next.js handles %s itself and exits with code %i during shutdown', async (signal, nextExitCode) => {
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation()
    const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation()
    mockEnvironment()
    jest.doMock('child_process', () =>
      buildMockChildProcessModule(() => undefined, nextExitsWithCodeWhenKilled(nextExitCode)),
    )

    const mercato = await import('../mercato')
    mercato.registerCliModules([eventsWorkerFixture as Module])
    const exitCode = await runServerAndSendSignal(mercato, command, signal)

    expect(exitCode).toBe(0)
    expect(consoleErrorSpy).not.toHaveBeenCalled()
    const { spawn } = await import('child_process')
    const spawnMock = spawn as jest.Mock
    const nextChild = spawnMock.mock.results.find((_result, index) =>
      pathIncludes(spawnMock.mock.calls[index][1]?.[0] ?? '', 'next/dist/bin/next'),
    )?.value
    expect(nextChild?.exitCode).toBe(nextExitCode)

    consoleErrorSpy.mockRestore()
    consoleLogSpy.mockRestore()
  })

  it('still fails when Next.js exits with code 143 without a shutdown request', async () => {
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation()
    const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation()
    process.env.AUTO_SPAWN_WORKERS = 'false'
    mockEnvironment()
    jest.doMock('child_process', () =>
      buildMockChildProcessModule((args) =>
        pathIncludes(args[0] ?? '', 'next/dist/bin/next') ? { code: 143 } : undefined,
      ),
    )

    const mercato = await import('../mercato')
    const exitCode = await mercato.run(['node', 'mercato', 'server', command])

    expect(exitCode).toBe(1)
    expect(consoleErrorSpy).toHaveBeenCalledWith(expect.stringContaining('exited unexpectedly with exit code 143.'))

    consoleErrorSpy.mockRestore()
    consoleLogSpy.mockRestore()
  })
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

  it('keeps stdout to the command output alone for a --json module command', async () => {
    const payload = '{"tenantId":"t-1"}'
    const setup = jest.fn(async () => {
      console.log(payload)
    })
    registerCliModules([{ id: 'auth', cli: [{ command: 'setup', run: setup }] } as Module])
    const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation()
    const previousQuiet = process.env.OM_CLI_QUIET
    delete process.env.OM_CLI_QUIET
    try {
      expect(await run(['node', 'mercato', 'auth', 'setup', '--orgName', 'Acme', '--json'])).toBe(0)
      expect(consoleLogSpy.mock.calls.map((call) => call.map(String).join(' '))).toEqual([payload])

      consoleLogSpy.mockClear()
      expect(await run(['node', 'mercato', 'auth', 'setup', '--orgName', 'Acme'])).toBe(0)
      const output = consoleLogSpy.mock.calls.flat().map(String).join('\n')
      expect(output).toContain('Open Mercato CLI')
      expect(output).toContain('Running auth:setup')
      expect(output).toContain('Done in')
    } finally {
      if (previousQuiet === undefined) delete process.env.OM_CLI_QUIET
      else process.env.OM_CLI_QUIET = previousQuiet
      consoleLogSpy.mockRestore()
    }
  })
})

describe('--help never triggers side effects (issue #5581)', () => {
  beforeEach(() => {
    jest.restoreAllMocks()
  })

  describe('isHelpRequest', () => {
    it('matches the long and short help flags in any position', () => {
      expect(isHelpRequest(['db', 'generate', '--help'])).toBe(true)
      expect(isHelpRequest(['-h'])).toBe(true)
    })

    it('does not match arguments that merely contain the flag text', () => {
      expect(isHelpRequest(['db', 'generate'])).toBe(false)
      expect(isHelpRequest(['--help-me'])).toBe(false)
      expect(isHelpRequest(['--no-help'])).toBe(false)
      expect(isHelpRequest([])).toBe(false)
    })
  })

  describe('resolveEnvBootstrapOptions', () => {
    it('does not create .env when diagnosing Documents collaboration', () => {
      expect(resolveEnvBootstrapOptions(['documents', 'doctor'])).toEqual({ createIfMissing: false, quiet: true })
    })

    it('refuses to create .env from .env.example for a help invocation', () => {
      expect(resolveEnvBootstrapOptions(['db', 'generate', '--help'])).toEqual({
        createIfMissing: false,
        quiet: true,
      })
      expect(resolveEnvBootstrapOptions(['-h'])).toEqual({ createIfMissing: false, quiet: true })
    })

    it('still creates .env for a real command invocation', () => {
      expect(resolveEnvBootstrapOptions(['db', 'generate'])).toEqual({
        createIfMissing: true,
        quiet: false,
      })
    })

    it.each(['--quiet', '-q'])('silences generation environment loading for %s only', (flag) => {
      expect(resolveEnvBootstrapOptions(['generate', 'all', flag])).toEqual({
        createIfMissing: true,
        quiet: true,
      })
      expect(resolveEnvBootstrapOptions(['db', 'generate', flag])).toEqual({
        createIfMissing: true,
        quiet: false,
      })
      expect(resolveEnvBootstrapOptions(['generate', 'all']).quiet).toBe(false)
    })

    it('keeps module search and module info read-only and quiet, so --json output parses', () => {
      expect(resolveEnvBootstrapOptions(['module', 'search', 'ksef', '--json'])).toEqual({
        createIfMissing: false,
        quiet: true,
      })
      expect(resolveEnvBootstrapOptions(['module', 'search', 'ksef'])).toEqual({
        createIfMissing: false,
        quiet: true,
      })
      expect(resolveEnvBootstrapOptions(['module', 'info', '@open-mercato/webhooks'])).toEqual({
        createIfMissing: false,
        quiet: true,
      })
      // module add changes the app: it may still create .env, and prints as before
      expect(resolveEnvBootstrapOptions(['module', 'add', '@open-mercato/webhooks'])).toEqual({
        createIfMissing: true,
        quiet: false,
      })
    })

    it('silences the dotenv line for any --json invocation', () => {
      expect(resolveEnvBootstrapOptions(['db', 'status', '--json'])).toEqual({
        createIfMissing: true,
        quiet: true,
      })
    })

    it('keeps the pre-existing deploy and telemetry opt-outs', () => {
      expect(resolveEnvBootstrapOptions(['deploy', 'railway'])).toEqual({
        createIfMissing: false,
        quiet: true,
      })
      expect(resolveEnvBootstrapOptions(['telemetry', 'init'])).toEqual({
        createIfMissing: false,
        quiet: true,
      })
    })

    it('never creates .env for the file-only theme command', () => {
      expect(resolveEnvBootstrapOptions(['theme', 'init', '--primary', '#0c71c6'])).toEqual({
        createIfMissing: false,
        quiet: true,
      })
    })

    it('keeps dotenv quiet for detached test:ephemeral and stop commands while preserving foreground output', () => {
      expect(resolveEnvBootstrapOptions(['test:ephemeral', '--detach'])).toEqual({
        createIfMissing: true,
        quiet: true,
      })
      expect(resolveEnvBootstrapOptions(['test:ephemeral:stop'])).toEqual({
        createIfMissing: false,
        quiet: true,
      })
      expect(resolveEnvBootstrapOptions(['test:ephemeral', 'stop'])).toEqual({
        createIfMissing: false,
        quiet: true,
      })
      expect(resolveEnvBootstrapOptions(['test', 'ephemeral', '--detach'])).toEqual({
        createIfMissing: true,
        quiet: true,
      })
      expect(resolveEnvBootstrapOptions(['test', 'ephemeral', 'stop'])).toEqual({
        createIfMissing: false,
        quiet: true,
      })
      expect(resolveEnvBootstrapOptions(['test', 'ephemeral:stop'])).toEqual({
        createIfMissing: false,
        quiet: true,
      })
      expect(resolveEnvBootstrapOptions(['test:ephemeral'])).toEqual({
        createIfMissing: true,
        quiet: false,
      })
    })

    it('writes the created .env notice to stderr when quiet so machine-readable stdout stays clean', () => {
      const logSpy = jest.spyOn(console, 'log').mockImplementation()
      const errorSpy = jest.spyOn(console, 'error').mockImplementation()
      try {
        emitCreatedEnvNotice('/tmp/worktree/apps/mercato/.env', { quiet: true })
        expect(logSpy).not.toHaveBeenCalled()
        expect(errorSpy).toHaveBeenCalledWith('⚠️  No .env was found, so one was created from .env.example.')

        logSpy.mockClear()
        errorSpy.mockClear()

        emitCreatedEnvNotice('/tmp/worktree/apps/mercato/.env', { quiet: false })
        expect(errorSpy).not.toHaveBeenCalled()
        expect(logSpy).toHaveBeenCalledWith('⚠️  No .env was found, so one was created from .env.example.')
      } finally {
        logSpy.mockRestore()
        errorSpy.mockRestore()
      }
    })
  })

  describe('dispatcher help branch', () => {
    it('prints usage instead of running db:generate when --help is passed', async () => {
      const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation()
      const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation()
      const dbGenerate = jest.fn()

      registerCliModules([
        {
          id: 'db',
          cli: [{ command: 'generate', help: 'Writes migrations. Applies nothing.', run: dbGenerate }],
        } as any,
      ])

      const exitCode = await run(['node', 'mercato', 'db', 'generate', '--help'])

      expect(exitCode).toBe(0)
      expect(dbGenerate).not.toHaveBeenCalled()
      const printed = consoleLogSpy.mock.calls.map((call) => String(call[0])).join('\n')
      expect(printed).toContain('mercato db generate [args]')
      expect(printed).toContain('Writes migrations. Applies nothing.')

      consoleLogSpy.mockRestore()
      consoleErrorSpy.mockRestore()
    })

    it('prints usage instead of running db:migrate when -h is passed', async () => {
      const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation()
      const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation()
      const dbMigrate = jest.fn()

      registerCliModules([
        { id: 'db', cli: [{ command: 'migrate', run: dbMigrate }] } as any,
      ])

      const exitCode = await run(['node', 'mercato', 'db', 'migrate', '-h'])

      expect(exitCode).toBe(0)
      expect(dbMigrate).not.toHaveBeenCalled()

      consoleLogSpy.mockRestore()
      consoleErrorSpy.mockRestore()
    })

    it('states that greenfield requires --yes and never resets on --help', async () => {
      const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation()
      const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation()
      registerCliModules([])

      const exitCode = await run(['node', 'mercato', 'db', 'greenfield', '--yes', '--help'])

      expect(exitCode).toBe(0)
      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('requires --yes (-y) to proceed'))
      expect(consoleLogSpy).not.toHaveBeenCalledWith(expect.stringContaining('Database reset target'))

      consoleLogSpy.mockRestore()
      consoleErrorSpy.mockRestore()
    })

    it('forwards both greenfield approval flags and requires one to be present', async () => {
      jest.spyOn(console, 'log').mockImplementation()
      registerCliModules([])
      const resolver = {}
      const dbGreenfield = jest.fn().mockResolvedValue(undefined)
      jest.doMock('../lib/resolver', () => ({ createResolver: () => resolver }))
      jest.doMock('../lib/db', () => ({ dbGreenfield }))
      try {
        await expect(run(['node', 'mercato', 'db', 'greenfield'])).resolves.toBe(0)
        await expect(run(['node', 'mercato', 'db', 'greenfield', '--yes'])).resolves.toBe(0)
        await expect(run(['node', 'mercato', 'db', 'greenfield', '-y'])).resolves.toBe(0)
        expect(dbGreenfield.mock.calls).toEqual([
          [resolver, { yes: false }],
          [resolver, { yes: true }],
          [resolver, { yes: true }],
        ])
      } finally {
        jest.dontMock('../lib/resolver')
        jest.dontMock('../lib/db')
      }
    })

    it('forwards --help to commands that declare handlesHelp', async () => {
      const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation()
      const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation()
      const deploy = jest.fn()

      registerCliModules([
        { id: 'deploy', cli: [{ command: 'railway', handlesHelp: true, run: deploy }] } as any,
      ])

      const exitCode = await run(['node', 'mercato', 'deploy', 'railway', '--help'])

      expect(exitCode).toBe(0)
      expect(deploy).toHaveBeenCalledWith(['--help'])

      consoleLogSpy.mockRestore()
      consoleErrorSpy.mockRestore()
    })

    it('lists module search and info in the module command help', async () => {
      const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation()

      const exitCode = await run(['node', 'mercato', 'module', '--help'])

      expect(exitCode).toBe(0)
      const printed = consoleLogSpy.mock.calls.map((call) => String(call[0])).join('\n')
      expect(printed).toContain('yarn mercato module search [<query>]')
      expect(printed).toContain('yarn mercato module info <package-or-module-id> [--json]')

      consoleLogSpy.mockRestore()
    })

    it('routes module search without a query to its usage, before any network call', async () => {
      const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation()
      const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation()

      const searchExit = await run(['node', 'mercato', 'module', 'search'])
      const infoExit = await run(['node', 'mercato', 'module', 'info'])

      expect(searchExit).toBe(1)
      expect(infoExit).toBe(1)
      const printed = consoleErrorSpy.mock.calls.map((call) => String(call[0])).join('\n')
      expect(printed).toContain('Usage: yarn mercato module search [<query>]')
      expect(printed).toContain('Usage: yarn mercato module info <package-or-module-id> [--json]')

      consoleLogSpy.mockRestore()
      consoleErrorSpy.mockRestore()
    })

    it('lists the module commands when the help flag sits in the command slot', async () => {
      const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation()
      const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation()
      const dbGenerate = jest.fn()

      registerCliModules([
        {
          id: 'db',
          cli: [
            { command: 'generate', run: dbGenerate },
            { command: 'migrate', run: jest.fn() },
          ],
        } as any,
      ])

      const exitCode = await run(['node', 'mercato', 'db', '--help'])

      expect(exitCode).toBe(0)
      expect(dbGenerate).not.toHaveBeenCalled()
      expect(consoleErrorSpy).not.toHaveBeenCalled()
      const printed = consoleLogSpy.mock.calls.map((call) => String(call[0])).join('\n')
      expect(printed).toContain('Commands for "db": generate, migrate')

      consoleLogSpy.mockRestore()
      consoleErrorSpy.mockRestore()
    })

    it('lets a self-documenting command print its own subcommand help', async () => {
      const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation()
      const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation()
      // Mirrors packages/core/src/modules/configs/cli.ts, whose `cache` command routes
      // --help to its own printCacheHelp() rather than to the dispatcher's generic usage.
      const cache = jest.fn((rest: string[]) => {
        if (rest[0] === '--help') console.log('configs cache: stats | purge | structural')
      })

      registerCliModules([
        { id: 'configs', cli: [{ command: 'cache', handlesHelp: true, run: cache }] } as any,
      ])

      const exitCode = await run(['node', 'mercato', 'configs', 'cache', '--help'])

      expect(exitCode).toBe(0)
      expect(cache).toHaveBeenCalledWith(['--help'])
      const printed = consoleLogSpy.mock.calls.map((call) => String(call[0])).join('\n')
      expect(printed).toContain('configs cache: stats | purge | structural')
      expect(printed).not.toContain('Usage: ✨ mercato configs cache [args]')

      consoleLogSpy.mockRestore()
      consoleErrorSpy.mockRestore()
    })

    it('prints usage instead of executing configs restore-defaults when --help is passed', async () => {
      const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation()
      const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation()
      const restoreDefaults = jest.fn()

      registerCliModules([
        {
          id: 'configs',
          cli: [{ command: 'restore-defaults', run: restoreDefaults }],
        } as any,
      ])

      const exitCode = await run(['node', 'mercato', 'configs', 'restore-defaults', '--help'])

      expect(exitCode).toBe(0)
      expect(restoreDefaults).not.toHaveBeenCalled()
      const printed = consoleLogSpy.mock.calls.map((call) => String(call[0])).join('\n')
      expect(printed).toContain('mercato configs restore-defaults [args]')

      consoleLogSpy.mockRestore()
      consoleErrorSpy.mockRestore()
    })

    it('still runs the command when no help flag is present', async () => {
      const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation()
      const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation()
      const dbGenerate = jest.fn()

      registerCliModules([
        { id: 'db', cli: [{ command: 'generate', run: dbGenerate }] } as any,
      ])

      const exitCode = await run(['node', 'mercato', 'db', 'generate'])

      expect(exitCode).toBe(0)
      expect(dbGenerate).toHaveBeenCalled()

      consoleLogSpy.mockRestore()
      consoleErrorSpy.mockRestore()
    })
  })

  describe('command aliases', () => {
    it.each([
      { input: ['test:integration', '--filter', 'sales'], moduleId: 'test', command: 'integration', args: ['--filter', 'sales'] },
      { input: ['test', 'integration', '--filter', 'sales'], moduleId: 'test', command: 'integration', args: ['--filter', 'sales'] },
      { input: ['test:ephemeral', '--detach'], moduleId: 'test', command: 'ephemeral', args: ['--detach'] },
      { input: ['test:ephemeral', 'stop', 'workspace'], moduleId: 'test', command: 'ephemeral:stop', args: ['workspace'] },
      { input: ['test', 'ephemeral', 'stop', 'workspace'], moduleId: 'test', command: 'ephemeral:stop', args: ['workspace'] },
      { input: ['test:ephemeral:stop', 'workspace'], moduleId: 'test', command: 'ephemeral:stop', args: ['workspace'] },
      { input: ['test:integration:interactive', '--module', 'cart'], moduleId: 'test', command: 'interactive', args: ['--module', 'cart'] },
      { input: ['test:integration:coverage', '--json'], moduleId: 'test', command: 'coverage', args: ['--json'] },
      { input: ['test:integration:spec-coverage', '--json'], moduleId: 'test', command: 'spec-coverage', args: ['--json'] },
      { input: ['reindex', '--purgeFirst'], moduleId: 'query_index', command: 'reindex', args: ['--purgeFirst'] },
      { input: ['generate'], moduleId: 'generate', command: 'all', args: [] },
    ])('dispatches $input to $moduleId $command', async ({ input, moduleId, command, args }) => {
      const registeredModules = [...getCliModules()]
      const runCommand = jest.fn()
      const consoleLog = jest.spyOn(console, 'log').mockImplementation()
      try {
        registerCliModules([{ id: moduleId, cli: [{ command, run: runCommand }] }])

        await expect(run(['node', 'mercato', ...input])).resolves.toBe(0)
        expect(runCommand).toHaveBeenCalledTimes(1)
        expect(runCommand).toHaveBeenCalledWith(args)
      } finally {
        registerCliModules(registeredModules)
        consoleLog.mockRestore()
      }
    })
  })

  describe('top-level command help', () => {
    it('prints usage instead of initializing the app when init --help is passed', async () => {
      const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation()
      const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation()

      const exitCode = await run(['node', 'mercato', 'init', '--help'])

      expect(exitCode).toBe(0)
      const printed = consoleLogSpy.mock.calls.map((call) => String(call[0])).join('\n')
      expect(printed).toContain('Usage: mercato init')
      expect(printed).toContain('--skip-if-initialized')
      expect(printed).toContain('non-terminal approval is deprecated during 0.12.x')

      consoleLogSpy.mockRestore()
      consoleErrorSpy.mockRestore()
    })

    it('prints usage instead of seeding when seed:defaults --help is passed', async () => {
      const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation()
      const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation()

      const exitCode = await run(['node', 'mercato', 'seed:defaults', '--help'])

      expect(exitCode).toBe(0)
      const printed = consoleLogSpy.mock.calls.map((call) => String(call[0])).join('\n')
      expect(printed).toContain('Usage: mercato seed:defaults')

      consoleLogSpy.mockRestore()
      consoleErrorSpy.mockRestore()
    })

    it('reports that maintenance requires Enterprise and leaves global help available', async () => {
      const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation()
      const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation()
      try {
        registerCliModules([])
        expect(await run(['node', 'mercato', '--help'])).toBe(0)
        expect(await run(['node', 'mercato', 'maintenance', 'status'])).toBe(1)
        expect(consoleErrorSpy).toHaveBeenCalledWith(expect.stringContaining('OM_ENABLE_ENTERPRISE_MODULES=true'))
      } finally {
        consoleLogSpy.mockRestore()
        consoleErrorSpy.mockRestore()
      }
    })

    it.each(['constructor', 'toString', 'valueOf', 'hasOwnProperty', '__proto__'])(
      'reports %s as an unknown module instead of matching an inherited prototype key',
      async (inheritedKey) => {
        const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation()
        const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation()

        registerCliModules([
          { id: 'db', cli: [{ command: 'generate', run: jest.fn() }] } as any,
        ])

        const exitCode = await run(['node', 'mercato', inheritedKey, '--help'])

        expect(exitCode).toBe(1)
        const errors = consoleErrorSpy.mock.calls.map((call) => String(call[0])).join('\n')
        expect(errors).toContain(`Module not found: "${inheritedKey}"`)

        consoleLogSpy.mockRestore()
        consoleErrorSpy.mockRestore()
      },
    )
  })
})

describe('db command failure output', () => {
  const originalDatabaseUrl = process.env.DATABASE_URL

  it('refuses opt-in migration if bootstrap did not register the database runtime', async () => {
    const originalTenantRls = process.env.OM_TENANT_RLS
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation()
    const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation()
    try {
      registerCliModules([])
      process.env.OM_TENANT_RLS = 'on'

      const exitCode = await run(['node', 'mercato', 'db', 'migrate'])

      expect(exitCode).toBe(1)
      expect(consoleErrorSpy).toHaveBeenCalledWith(expect.stringContaining('Tenant boundaries were requested but are not registered.'))
    } finally {
      if (originalTenantRls === undefined) delete process.env.OM_TENANT_RLS
      else process.env.OM_TENANT_RLS = originalTenantRls
      consoleErrorSpy.mockRestore()
      consoleLogSpy.mockRestore()
    }
  })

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

describe('service commands refuse production without a tenant encryption key (#10176)', () => {
  const keyEnvNames = [
    'NODE_ENV',
    'TENANT_DATA_ENCRYPTION',
    'TENANT_DATA_ENCRYPTION_KEY',
    'TENANT_DATA_ENCRYPTION_FALLBACK_KEY',
    'VAULT_ADDR',
    'VAULT_TOKEN',
    'VAULT_TOKEN_FILE',
    'OM_KMS_DRIVER',
    'NEXT_PHASE',
    'OM_DEV_SERVER_CHILD',
  ] as const
  const savedValues = new Map<string, string | undefined>()
  let consoleErrorSpy: jest.SpyInstance
  let consoleLogSpy: jest.SpyInstance

  beforeEach(() => {
    jest.restoreAllMocks()
    for (const name of keyEnvNames) {
      savedValues.set(name, process.env[name])
      delete process.env[name]
    }
    consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation()
    consoleLogSpy = jest.spyOn(console, 'log').mockImplementation()
  })

  afterEach(() => {
    for (const [name, value] of savedValues) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    consoleErrorSpy.mockRestore()
    consoleLogSpy.mockRestore()
  })

  function registerServiceCommands() {
    const worker = jest.fn().mockResolvedValue(undefined)
    const scheduler = jest.fn().mockResolvedValue(undefined)
    registerCliModules([
      { id: 'queue', cli: [{ command: 'worker', run: worker }] } as Module,
      { id: 'scheduler', cli: [{ command: 'start', run: scheduler }] } as Module,
    ])
    return { worker, scheduler }
  }

  it.each([
    ['queue', 'worker', 'events'],
    ['scheduler', 'start', ''],
  ])('exits 1 from %s %s before running when production has no key or Vault', async (modName, cmdName, arg) => {
    const commands = registerServiceCommands()
    ;(process.env as Record<string, string | undefined>).NODE_ENV = 'production'

    const exitCode = await run(['node', 'mercato', modName, cmdName, ...(arg ? [arg] : [])])

    expect(exitCode).toBe(1)
    expect(commands.worker).not.toHaveBeenCalled()
    expect(commands.scheduler).not.toHaveBeenCalled()
    const errors = consoleErrorSpy.mock.calls.flat().map(String).join('\n')
    expect(errors).toContain('TENANT_DATA_ENCRYPTION_KEY')
    expect(errors).toContain('VAULT_ADDR')
    expect(errors).toContain('TENANT_DATA_ENCRYPTION=no')
  })

  it('starts the worker in production when a tenant key is configured', async () => {
    const commands = registerServiceCommands()
    ;(process.env as Record<string, string | undefined>).NODE_ENV = 'production'
    process.env.TENANT_DATA_ENCRYPTION_KEY = 'cli-test-tenant-key'

    expect(await run(['node', 'mercato', 'queue', 'worker', 'events'])).toBe(0)
    expect(commands.worker).toHaveBeenCalledTimes(1)
  })

  it('starts the worker in production when encryption is explicitly off', async () => {
    const commands = registerServiceCommands()
    ;(process.env as Record<string, string | undefined>).NODE_ENV = 'production'
    process.env.TENANT_DATA_ENCRYPTION = 'no'

    expect(await run(['node', 'mercato', 'queue', 'worker', 'events'])).toBe(0)
    expect(commands.worker).toHaveBeenCalledTimes(1)
  })

  it('keeps starting the worker outside production without a key', async () => {
    const commands = registerServiceCommands()
    ;(process.env as Record<string, string | undefined>).NODE_ENV = 'development'

    expect(await run(['node', 'mercato', 'queue', 'worker', 'events'])).toBe(0)
    expect(commands.worker).toHaveBeenCalledTimes(1)
  })

  it('keeps starting production-mode workers spawned by mercato server dev', async () => {
    const commands = registerServiceCommands()
    ;(process.env as Record<string, string | undefined>).NODE_ENV = 'production'
    process.env.OM_DEV_SERVER_CHILD = String(process.ppid)

    expect(await run(['node', 'mercato', 'queue', 'worker', 'events'])).toBe(0)
    expect(commands.worker).toHaveBeenCalledTimes(1)
  })

  it('refuses a production worker whose dev marker was copied from another environment', async () => {
    const commands = registerServiceCommands()
    ;(process.env as Record<string, string | undefined>).NODE_ENV = 'production'
    process.env.OM_DEV_SERVER_CHILD = '1'

    expect(await run(['node', 'mercato', 'queue', 'worker', 'events'])).toBe(1)
    expect(commands.worker).not.toHaveBeenCalled()
  })
})

describe('module command exit signal propagation', () => {
  let consoleErrorSpy: jest.SpyInstance
  let consoleLogSpy: jest.SpyInstance

  beforeEach(() => {
    jest.restoreAllMocks()
    consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation()
    consoleLogSpy = jest.spyOn(console, 'log').mockImplementation()
  })

  afterEach(() => {
    consoleErrorSpy.mockRestore()
    consoleLogSpy.mockRestore()
    process.exitCode = undefined
  })

  it('propagates a non-zero process.exitCode set by a command that does not throw', async () => {
    registerCliModules([
      {
        id: 'reporting',
        cli: [{
          command: 'export',
          run: jest.fn().mockImplementation(async () => {
            process.exitCode = 1
          }),
        }],
      } as any,
    ])

    const exitCode = await run(['node', 'mercato', 'reporting', 'export'])

    expect(exitCode).toBe(1)
  })

  it('preserves the exact exit code a command signals rather than collapsing it to 1', async () => {
    registerCliModules([
      {
        id: 'reporting',
        cli: [{
          command: 'export',
          run: jest.fn().mockImplementation(async () => {
            process.exitCode = 42
          }),
        }],
      } as any,
    ])

    const exitCode = await run(['node', 'mercato', 'reporting', 'export'])

    expect(exitCode).toBe(42)
  })

  it('returns 0 for a command that completes without signalling a failure', async () => {
    registerCliModules([
      {
        id: 'reporting',
        cli: [{ command: 'export', run: jest.fn().mockResolvedValue(undefined) }],
      } as any,
    ])

    const exitCode = await run(['node', 'mercato', 'reporting', 'export'])

    expect(exitCode).toBe(0)
  })

  it('ignores a non-zero process.exitCode inherited from before the command ran', async () => {
    process.exitCode = 7

    registerCliModules([
      {
        id: 'reporting',
        cli: [{ command: 'export', run: jest.fn().mockResolvedValue(undefined) }],
      } as any,
    ])

    const exitCode = await run(['node', 'mercato', 'reporting', 'export'])

    expect(exitCode).toBe(0)
    expect(process.exitCode).toBe(7)
  })

  it('still reports 1 when a command throws, regardless of process.exitCode', async () => {
    process.exitCode = 7

    registerCliModules([
      {
        id: 'reporting',
        cli: [{
          command: 'export',
          run: jest.fn().mockImplementation(async () => {
            process.exitCode = 3
            throw new Error('export failed')
          }),
        }],
      } as any,
    ])

    const exitCode = await run(['node', 'mercato', 'reporting', 'export'])

    expect(exitCode).toBe(1)
    expect(process.exitCode).toBe(7)
  })
})

function initDatabaseQuery(rows: Array<Record<string, string>>) {
  return jest.fn(async (sql: string) =>
    sql.includes('pg_try_advisory_lock') ? { rowCount: 1, rows: [{ locked: true }] } : { rowCount: 1, rows })
}

describe('init command failure output', () => {
  const originalInitEnvironment = { ...process.env }

  beforeEach(() => {
    jest.restoreAllMocks()
    jest.resetModules()
    process.env = {
      ...originalInitEnvironment,
      DATABASE_URL: 'postgres://postgres:secret@127.0.0.1:5432/open_mercato',
      TENANT_DATA_ENCRYPTION_FALLBACK_KEY: 'init-test-fallback-key',
    }
  })

  afterEach(() => {
    process.env = { ...originalInitEnvironment }
    jest.dontMock('child_process')
    jest.dontMock('pg')
    jest.dontMock('../lib/db')
    jest.dontMock('../lib/generators')
    jest.dontMock('../lib/resolver')
    jest.dontMock('@open-mercato/shared/lib/bootstrap/dynamicLoader')
    jest.resetModules()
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
      generateModuleInstrumentation: jest.fn().mockResolvedValue(undefined),
      generateModulePackageSources: jest.fn().mockResolvedValue(undefined),
      generateWebResearchAdapters: jest.fn().mockResolvedValue(undefined),
      generateCacheProviders: jest.fn().mockResolvedValue(undefined),
      generateKmsDrivers: jest.fn().mockResolvedValue(undefined),
      generateOcrProviders: jest.fn().mockResolvedValue(undefined),
      generateQueueProviders: jest.fn().mockResolvedValue(undefined),
    generateBackupStorageProviders: jest.fn().mockResolvedValue(undefined),
    generateStorageProviders: jest.fn().mockResolvedValue(undefined),
    generateSearchTokenProviders: jest.fn().mockResolvedValue(undefined),
    generateSchedulerProviders: jest.fn().mockResolvedValue(undefined),
    generateRateLimitAdmissionProviders: jest.fn().mockResolvedValue(undefined),
    generateRateLimitProviders: jest.fn().mockResolvedValue(undefined),
    generateEventTransportProviders: jest.fn().mockResolvedValue(undefined),
    generateVectorProviders: jest.fn().mockResolvedValue(undefined),
    generateFulltextProviders: jest.fn().mockResolvedValue(undefined),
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
      generateModuleInstrumentation: jest.fn().mockResolvedValue(undefined),
      generateModulePackageSources: jest.fn().mockResolvedValue(undefined),
      generateWebResearchAdapters: jest.fn().mockResolvedValue(undefined),
      generateCacheProviders: jest.fn().mockResolvedValue(undefined),
      generateKmsDrivers: jest.fn().mockResolvedValue(undefined),
      generateOcrProviders: jest.fn().mockResolvedValue(undefined),
      generateQueueProviders: jest.fn().mockResolvedValue(undefined),
    generateBackupStorageProviders: jest.fn().mockResolvedValue(undefined),
    generateStorageProviders: jest.fn().mockResolvedValue(undefined),
    generateSearchTokenProviders: jest.fn().mockResolvedValue(undefined),
    generateSchedulerProviders: jest.fn().mockResolvedValue(undefined),
    generateRateLimitAdmissionProviders: jest.fn().mockResolvedValue(undefined),
    generateRateLimitProviders: jest.fn().mockResolvedValue(undefined),
    generateEventTransportProviders: jest.fn().mockResolvedValue(undefined),
    generateVectorProviders: jest.fn().mockResolvedValue(undefined),
    generateFulltextProviders: jest.fn().mockResolvedValue(undefined),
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

  it.each([
    { configsEnabled: true, expectedRestoreCount: 1, customOwner: false },
    { configsEnabled: false, expectedRestoreCount: 0, customOwner: false },
    { configsEnabled: false, expectedRestoreCount: 0, customOwner: true },
  ])('keeps init successful in a lean preset (Configs: $configsEnabled, custom owner: $customOwner)', async ({
    configsEnabled,
    expectedRestoreCount,
    customOwner,
  }) => {
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation()
    const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation()
    const consoleWarnSpy = jest.spyOn(console, 'warn').mockImplementation()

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
        on: jest.fn(),
        query: initDatabaseQuery([{ org_id: 'org-1', tenant_id: 'tenant-1' }]),
        end: jest.fn().mockResolvedValue(undefined),
      })),
    }))
    jest.doMock('../lib/generators', () => ({
      generateEntityIds: jest.fn().mockResolvedValue(undefined),
      generateModuleRegistries: jest.fn().mockResolvedValue(undefined),
      generateModuleEntities: jest.fn().mockResolvedValue(undefined),
      generateModuleDi: jest.fn().mockResolvedValue(undefined),
      generateModuleInstrumentation: jest.fn().mockResolvedValue(undefined),
      generateModulePackageSources: jest.fn().mockResolvedValue(undefined),
      generateWebResearchAdapters: jest.fn().mockResolvedValue(undefined),
      generateCacheProviders: jest.fn().mockResolvedValue(undefined),
      generateKmsDrivers: jest.fn().mockResolvedValue(undefined),
      generateOcrProviders: jest.fn().mockResolvedValue(undefined),
      generateQueueProviders: jest.fn().mockResolvedValue(undefined),
    generateBackupStorageProviders: jest.fn().mockResolvedValue(undefined),
    generateStorageProviders: jest.fn().mockResolvedValue(undefined),
    generateSearchTokenProviders: jest.fn().mockResolvedValue(undefined),
    generateSchedulerProviders: jest.fn().mockResolvedValue(undefined),
    generateRateLimitAdmissionProviders: jest.fn().mockResolvedValue(undefined),
    generateRateLimitProviders: jest.fn().mockResolvedValue(undefined),
    generateEventTransportProviders: jest.fn().mockResolvedValue(undefined),
    generateVectorProviders: jest.fn().mockResolvedValue(undefined),
    generateFulltextProviders: jest.fn().mockResolvedValue(undefined),
      generateOpenApi: jest.fn().mockResolvedValue(undefined),
    }))
    jest.doMock('../lib/db', () => ({
      dbMigrate: jest.fn().mockResolvedValue(undefined),
    }))
    jest.doMock('../lib/resolver', () => ({
      createResolver: () => ({
        getAppDir: () => '/tmp/test-app',
        isMonorepo: () => false,
      }),
    }))
    jest.doMock('@open-mercato/shared/lib/bootstrap/dynamicLoader', () => ({
      bootstrapFromAppRoot: jest.fn().mockResolvedValue({
        modules: [
          ...(configsEnabled ? [{
            id: 'configs',
            cli: [{ command: 'restore-defaults', run: configsRestoreDefaults }],
          }] : []),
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
    const args = customOwner ? ['--email=owner@example.invalid'] : []
    const exitCode = await mercato.run(['node', 'mercato', 'init', ...args])

    expect(exitCode).toBe(0)
    expect(consoleErrorSpy).not.toHaveBeenCalled()
    const setupWarnings = consoleWarnSpy.mock.calls.filter(([message]) =>
      String(message).includes('OM_INIT_SUPERADMIN_EMAIL'),
    )
    expect(setupWarnings).toHaveLength(customOwner ? 1 : 0)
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
    expect(configsRestoreDefaults).toHaveBeenCalledTimes(expectedRestoreCount)
    expect(authSetup).toHaveBeenCalled()
    if (configsEnabled) {
      expect(configsRestoreDefaults.mock.invocationCallOrder[0]).toBeLessThan(
        authSetup.mock.invocationCallOrder[0],
      )
    }
    expect(queryIndexReindex).toHaveBeenCalledWith(['--force', '--tenant', 'tenant-1'])

    consoleErrorSpy.mockRestore()
    consoleLogSpy.mockRestore()
    consoleWarnSpy.mockRestore()
  })

  it('aborts init with nonzero exit and never runs auth setup when configs restore-defaults fails', async () => {
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation()
    const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation()

    const configsRestoreDefaults = jest.fn().mockRejectedValue(new Error('strict restore rollback'))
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
        on: jest.fn(),
        query: initDatabaseQuery([]),
        end: jest.fn().mockResolvedValue(undefined),
      })),
    }))
    jest.doMock('../lib/generators', () => ({
      generateEntityIds: jest.fn().mockResolvedValue(undefined),
      generateModuleRegistries: jest.fn().mockResolvedValue(undefined),
      generateModuleEntities: jest.fn().mockResolvedValue(undefined),
      generateModuleDi: jest.fn().mockResolvedValue(undefined),
      generateModuleInstrumentation: jest.fn().mockResolvedValue(undefined),
      generateModulePackageSources: jest.fn().mockResolvedValue(undefined),
      generateWebResearchAdapters: jest.fn().mockResolvedValue(undefined),
      generateCacheProviders: jest.fn().mockResolvedValue(undefined),
      generateKmsDrivers: jest.fn().mockResolvedValue(undefined),
      generateOcrProviders: jest.fn().mockResolvedValue(undefined),
      generateQueueProviders: jest.fn().mockResolvedValue(undefined),
    generateBackupStorageProviders: jest.fn().mockResolvedValue(undefined),
    generateStorageProviders: jest.fn().mockResolvedValue(undefined),
    generateSearchTokenProviders: jest.fn().mockResolvedValue(undefined),
    generateSchedulerProviders: jest.fn().mockResolvedValue(undefined),
    generateRateLimitAdmissionProviders: jest.fn().mockResolvedValue(undefined),
    generateRateLimitProviders: jest.fn().mockResolvedValue(undefined),
    generateEventTransportProviders: jest.fn().mockResolvedValue(undefined),
    generateVectorProviders: jest.fn().mockResolvedValue(undefined),
    generateFulltextProviders: jest.fn().mockResolvedValue(undefined),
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

    const mercato = await import('../mercato')
    const exitCode = await mercato.run(['node', 'mercato', 'init'])

    expect(exitCode).toBe(1)
    expect(consoleErrorSpy).toHaveBeenCalledWith('❌ Initialization failed:', 'strict restore rollback')
    expect(configsRestoreDefaults).toHaveBeenCalledTimes(1)
    expect(authSetup).not.toHaveBeenCalled()
    expect(authSeedRoles).not.toHaveBeenCalled()
    expect(entitiesSeedEncryption).not.toHaveBeenCalled()
    expect(queryIndexReindex).not.toHaveBeenCalled()

    consoleErrorSpy.mockRestore()
    consoleLogSpy.mockRestore()
  })

  function mockInitDependencies({
    authSetup,
    databaseQuery = initDatabaseQuery([{ org_id: 'org-1', tenant_id: 'tenant-1' }]),
    restoreDefaults = jest.fn().mockResolvedValue(undefined),
    seedEncryption = jest.fn().mockResolvedValue(undefined),
    extraModules = [],
  }: {
    authSetup: jest.Mock
    databaseQuery?: jest.Mock
    restoreDefaults?: jest.Mock
    seedEncryption?: jest.Mock
    extraModules?: Array<Record<string, unknown>>
  }) {
    jest.doMock('child_process', () => ({
      execSync: jest.fn(),
    }))
    jest.doMock('pg', () => ({
      Client: jest.fn().mockImplementation(() => ({
        connect: jest.fn().mockResolvedValue(undefined),
        on: jest.fn(),
        query: databaseQuery,
        end: jest.fn().mockResolvedValue(undefined),
      })),
    }))
    jest.doMock('../lib/generators', () => ({
      generateEntityIds: jest.fn().mockResolvedValue(undefined),
      generateModuleRegistries: jest.fn().mockResolvedValue(undefined),
      generateModuleEntities: jest.fn().mockResolvedValue(undefined),
      generateModuleDi: jest.fn().mockResolvedValue(undefined),
      generateModuleInstrumentation: jest.fn().mockResolvedValue(undefined),
      generateModulePackageSources: jest.fn().mockResolvedValue(undefined),
      generateWebResearchAdapters: jest.fn().mockResolvedValue(undefined),
      generateCacheProviders: jest.fn().mockResolvedValue(undefined),
      generateKmsDrivers: jest.fn().mockResolvedValue(undefined),
      generateOcrProviders: jest.fn().mockResolvedValue(undefined),
      generateQueueProviders: jest.fn().mockResolvedValue(undefined),
    generateBackupStorageProviders: jest.fn().mockResolvedValue(undefined),
    generateStorageProviders: jest.fn().mockResolvedValue(undefined),
    generateSearchTokenProviders: jest.fn().mockResolvedValue(undefined),
    generateSchedulerProviders: jest.fn().mockResolvedValue(undefined),
    generateRateLimitAdmissionProviders: jest.fn().mockResolvedValue(undefined),
    generateRateLimitProviders: jest.fn().mockResolvedValue(undefined),
    generateEventTransportProviders: jest.fn().mockResolvedValue(undefined),
    generateVectorProviders: jest.fn().mockResolvedValue(undefined),
    generateFulltextProviders: jest.fn().mockResolvedValue(undefined),
      generateOpenApi: jest.fn().mockResolvedValue(undefined),
    }))
    jest.doMock('../lib/db', () => ({
      dbMigrate: jest.fn().mockResolvedValue(undefined),
    }))
    jest.doMock('../lib/resolver', () => ({
      createResolver: () => ({
        getAppDir: () => '/tmp/test-app',
        isMonorepo: () => true,
      }),
    }))
    jest.doMock('@open-mercato/shared/lib/bootstrap/dynamicLoader', () => ({
      bootstrapFromAppRoot: jest.fn().mockResolvedValue({
        modules: [
          {
            id: 'configs',
            cli: [{ command: 'restore-defaults', run: restoreDefaults }],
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
            cli: [{ command: 'seed-encryption', run: seedEncryption }],
          },
          {
            id: 'query_index',
            cli: [{ command: 'reindex', run: jest.fn().mockResolvedValue(undefined) }],
          },
          ...extraModules,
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
    { environment: 'production', fails: false, locale: 'en_US.UTF-8', completionMessage: 'App initialization complete!' },
    { environment: 'development', fails: true, locale: 'en_US.UTF-8', completionMessage: 'App initialization complete!' },
    { environment: 'production', fails: false, locale: 'pl_PL.UTF-8', completionMessage: 'Inicjalizacja aplikacji zakończona!' },
  ])('keeps supplied passwords out of production summaries and development failures (environment: $environment, failure: $fails, locale: $locale)', async ({ environment, fails, locale, completionMessage }) => {
    const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation()
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation()
    process.env.NODE_ENV = environment
    process.env.LC_ALL = locale
    process.env.OM_INTEGRATION_TEST = 'false'
    process.env.NO_COLOR = '1'
    process.env.OM_INIT_SUPERADMIN_PASSWORD = 'Fixture-Owner-937!'
    process.env.OM_INIT_ADMIN_PASSWORD = 'Fixture-Admin-937!'
    process.env.OM_INIT_EMPLOYEE_PASSWORD = 'Fixture-Employee-937!'
    const authSetup = fails
      ? jest.fn().mockRejectedValue(new Error('Setup failed: Fixture-Cli-937! Fixture-Admin-937! Fixture-Employee-937!'))
      : jest.fn().mockResolvedValue(undefined)
    mockInitDependencies({ authSetup })

    const mercato = await import('../mercato')
    const exitCode = await mercato.run(['node', 'mercato', 'init', '--password=Fixture-Cli-937!'])
    const output = [...consoleLogSpy.mock.calls, ...consoleErrorSpy.mock.calls].map((args) => args.join(' ')).join('\n')

    expect(exitCode).toBe(fails ? 1 : 0)
    expect(authSetup).toHaveBeenCalledWith(expect.arrayContaining(['--password', 'Fixture-Cli-937!']))
    for (const secret of ['Fixture-Cli-937!', 'Fixture-Owner-937!', 'Fixture-Admin-937!', 'Fixture-Employee-937!']) {
      expect(output).not.toContain(secret)
    }
    if (fails) {
      expect(output).toContain('Setup failed: **** **** ****')
    } else {
      expect(output).toContain(completionMessage)
      expect(output).toContain('superadmin@acme.com')
      expect(output).toContain('Password:  ****')
    }

    const fileSystem = jest.requireActual<typeof import('node:fs')>('node:fs')
    const os = jest.requireActual<typeof import('node:os')>('node:os')
    const paths = jest.requireActual<typeof import('node:path')>('node:path')
    const { spawnSync } = jest.requireActual<typeof import('node:child_process')>('node:child_process')
    const temporaryDirectory = fileSystem.mkdtempSync(paths.join(os.tmpdir(), 'init-output-'))
    const quotePath = (value: string) => `'${value.replace(/\\/g, '/').replace(/'/g, `'"'"'`)}'`
    const payloadPath = paths.join(temporaryDirectory, 'output.txt')
    fileSystem.writeFileSync(payloadPath, output)
    try {
      const root = paths.resolve(__dirname, '../../../..')
      fileSystem.writeFileSync(paths.join(temporaryDirectory, 'encryption-preflight.mjs'), [
        "import { spawnSync } from 'node:child_process'",
        "const result = spawnSync('sh', ['-lc', process.argv[3]], { stdio: 'inherit', env: process.env })",
        'process.exit(result.status ?? 1)',
      ].join('\n'))
      for (const script of ['docker/scripts/init-or-migrate.sh', 'packages/create-app/template/docker/scripts/init-or-migrate.sh']) {
        const marker = paths.join(temporaryDirectory, script.startsWith('packages/') ? 'template.seeded' : 'starter.seeded')
        const copiedScript = paths.join(temporaryDirectory, `${script.startsWith('packages/') ? 'template-' : 'starter-'}init-or-migrate.sh`)
        fileSystem.copyFileSync(paths.join(root, script), copiedScript)
        const result = spawnSync('sh', [copiedScript.replace(/\\/g, '/')], {
          env: {
            PATH: process.env.PATH,
            HOME: temporaryDirectory,
            INIT_MARKER_FILE: marker.replace(/\\/g, '/'),
            INIT_COMMAND: `cat ${quotePath(payloadPath)}; exit ${exitCode}`,
          },
          encoding: 'utf8',
          timeout: 30_000,
        })
        expect(result.error).toBeUndefined()
        expect(result.status).toBe(exitCode)
        expect(fileSystem.existsSync(marker)).toBe(!fails)
        const containerOutput = `${result.stdout}${result.stderr}`
        for (const secret of ['Fixture-Cli-937!', 'Fixture-Owner-937!', 'Fixture-Admin-937!', 'Fixture-Employee-937!']) {
          expect(containerOutput).not.toContain(secret)
        }
        expect(containerOutput).toContain(fails ? 'Setup failed: **** **** ****' : completionMessage)
      }
    } finally {
      fileSystem.rmSync(temporaryDirectory, { recursive: true, force: true })
    }
  })

  it.each([
    { environment: 'development', integration: 'false', overrides: false },
    { environment: 'development', integration: 'false', overrides: true },
    { environment: 'test', integration: 'false', overrides: true },
    { environment: 'development', integration: 'true', overrides: true },
    { environment: 'test', integration: '1', overrides: false },
  ])('preserves non-production summary credentials outside integration mode ($environment, integration: $integration, overrides: $overrides)', async ({ environment, integration, overrides }) => {
    const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation()
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation()
    process.env.NODE_ENV = environment
    process.env.OM_INTEGRATION_TEST = integration
    process.env.NO_COLOR = '1'
    process.env.LC_ALL = 'en_US.UTF-8'
    delete process.env.OM_INIT_SUPERADMIN_PASSWORD
    delete process.env.OM_INIT_ADMIN_PASSWORD
    delete process.env.OM_INIT_EMPLOYEE_PASSWORD
    delete process.env.OM_INIT_DEV_FALLBACK_PASSWORD
    if (overrides) {
      process.env.OM_INIT_SUPERADMIN_PASSWORD = 'fixture-owner-password'
      process.env.OM_INIT_ADMIN_PASSWORD = 'fixture-admin-password'
      process.env.OM_INIT_EMPLOYEE_PASSWORD = 'fixture-employee-password'
    }
    const authSetup = jest.fn().mockResolvedValue(undefined)
    mockInitDependencies({ authSetup })

    const mercato = await import('../mercato')
    expect(await mercato.run(['node', 'mercato', 'init'])).toBe(0)
    const output = [...consoleLogSpy.mock.calls, ...consoleErrorSpy.mock.calls].map((args) => args.join(' ')).join('\n')
    const expectedPasswords = overrides
      ? ['fixture-owner-password', 'fixture-admin-password', 'fixture-employee-password']
      : ['secret', 'secret', 'secret']
    expect(authSetup).toHaveBeenCalledWith(expect.arrayContaining(['--password', expectedPasswords[0]]))
    expect(output).toContain('superadmin@acme.com')
    expect(output).toContain('admin@acme.com')
    expect(output).toContain('employee@acme.com')
    if (integration === 'false') {
      for (const password of expectedPasswords) expect(output).toContain(`Password:  ${password}`)
    } else {
      expect(output.match(/Password:  \[redacted\]/g)).toHaveLength(3)
      for (const password of expectedPasswords) expect(output).not.toContain(password)
    }
  })

  it.each(['production', ' Production '])('keeps generated production passwords out of initialization output (%s)', async (environment) => {
    const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation()
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation()
    process.env.NODE_ENV = environment
    process.env.OM_INIT_SUPERADMIN_PASSWORD = 'Fixture-Owner-937!'
    process.env.OM_INTEGRATION_TEST = 'false'
    delete process.env.OM_INIT_ADMIN_PASSWORD
    delete process.env.OM_INIT_EMPLOYEE_PASSWORD
    mockInitDependencies({ authSetup: jest.fn().mockResolvedValue(undefined) })

    const mercato = await import('../mercato')
    expect(await mercato.run(['node', 'mercato', 'init'])).toBe(0)
    const output = [...consoleLogSpy.mock.calls, ...consoleErrorSpy.mock.calls].map((args) => args.join(' ')).join('\n')

    expect(process.env.OM_INIT_ADMIN_PASSWORD).toBeTruthy()
    expect(process.env.OM_INIT_EMPLOYEE_PASSWORD).toBeTruthy()
    expect(output).not.toContain(process.env.OM_INIT_ADMIN_PASSWORD)
    expect(output).not.toContain(process.env.OM_INIT_EMPLOYEE_PASSWORD)
    expect(output).not.toContain(process.env.OM_INIT_SUPERADMIN_PASSWORD)
    expect(output).toContain('Password:  ****')
  })

  type InitializationScenario = {
    outcome: string
    staleMarker?: boolean
    lockAvailable?: boolean
    failDefaults?: boolean
    failAuth?: boolean
    failEncryption?: boolean
    exitCodes: [number, number]
    markerCompleted: [boolean | undefined, boolean | undefined]
    calls: { restoreDefaults: number; authSetup: number; seedEncryption: number }
    logs?: string[]
    errors?: string[]
  }

  it.each<InitializationScenario>([
    {
      outcome: 'completed',
      exitCodes: [0, 0],
      markerCompleted: [true, true],
      calls: { restoreDefaults: 1, authSetup: 1, seedEncryption: 1 },
      logs: ['Database already initialized'],
    },
    {
      outcome: 'encryption failure',
      failEncryption: true,
      exitCodes: [1, 1],
      markerCompleted: [false, false],
      calls: { restoreDefaults: 1, authSetup: 1, seedEncryption: 1 },
      errors: ['Initialization has started but has not completed', '--reinstall'],
    },
    {
      outcome: 'defaults failure',
      failDefaults: true,
      exitCodes: [1, 0],
      markerCompleted: [undefined, true],
      calls: { restoreDefaults: 2, authSetup: 1, seedEncryption: 1 },
    },
    {
      outcome: 'auth failure before users',
      failAuth: true,
      exitCodes: [1, 0],
      markerCompleted: [undefined, true],
      calls: { restoreDefaults: 2, authSetup: 2, seedEncryption: 1 },
    },
    {
      outcome: 'a killed attempt that created no users',
      staleMarker: true,
      exitCodes: [0, 0],
      markerCompleted: [true, true],
      calls: { restoreDefaults: 1, authSetup: 1, seedEncryption: 1 },
      logs: ['Cleared an interrupted initialization attempt', 'Database already initialized'],
    },
    {
      outcome: 'a live concurrent attempt',
      staleMarker: true,
      lockAvailable: false,
      exitCodes: [1, 1],
      markerCompleted: [false, false],
      calls: { restoreDefaults: 0, authSetup: 0, seedEncryption: 0 },
      errors: ['Another initialization already started'],
    },
  ])('handles initialization after $outcome', async (scenario) => {
    const consoleError = jest.spyOn(console, 'error').mockImplementation()
    const consoleLog = jest.spyOn(console, 'log').mockImplementation()
    const previousLocale = process.env.LC_ALL
    process.env.LC_ALL = 'en'
    let usersCount = 0
    let marker: { id: string; completed: boolean } | undefined = scenario.staleMarker
      ? { id: 'interrupted-attempt', completed: false }
      : undefined
    const authSetup = jest.fn(async () => { usersCount = 1 })
    if (scenario.failAuth) authSetup.mockRejectedValueOnce(new Error('auth setup failed'))
    const restoreDefaults = jest.fn().mockResolvedValue(undefined)
    if (scenario.failDefaults) restoreDefaults.mockRejectedValueOnce(new Error('defaults restore failed'))
    const seedEncryption = scenario.failEncryption
      ? jest.fn().mockRejectedValue(new Error('encryption seeding failed'))
      : jest.fn().mockResolvedValue(undefined)
    const databaseQuery = jest.fn(async (sql: string, params?: string[]) => {
      if (sql.includes('pg_database')) return { rows: [{ exists: 1 }] }
      if (sql.includes('to_regclass')) {
        expect(sql).toMatch(/to_regclass\('(users|app_initializations)'\)/)
        return { rows: [{ regclass: 'present' }] }
      }
      if (sql.includes('pg_try_advisory_lock')) return { rows: [{ locked: scenario.lockAvailable !== false }] }
      if (sql.includes('COUNT(*)')) return { rows: [{ count: String(usersCount) }] }
      if (sql.startsWith('SELECT completed_at')) return { rows: marker ? [{ pending: !marker.completed }] : [] }
      if (sql.startsWith('INSERT INTO app_initializations')) {
        if (marker) return { rowCount: 0, rows: [] }
        marker = { id: params![0], completed: false }
        return { rowCount: 1, rows: [] }
      }
      if (sql.startsWith('DELETE FROM app_initializations')) {
        expect(sql).toContain('NOT EXISTS (SELECT 1 FROM users)')
        const matches = sql.includes('WHERE name') ? true : marker?.id === params?.[0]
        if (!marker || !matches || marker.completed || usersCount > 0) return { rowCount: 0, rows: [] }
        marker = undefined
        return { rowCount: 1, rows: [] }
      }
      if (sql.startsWith('UPDATE app_initializations')) {
        if (!marker || marker.id !== params?.[0]) return { rowCount: 0, rows: [] }
        marker.completed = true
        return { rowCount: 1, rows: [] }
      }
      return { rows: [{ org_id: 'org-1', tenant_id: 'tenant-1' }] }
    })
    mockInitDependencies({ authSetup, databaseQuery, restoreDefaults, seedEncryption })
    try {
      const mercato = await import('../mercato')
      expect(await mercato.run(['node', 'mercato', 'init', '--no-examples'])).toBe(scenario.exitCodes[0])
      expect(marker?.completed).toBe(scenario.markerCompleted[0])
      expect(await mercato.run(['node', 'mercato', 'init', '--skip-if-initialized'])).toBe(scenario.exitCodes[1])
      expect(marker?.completed).toBe(scenario.markerCompleted[1])
      expect(restoreDefaults).toHaveBeenCalledTimes(scenario.calls.restoreDefaults)
      expect(authSetup).toHaveBeenCalledTimes(scenario.calls.authSetup)
      expect(seedEncryption).toHaveBeenCalledTimes(scenario.calls.seedEncryption)
      const logs = consoleLog.mock.calls.flat().join('\n')
      const errors = consoleError.mock.calls.flat().join('\n')
      for (const expected of scenario.logs ?? []) expect(logs).toContain(expected)
      for (const expected of scenario.errors ?? []) expect(errors).toContain(expected)
      if (scenario.exitCodes[1] !== 0) expect(logs).not.toContain('Database already initialized')
    } finally {
      if (previousLocale === undefined) delete process.env.LC_ALL
      else process.env.LC_ALL = previousLocale
    }
  })

  it('rejects unsafe production init before side effects with --reinstall', async () => {
    const previousEnv = { ...process.env }
    jest.spyOn(console, 'error').mockImplementation()
    jest.spyOn(console, 'log').mockImplementation()
    const authSetup = jest.fn().mockResolvedValue(undefined)
    mockInitDependencies({ authSetup })
    process.env.NODE_ENV = 'production'
    process.env.OM_INIT_SUPERADMIN_PASSWORD = 'password'
    try {
      const mercato = await import('../mercato')
      expect(await mercato.run(['node', 'mercato', 'init', '--reinstall', '--skip-password-policy'])).toBe(1)
      const { Client } = await import('pg')
      const { generateEntityIds } = await import('../lib/generators')
      const { dbMigrate } = await import('../lib/db')
      expect(Client).not.toHaveBeenCalled()
      expect(generateEntityIds).not.toHaveBeenCalled()
      expect(dbMigrate).not.toHaveBeenCalled()
      expect(authSetup).not.toHaveBeenCalled()
    } finally {
      process.env = previousEnv
    }
  })

  it('rejects unsafe production init on a fresh database before generators or seeding with --no-demo-users', async () => {
    // #8932: ordinary (non-reinstall) init now checks for existing users — a read-only
    // query — before validating credentials, so Client IS touched here unlike --reinstall
    // above. What still must not happen is any destructive/generation/seeding side effect.
    const previousEnv = { ...process.env }
    jest.spyOn(console, 'error').mockImplementation()
    jest.spyOn(console, 'log').mockImplementation()
    const authSetup = jest.fn().mockResolvedValue(undefined)
    mockInitDependencies({ authSetup })
    process.env.NODE_ENV = 'production'
    process.env.OM_INIT_SUPERADMIN_PASSWORD = 'password'
    try {
      const mercato = await import('../mercato')
      expect(await mercato.run(['node', 'mercato', 'init', '--no-demo-users', '--skip-password-policy'])).toBe(1)
      const { generateEntityIds } = await import('../lib/generators')
      const { dbMigrate } = await import('../lib/db')
      expect(generateEntityIds).not.toHaveBeenCalled()
      expect(dbMigrate).not.toHaveBeenCalled()
      expect(authSetup).not.toHaveBeenCalled()
    } finally {
      process.env = previousEnv
    }
  })

  it.each(['environment', 'argument', 'normalized production'])('keeps supplied production passwords out of init output (%s)', async (source) => {
    const previousEnv = { ...process.env }
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation()
    const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation()
    const authSetup = jest.fn().mockResolvedValue(undefined)
    mockInitDependencies({ authSetup })
    process.env.NODE_ENV = source === 'normalized production' ? ' Production ' : 'production'
    process.env.LC_ALL = 'en'
    process.env.OM_INIT_SUPERADMIN_PASSWORD = source === 'argument' ? 'unused-environment-password' : 'Unique-Owner-937!'
    const passwordArgs = source === 'argument' ? ['--password=Unique-Owner-937!'] : []
    try {
      const mercato = await import('../mercato')
      expect(await mercato.run(['node', 'mercato', 'init', '--no-demo-users', '--skip-password-policy', ...passwordArgs])).toBe(0)
      expect(authSetup).toHaveBeenCalledWith(expect.arrayContaining(['--password', 'Unique-Owner-937!']))
      expect(authSetup.mock.calls[0][0]).not.toContain('--skip-password-policy')
      const output = [...consoleLogSpy.mock.calls, ...consoleErrorSpy.mock.calls].map((args) => args.join(' ')).join('\n')
      expect(output).not.toContain('Unique-Owner-937!')
      expect(output).not.toContain('unused-environment-password')
      expect(output).toContain('Password:  as provided')
    } finally {
      process.env = previousEnv
    }
  })

  it('reports the production owner password source and masks generated demo passwords', async () => {
    const previousEnv = { ...process.env }
    const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation()
    jest.spyOn(console, 'error').mockImplementation()
    const authSetup = jest.fn().mockResolvedValue(undefined)
    mockInitDependencies({ authSetup })
    process.env.NODE_ENV = 'production'
    process.env.LC_ALL = 'en'
    process.env.OM_INIT_SUPERADMIN_PASSWORD = 'Unique-Owner-937!'
    delete process.env.OM_INIT_ADMIN_PASSWORD
    delete process.env.OM_INIT_EMPLOYEE_PASSWORD
    try {
      const mercato = await import('../mercato')
      expect(await mercato.run(['node', 'mercato', 'init'])).toBe(0)
      const output = consoleLogSpy.mock.calls.map((args) => args.join(' ')).join('\n')
      expect(output).not.toContain('Unique-Owner-937!')
      expect(output).toContain('Password:  as provided')
      expect(process.env.OM_INIT_ADMIN_PASSWORD).toEqual(expect.any(String))
      expect(process.env.OM_INIT_EMPLOYEE_PASSWORD).toEqual(expect.any(String))
      expect(output).not.toContain(process.env.OM_INIT_ADMIN_PASSWORD)
      expect(output).not.toContain(process.env.OM_INIT_EMPLOYEE_PASSWORD)
      expect(output).toContain('Password:  ****')
    } finally {
      process.env = previousEnv
    }
  })

  it('keeps development demo defaults out of explicit password overrides', async () => {
    const previousEnv = { ...process.env }
    jest.spyOn(console, 'error').mockImplementation()
    jest.spyOn(console, 'log').mockImplementation()
    process.env.NODE_ENV = 'development'
    delete process.env.OM_INIT_ADMIN_PASSWORD
    delete process.env.OM_INIT_EMPLOYEE_PASSWORD
    const authSetup = jest.fn().mockImplementation(async () => {
      expect(process.env.OM_INIT_ADMIN_PASSWORD).toBeUndefined()
      expect(process.env.OM_INIT_EMPLOYEE_PASSWORD).toBeUndefined()
    })
    mockInitDependencies({ authSetup })
    try {
      const mercato = await import('../mercato')
      expect(await mercato.run(['node', 'mercato', 'init'])).toBe(0)
      expect(authSetup).toHaveBeenCalledWith(expect.arrayContaining(['--include-demo-users', '--skip-password-policy']))
    } finally {
      process.env = previousEnv
    }
  })

  it('preserves explicitly configured development derived passwords', async () => {
    const previousEnv = { ...process.env }
    jest.spyOn(console, 'error').mockImplementation()
    jest.spyOn(console, 'log').mockImplementation()
    process.env.NODE_ENV = 'development'
    process.env.OM_INIT_ADMIN_PASSWORD = 'Custom-Admin-937!'
    process.env.OM_INIT_EMPLOYEE_PASSWORD = 'Custom-Employee-937!'
    const authSetup = jest.fn().mockImplementation(async () => {
      expect(process.env.OM_INIT_ADMIN_PASSWORD).toBe('Custom-Admin-937!')
      expect(process.env.OM_INIT_EMPLOYEE_PASSWORD).toBe('Custom-Employee-937!')
    })
    mockInitDependencies({ authSetup })
    try {
      const mercato = await import('../mercato')
      expect(await mercato.run(['node', 'mercato', 'init'])).toBe(0)
      expect(authSetup).toHaveBeenCalled()
    } finally {
      process.env = previousEnv
    }
  })

  it.each(['production', 'PRODUCTION', ' production '])('forwards policy-compliant derived passwords with NODE_ENV=%s', async (nodeEnvironment) => {
    const previousEnv = { ...process.env }
    jest.spyOn(console, 'error').mockImplementation()
    jest.spyOn(console, 'log').mockImplementation()
    process.env.NODE_ENV = nodeEnvironment
    process.env.OM_PASSWORD_MIN_LENGTH = '32'
    process.env.OM_INIT_SUPERADMIN_PASSWORD = 'Unique-Owner-937!'.repeat(3)
    delete process.env.OM_INIT_ADMIN_PASSWORD
    delete process.env.OM_INIT_EMPLOYEE_PASSWORD
    const authSetup = jest.fn().mockImplementation(async () => {
      const { buildPasswordSchema } = await import('@open-mercato/shared/lib/auth/passwordPolicy')
      for (const password of [process.env.OM_INIT_ADMIN_PASSWORD, process.env.OM_INIT_EMPLOYEE_PASSWORD]) {
        expect(buildPasswordSchema().safeParse(password).success).toBe(true)
      }
    })
    mockInitDependencies({ authSetup })
    try {
      const mercato = await import('../mercato')
      expect(await mercato.run(['node', 'mercato', 'init'])).toBe(0)
      expect(authSetup).toHaveBeenCalledWith(expect.arrayContaining(['--include-demo-users']))
      expect(authSetup.mock.calls[0][0]).not.toContain('--skip-password-policy')
    } finally {
      process.env = previousEnv
    }
  })

  it.each(['true', '1', 'false'])('protects managed bootstrap output with OM_INTEGRATION_TEST=%s', async (integrationMode) => {
    const previousEnv = { ...process.env }
    jest.spyOn(console, 'error').mockImplementation()
    const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation()
    const authSetup = jest.fn().mockResolvedValue(undefined)
    mockInitDependencies({ authSetup })
    process.env.NODE_ENV = 'production'
    process.env.OM_INIT_SUPERADMIN_PASSWORD = 'Ephemeral-Owner-937!'
    process.env.OM_INTEGRATION_TEST = integrationMode
    process.env.OM_INIT_SUMMARY_COLUMNS = '120'
    try {
      const mercato = await import('../mercato')
      expect(await mercato.run(['node', 'mercato', 'init', '--no-demo-users'])).toBe(0)
      expect(authSetup).toHaveBeenCalledWith(expect.arrayContaining(['--password', 'Ephemeral-Owner-937!']))
      const output = consoleLogSpy.mock.calls.map((args) => args.join(' ')).join('\n')
      expect(output).not.toContain('Ephemeral-Owner-937!')
      expect(output).toContain(integrationMode === 'false' ? 'Password:  as provided' : '[redacted]')
    } finally {
      process.env = previousEnv
    }
  })

  it('passes --include-demo-users to auth setup by default', async () => {
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation()
    const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation()
    const authSetup = jest.fn().mockResolvedValue(undefined)
    mockInitDependencies({ authSetup })

    const mercato = await import('../mercato')
    const exitCode = await mercato.run(['node', 'mercato', 'init'])

    expect(exitCode).toBe(0)
    expect(authSetup).toHaveBeenCalledWith(expect.arrayContaining(['--include-demo-users']))
    expect(consoleLogSpy).toHaveBeenCalledWith('👤 Demo accounts (admin@/employee@): enabled')
    const loggedLines = consoleLogSpy.mock.calls.map((args) => args.join(' '))
    expect(loggedLines.some((line) => line.includes('🧰 Admin'))).toBe(true)
    expect(loggedLines.some((line) => line.includes('👷 Employee'))).toBe(true)

    consoleErrorSpy.mockRestore()
    consoleLogSpy.mockRestore()
  })

  it.each([
    { explicitPassword: false, explicitEmail: false, wrapper: false },
    { explicitPassword: false, explicitEmail: true, wrapper: false },
    { explicitPassword: true, explicitEmail: true, wrapper: false },
    { explicitPassword: false, explicitEmail: false, wrapper: true },
    { explicitPassword: false, explicitEmail: true, wrapper: true },
    { explicitPassword: true, explicitEmail: true, wrapper: true },
  ])('marks init credentials as demo whenever password uses fallback (explicitEmail $explicitEmail, explicitPassword $explicitPassword, wrapper $wrapper)', async ({ explicitEmail, explicitPassword, wrapper }) => {
    const previousEnv = process.env
    process.env = { ...previousEnv, NODE_ENV: 'test' }
    delete process.env.OM_INIT_SUPERADMIN_EMAIL
    delete process.env.OM_INIT_SUPERADMIN_PASSWORD
    process.env.OM_INIT_DEV_FALLBACK_EMAIL = wrapper ? 'wrapper-owner@example.test' : ''
    process.env.OM_INIT_DEV_FALLBACK_PASSWORD = wrapper ? 'wrapper-demo-fixture' : ''
    jest.spyOn(console, 'error').mockImplementation()
    jest.spyOn(console, 'log').mockImplementation()
    const authSetup = jest.fn().mockResolvedValue(undefined)
    mockInitDependencies({ authSetup })

    try {
      const { BOOTSTRAP_DEMO_OWNER } = await import('@open-mercato/shared/lib/auth/bootstrapDemoOwner')
      const { resolveInitSuperadminCredentials } = await import('../lib/init-secrets')
      const fallback = resolveInitSuperadminCredentials([], process.env)
      const mercato = await import('../mercato')
      const explicitArguments = [
        ...(explicitEmail ? [`--email=${fallback.email}`] : []),
        ...(explicitPassword ? [`--password=${fallback.password}`] : []),
      ]
      expect(await mercato.run(['node', 'mercato', 'init', ...explicitArguments])).toBe(0)
      expect(authSetup).toHaveBeenCalledTimes(1)
      const [args] = authSetup.mock.calls[0]
      expect(Object.getOwnPropertyDescriptor(args, BOOTSTRAP_DEMO_OWNER)?.value).toBe(explicitPassword ? undefined : true)
    } finally {
      process.env = previousEnv
    }
  })

  it('skips --include-demo-users when --no-demo-users is passed', async () => {
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation()
    const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation()
    const authSetup = jest.fn().mockResolvedValue(undefined)
    mockInitDependencies({ authSetup })

    const mercato = await import('../mercato')
    const exitCode = await mercato.run(['node', 'mercato', 'init', '--no-demo-users'])

    expect(exitCode).toBe(0)
    expect(authSetup).toHaveBeenCalled()
    expect(authSetup.mock.calls[0][0]).not.toContain('--include-demo-users')
    expect(consoleLogSpy).toHaveBeenCalledWith(
      '👤 Demo accounts (admin@/employee@): skipped (--no-demo-users)',
    )
    const loggedLines = consoleLogSpy.mock.calls.map((args) => args.join(' '))
    expect(loggedLines.some((line) => line.includes('🧰 Admin'))).toBe(false)
    expect(loggedLines.some((line) => line.includes('👷 Employee'))).toBe(false)

    consoleErrorSpy.mockRestore()
    consoleLogSpy.mockRestore()
  })

  it('skips module seedExamples (including customer_accounts) and derived demo users with --no-examples --no-demo-users even when NODE_ENV is not production and OM_INIT_PORTAL_DEMO_PASSWORD is set', async () => {
    const previousEnv = { ...process.env }
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation()
    const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation()
    const authSetup = jest.fn().mockResolvedValue(undefined)
    const restoreDefaults = jest.fn().mockResolvedValue(undefined)
    const seedEncryption = jest.fn().mockResolvedValue(undefined)
    const seedDefaults = jest.fn().mockResolvedValue(undefined)
    const applyIntegrationPresets = jest.fn().mockResolvedValue(undefined)
    const seedExamples = jest.fn().mockResolvedValue(undefined)
    mockInitDependencies({
      authSetup,
      restoreDefaults,
      seedEncryption,
      extraModules: [
        {
          id: 'customer_accounts',
          setup: { seedDefaults, applyIntegrationPresets, seedExamples },
        },
      ],
    })

    process.env.NODE_ENV = 'development'
    process.env.OM_INIT_PORTAL_DEMO_PASSWORD = 'operator-supplied-demo-secret-value-24plus'
    delete process.env.OM_INIT_ADMIN_EMAIL
    delete process.env.OM_INIT_EMPLOYEE_EMAIL

    try {
      const mercato = await import('../mercato')
      const exitCode = await mercato.run([
        'node',
        'mercato',
        'init',
        '--no-examples',
        '--no-demo-users',
        '--email=owner@company.example',
        '--password=Strong-Pa55!!',
      ])

      expect(exitCode).toBe(0)
      expect(restoreDefaults).toHaveBeenCalledTimes(1)
      expect(seedEncryption).toHaveBeenCalledTimes(1)
      expect(seedDefaults).toHaveBeenCalledTimes(1)
      expect(seedDefaults).toHaveBeenCalledWith(
        expect.objectContaining({ creationSource: 'initialize' }),
      )
      expect(applyIntegrationPresets).toHaveBeenCalledTimes(1)
      expect(applyIntegrationPresets).toHaveBeenCalledWith(
        expect.objectContaining({ creationSource: 'initialize' }),
      )
      expect(seedExamples).not.toHaveBeenCalled()
      expect(authSetup).toHaveBeenCalledTimes(1)
      expect(authSetup.mock.calls[0][0]).not.toContain('--include-demo-users')
      expect(process.env.OM_INIT_ADMIN_EMAIL).toBeUndefined()
      expect(process.env.OM_INIT_EMPLOYEE_EMAIL).toBeUndefined()
      expect(consoleLogSpy).toHaveBeenCalledWith('🚫 Example data seeding skipped (--no-examples)\n')
      expect(consoleLogSpy).toHaveBeenCalledWith(
        '👤 Demo accounts (admin@/employee@): skipped (--no-demo-users)',
      )
    } finally {
      process.env = previousEnv
      consoleErrorSpy.mockRestore()
      consoleLogSpy.mockRestore()
    }
  })

  it('derives admin/employee emails from the --email domain, not the acme.com default (#5806)', async () => {
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation()
    const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation()

    delete process.env.OM_INIT_ADMIN_EMAIL
    delete process.env.OM_INIT_EMPLOYEE_EMAIL

    let adminEmailAtSetupTime: string | undefined
    let employeeEmailAtSetupTime: string | undefined
    // Reads OM_INIT_ADMIN_EMAIL/OM_INIT_EMPLOYEE_EMAIL at call time, mirroring what the
    // real `auth setup` -> setupInitialTenant reads. `runModuleCommand` invokes this
    // in-process (not spawned), so the env vars `mercato init` sets right before this
    // call are visible here exactly as they would be for the real command.
    const authSetup = jest.fn().mockImplementation(async () => {
      adminEmailAtSetupTime = process.env.OM_INIT_ADMIN_EMAIL
      employeeEmailAtSetupTime = process.env.OM_INIT_EMPLOYEE_EMAIL
    })
    mockInitDependencies({ authSetup })

    const mercato = await import('../mercato')
    const exitCode = await mercato.run([
      'node',
      'mercato',
      'init',
      '--email=superadmin@example.org',
      '--password=Strong-Pa55!!',
    ])

    expect(exitCode).toBe(0)
    expect(authSetup).toHaveBeenCalled()
    expect(adminEmailAtSetupTime).toBe('admin@example.org')
    expect(employeeEmailAtSetupTime).toBe('employee@example.org')

    delete process.env.OM_INIT_ADMIN_EMAIL
    delete process.env.OM_INIT_EMPLOYEE_EMAIL
    consoleErrorSpy.mockRestore()
    consoleLogSpy.mockRestore()
  })

  it('does not set OM_INIT_ADMIN_EMAIL when it would equal the superadmin email (#5806)', async () => {
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation()
    const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation()

    delete process.env.OM_INIT_ADMIN_EMAIL
    delete process.env.OM_INIT_EMPLOYEE_EMAIL

    let adminEmailAtSetupTime: string | undefined
    let employeeEmailAtSetupTime: string | undefined
    const authSetup = jest.fn().mockImplementation(async () => {
      adminEmailAtSetupTime = process.env.OM_INIT_ADMIN_EMAIL
      employeeEmailAtSetupTime = process.env.OM_INIT_EMPLOYEE_EMAIL
    })
    mockInitDependencies({ authSetup })

    const mercato = await import('../mercato')
    const exitCode = await mercato.run([
      'node',
      'mercato',
      'init',
      '--email=admin@example.org',
      '--password=Strong-Pa55!!',
    ])

    expect(exitCode).toBe(0)
    expect(authSetup).toHaveBeenCalled()
    // Derived admin@example.org would collide with the superadmin — leave unset so
    // deactivateDemoUsersIfSelfOnboardingEnabled cannot lock the primary account out.
    expect(adminEmailAtSetupTime).toBeUndefined()
    expect(employeeEmailAtSetupTime).toBe('employee@example.org')

    delete process.env.OM_INIT_ADMIN_EMAIL
    delete process.env.OM_INIT_EMPLOYEE_EMAIL
    consoleErrorSpy.mockRestore()
    consoleLogSpy.mockRestore()
  })

  it('does not set OM_INIT_*_EMAIL when --no-demo-users is passed (#5806)', async () => {
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation()
    const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation()

    delete process.env.OM_INIT_ADMIN_EMAIL
    delete process.env.OM_INIT_EMPLOYEE_EMAIL

    let adminEmailAtSetupTime: string | undefined
    let employeeEmailAtSetupTime: string | undefined
    const authSetup = jest.fn().mockImplementation(async () => {
      adminEmailAtSetupTime = process.env.OM_INIT_ADMIN_EMAIL
      employeeEmailAtSetupTime = process.env.OM_INIT_EMPLOYEE_EMAIL
    })
    mockInitDependencies({ authSetup })

    const mercato = await import('../mercato')
    const exitCode = await mercato.run([
      'node',
      'mercato',
      'init',
      '--email=superadmin@example.org',
      '--password=Strong-Pa55!!',
      '--no-demo-users',
    ])

    expect(exitCode).toBe(0)
    expect(authSetup).toHaveBeenCalled()
    expect(adminEmailAtSetupTime).toBeUndefined()
    expect(employeeEmailAtSetupTime).toBeUndefined()

    delete process.env.OM_INIT_ADMIN_EMAIL
    delete process.env.OM_INIT_EMPLOYEE_EMAIL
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

  it.each(['--quiet', '-q'])('keeps generation command banners silent for %s', async (flag) => {
    const args = [flag, '--password', 'fixture-password']
    const handler = jest.fn().mockResolvedValue(undefined)
    const mercato = await import('../mercato')
    mercato.registerCliModules([{ id: 'generate', cli: [{ command: 'fixture', run: handler }] } as Module])

    expect(await mercato.run(['node', 'mercato', 'generate', 'fixture', ...args])).toBe(0)
    expect(handler).toHaveBeenCalledWith(args)
    const output = jest.mocked(console.log).mock.calls.flat().join('\n')
    expect(output).not.toContain('Running generate:fixture')
    expect(output).not.toContain('Done in')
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

  it('redacts secrets from rotation failure progress without changing the JSON event contract', async () => {
    process.env.OM_ROTATION_PROGRESS = 'json'
    process.env.TENANT_DATA_ENCRYPTION_OLD_KEY = 'fixture-rotation-env-key'
    const args = ['--old-key', 'fixture-rotation-arg-key']
    const handler = jest.fn().mockRejectedValue(
      new Error('Cannot rotate fixture-rotation-env-key or fixture-rotation-arg-key'),
    )
    const stderr = jest.spyOn(process.stderr, 'write').mockReturnValue(true)
    const mercato = await import('../mercato')
    mercato.registerCliModules([
      { id: 'entities', cli: [{ command: 'rotate-encryption-key', run: handler }] } as Module,
    ])

    expect(await mercato.run(['node', 'mercato', 'entities', 'rotate-encryption-key', ...args])).toBe(1)
    expect(handler).toHaveBeenCalledWith(args)
    expect(stderr).toHaveBeenCalledTimes(1)
    const eventLine = String(stderr.mock.calls[0][0])
    expect(eventLine.endsWith('\n')).toBe(true)
    expect(eventLine).not.toContain('fixture-rotation-env-key')
    expect(eventLine).not.toContain('fixture-rotation-arg-key')
    expect(JSON.parse(eventLine)).toMatchObject({
      schemaVersion: 1,
      type: 'phase.changed',
      runId: 'rotation',
      phase: 'rotation.failed',
      entity: 'Cannot rotate **** or ****',
    })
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
        on: jest.fn(),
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
      generateModuleInstrumentation: jest.fn().mockResolvedValue(undefined),
      generateModulePackageSources: jest.fn().mockResolvedValue(undefined),
      generateWebResearchAdapters: jest.fn().mockResolvedValue(undefined),
      generateCacheProviders: jest.fn().mockResolvedValue(undefined),
      generateKmsDrivers: jest.fn().mockResolvedValue(undefined),
      generateOcrProviders: jest.fn().mockResolvedValue(undefined),
      generateQueueProviders: jest.fn().mockResolvedValue(undefined),
    generateBackupStorageProviders: jest.fn().mockResolvedValue(undefined),
    generateStorageProviders: jest.fn().mockResolvedValue(undefined),
    generateSearchTokenProviders: jest.fn().mockResolvedValue(undefined),
    generateSchedulerProviders: jest.fn().mockResolvedValue(undefined),
    generateRateLimitAdmissionProviders: jest.fn().mockResolvedValue(undefined),
    generateRateLimitProviders: jest.fn().mockResolvedValue(undefined),
    generateEventTransportProviders: jest.fn().mockResolvedValue(undefined),
    generateVectorProviders: jest.fn().mockResolvedValue(undefined),
    generateFulltextProviders: jest.fn().mockResolvedValue(undefined),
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

  it('recovers restart on an initialized production database without --skip-if-initialized and without bootstrap credentials', async () => {
    // Regression for #8932: the Docker/Railway wrapper runs plain `init` (no
    // --skip-if-initialized) and relies on the "existing user(s)" abort message to
    // recognize an already-initialized database and fall through to migrations. If
    // credential validation runs before that check, a missing/placeholder password in
    // production throws first and the wrapper can never recognize the preserved data.
    const previousEnv = { ...process.env }
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation()
    const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation()
    const { generateEntityIds } = mockSeededDatabase('3')
    process.env.NODE_ENV = 'production'
    delete process.env.OM_INIT_SUPERADMIN_PASSWORD
    try {
      const mercato = await import('../mercato')
      const exitCode = await mercato.run(['node', 'mercato', 'init'])

      expect(exitCode).toBe(1)
      const errors = consoleErrorSpy.mock.calls.map((call) => String(call[0])).join('\n')
      expect(errors).toContain('Initialization aborted: found 3 existing user(s)')
      expect(errors).not.toContain('superadmin password')
      expect(generateEntityIds).not.toHaveBeenCalled()
    } finally {
      process.env = previousEnv
      consoleErrorSpy.mockRestore()
      consoleLogSpy.mockRestore()
    }
  })

  it('skips an initialized production database without bootstrap credentials', async () => {
    const previousEnv = { ...process.env }
    jest.spyOn(console, 'error').mockImplementation()
    jest.spyOn(console, 'log').mockImplementation()
    const { generateEntityIds } = mockSeededDatabase('3')
    process.env.NODE_ENV = 'production'
    delete process.env.OM_INIT_SUPERADMIN_PASSWORD
    try {
      const mercato = await import('../mercato')
      expect(await mercato.run(['node', 'mercato', 'init', '--skip-if-initialized'])).toBe(0)
      expect(generateEntityIds).not.toHaveBeenCalled()
    } finally {
      process.env = previousEnv
    }
  })

  it('keeps the data, names the target database and exits 0 with --skip-if-initialized', async () => {
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation()
    const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation()
    const { generateEntityIds } = mockSeededDatabase('3')

    const mercato = await import('../mercato')
    const exitCode = await mercato.run(['node', 'mercato', 'init', '--skip-if-initialized'])

    expect(exitCode).toBe(0)
    const printed = consoleLogSpy.mock.calls.map((call) => String(call[0])).join('\n')
    expect(printed).toContain('Database already initialized (3 user(s) in db.example.com:6543/shop_a)')
    expect(printed).toContain('Check DATABASE_URL in .env')
    expect(printed).not.toContain('secret')
    expect(generateEntityIds).not.toHaveBeenCalled()
    expect(consoleErrorSpy).not.toHaveBeenCalled()

    consoleErrorSpy.mockRestore()
    consoleLogSpy.mockRestore()
  })
})

describe('init on a database that does not exist yet (#8974)', () => {
  const originalDatabaseUrl = process.env.DATABASE_URL

  beforeEach(() => {
    jest.restoreAllMocks()
    jest.resetModules()
    process.env.DATABASE_URL = 'postgres://postgres:secret@db.example.com:6543/fresh_db'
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

  // Full `mockInitDependencies`-equivalent (child_process/generators/db/resolver/bootstrap/DI
  // all mocked so a fresh init can run to completion), but `pg_database` reports no matching
  // row — the database genuinely does not exist yet — and every `CREATE DATABASE` statement
  // is recorded so a test can assert it was (or was not) issued.
  function mockMissingDatabase({ authSetup }: { authSetup: jest.Mock }) {
    const generateEntityIds = jest.fn().mockResolvedValue(undefined)
    const createDatabaseStatements: string[] = []
    jest.doMock('child_process', () => ({ execSync: jest.fn() }))
    jest.doMock('pg', () => ({
      Client: jest.fn().mockImplementation(() => ({
        connect: jest.fn().mockResolvedValue(undefined),
        on: jest.fn(),
        end: jest.fn().mockResolvedValue(undefined),
        query: jest.fn().mockImplementation(async (sql: string) => {
          if (sql.includes('CREATE DATABASE')) {
            createDatabaseStatements.push(sql)
            return { rows: [] }
          }
          if (sql.includes('pg_database')) return { rows: [] }
          if (sql.includes('to_regclass')) return { rows: [{ regclass: null }] }
          return initDatabaseQuery([{ org_id: 'org-1', tenant_id: 'tenant-1' }])(sql)
        }),
      })),
    }))
    jest.doMock('../lib/generators', () => ({
      generateEntityIds,
      generateModuleRegistries: jest.fn().mockResolvedValue(undefined),
      generateModuleEntities: jest.fn().mockResolvedValue(undefined),
      generateModuleDi: jest.fn().mockResolvedValue(undefined),
      generateModuleInstrumentation: jest.fn().mockResolvedValue(undefined),
      generateModulePackageSources: jest.fn().mockResolvedValue(undefined),
      generateWebResearchAdapters: jest.fn().mockResolvedValue(undefined),
      generateCacheProviders: jest.fn().mockResolvedValue(undefined),
      generateKmsDrivers: jest.fn().mockResolvedValue(undefined),
      generateOcrProviders: jest.fn().mockResolvedValue(undefined),
      generateQueueProviders: jest.fn().mockResolvedValue(undefined),
    generateBackupStorageProviders: jest.fn().mockResolvedValue(undefined),
    generateStorageProviders: jest.fn().mockResolvedValue(undefined),
    generateSearchTokenProviders: jest.fn().mockResolvedValue(undefined),
    generateSchedulerProviders: jest.fn().mockResolvedValue(undefined),
    generateRateLimitAdmissionProviders: jest.fn().mockResolvedValue(undefined),
    generateRateLimitProviders: jest.fn().mockResolvedValue(undefined),
    generateEventTransportProviders: jest.fn().mockResolvedValue(undefined),
    generateVectorProviders: jest.fn().mockResolvedValue(undefined),
    generateFulltextProviders: jest.fn().mockResolvedValue(undefined),
      generateOpenApi: jest.fn().mockResolvedValue(undefined),
    }))
    jest.doMock('../lib/db', () => ({
      dbMigrate: jest.fn().mockResolvedValue(undefined),
    }))
    jest.doMock('../lib/resolver', () => ({
      createResolver: () => ({ getAppDir: () => '/tmp/test-app' }),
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
    return { generateEntityIds, createDatabaseStatements }
  }

  it('does not create the target database for a rejected fresh production init', async () => {
    // Regression for the #8974 review finding: deferring credential validation to
    // recover an EXISTING database (above) must never also defer it for a database
    // that does not exist yet — doing so lets a rejected ordinary init (missing or
    // placeholder production password) persist a brand-new empty database before the
    // credential error is returned. The prior fresh-init test
    // ('rejects unsafe production init on a fresh database...') could not catch this:
    // its generic pg mock always reports the database as already existing, so
    // `CREATE DATABASE` was never reached either way.
    const previousEnv = { ...process.env }
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation()
    const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation()
    const authSetup = jest.fn().mockResolvedValue(undefined)
    const { generateEntityIds, createDatabaseStatements } = mockMissingDatabase({ authSetup })
    process.env.NODE_ENV = 'production'
    delete process.env.OM_INIT_SUPERADMIN_PASSWORD
    try {
      const mercato = await import('../mercato')
      const exitCode = await mercato.run(['node', 'mercato', 'init'])

      expect(exitCode).toBe(1)
      expect(createDatabaseStatements).toHaveLength(0)
      expect(generateEntityIds).not.toHaveBeenCalled()
      expect(authSetup).not.toHaveBeenCalled()
    } finally {
      process.env = previousEnv
      consoleErrorSpy.mockRestore()
      consoleLogSpy.mockRestore()
    }
  })

  it('still creates the target database once production credentials are valid', async () => {
    // Preserves the legitimate fresh-init behavior the ordering fix must not break:
    // a real fresh init with a valid production password still creates the database.
    const previousEnv = { ...process.env }
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation()
    const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation()
    const authSetup = jest.fn().mockResolvedValue(undefined)
    const { createDatabaseStatements } = mockMissingDatabase({ authSetup })
    process.env.NODE_ENV = 'production'
    process.env.OM_INIT_SUPERADMIN_PASSWORD = 'Unique-Owner-937!'
    try {
      const mercato = await import('../mercato')
      const exitCode = await mercato.run(['node', 'mercato', 'init', '--no-demo-users'])

      expect(exitCode).toBe(0)
      expect(createDatabaseStatements).toHaveLength(1)
      expect(createDatabaseStatements[0]).toContain('fresh_db')
      expect(authSetup).toHaveBeenCalled()
    } finally {
      process.env = previousEnv
      consoleErrorSpy.mockRestore()
      consoleLogSpy.mockRestore()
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
      expect.objectContaining({
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        creationSource: 'seed-defaults',
      }),
    )

    consoleErrorSpy.mockRestore()
    consoleLogSpy.mockRestore()
  })

  it('applies integration presets during seed:defaults only for tenants listed in OM_INTEGRATION_PRESET_TENANTS (#13871)', async () => {
    const previousAllowlist = process.env.OM_INTEGRATION_PRESET_TENANTS
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation()
    const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation()

    const allowedTenantId = '11111111-1111-4111-8111-111111111111'
    const selfServiceTenantId = '22222222-2222-4222-8222-222222222222'
    process.env.OM_INTEGRATION_PRESET_TENANTS = `${allowedTenantId}, *`

    const catalogSeedDefaults = jest.fn().mockResolvedValue(undefined)
    const shopifyApplyPresets = jest.fn().mockResolvedValue(undefined)

    jest.doMock('../lib/resolver', () => ({
      createResolver: () => ({
        getAppDir: () => '/tmp/test-app',
      }),
    }))
    jest.doMock('@open-mercato/shared/lib/bootstrap/dynamicLoader', () => ({
      bootstrapFromAppRoot: jest.fn().mockResolvedValue({
        modules: [
          { id: 'catalog', setup: { seedDefaults: catalogSeedDefaults } },
          { id: 'sync_shopify', setup: { applyIntegrationPresets: shopifyApplyPresets } },
        ],
      }),
    }))
    jest.doMock('@open-mercato/shared/lib/di/container', () => ({
      createRequestContainer: jest.fn().mockResolvedValue({
        resolve: jest.fn().mockReturnValue({
          find: jest.fn().mockResolvedValue([
            { id: 'org-allowed', tenant: { id: allowedTenantId } },
            { id: 'org-self-service', tenant: { id: selfServiceTenantId } },
          ]),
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

    try {
      const mercato = await import('../mercato')
      const exitCode = await mercato.run(['node', 'mercato', 'seed:defaults'])

      expect(exitCode).toBe(0)
      expect(catalogSeedDefaults).toHaveBeenCalledTimes(2)
      expect(shopifyApplyPresets).toHaveBeenCalledTimes(1)
      expect(shopifyApplyPresets).toHaveBeenCalledWith(
        expect.objectContaining({
          tenantId: allowedTenantId,
          organizationId: 'org-allowed',
          creationSource: 'seed-defaults',
        }),
      )
      expect(consoleLogSpy).toHaveBeenCalledWith(
        '    ⏭️  Skipping integration env presets (tenant not listed in OM_INTEGRATION_PRESET_TENANTS)',
      )
    } finally {
      if (previousAllowlist === undefined) delete process.env.OM_INTEGRATION_PRESET_TENANTS
      else process.env.OM_INTEGRATION_PRESET_TENANTS = previousAllowlist
      consoleErrorSpy.mockRestore()
      consoleLogSpy.mockRestore()
    }
  })

  it('respects overrides.setup.applyIntegrationPresets=false during seed:defaults (#13871)', async () => {
    const previousAllowlist = process.env.OM_INTEGRATION_PRESET_TENANTS
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation()
    const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation()

    const allowedTenantId = '11111111-1111-4111-8111-111111111111'
    process.env.OM_INTEGRATION_PRESET_TENANTS = allowedTenantId

    const {
      applyModuleOverridesFromEnabledModules,
      applyModuleOverridesToModules,
      resetModuleContractOverridesForTests,
    } = await import('@open-mercato/shared/modules/overrides')
    const catalogSeedDefaults = jest.fn().mockResolvedValue(undefined)
    const shopifyApplyPresets = jest.fn().mockResolvedValue(undefined)
    applyModuleOverridesFromEnabledModules([
      {
        id: 'sync_shopify',
        from: '@open-mercato/sync-shopify',
        overrides: { setup: { applyIntegrationPresets: false } },
      },
    ])
    const overriddenModules = applyModuleOverridesToModules([
      {
        id: 'sync_shopify',
        setup: { seedDefaults: catalogSeedDefaults, applyIntegrationPresets: shopifyApplyPresets },
      } as any,
    ])

    jest.doMock('../lib/resolver', () => ({
      createResolver: () => ({
        getAppDir: () => '/tmp/test-app',
      }),
    }))
    jest.doMock('@open-mercato/shared/lib/bootstrap/dynamicLoader', () => ({
      bootstrapFromAppRoot: jest.fn().mockResolvedValue({
        modules: overriddenModules,
      }),
    }))
    jest.doMock('@open-mercato/shared/lib/di/container', () => ({
      createRequestContainer: jest.fn().mockResolvedValue({
        resolve: jest.fn().mockReturnValue({
          find: jest.fn().mockResolvedValue([
            { id: 'org-allowed', tenant: { id: allowedTenantId } },
          ]),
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

    try {
      const mercato = await import('../mercato')
      const exitCode = await mercato.run(['node', 'mercato', 'seed:defaults'])

      expect(exitCode).toBe(0)
      expect(catalogSeedDefaults).toHaveBeenCalledTimes(1)
      expect(shopifyApplyPresets).not.toHaveBeenCalled()
    } finally {
      resetModuleContractOverridesForTests()
      if (previousAllowlist === undefined) delete process.env.OM_INTEGRATION_PRESET_TENANTS
      else process.env.OM_INTEGRATION_PRESET_TENANTS = previousAllowlist
      consoleErrorSpy.mockRestore()
      consoleLogSpy.mockRestore()
    }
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
    const generateModuleInstrumentation = jest.fn().mockResolvedValue(undefined)
    const generateModulePackageSources = jest.fn().mockResolvedValue(undefined)
    const generateWebResearchAdapters = jest.fn().mockResolvedValue(undefined)
    const generateCacheProviders = jest.fn().mockResolvedValue(undefined)
    const generateKmsDrivers = jest.fn().mockResolvedValue(undefined)
    const generateOcrProviders = jest.fn().mockResolvedValue(undefined)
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
      generateModuleInstrumentation,
      generateModulePackageSources,
      generateWebResearchAdapters,
      generateCacheProviders,
      generateKmsDrivers,
      generateOcrProviders,
      generateQueueProviders: jest.fn().mockResolvedValue(undefined),
    generateBackupStorageProviders: jest.fn().mockResolvedValue(undefined),
    generateStorageProviders: jest.fn().mockResolvedValue(undefined),
    generateSearchTokenProviders: jest.fn().mockResolvedValue(undefined),
    generateSchedulerProviders: jest.fn().mockResolvedValue(undefined),
    generateRateLimitAdmissionProviders: jest.fn().mockResolvedValue(undefined),
    generateRateLimitProviders: jest.fn().mockResolvedValue(undefined),
    generateEventTransportProviders: jest.fn().mockResolvedValue(undefined),
    generateVectorProviders: jest.fn().mockResolvedValue(undefined),
    generateFulltextProviders: jest.fn().mockResolvedValue(undefined),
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
      generateModuleInstrumentation: jest.fn().mockResolvedValue(unchangedResult),
      generateModulePackageSources: jest.fn().mockResolvedValue(unchangedResult),
      generateOpenApi: jest.fn().mockResolvedValue(unchangedResult),
      generateWebResearchAdapters: jest.fn().mockResolvedValue(unchangedResult),
      generateCacheProviders: jest.fn().mockResolvedValue(unchangedResult),
      generateKmsDrivers: jest.fn().mockResolvedValue(unchangedResult),
      generateOcrProviders: jest.fn().mockResolvedValue(unchangedResult),
      generateQueueProviders: jest.fn().mockResolvedValue(unchangedResult),
      generateBackupStorageProviders: jest.fn().mockResolvedValue(unchangedResult),
      generateStorageProviders: jest.fn().mockResolvedValue(unchangedResult),
      generateSearchTokenProviders: jest.fn().mockResolvedValue(unchangedResult),
      generateSchedulerProviders: jest.fn().mockResolvedValue(unchangedResult),
      generateRateLimitAdmissionProviders: jest.fn().mockResolvedValue(unchangedResult),
      generateRateLimitProviders: jest.fn().mockResolvedValue(unchangedResult),
      generateEventTransportProviders: jest.fn().mockResolvedValue(unchangedResult),
      generateVectorProviders: jest.fn().mockResolvedValue(unchangedResult),
      generateFulltextProviders: jest.fn().mockResolvedValue(unchangedResult),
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
    const generateModuleInstrumentation = jest.fn().mockResolvedValue(undefined)
    const generateModulePackageSources = jest.fn().mockResolvedValue(undefined)
    const generateWebResearchAdapters = jest.fn().mockResolvedValue(undefined)
    const generateCacheProviders = jest.fn().mockResolvedValue(undefined)
    const generateKmsDrivers = jest.fn().mockResolvedValue(undefined)
    const generateOcrProviders = jest.fn().mockResolvedValue(undefined)
    const generateOpenApi = jest.fn().mockResolvedValue(undefined)
    const invalidate = jest.fn().mockRejectedValue(new Error('cache maintenance unavailable'))

    jest.doMock('../lib/generators', () => ({
      generateEntityIds,
      generateModuleRegistries,
      generateModuleEntities,
      generateModuleDi,
      generateModuleInstrumentation,
      generateModulePackageSources,
      generateWebResearchAdapters,
      generateCacheProviders,
      generateKmsDrivers,
      generateOcrProviders,
      generateQueueProviders: jest.fn().mockResolvedValue(undefined),
    generateBackupStorageProviders: jest.fn().mockResolvedValue(undefined),
    generateStorageProviders: jest.fn().mockResolvedValue(undefined),
    generateSearchTokenProviders: jest.fn().mockResolvedValue(undefined),
    generateSchedulerProviders: jest.fn().mockResolvedValue(undefined),
    generateRateLimitAdmissionProviders: jest.fn().mockResolvedValue(undefined),
    generateRateLimitProviders: jest.fn().mockResolvedValue(undefined),
    generateEventTransportProviders: jest.fn().mockResolvedValue(undefined),
    generateVectorProviders: jest.fn().mockResolvedValue(undefined),
    generateFulltextProviders: jest.fn().mockResolvedValue(undefined),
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
      generateModuleInstrumentation: generate,
      generateModulePackageSources: generate,
      generateOpenApi: generate,
      generateWebResearchAdapters: generate,
      generateCacheProviders: generate,
      generateKmsDrivers: generate,
      generateOcrProviders: generate,
      generateQueueProviders: generate,
      generateBackupStorageProviders: generate,
      generateStorageProviders: generate,
      generateSearchTokenProviders: generate,
      generateSchedulerProviders: generate,
      generateRateLimitAdmissionProviders: generate,
      generateRateLimitProviders: generate,
      generateEventTransportProviders: generate,
      generateVectorProviders: generate,
      generateFulltextProviders: generate,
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
      generateCacheProviders: jest.fn().mockResolvedValue(undefined),
      generateKmsDrivers: jest.fn().mockResolvedValue(undefined),
      generateOcrProviders: jest.fn().mockResolvedValue(undefined),
      generateQueueProviders: jest.fn().mockResolvedValue(undefined),
    generateBackupStorageProviders: jest.fn().mockResolvedValue(undefined),
    generateStorageProviders: jest.fn().mockResolvedValue(undefined),
    generateSearchTokenProviders: jest.fn().mockResolvedValue(undefined),
    generateSchedulerProviders: jest.fn().mockResolvedValue(undefined),
    generateRateLimitAdmissionProviders: jest.fn().mockResolvedValue(undefined),
    generateRateLimitProviders: jest.fn().mockResolvedValue(undefined),
    generateEventTransportProviders: jest.fn().mockResolvedValue(undefined),
    generateVectorProviders: jest.fn().mockResolvedValue(undefined),
    generateFulltextProviders: jest.fn().mockResolvedValue(undefined),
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

    const collaboration = await import('../lib/documents-collaboration')
    const close = jest.fn(async () => {})
    const start = jest.spyOn(collaboration, 'startDocumentsCollaboration').mockImplementation((_appDir, env) => ({
      ready: Promise.resolve().then(() => { env.DOCUMENTS_COLLAB_PORT = '4701' }),
      close,
    }))
    const mercato = await import('../mercato')
    const exitCode = await mercato.run(['node', 'mercato', 'server', 'dev'])

    expect(exitCode).toBe(0)
    expect(start).toHaveBeenCalledWith('/tmp/test-app', expect.objectContaining({ NODE_ENV: 'development' }))
    expect(close).toHaveBeenCalled()
    expect(consoleErrorSpy).not.toHaveBeenCalled()
    expect(consoleLogSpy).toHaveBeenCalledWith('[server] Skipping scheduler auto-start — module not enabled')
    const { spawn } = await import('child_process')
    const nextSpawn = (spawn as jest.Mock).mock.calls.find((call) =>
      pathIncludes(call[1]?.[0] ?? '', 'next/dist/bin/next') && call[1]?.includes('dev'),
    )
    expect(nextSpawn?.[2]?.env.NODE_ENV).toBe('development')
    expect(nextSpawn?.[2]?.env.DOCUMENTS_COLLAB_PORT).toBe('4701')
    start.mockRestore()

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
      generateCacheProviders: jest.fn().mockResolvedValue(undefined),
      generateKmsDrivers: jest.fn().mockResolvedValue(undefined),
      generateOcrProviders: jest.fn().mockResolvedValue(undefined),
      generateQueueProviders: jest.fn().mockResolvedValue(undefined),
    generateBackupStorageProviders: jest.fn().mockResolvedValue(undefined),
    generateStorageProviders: jest.fn().mockResolvedValue(undefined),
    generateSearchTokenProviders: jest.fn().mockResolvedValue(undefined),
    generateSchedulerProviders: jest.fn().mockResolvedValue(undefined),
    generateRateLimitAdmissionProviders: jest.fn().mockResolvedValue(undefined),
    generateRateLimitProviders: jest.fn().mockResolvedValue(undefined),
    generateEventTransportProviders: jest.fn().mockResolvedValue(undefined),
    generateVectorProviders: jest.fn().mockResolvedValue(undefined),
    generateFulltextProviders: jest.fn().mockResolvedValue(undefined),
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

  registerShutdownExitCodeTests('dev', mockDevServerEnvironment)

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
      generateCacheProviders: jest.fn().mockResolvedValue(undefined),
      generateKmsDrivers: jest.fn().mockResolvedValue(undefined),
      generateOcrProviders: jest.fn().mockResolvedValue(undefined),
      generateQueueProviders: jest.fn().mockResolvedValue(undefined),
    generateBackupStorageProviders: jest.fn().mockResolvedValue(undefined),
    generateStorageProviders: jest.fn().mockResolvedValue(undefined),
    generateSearchTokenProviders: jest.fn().mockResolvedValue(undefined),
    generateSchedulerProviders: jest.fn().mockResolvedValue(undefined),
    generateRateLimitAdmissionProviders: jest.fn().mockResolvedValue(undefined),
    generateRateLimitProviders: jest.fn().mockResolvedValue(undefined),
    generateEventTransportProviders: jest.fn().mockResolvedValue(undefined),
    generateVectorProviders: jest.fn().mockResolvedValue(undefined),
    generateFulltextProviders: jest.fn().mockResolvedValue(undefined),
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
      generateCacheProviders: jest.fn().mockResolvedValue(undefined),
      generateKmsDrivers: jest.fn().mockResolvedValue(undefined),
      generateOcrProviders: jest.fn().mockResolvedValue(undefined),
      generateQueueProviders: jest.fn().mockResolvedValue(undefined),
    generateBackupStorageProviders: jest.fn().mockResolvedValue(undefined),
    generateStorageProviders: jest.fn().mockResolvedValue(undefined),
    generateSearchTokenProviders: jest.fn().mockResolvedValue(undefined),
    generateSchedulerProviders: jest.fn().mockResolvedValue(undefined),
    generateRateLimitAdmissionProviders: jest.fn().mockResolvedValue(undefined),
    generateRateLimitProviders: jest.fn().mockResolvedValue(undefined),
    generateEventTransportProviders: jest.fn().mockResolvedValue(undefined),
    generateVectorProviders: jest.fn().mockResolvedValue(undefined),
    generateFulltextProviders: jest.fn().mockResolvedValue(undefined),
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
  const originalFallbackKey = process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY
  const originalAutoSpawnScheduler = process.env.AUTO_SPAWN_SCHEDULER
  const originalAutoSpawnWorkers = process.env.AUTO_SPAWN_WORKERS
  const originalLazy = process.env.OM_AUTO_SPAWN_WORKERS_LAZY
  const originalLazyScheduler = process.env.OM_AUTO_SPAWN_SCHEDULER_LAZY
  const originalSingleDelivery = process.env.OM_EVENTS_SINGLE_DELIVERY
  const originalExternalWorker = process.env.OM_EVENTS_EXTERNAL_WORKER

  beforeEach(() => {
    jest.restoreAllMocks()
    jest.resetModules()
    process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY = 'server-start-unit-test-fixture-key'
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
    if (originalFallbackKey === undefined) delete process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY
    else process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY = originalFallbackKey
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

  it.each([
    { hostname: '127.0.0.1', expectedArgs: ['--hostname', '127.0.0.1'] },
    { hostname: undefined, expectedArgs: [] },
    { hostname: '   ', expectedArgs: [] },
  ])('builds the production bind arguments with OM_SERVER_HOSTNAME=$hostname', async ({ hostname, expectedArgs }) => {
    const environment = jest.replaceProperty(process, 'env', {
      ...process.env,
      AUTO_SPAWN_WORKERS: 'false',
      HOSTNAME: 'container-hostname',
      PORT: '4321',
      OM_SERVER_KEEP_ALIVE_TIMEOUT_MS: '65000',
    })
    if (hostname === undefined) delete process.env.OM_SERVER_HOSTNAME
    else process.env.OM_SERVER_HOSTNAME = hostname
    jest.spyOn(console, 'log').mockImplementation()
    mockServerFileSystem()
    jest.doMock('../lib/resolver', () => ({
      resolveEnvironment: () => ({ appDir: '/tmp/test-app', rootDir: '/tmp/test-root' }),
    }))
    jest.doMock('../lib/server-start-lock', () => ({
      acquireServerStartLock: () => ({ release: jest.fn() }),
    }))
    jest.doMock('child_process', () =>
      buildMockChildProcessModule(() => ({ code: null, signal: 'SIGTERM' })),
    )
    const signalListeners = (['SIGINT', 'SIGTERM'] as const).map((signal) => ({
      signal,
      listeners: new Set(process.listeners(signal)),
    }))

    try {
      const collaboration = await import('../lib/documents-collaboration')
      const close = jest.fn(async () => {})
      const start = jest.spyOn(collaboration, 'startDocumentsCollaboration').mockReturnValue({ ready: Promise.resolve(), close })
      const { run } = await import('../mercato')
      const { spawn } = await import('child_process')
      expect(await run(['node', 'mercato', 'server', 'start'])).toBe(0)
      expect(start).toHaveBeenCalledWith('/tmp/test-app', expect.objectContaining({ NODE_ENV: 'production' }))
      expect(close).toHaveBeenCalled()
      start.mockRestore()
      expect(spawn).toHaveBeenCalledTimes(1)
      expect(spawn).toHaveBeenCalledWith(
        'node',
        [
          expect.stringContaining(path.join('next', 'dist', 'bin', 'next')),
          'start',
          '--keepAliveTimeout',
          '65000',
          ...expectedArgs,
        ],
        expect.objectContaining({ env: expect.objectContaining({ PORT: '4321' }) }),
      )
    } finally {
      environment.restore()
      for (const { signal, listeners } of signalListeners) {
        for (const listener of process.listeners(signal)) {
          if (!listeners.has(listener)) process.off(signal, listener)
        }
      }
    }
  })

  it('preserves a database adapter installed by app bootstrap for CLI dispatch and scheduler probes', async () => {
    const { registerDatabaseRuntimeAdapter } = await import('@open-mercato/shared/lib/db/runtime')
    const mercato = await import('../mercato')
    const runtimeKey = Symbol.for('@open-mercato/shared.databaseRuntime.v1')
    const previous = Object.getOwnPropertyDescriptor(globalThis, runtimeKey)
    Reflect.deleteProperty(globalThis, runtimeKey)
    try {
      mercato.registerCliModules([eventsWorkerFixture as Module])
      registerDatabaseRuntimeAdapter({
        id: 'custom', version: '1', configurationKey: 'test',
        configurePool: () => ({ ready: async () => undefined, dispose: () => undefined }),
        run: (_context, callback) => callback(),
      })
      expect(mercato.getServerStartDiscovery()).toBe('full')
    } finally {
      if (previous) Object.defineProperty(globalThis, runtimeKey, previous)
      else Reflect.deleteProperty(globalThis, runtimeKey)
    }
  })

  it('projects only supervisor metadata after CLI registration and respects custom server modules', async () => {
    const mercato = await import('../mercato')
    mercato.registerCliModules([eventsWorkerFixture as Module, schedulerCliFixture as Module])
    expect(mercato.getServerStartDiscovery()).toEqual({
      workers: [{ id: 'events.test-worker', moduleId: 'events', queue: 'events', concurrency: 1 }],
      schedulerStartStatus: 'ok',
    })
    mercato.registerCliModules([{ id: 'server' } as Module])
    expect(mercato.getServerStartDiscovery()).toBe('full')
  })

  it('starts in production with the lock on a writable mount outside the app directory', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mercato-production-start-'))
    const appDir = path.join(tempDir, 'app')
    const appRuntimeDir = path.join(appDir, '.mercato')
    const lockPath = path.join(tempDir, 'runtime', 'mercato.lock')
    const env = jest.replaceProperty(process, 'env', {
      ...process.env,
      AUTO_SPAWN_WORKERS: 'false',
      OM_SERVER_START_LOCK_PATH: lockPath,
    })
    jest.spyOn(console, 'error').mockImplementation()
    jest.spyOn(console, 'log').mockImplementation()

    try {
      fs.mkdirSync(appDir)
      mockServerFileSystem({
        mkdirSync: (directory: fs.PathLike, options?: fs.MakeDirectoryOptions) => {
          if (directory === appRuntimeDir) {
            throw Object.assign(new Error('Read-only file system'), { code: 'EROFS' })
          }
          return fs.mkdirSync(directory, options)
        },
      })
      jest.doMock('../lib/resolver', () => ({
        resolveEnvironment: () => ({ appDir, rootDir: appDir }),
      }))
      jest.doMock('child_process', () =>
        buildMockChildProcessModule((args) => {
          if (pathIncludes(args[0] ?? '', 'next/dist/bin/next') && args[1] === 'start') {
            expect(fs.readdirSync(path.dirname(lockPath))).toEqual(['mercato.lock'])
            expect(JSON.parse(fs.readFileSync(lockPath, 'utf8'))).toMatchObject({ pid: process.pid })
            return { code: null, signal: 'SIGTERM' }
          }
          return undefined
        }),
      )

      const mercato = await import('../mercato')

      expect(await mercato.run(['node', 'mercato', 'server', 'start'])).toBe(0)
      expect(fs.readdirSync(path.dirname(lockPath))).toEqual([])
      expect(fs.existsSync(appRuntimeDir)).toBe(false)
    } finally {
      env.restore()
      fs.rmSync(tempDir, { recursive: true, force: true })
    }
  })

  it('refuses to spawn anything in production without a tenant encryption key, even with a dev marker (#10176)', async () => {
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation()
    const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation()
    const keyEnvNames = ['TENANT_DATA_ENCRYPTION', 'TENANT_DATA_ENCRYPTION_KEY', 'TENANT_DATA_ENCRYPTION_FALLBACK_KEY', 'VAULT_ADDR', 'VAULT_TOKEN', 'VAULT_TOKEN_FILE', 'OM_KMS_DRIVER', 'OM_DEV_SERVER_CHILD']
    const savedKeyEnv = keyEnvNames.map((name) => [name, process.env[name]] as const)
    for (const name of keyEnvNames) delete process.env[name]
    process.env.OM_DEV_SERVER_CHILD = String(process.ppid)
    try {
      jest.doMock('../lib/resolver', () => ({
        resolveEnvironment: () => ({ appDir: '/tmp/test-app', rootDir: '/tmp/test-root' }),
      }))
      jest.doMock('../lib/server-start-lock', () => ({
        acquireServerStartLock: jest.fn(() => ({ release: jest.fn() })),
      }))
      jest.doMock('child_process', () => buildMockChildProcessModule(() => undefined))

      const mercato = await import('../mercato')
      const exitCode = await mercato.run(['node', 'mercato', 'server', 'start'])

      expect(exitCode).toBe(1)
      const { spawn } = await import('child_process')
      expect(spawn as jest.Mock).not.toHaveBeenCalled()
      expect(consoleErrorSpy.mock.calls.flat().map(String).join('\n')).toContain('TENANT_DATA_ENCRYPTION_KEY')
    } finally {
      for (const [name, value] of savedKeyEnv) {
        if (value === undefined) delete process.env[name]
        else process.env[name] = value
      }
      consoleErrorSpy.mockRestore()
      consoleLogSpy.mockRestore()
    }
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
    const { spawn } = await import('child_process')
    const nextSpawn = (spawn as jest.Mock).mock.calls.find((call) =>
      pathIncludes(call[1]?.[0] ?? '', 'next/dist/bin/next') && call[1]?.includes('start'),
    )
    expect(nextSpawn?.[2]?.env.NODE_ENV).toBe('production')
    expect(nextSpawn?.[1]?.slice(1)).toEqual(['start', '--keepAliveTimeout', '65000'])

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

  registerShutdownExitCodeTests('start', mockStartServerEnvironment)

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
      generateCacheProviders: jest.fn().mockResolvedValue(undefined),
      generateKmsDrivers: jest.fn().mockResolvedValue(undefined),
      generateOcrProviders: jest.fn().mockResolvedValue(undefined),
      generateQueueProviders: jest.fn().mockResolvedValue(undefined),
    generateBackupStorageProviders: jest.fn().mockResolvedValue(undefined),
    generateStorageProviders: jest.fn().mockResolvedValue(undefined),
    generateSearchTokenProviders: jest.fn().mockResolvedValue(undefined),
    generateSchedulerProviders: jest.fn().mockResolvedValue(undefined),
    generateRateLimitAdmissionProviders: jest.fn().mockResolvedValue(undefined),
    generateRateLimitProviders: jest.fn().mockResolvedValue(undefined),
    generateEventTransportProviders: jest.fn().mockResolvedValue(undefined),
    generateVectorProviders: jest.fn().mockResolvedValue(undefined),
    generateFulltextProviders: jest.fn().mockResolvedValue(undefined),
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
    const workers = [{ id: 'events.test-worker', moduleId: 'events', queue: 'events', concurrency: 1 }]
    const exitCode = await mercato.run(['node', 'mercato', 'server', 'start'], {
      workers, schedulerStartStatus: 'missing-module',
    })

    expect(exitCode).toBe(0)
    expect(startLazyWorkerSupervisor).toHaveBeenCalledWith(expect.objectContaining({ workers }))
    expect(supervisorClose).toHaveBeenCalled()

    const { spawn } = await import('child_process')
    const allSpawnCalls = (spawn as jest.Mock).mock.calls.map((call) => call[1] as string[])
    const queueWorkerSpawn = allSpawnCalls.find((args) => args.slice(1).join(' ') === 'queue worker --all')
    expect(queueWorkerSpawn).toBeUndefined()

    consoleErrorSpy.mockRestore()
    consoleLogSpy.mockRestore()
  })
})
