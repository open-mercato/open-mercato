import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  ENTERPRISE_GDPR_STARTUP_NOTICE_MESSAGE,
  ENTERPRISE_GDPR_STARTUP_WARNING_EMITTED_ENV,
} from '@open-mercato/shared/lib/enterprise/gdpr-warning'
import { resetEnterpriseGdprStartupNoticeForTests } from '@open-mercato/shared/lib/enterprise/gdpr-warning-server'

function pathIncludes(candidate: string, segment: string): boolean {
  return candidate.replace(/\\/g, '/').includes(segment)
}

function buildMockChildProcessModule(
  resolveExit: (args: string[]) => { code: number | null; signal?: NodeJS.Signals | null } | undefined,
) {
  const spawn = jest.fn((_command: string, args: string[] = []) => {
    const child = new EventEmitter() as EventEmitter & {
      stdout: EventEmitter
      stderr: EventEmitter
      killed: boolean
      exitCode: number | null
      signalCode: NodeJS.Signals | null
      kill: jest.Mock
    }
    child.stdout = new EventEmitter()
    child.stderr = new EventEmitter()
    child.killed = false
    child.exitCode = null
    child.signalCode = null
    child.kill = jest.fn(() => {
      child.killed = true
      if (child.exitCode === null && child.signalCode === null) {
        child.signalCode = 'SIGTERM'
        queueMicrotask(() => child.emit('exit', null, 'SIGTERM'))
      }
      return true
    })

    const exit = resolveExit(args)
    if (exit) {
      queueMicrotask(() => {
        child.exitCode = exit.code
        child.signalCode = exit.signal ?? null
        child.emit('exit', exit.code, exit.signal ?? null)
      })
    }
    return child
  })
  return { spawn }
}

describe('CLI server startup Enterprise GDPR notice', () => {
  const originalEnv = { ...process.env }
  const tempDirs: string[] = []

  function createFixtureAppDir(options: { includeEnterprise: boolean }): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'om-cli-gdpr-'))
    tempDirs.push(dir)
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({
        name: 'fixture-app',
        dependencies: options.includeEnterprise
          ? { '@open-mercato/enterprise': '0.11.0' }
          : { '@open-mercato/core': '0.11.0' },
      }),
    )
    if (options.includeEnterprise) {
      const entDir = path.join(dir, 'node_modules', '@open-mercato', 'enterprise')
      fs.mkdirSync(entDir, { recursive: true })
      fs.writeFileSync(
        path.join(entDir, 'package.json'),
        JSON.stringify({ name: '@open-mercato/enterprise', version: '0.11.0' }),
      )
    }
    const nextBinDir = path.join(dir, 'node_modules', 'next', 'dist', 'bin')
    fs.mkdirSync(nextBinDir, { recursive: true })
    fs.writeFileSync(path.join(nextBinDir, 'next'), '')
    const cliBinDir = path.join(dir, 'node_modules', '@open-mercato', 'cli', 'bin')
    fs.mkdirSync(cliBinDir, { recursive: true })
    fs.writeFileSync(path.join(cliBinDir, 'mercato'), '')
    fs.mkdirSync(path.join(dir, '.mercato', 'next'), { recursive: true })
    fs.writeFileSync(path.join(dir, '.mercato', 'next', 'BUILD_ID'), 'test-build')
    return dir
  }

  beforeEach(() => {
    jest.resetModules()
    resetEnterpriseGdprStartupNoticeForTests()
    for (const key of Object.keys(process.env)) {
      if (!(key in originalEnv)) delete process.env[key]
    }
    Object.assign(process.env, originalEnv)
    process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY = 'server-gdpr-unit-test-fixture-key'
    delete process.env.OM_ENABLE_ENTERPRISE_MODULES
    delete process.env.OM_DISABLE_GDPR_WARNING
    delete process.env[ENTERPRISE_GDPR_STARTUP_WARNING_EMITTED_ENV]
    process.env.AUTO_SPAWN_WORKERS = 'off'
    process.env.AUTO_SPAWN_SCHEDULER = 'off'
    process.env.OM_DEV_IN_PROCESS_GENERATE_WATCH = 'false'
  })

  afterEach(() => {
    resetEnterpriseGdprStartupNoticeForTests()
    for (const key of Object.keys(process.env)) {
      if (!(key in originalEnv)) delete process.env[key]
    }
    Object.assign(process.env, originalEnv)
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  async function runServerCommand(
    command: 'dev' | 'start',
    appDir: string,
  ): Promise<{ exitCode: number; warnings: string[]; nextSpawnEnv: NodeJS.ProcessEnv | undefined }> {
    const warnings: string[] = []
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
      warnings.push(args.map((value) => String(value)).join(' '))
    })
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined)
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined)

    try {
      jest.doMock('../lib/resolver', () => ({
        resolveEnvironment: () => ({ appDir, rootDir: appDir }),
        createResolver: () => ({}),
      }))
      jest.doMock('../lib/generators', () => ({
        generateModulePackageSources: jest.fn().mockResolvedValue(undefined),
      }))
      jest.doMock('../lib/server-start-lock', () => ({
        acquireServerStartLock: jest.fn(() => ({ release: jest.fn() })),
      }))
      jest.doMock('child_process', () =>
        buildMockChildProcessModule((args) =>
          pathIncludes(args[0] ?? '', 'next/dist/bin/next') ? { code: null, signal: 'SIGTERM' } : undefined,
        ),
      )

      const mercato = await import('../mercato')
      const exitCode = await mercato.run(['node', 'mercato', 'server', command])
      const { spawn } = await import('child_process')
      const nextCall = (spawn as jest.Mock).mock.calls.find((call) =>
        pathIncludes(call[1]?.[0] ?? '', 'next/dist/bin/next') && call[1]?.includes(command),
      )
      const gdprWarnings = warnings.filter((line) => line.includes('GDPR') || line.includes('openmercato.com/pricing'))
      return {
        exitCode,
        warnings: gdprWarnings,
        nextSpawnEnv: nextCall?.[2]?.env as NodeJS.ProcessEnv | undefined,
      }
    } finally {
      warnSpy.mockRestore()
      logSpy.mockRestore()
      errorSpy.mockRestore()
    }
  }

  it.each(['dev', 'start'] as const)(
    'emits the Enterprise GDPR warning once on `mercato server %s` when Enterprise is unavailable and propagates emitted env to Next.js',
    async (mode) => {
      const ossDir = createFixtureAppDir({ includeEnterprise: false })
      process.env.OM_ENABLE_ENTERPRISE_MODULES = 'true'

      const result = await runServerCommand(mode, ossDir)

      expect(result.exitCode).toBe(0)
      expect(result.warnings).toEqual([ENTERPRISE_GDPR_STARTUP_NOTICE_MESSAGE])
      expect(result.warnings[0]).toContain('https://www.openmercato.com/pricing')
      expect(result.nextSpawnEnv?.[ENTERPRISE_GDPR_STARTUP_WARNING_EMITTED_ENV]).toBe('1')
    },
  )

  it.each(['dev', 'start'] as const)(
    'emits the warning on `mercato server %s` when Enterprise is installed but disabled by default',
    async (mode) => {
      const entDir = createFixtureAppDir({ includeEnterprise: true })
      delete process.env.OM_ENABLE_ENTERPRISE_MODULES

      const result = await runServerCommand(mode, entDir)

      expect(result.exitCode).toBe(0)
      expect(result.warnings).toEqual([ENTERPRISE_GDPR_STARTUP_NOTICE_MESSAGE])
      expect(result.nextSpawnEnv?.[ENTERPRISE_GDPR_STARTUP_WARNING_EMITTED_ENV]).toBe('1')
    },
  )

  it.each(['dev', 'start'] as const)(
    'suppresses the warning on `mercato server %s` when OM_DISABLE_GDPR_WARNING=true',
    async (mode) => {
      const ossDir = createFixtureAppDir({ includeEnterprise: false })
      process.env.OM_DISABLE_GDPR_WARNING = 'true'

      const result = await runServerCommand(mode, ossDir)

      expect(result.exitCode).toBe(0)
      expect(result.warnings).toEqual([])
      expect(result.nextSpawnEnv?.[ENTERPRISE_GDPR_STARTUP_WARNING_EMITTED_ENV]).toBeUndefined()
    },
  )

  it.each(['dev', 'start'] as const)(
    'suppresses the warning on `mercato server %s` when Enterprise is installed and enabled',
    async (mode) => {
      const entDir = createFixtureAppDir({ includeEnterprise: true })
      process.env.OM_ENABLE_ENTERPRISE_MODULES = 'true'

      const result = await runServerCommand(mode, entDir)

      expect(result.exitCode).toBe(0)
      expect(result.warnings).toEqual([])
      expect(result.nextSpawnEnv?.[ENTERPRISE_GDPR_STARTUP_WARNING_EMITTED_ENV]).toBeUndefined()
    },
  )

  it('does not emit the startup warning on unrelated CLI commands like help', async () => {
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined)
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined)
    try {
      const mercato = await import('../mercato')
      const exitCode = await mercato.run(['node', 'mercato', '--help'])

      expect(exitCode).toBe(0)
      expect(warnSpy).not.toHaveBeenCalled()
    } finally {
      warnSpy.mockRestore()
      logSpy.mockRestore()
    }
  })
})
