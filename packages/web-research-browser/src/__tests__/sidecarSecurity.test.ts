import { PassThrough } from 'node:stream'
import { encodeLine, type SidecarRequest, decodeLine } from '../protocol'

const mockSpawn = jest.fn()

jest.mock('node:child_process', () => ({
  spawn: (...args: unknown[]) => mockSpawn(...args),
}))

import { SIDECAR_ENV_ALLOWLIST, buildSidecarEnv, createSidecar, resolveSidecarPath } from '../client'

function fakeSpawnedChild() {
  const stdout = new PassThrough({ encoding: 'utf8' })
  const stderr = new PassThrough({ encoding: 'utf8' })
  const exitHandlers: Array<(code: number | null) => void> = []
  return {
    stdin: {
      on: jest.fn(),
      write(chunk: string) {
        const request = decodeLine(chunk.trim()) as SidecarRequest
        stdout.write(encodeLine({ id: request.id, ok: true, result: { ready: true } }))
        return true
      },
    },
    stdout,
    stderr,
    once(_event: string, handler: (code: number | null) => void) {
      exitHandlers.push(handler)
    },
    kill: jest.fn(() => {
      for (const handler of exitHandlers.splice(0)) handler(0)
      return true
    }),
  }
}

describe('sidecar spawn security (#13870)', () => {
  const savedEnv = { ...process.env }

  beforeEach(() => {
    jest.clearAllMocks()
    mockSpawn.mockImplementation(() => fakeSpawnedChild())
  })

  afterEach(() => {
    for (const key of Object.keys(process.env)) {
      if (!(key in savedEnv)) delete process.env[key]
    }
    Object.assign(process.env, savedEnv)
  })

  it('builds a minimal sidecar environment without application secrets or loader flags', () => {
    const sourceEnv: Record<string, string | undefined> = {
      PATH: '/usr/bin:/bin',
      HOME: '/home/app',
      TMPDIR: '/tmp',
      PLAYWRIGHT_BROWSERS_PATH: '/ms-playwright',
      OM_WEB_RESEARCH_BROWSER_NO_SANDBOX: '1',
      DATABASE_URL: 'postgres://user:secret@db.internal/prod',
      JWT_SECRET: 'jwt-super-secret',
      AUTH_SECRET: 'auth-super-secret',
      TENANT_DATA_ENCRYPTION_FALLBACK_KEY: 'enc-super-secret',
      VAULT_TOKEN: 'hvs.secret-token',
      OPENAI_API_KEY: 'sk-openai-secret',
      ANTHROPIC_API_KEY: 'sk-ant-secret',
      AWS_SECRET_ACCESS_KEY: 'aws-secret',
      NODE_OPTIONS: '--require=/tmp/evil.js',
      NODE_PATH: '/tmp/evil-modules',
      LD_PRELOAD: '/tmp/evil.so',
      DYLD_INSERT_LIBRARIES: '/tmp/evil.dylib',
    }

    const sanitized = buildSidecarEnv(sourceEnv)

    expect(sanitized).toEqual({
      PATH: '/usr/bin:/bin',
      HOME: '/home/app',
      TMPDIR: '/tmp',
      PLAYWRIGHT_BROWSERS_PATH: '/ms-playwright',
      OM_WEB_RESEARCH_BROWSER_NO_SANDBOX: '1',
    })
    expect(Object.isFrozen(SIDECAR_ENV_ALLOWLIST)).toBe(true)
    for (const forbidden of [
      'DATABASE_URL',
      'JWT_SECRET',
      'AUTH_SECRET',
      'TENANT_DATA_ENCRYPTION_FALLBACK_KEY',
      'VAULT_TOKEN',
      'OPENAI_API_KEY',
      'ANTHROPIC_API_KEY',
      'AWS_SECRET_ACCESS_KEY',
      'NODE_OPTIONS',
      'NODE_PATH',
      'LD_PRELOAD',
      'DYLD_INSERT_LIBRARIES',
    ]) {
      expect(Object.hasOwn(sanitized, forbidden)).toBe(false)
      expect(SIDECAR_ENV_ALLOWLIST).not.toContain(forbidden)
    }
  })

  it('spawns only the fixed bundled script path after "--" with a minimal sanitized env', async () => {
    process.env.DATABASE_URL = 'postgres://user:secret@db.internal/prod'
    process.env.JWT_SECRET = 'jwt-super-secret'
    process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY = 'enc-super-secret'
    process.env.NODE_OPTIONS = '--eval=process.exit(99)'
    process.env.PLAYWRIGHT_BROWSERS_PATH = '/ms-playwright'

    const sidecar = createSidecar({
      sidecarPath: '--eval=process.stderr.write("MARK");process.exit(3)',
      callTimeoutMs: 500,
      closeTimeoutMs: 50,
    })

    await expect(sidecar.call('ping')).resolves.toEqual({ ready: true })
    await sidecar.close()

    expect(mockSpawn).toHaveBeenCalledTimes(1)
    const [command, args, spawnOptions] = mockSpawn.mock.calls[0] as [
      string,
      string[],
      { stdio: string[]; env: NodeJS.ProcessEnv },
    ]
    expect(command).toBe(process.execPath)
    expect(args).toEqual(['--', resolveSidecarPath()])
    expect(args.join(' ')).not.toContain('--eval=')
    expect(spawnOptions.stdio).toEqual(['pipe', 'pipe', 'pipe'])
    expect(spawnOptions.env.PLAYWRIGHT_BROWSERS_PATH).toBe('/ms-playwright')
    expect(spawnOptions.env.DATABASE_URL).toBeUndefined()
    expect(spawnOptions.env.JWT_SECRET).toBeUndefined()
    expect(spawnOptions.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY).toBeUndefined()
    expect(spawnOptions.env.NODE_OPTIONS).toBeUndefined()
  })
})
