import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import {
  assertEnvFileSafeInGit,
  computeRailwayVariables,
  generateProtectedSecrets,
  parseEnvFile,
} from '../env'

describe('Railway environment variables', () => {
  it('parses common dotenv syntax', () => {
    expect(parseEnvFile(`
# comment
PLAIN=value
export QUOTED="hello world"
SINGLE='x'
`)).toEqual({
      PLAIN: 'value',
      QUOTED: 'hello world',
      SINGLE: 'x',
    })
  })

  it('generates missing protected secrets and preserves existing ones', () => {
    const partial = generateProtectedSecrets({ AUTH_SECRET: 'existing-auth' })
    expect(partial.AUTH_SECRET).toBe('existing-auth')
    expect(partial.JWT_SECRET).toHaveLength(128)
    expect(partial.AUTH_TOKEN_SECRET).toHaveLength(128)
    expect(partial.AUTH_TOKEN_SECRET).not.toBe('existing-auth')
    expect(partial.TENANT_DATA_ENCRYPTION_FALLBACK_KEY.length).toBeGreaterThan(30)
    expect(partial.QUEUE_PAYLOAD_ENCRYPTION_KEY.length).toBeGreaterThan(30)

    const preserved = generateProtectedSecrets({
      AUTH_SECRET: 'existing-auth',
      JWT_SECRET: 'existing-jwt',
      AUTH_TOKEN_SECRET: 'existing-token-secret',
      TENANT_DATA_ENCRYPTION_FALLBACK_KEY: 'existing-enc-key',
      QUEUE_PAYLOAD_ENCRYPTION_KEY: 'existing-queue-key',
    })
    expect(preserved).toEqual({
      AUTH_SECRET: 'existing-auth',
      JWT_SECRET: 'existing-jwt',
      AUTH_TOKEN_SECRET: 'existing-token-secret',
      TENANT_DATA_ENCRYPTION_FALLBACK_KEY: 'existing-enc-key',
      QUEUE_PAYLOAD_ENCRYPTION_KEY: 'existing-queue-key',
    })
    expect(preserved.AUTH_TOKEN_SECRET_LEGACY_CUTOVER_AT).toBeUndefined()
  })

  it.each<[string, Record<string, string>, boolean]>([
    [
      'existing AUTH_SECRET',
      { AUTH_SECRET: 'deployed-auth-secret', NEXTAUTH_SECRET: 'deployed-nextauth-secret', JWT_SECRET: 'deployed-jwt-secret' },
      true,
    ],
    [
      'existing NEXTAUTH_SECRET',
      { NEXTAUTH_SECRET: 'deployed-nextauth-secret', JWT_SECRET: 'deployed-jwt-secret' },
      true,
    ],
    [
      'JWT_SECRET only (never reused for token hashing)',
      { JWT_SECRET: 'deployed-jwt-secret' },
      false,
    ],
    [
      'fresh deployment with no secrets',
      {},
      false,
    ],
  ])('always generates a fresh AUTH_TOKEN_SECRET when missing (%s)', (_scenario, existing, expectsLegacyCutover) => {
    const now = new Date('2027-01-02T00:00:00.000Z')
    const secrets = generateProtectedSecrets(existing, { now })

    expect(secrets.AUTH_TOKEN_SECRET).toHaveLength(128)
    expect(secrets.AUTH_TOKEN_SECRET).not.toBe(existing.AUTH_SECRET)
    expect(secrets.AUTH_TOKEN_SECRET).not.toBe(existing.NEXTAUTH_SECRET)
    expect(secrets.AUTH_TOKEN_SECRET).not.toBe(existing.JWT_SECRET)
    expect(secrets.AUTH_TOKEN_SECRET).not.toBe(secrets.AUTH_SECRET)
    expect(secrets.AUTH_TOKEN_SECRET).not.toBe(secrets.JWT_SECRET)

    if (expectsLegacyCutover) {
      expect(secrets.AUTH_TOKEN_SECRET_LEGACY_CUTOVER_AT).toBe('2027-01-09T00:00:00.000Z')
    } else {
      expect(secrets.AUTH_TOKEN_SECRET_LEGACY_CUTOVER_AT).toBeUndefined()
    }

    const appVars = computeRailwayVariables({
      env: existing,
      role: 'app',
      workerEnabled: true,
      protectedSecrets: secrets,
    })
    const workerVars = computeRailwayVariables({
      env: existing,
      role: 'worker',
      workerEnabled: true,
      protectedSecrets: secrets,
    })
    expect(appVars.AUTH_TOKEN_SECRET).toBe(secrets.AUTH_TOKEN_SECRET)
    expect(workerVars.AUTH_TOKEN_SECRET).toBe(secrets.AUTH_TOKEN_SECRET)
  })

  it('preserves deployed AUTH_SECRET and AUTH_TOKEN_SECRET ahead of local values on redeploy', () => {
    const localEnv = {
      AUTH_SECRET: 'local-auth-secret',
      JWT_SECRET: 'local-jwt-secret',
      AUTH_TOKEN_SECRET: 'local-token-secret',
    }
    const existingVariables = {
      AUTH_SECRET: 'deployed-auth-secret',
      JWT_SECRET: 'deployed-jwt-secret',
      AUTH_TOKEN_SECRET: 'deployed-token-secret',
    }
    const merged = generateProtectedSecrets({ ...localEnv, ...existingVariables })
    expect(merged.AUTH_SECRET).toBe('deployed-auth-secret')
    expect(merged.JWT_SECRET).toBe('deployed-jwt-secret')
    expect(merged.AUTH_TOKEN_SECRET).toBe('deployed-token-secret')
    expect(merged.AUTH_TOKEN_SECRET_LEGACY_CUTOVER_AT).toBeUndefined()
  })

  it('computes app and worker settings without leaking Railway tokens', () => {
    const variables = computeRailwayVariables({
      env: {
        RAILWAY_API_TOKEN: 'never-upload',
        CUSTOM_SETTING: 'enabled',
      },
      role: 'app',
      workerEnabled: true,
      appUrl: 'https://example.up.railway.app',
      protectedSecrets: {
        AUTH_SECRET: 'auth',
        JWT_SECRET: 'jwt',
        TENANT_DATA_ENCRYPTION_FALLBACK_KEY: 'encryption',
      },
    })
    expect(variables).toMatchObject({
      DATABASE_URL: '${{Postgres.DATABASE_URL}}',
      REDIS_URL: '${{Redis.REDIS_URL}}',
      CACHE_STRATEGY: 'redis',
      QUEUE_STRATEGY: 'async',
      AUTO_SPAWN_WORKERS: 'false',
      PORT: '3000',
      APP_URL: 'https://example.up.railway.app',
      CUSTOM_SETTING: 'enabled',
      OM_AI_MODEL: 'gpt-5.4-mini',
      OM_MCP_MUTATION_MODE: 'approval',
    })
    expect(variables.RAILWAY_API_TOKEN).toBeUndefined()
  })

  it('preserves an explicit OM_MCP_MUTATION_MODE override for Railway deployments', () => {
    const variables = computeRailwayVariables({
      env: { OM_MCP_MUTATION_MODE: 'deny' },
      role: 'app',
      workerEnabled: false,
      protectedSecrets: {
        AUTH_SECRET: 'auth',
        JWT_SECRET: 'jwt',
        TENANT_DATA_ENCRYPTION_FALLBACK_KEY: 'encryption',
      },
    })
    expect(variables.OM_MCP_MUTATION_MODE).toBe('deny')
  })

  it('strips app-only auth secrets and local tokens from Railway worker variables while preserving AUTH_TOKEN_SECRET and APP_URL', () => {
    const workerVars = computeRailwayVariables({
      env: {
        GITHUB_TOKEN: 'ghp_local_token',
        NEXT_PUBLIC_APP_NAME: 'Demo',
        CUSTOM_WORKER_FLAG: 'yes',
      },
      role: 'worker',
      workerEnabled: true,
      appUrl: 'https://example.up.railway.app',
      protectedSecrets: {
        AUTH_SECRET: 'auth-secret',
        JWT_SECRET: 'jwt-secret',
        AUTH_TOKEN_SECRET: 'token-hash-secret',
        TENANT_DATA_ENCRYPTION_FALLBACK_KEY: 'encryption-key',
        QUEUE_PAYLOAD_ENCRYPTION_KEY: 'queue-key',
      },
    })
    expect(workerVars.AUTH_SECRET).toBeUndefined()
    expect(workerVars.JWT_SECRET).toBeUndefined()
    expect(workerVars.AUTH_TOKEN_SECRET).toBe('token-hash-secret')
    expect(workerVars.APP_URL).toBe('https://example.up.railway.app')
    expect(workerVars.NEXT_PUBLIC_APP_URL).toBeUndefined()
    expect(workerVars.GITHUB_TOKEN).toBeUndefined()
    expect(workerVars.NEXT_PUBLIC_APP_NAME).toBeUndefined()
    expect(workerVars.TENANT_DATA_ENCRYPTION_FALLBACK_KEY).toBe('encryption-key')
    expect(workerVars.CUSTOM_WORKER_FLAG).toBe('yes')
    expect(workerVars.QUEUE_PAYLOAD_ENCRYPTION_KEY).toBe('queue-key')
    expect(workerVars.QUEUE_PAYLOAD_ENCRYPTION_MODE).toBe('write')
  })

  it('assertEnvFileSafeInGit rejects tracked or unignored env files and accepts ignored ones including relative subdirs', () => {
    const dir = mkdtempSync(join(tmpdir(), 'om-railway-env-'))
    const prevCwd = process.cwd()
    try {
      spawnSync('git', ['init'], { cwd: dir, stdio: 'ignore' })
      spawnSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' })
      spawnSync('git', ['config', 'user.name', 'Test'], { cwd: dir, stdio: 'ignore' })
      writeFileSync(join(dir, '.gitignore'), '.env.*\n!.env.example\n', 'utf8')
      mkdirSync(join(dir, 'sub'), { recursive: true })

      const ignoredPath = join(dir, 'sub', '.env.production')
      writeFileSync(ignoredPath, 'FOO=bar\n', 'utf8')
      process.chdir(dir)
      expect(() => assertEnvFileSafeInGit('sub/.env.production')).not.toThrow()

      const unignoredPath = join(dir, 'sub', 'custom.env')
      writeFileSync(unignoredPath, 'FOO=bar\n', 'utf8')
      expect(() => assertEnvFileSafeInGit('sub/custom.env')).toThrow(/not ignored by Git/i)

      spawnSync('git', ['add', '-f', 'sub/.env.production'], { cwd: dir, stdio: 'ignore' })
      expect(() => assertEnvFileSafeInGit('sub/.env.production')).toThrow(/tracked by Git/i)
    } finally {
      process.chdir(prevCwd)
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
