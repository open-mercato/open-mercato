import { createHmac } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  hashMessageAccessTokenForSeed,
  parseEnvValues,
  resolveMessageTokenHashSecret,
} from '../tokenHashHelper'

describe('messages integration tokenHashHelper', () => {
  let tmpDir: string

  beforeEach(() => {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), 'om-msg-token-hash-'))
  })

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true })
  })

  function writeTempFile(name: string, content: string): string {
    const filePath = path.join(tmpDir, name)
    writeFileSync(filePath, content, 'utf8')
    return filePath
  }

  it('parses .env lines with exports, quotes, escapes, and inline comments', () => {
    const parsed = parseEnvValues([
      '# comment',
      'AUTH_TOKEN_SECRET="tok \\"quoted\\" # value"',
      "AUTH_SECRET='single-quoted'",
      'export\tNEXTAUTH_SECRET=next-val # trailing comment',
      'JWT_SECRET=jwt-val',
      'EMPTY=',
    ].join('\n'))

    expect(parsed).toEqual({
      AUTH_TOKEN_SECRET: 'tok "quoted" # value',
      AUTH_SECRET: 'single-quoted',
      NEXTAUTH_SECRET: 'next-val',
      JWT_SECRET: 'jwt-val',
      EMPTY: '',
    })
  })

  it('matches Next.js .env merge precedence when .env sets AUTH_SECRET and process.env only sets JWT_SECRET', () => {
    const envFile = writeTempFile(
      '.env',
      'AUTH_SECRET=change-me-dev-auth-secret\nJWT_SECRET=change-me-dev-secret\n',
    )

    const secret = resolveMessageTokenHashSecret({
      env: { JWT_SECRET: 'om-ephemeral-integration-jwt-secret' },
      envFilePaths: [envFile],
      ephemeralStatePaths: [],
    })

    expect(secret).toBe('change-me-dev-auth-secret')
  })

  it('honors process.env empty string over .env value (matching @next/env) and never falls back to JWT_SECRET', () => {
    const envFile = writeTempFile(
      '.env',
      'AUTH_SECRET=from-dotenv\nJWT_SECRET=from-dotenv-jwt\n',
    )

    const secret = resolveMessageTokenHashSecret({
      env: { AUTH_SECRET: '', JWT_SECRET: 'from-process-jwt' },
      envFilePaths: [envFile],
      ephemeralStatePaths: [],
    })

    expect(secret).toBeUndefined()
  })

  it('prefers live matching ephemeral-env.json authTokenSecret over placeholder .env AUTH_SECRET and ignores JWT_SECRET', () => {
    const envFile = writeTempFile('.env', 'AUTH_SECRET=change-me-dev-auth-secret\nJWT_SECRET=change-me-dev-secret\n')
    const stateFile = writeTempFile(
      'ephemeral-env.json',
      JSON.stringify({
        status: 'running',
        baseUrl: 'http://127.0.0.1:5001',
        authTokenSecret: 'ephemeral-auth-token-secret',
        jwtSecret: 'ephemeral-jwt-secret-ignored',
        ownerPid: process.pid,
      }),
    )

    expect(
      resolveMessageTokenHashSecret({
        env: { JWT_SECRET: 'change-me-dev-secret' },
        baseUrl: 'http://localhost:5001',
        envFilePaths: [envFile],
        ephemeralStatePaths: [stateFile],
      }),
    ).toBe('ephemeral-auth-token-secret')

    // Stale ownerPid must be ignored so .env AUTH_SECRET is used instead.
    const staleStateFile = writeTempFile(
      'stale-ephemeral-env.json',
      JSON.stringify({
        status: 'running',
        baseUrl: 'http://127.0.0.1:5001',
        authTokenSecret: 'stale-ephemeral-auth-token-secret',
        ownerPid: 999999999,
      }),
    )
    expect(
      resolveMessageTokenHashSecret({
        env: { AUTH_SECRET: 'live-process-auth' },
        baseUrl: 'http://localhost:5001',
        envFilePaths: [envFile],
        ephemeralStatePaths: [staleStateFile],
      }),
    ).toBe('live-process-auth')

    // Different port must not reuse the ephemeral state secret.
    expect(
      resolveMessageTokenHashSecret({
        env: {},
        baseUrl: 'http://127.0.0.1:3000',
        envFilePaths: [envFile],
        ephemeralStatePaths: [stateFile],
      }),
    ).toBe('change-me-dev-auth-secret')
  })

  it('loads Next.js .env.production.local > .env.local > .env.production > .env from app root', () => {
    const appDir = path.join(tmpDir, 'apps', 'mercato')
    const cwdSpy = jest.spyOn(process, 'cwd').mockReturnValue(tmpDir)
    mkdirSync(appDir, { recursive: true })
    try {
      // Repo-root .env must be ignored (Next.js running in apps/mercato never reads it).
      writeFileSync(path.join(tmpDir, '.env'), 'AUTH_SECRET=repo-root-ignored\n', 'utf8')
      writeFileSync(path.join(appDir, '.env'), 'AUTH_SECRET=base-env\n', 'utf8')
      writeFileSync(path.join(appDir, '.env.production'), 'AUTH_SECRET=prod-env\n', 'utf8')
      writeFileSync(path.join(appDir, '.env.local'), 'AUTH_SECRET=local-env\n', 'utf8')
      writeFileSync(path.join(appDir, '.env.production.local'), 'AUTH_SECRET=prod-local-env\n', 'utf8')

      expect(resolveMessageTokenHashSecret({ env: {}, ephemeralStatePaths: [] })).toBe('prod-local-env')

      rmSync(path.join(appDir, '.env.production.local'))
      expect(resolveMessageTokenHashSecret({ env: {}, ephemeralStatePaths: [] })).toBe('local-env')

      rmSync(path.join(appDir, '.env.local'))
      expect(resolveMessageTokenHashSecret({ env: {}, ephemeralStatePaths: [] })).toBe('prod-env')

      rmSync(path.join(appDir, '.env.production'))
      expect(resolveMessageTokenHashSecret({ env: {}, ephemeralStatePaths: [] })).toBe('base-env')

      rmSync(path.join(appDir, '.env'))
      expect(resolveMessageTokenHashSecret({ env: {}, ephemeralStatePaths: [] })).toBeUndefined()
    } finally {
      cwdSpy.mockRestore()
    }
  })

  it('does not leak process.env.OM_TEST_APP_ROOT when an explicit env object omits it', () => {
    const standaloneDir = path.join(tmpDir, 'standalone')
    const monorepoAppDir = path.join(tmpDir, 'apps', 'mercato')
    mkdirSync(standaloneDir, { recursive: true })
    mkdirSync(monorepoAppDir, { recursive: true })
    writeFileSync(path.join(standaloneDir, '.env'), 'AUTH_SECRET=standalone-secret\n', 'utf8')
    writeFileSync(path.join(monorepoAppDir, '.env'), 'AUTH_SECRET=monorepo-secret\n', 'utf8')

    const prevAppRoot = process.env.OM_TEST_APP_ROOT
    process.env.OM_TEST_APP_ROOT = standaloneDir
    const cwdSpy = jest.spyOn(process, 'cwd').mockReturnValue(tmpDir)
    try {
      expect(resolveMessageTokenHashSecret({ env: {}, ephemeralStatePaths: [] })).toBe('monorepo-secret')
      expect(
        resolveMessageTokenHashSecret({
          env: { OM_TEST_APP_ROOT: standaloneDir },
          ephemeralStatePaths: [],
        }),
      ).toBe('standalone-secret')
    } finally {
      cwdSpy.mockRestore()
      if (prevAppRoot === undefined) delete process.env.OM_TEST_APP_ROOT
      else process.env.OM_TEST_APP_ROOT = prevAppRoot
    }
  })

  it('prefers process.env AUTH_TOKEN_SECRET > AUTH_SECRET > NEXTAUTH_SECRET > ephemeral authTokenSecret > .env and ignores JWT_SECRET', () => {
    const stateFile = writeTempFile(
      'ephemeral-env.json',
      JSON.stringify({
        status: 'running',
        baseUrl: 'http://127.0.0.1:5001',
        authTokenSecret: 'ephemeral-auth-token',
        jwtSecret: 'ephemeral-jwt',
      }),
    )

    expect(
      resolveMessageTokenHashSecret({
        env: {
          AUTH_TOKEN_SECRET: 'a',
          AUTH_SECRET: 'b',
          NEXTAUTH_SECRET: 'c',
          JWT_SECRET: 'd',
        },
        baseUrl: 'http://127.0.0.1:5001',
        envFilePaths: [],
        ephemeralStatePaths: [stateFile],
      }),
    ).toBe('a')

    expect(
      resolveMessageTokenHashSecret({
        env: {
          AUTH_SECRET: 'b',
          NEXTAUTH_SECRET: 'c',
          JWT_SECRET: 'd',
        },
        baseUrl: 'http://127.0.0.1:5001',
        envFilePaths: [],
        ephemeralStatePaths: [stateFile],
      }),
    ).toBe('b')

    expect(
      resolveMessageTokenHashSecret({
        env: {
          NEXTAUTH_SECRET: 'c',
          JWT_SECRET: 'd',
        },
        baseUrl: 'http://127.0.0.1:5001',
        envFilePaths: [],
        ephemeralStatePaths: [stateFile],
      }),
    ).toBe('c')

    expect(
      resolveMessageTokenHashSecret({
        env: {
          JWT_SECRET: 'd',
        },
        baseUrl: 'http://127.0.0.1:5001',
        envFilePaths: [],
        ephemeralStatePaths: [stateFile],
      }),
    ).toBe('ephemeral-auth-token')

    expect(
      resolveMessageTokenHashSecret({
        env: {
          JWT_SECRET: 'd',
        },
        baseUrl: 'http://127.0.0.1:5001',
        envFilePaths: [],
        ephemeralStatePaths: [],
      }),
    ).toBeUndefined()

    expect(
      resolveMessageTokenHashSecret({
        env: {
          AUTH_TOKEN_SECRET: undefined,
        },
        baseUrl: 'http://127.0.0.1:5001',
        envFilePaths: [writeTempFile('.env-undef', 'AUTH_TOKEN_SECRET=from-file\n')],
        ephemeralStatePaths: [],
      }),
    ).toBe('from-file')
  })

  it('computes the exact HMAC-SHA-256 hex digest matching tokenHash.ts', () => {
    const rawToken = 'tc-api-msg-020-valid-123'
    const secret = 'ephemeral-secret-under-test'
    const stateFile = writeTempFile(
      'ephemeral-env.json',
      JSON.stringify({
        status: 'running',
        baseUrl: 'http://127.0.0.1:5001',
        authTokenSecret: secret,
      }),
    )

    expect(
      hashMessageAccessTokenForSeed(rawToken, {
        env: {},
        baseUrl: 'http://127.0.0.1:5001',
        envFilePaths: [],
        ephemeralStatePaths: [stateFile],
      }),
    ).toBe(createHmac('sha256', secret).update(rawToken).digest('hex'))
  })

  it('falls back to hashAuthToken when no secret is configured anywhere', () => {
    const rawToken = 'tc-api-msg-020-fallback'
    const prevEnv = {
      AUTH_TOKEN_SECRET: process.env.AUTH_TOKEN_SECRET,
      AUTH_SECRET: process.env.AUTH_SECRET,
      NEXTAUTH_SECRET: process.env.NEXTAUTH_SECRET,
      JWT_SECRET: process.env.JWT_SECRET,
    }
    delete process.env.AUTH_TOKEN_SECRET
    delete process.env.AUTH_SECRET
    delete process.env.NEXTAUTH_SECRET
    delete process.env.JWT_SECRET
    try {
      const { hashAuthToken } = require('@open-mercato/core/modules/auth/lib/tokenHash')
      expect(
        hashMessageAccessTokenForSeed(rawToken, {
          env: {},
          envFilePaths: [],
          ephemeralStatePaths: [],
        }),
      ).toBe(hashAuthToken(rawToken))
    } finally {
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
    }
  })
})
