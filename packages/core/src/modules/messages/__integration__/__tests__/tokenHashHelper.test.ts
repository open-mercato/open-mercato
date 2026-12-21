import { createHmac } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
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

  it('parses .env lines with exports, quotes, and inline comments', () => {
    const parsed = parseEnvValues([
      '# comment',
      'AUTH_TOKEN_SECRET="tok # value"',
      "AUTH_SECRET='single-quoted'",
      'export NEXTAUTH_SECRET=next-val # trailing comment',
      'JWT_SECRET=jwt-val',
      'EMPTY=',
    ].join('\n'))

    expect(parsed).toEqual({
      AUTH_TOKEN_SECRET: 'tok # value',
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

  it('honors process.env empty string over .env value (matching @next/env)', () => {
    const envFile = writeTempFile(
      '.env',
      'AUTH_SECRET=from-dotenv\nJWT_SECRET=from-dotenv-jwt\n',
    )

    const secret = resolveMessageTokenHashSecret({
      env: { AUTH_SECRET: '', JWT_SECRET: 'from-process-jwt' },
      envFilePaths: [envFile],
      ephemeralStatePaths: [],
    })

    expect(secret).toBe('from-process-jwt')
  })

  it('prefers matching ephemeral-env.json jwtSecret over placeholder .env JWT_SECRET', () => {
    const envFile = writeTempFile('.env', 'JWT_SECRET=change-me-dev-secret\n')
    const stateFile = writeTempFile(
      'ephemeral-env.json',
      JSON.stringify({
        status: 'running',
        baseUrl: 'http://127.0.0.1:5001',
        jwtSecret: 'om-ephemeral-integration-jwt-secret',
      }),
    )

    expect(
      resolveMessageTokenHashSecret({
        env: {},
        baseUrl: 'http://localhost:5001',
        envFilePaths: [envFile],
        ephemeralStatePaths: [stateFile],
      }),
    ).toBe('om-ephemeral-integration-jwt-secret')

    // Different port must not reuse the ephemeral state secret.
    expect(
      resolveMessageTokenHashSecret({
        env: {},
        baseUrl: 'http://127.0.0.1:3000',
        envFilePaths: [envFile],
        ephemeralStatePaths: [stateFile],
      }),
    ).toBe('change-me-dev-secret')
  })

  it('prefers AUTH_TOKEN_SECRET > AUTH_SECRET > NEXTAUTH_SECRET > process.env.JWT_SECRET', () => {
    const stateFile = writeTempFile(
      'ephemeral-env.json',
      JSON.stringify({
        status: 'running',
        baseUrl: 'http://127.0.0.1:5001',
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
    ).toBe('d')
  })

  it('computes the exact HMAC-SHA-256 hex digest matching tokenHash.ts', () => {
    const rawToken = 'tc-api-msg-020-valid-123'
    const secret = 'ephemeral-secret-under-test'
    const stateFile = writeTempFile(
      'ephemeral-env.json',
      JSON.stringify({
        status: 'running',
        baseUrl: 'http://127.0.0.1:5001',
        jwtSecret: secret,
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
