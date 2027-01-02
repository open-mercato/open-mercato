import path from 'node:path'
import os from 'node:os'
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { createResolver } from '../../resolver'
import {
  parseEphemeralAppOptions,
  parseIntegrationCoverageOptions,
  parseInteractiveIntegrationOptions,
  parseOptions,
  shouldUseIsolatedPortForFreshEnvironment,
  tryReuseExistingEnvironment,
  writeEphemeralEnvironmentState,
  readEphemeralEnvironmentState,
  clearEphemeralEnvironmentState,
  resolveBuildCacheTtlSeconds,
  resolveAppReadyTimeoutMs,
  resolveEphemeralPostgresImage,
  isPreviewDeploymentEnvironment,
  resolveEphemeralDerivedPassword,
  resolveEphemeralAuthSecretOverrides,
  resolveEphemeralJwtSecret,
  buildEphemeralInitializationEnvironment,
  resolveEphemeralSecretValue,
  resolveEphemeralSuperadminPassword,
  generateEphemeralEncryptionKeys,
  resolveEphemeralEncryptionKeys,
  applyEphemeralEncryptionKeysToEnvironment,
  runIntegrationTestsInEphemeralEnvironment,
  ephemeralPostgresInitSql,
  shouldReuseBuildArtifacts,
  acquireEphemeralRuntimeLock,
  waitForApplicationReadiness,
  createBoundedOutputBuffer,
  formatCapturedOutput,
  CAPTURED_OUTPUT_MAX_LENGTH,
  killProcessTree,
  terminateProcessTree,
  registerEphemeralShutdownHandlers,
  createOnceAsync,
  withoutCoverageEnvironment,
  buildResendStubEnvironment,
  RESEND_STUB_TEST_API_KEY,
  RESEND_STUB_TEST_WEBHOOK_SIGNING_SECRET,
  buildCoverageReportEnvironment,
  buildEphemeralAppBuildEnvironment,
} from '../integration'
import {
  inspectTenantEncryptionSecret,
  isPublishedFormsMasterKey,
} from '@open-mercato/shared/lib/encryption/keyPolicy'
import type { CapturedOutputProcess, ShutdownProcessRef } from '../integration'
import { resolveSpawnCommand } from '../../spawn'
import { resolveInitSuperadminCredentials } from '../../init-secrets'
import { EventEmitter } from 'node:events'
import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'

const CACHE_TTL_ENV_VAR = 'OM_INTEGRATION_BUILD_CACHE_TTL_SECONDS'
const APP_READY_TIMEOUT_ENV_VAR = 'OM_INTEGRATION_APP_READY_TIMEOUT_SECONDS'
const CHECKOUT_TEST_INJECTION_FLAG = 'NEXT_PUBLIC_OM_EXAMPLE_CHECKOUT_TEST_INJECTIONS_ENABLED'
const PRIVATE_ATTACHMENTS_PARTITION_ENV_KEY = 'ATTACHMENTS_PARTITION_PRIVATE_ATTACHMENTS_ROOT'
const resolver = createResolver()
const projectRootDirectory = resolver.getRootDir()
const appDirectory = path.join(projectRootDirectory, 'apps', 'mercato')
const defaultPrivateAttachmentsRoot = path.join(appDirectory, 'storage', 'attachments', 'privateAttachments')

const makeSetCookieHeaders = (cookies: string[]): Headers => ({
  get: (name: string) => (name.toLowerCase() === 'set-cookie' ? cookies.join(', ') : null),
  getSetCookie: () => cookies,
}) as unknown as Headers

const mockHealthyReadinessFetch = (
  overrides: {
    loginPageResponse?: { status: number; text?: string }
  } = {},
) => jest.spyOn(global, 'fetch').mockImplementation(async (input, init) => {
  const url = typeof input === 'string' ? input : String(input)
  if (url.endsWith('/api/auth/login')) {
    const body = typeof init?.body === 'string' ? init.body : ''
    if (body.includes('email=admin%40acme.com')) {
      return {
        status: 200,
        ok: true,
        headers: makeSetCookieHeaders([
          'auth_token=test-auth-token; Path=/; HttpOnly; SameSite=Lax',
          'session_token=test-session-token; Path=/; HttpOnly; SameSite=Lax',
        ]),
        text: async () => JSON.stringify({ token: 'test-admin-token' }),
      } as unknown as Response
    }
    return { status: 401, ok: false, text: async () => '' } as unknown as Response
  }
  if (url.endsWith('/api/auth/profile')) {
    return { status: 200, ok: true, text: async () => JSON.stringify({ email: 'admin@acme.com', name: null, roles: ['admin'] }) } as unknown as Response
  }
  if (url.endsWith('/login')) {
    const response = overrides.loginPageResponse
    if (response) {
      return {
        status: response.status,
        ok: response.status >= 200 && response.status < 300,
        text: async () => response.text ?? '',
      } as unknown as Response
    }
    return {
      status: 200,
      ok: true,
      text: async () => '<!doctype html><script src="/_next/static/chunks/app-healthcheck.js"></script>',
    } as unknown as Response
  }
  if (url.endsWith('/backend')) {
    return { status: 200, ok: true, text: async () => '' } as unknown as Response
  }
  if (url.includes('/_next/static/chunks/app-healthcheck.js')) {
    return { status: 200, ok: true, text: async () => '' } as unknown as Response
  }
  return { status: 200, ok: true, text: async () => '' } as unknown as Response
})

const resolveBuildCacheFingerprint = async (
  projectRoot: string,
  inputPath: string,
): Promise<string> => {
  const file = path.join(projectRoot, path.relative(projectRoot, inputPath))
  const stats = await stat(file)
  const relativePath = path.relative(projectRoot, file).split(path.sep).join('/')
  const source = `${relativePath}:${stats.size}:${Math.floor(stats.mtimeMs)}`
  return createHash('sha256').update(source, 'utf8').digest('hex')
}

describe('integration cache and options', () => {
  const REUSE_ENV_TEST_TIMEOUT_MS = 60000
  const ephemeralEnvFilePath = path.join(projectRootDirectory, '.ai', 'qa', 'ephemeral-env.json')
  const ephemeralLegacyEnvFilePath = path.join(projectRootDirectory, '.ai', 'qa', 'ephemeral-env.md')
  const originalCacheTtl = process.env[CACHE_TTL_ENV_VAR]
  const originalAppReadyTimeout = process.env[APP_READY_TIMEOUT_ENV_VAR]
  const originalCheckoutTestInjectionFlag = process.env[CHECKOUT_TEST_INJECTION_FLAG]
  let originalEphemeralEnvState: string | null = null
  let originalEphemeralLegacyEnvState: string | null = null

  const restoreEphemeralStateFiles = async (originalStateText: string | null, originalLegacyStateText: string | null) => {
    await clearEphemeralEnvironmentState()
    if (originalStateText !== null) {
      await writeFile(ephemeralEnvFilePath, originalStateText, 'utf8')
    }
    if (originalLegacyStateText !== null) {
      await writeFile(ephemeralLegacyEnvFilePath, originalLegacyStateText, 'utf8')
    }
  }

  beforeEach(async () => {
    originalEphemeralEnvState = await readFile(ephemeralEnvFilePath, 'utf8').catch(() => null)
    originalEphemeralLegacyEnvState = await readFile(ephemeralLegacyEnvFilePath, 'utf8').catch(() => null)
    await clearEphemeralEnvironmentState()
  })

  afterEach(async () => {
    if (originalCacheTtl === undefined) {
      delete process.env[CACHE_TTL_ENV_VAR]
    } else {
      process.env[CACHE_TTL_ENV_VAR] = originalCacheTtl
    }
    if (originalAppReadyTimeout === undefined) {
      delete process.env[APP_READY_TIMEOUT_ENV_VAR]
    } else {
      process.env[APP_READY_TIMEOUT_ENV_VAR] = originalAppReadyTimeout
    }
    if (originalCheckoutTestInjectionFlag === undefined) {
      delete process.env[CHECKOUT_TEST_INJECTION_FLAG]
    } else {
      process.env[CHECKOUT_TEST_INJECTION_FLAG] = originalCheckoutTestInjectionFlag
    }
    await restoreEphemeralStateFiles(originalEphemeralEnvState, originalEphemeralLegacyEnvState)
  })

  it.each([undefined, 'false', 'true'])('reuses a reachable environment with CRUD cache setting %s', async (cacheSetting) => {
    const previousCacheSetting = process.env.ENABLE_CRUD_API_CACHE
    if (cacheSetting === undefined) delete process.env.ENABLE_CRUD_API_CACHE
    else process.env.ENABLE_CRUD_API_CACHE = cacheSetting
    const baseUrl = 'http://127.0.0.1:5001'
    delete process.env[CHECKOUT_TEST_INJECTION_FLAG]
    const fetchSpy = mockHealthyReadinessFetch()

    try {
      await writeFile(ephemeralEnvFilePath, '{}', { mode: 0o644 })
      await writeEphemeralEnvironmentState({
        baseUrl,
        port: 5001,
        databaseUrl: 'postgres://integration:integration@127.0.0.1:5432/open_mercato',
        queueBaseDir: '/tmp/open-mercato-queue',
        logPrefix: 'integration',
        captureScreenshots: true,
        superadminPassword: 'Persisted-Runner-Pass-42!',
      })

      const state = await readEphemeralEnvironmentState()
      expect(state).toMatchObject({
        baseUrl,
        port: 5001,
        databaseUrl: 'postgres://integration:integration@127.0.0.1:5432/open_mercato',
        queueBaseDir: '/tmp/open-mercato-queue',
        captureScreenshots: true,
      })

      const environment = await tryReuseExistingEnvironment({
        verbose: false,
        captureScreenshots: true,
        logPrefix: 'integration',
        forceRebuild: false,
      })

      expect(environment?.commandEnvironment.ENABLE_CRUD_API_CACHE).toBe(cacheSetting ?? 'true')
      expect(environment).not.toBeNull()
      expect(environment).toMatchObject({
        baseUrl,
        port: 5001,
        ownedByCurrentProcess: false,
      })
      expect(environment?.commandEnvironment.OM_INIT_SUPERADMIN_PASSWORD).toBe('Persisted-Runner-Pass-42!')
      expect((await stat(ephemeralEnvFilePath)).mode & 0o777).toBe(0o600)
      expect(environment?.commandEnvironment.OM_INTEGRATION_TEST).toBe('true')
      expect(environment?.commandEnvironment.DATABASE_URL).toBe(
        'postgres://integration:integration@127.0.0.1:5432/open_mercato',
      )
      expect(environment?.commandEnvironment.QUEUE_BASE_DIR).toBe('/tmp/open-mercato-queue')
      expect(environment?.commandEnvironment[PRIVATE_ATTACHMENTS_PARTITION_ENV_KEY]).toBe(defaultPrivateAttachmentsRoot)
      expect(environment?.commandEnvironment.PW_CAPTURE_SCREENSHOTS).toBe('1')
      expect(environment?.commandEnvironment.PLATFORM_PORTAL_BASE_URL).toBe(baseUrl)
      expect(environment?.commandEnvironment.OM_TEST_EMAIL_CAPTURE_PATH).toBe(
        path.join(projectRootDirectory, '.ai', 'qa', 'email-capture.jsonl'),
      )
      expect(environment?.commandEnvironment.NEXT_PUBLIC_OM_EXAMPLE_CHECKOUT_TEST_INJECTIONS_ENABLED).toBeUndefined()
      expect(environment?.commandEnvironment).toMatchObject(buildResendStubEnvironment(baseUrl))
      process.env.ENABLE_CRUD_API_CACHE = cacheSetting === 'false' ? ' OFF ' : '1'
      const equivalent = await tryReuseExistingEnvironment({
        verbose: false, captureScreenshots: true, logPrefix: 'integration', forceRebuild: false,
      })
      expect(equivalent?.baseUrl).toBe(baseUrl)

      process.env.ENABLE_CRUD_API_CACHE = cacheSetting === 'false' ? 'true' : 'false'
      await expect(tryReuseExistingEnvironment({
        verbose: false, captureScreenshots: true, logPrefix: 'integration', forceRebuild: false,
      })).rejects.toThrow('different ENABLE_CRUD_API_CACHE setting')
      expect(await readEphemeralEnvironmentState()).toEqual(state)
    } finally {
      if (previousCacheSetting === undefined) delete process.env.ENABLE_CRUD_API_CACHE
      else process.env.ENABLE_CRUD_API_CACHE = previousCacheSetting
      fetchSpy.mockRestore()
    }
  }, REUSE_ENV_TEST_TIMEOUT_MS)

  it('rebuilds an expired reachable environment even when its CRUD cache setting differs', async () => {
    const previousCacheSetting = process.env.ENABLE_CRUD_API_CACHE
    process.env.ENABLE_CRUD_API_CACHE = 'true'
    process.env[CACHE_TTL_ENV_VAR] = '60'
    const fetchSpy = mockHealthyReadinessFetch()

    try {
      await writeEphemeralEnvironmentState({
        baseUrl: 'http://127.0.0.1:5001',
        port: 5001,
        databaseUrl: 'postgres://integration:integration@127.0.0.1:5432/open_mercato',
        queueBaseDir: '/tmp/open-mercato-queue',
        logPrefix: 'integration',
        captureScreenshots: true,
        crudApiCache: 'false',
      })
      const state = await readEphemeralEnvironmentState()
      await writeFile(ephemeralEnvFilePath, JSON.stringify({
        ...state,
        startedAt: new Date(Date.now() - 120_000).toISOString(),
      }))

      await expect(tryReuseExistingEnvironment({
        verbose: false, captureScreenshots: true, logPrefix: 'integration', forceRebuild: false,
      })).resolves.toBeNull()
      expect(fetchSpy).toHaveBeenCalled()
      expect(await readEphemeralEnvironmentState()).toBeNull()
    } finally {
      if (previousCacheSetting === undefined) delete process.env.ENABLE_CRUD_API_CACHE
      else process.env.ENABLE_CRUD_API_CACHE = previousCacheSetting
      fetchSpy.mockRestore()
    }
  }, REUSE_ENV_TEST_TIMEOUT_MS)

  it('reuses an existing environment with checkout wrapper injections only when explicitly enabled', async () => {
    const baseUrl = 'http://127.0.0.1:5001'
    process.env[CHECKOUT_TEST_INJECTION_FLAG] = 'true'
    const fetchSpy = mockHealthyReadinessFetch()

    try {
      await writeEphemeralEnvironmentState({
        baseUrl,
        port: 5001,
        databaseUrl: 'postgres://integration:integration@127.0.0.1:5432/open_mercato',
        queueBaseDir: '/tmp/open-mercato-queue',
        logPrefix: 'integration',
        captureScreenshots: true,
      })

      const environment = await tryReuseExistingEnvironment({
        verbose: false,
        captureScreenshots: true,
        logPrefix: 'integration',
        forceRebuild: false,
      })

      expect(environment).not.toBeNull()
      expect(environment?.commandEnvironment.OM_INTEGRATION_TEST).toBe('true')
      expect(environment?.commandEnvironment.NEXT_PUBLIC_OM_EXAMPLE_CHECKOUT_TEST_INJECTIONS_ENABLED).toBe('true')
    } finally {
      fetchSpy.mockRestore()
    }
  }, REUSE_ENV_TEST_TIMEOUT_MS)

  it('reuses app-local private attachment storage when queue state points at an app root', async () => {
    const baseUrl = 'http://127.0.0.1:5001'
    const appRoot = await mkdtemp(path.join(os.tmpdir(), 'om-integration-app-root-'))
    const queueBaseDir = path.join(appRoot, '.mercato', 'queue')
    const fetchSpy = mockHealthyReadinessFetch()

    try {
      await mkdir(path.join(appRoot, 'src'), { recursive: true })
      await writeFile(path.join(appRoot, 'package.json'), '{"name":"integration-test-app"}\n', 'utf8')
      await writeFile(path.join(appRoot, 'src', 'modules.ts'), 'export const enabledModules = []\n', 'utf8')

      await writeEphemeralEnvironmentState({
        baseUrl,
        port: 5001,
        databaseUrl: 'postgres://integration:integration@127.0.0.1:5432/open_mercato',
        queueBaseDir,
        logPrefix: 'integration',
        captureScreenshots: false,
      })

      const environment = await tryReuseExistingEnvironment({
        verbose: false,
        captureScreenshots: false,
        logPrefix: 'integration',
        forceRebuild: false,
      })

      expect(environment).not.toBeNull()
      expect(environment?.commandEnvironment[PRIVATE_ATTACHMENTS_PARTITION_ENV_KEY]).toBe(
        path.join(appRoot, 'storage', 'attachments', 'privateAttachments'),
      )
    } finally {
      fetchSpy.mockRestore()
      await rm(appRoot, { recursive: true, force: true })
    }
  }, REUSE_ENV_TEST_TIMEOUT_MS)

  it('reuses an existing environment when /login returns a redirect status other than 302', async () => {
    const baseUrl = 'http://127.0.0.1:5001'
    const fetchSpy = mockHealthyReadinessFetch({
      loginPageResponse: { status: 308, text: '' },
    })

    try {
      await writeEphemeralEnvironmentState({
        baseUrl,
        port: 5001,
        databaseUrl: 'postgres://integration:integration@127.0.0.1:5432/open_mercato',
        queueBaseDir: '/tmp/open-mercato-queue',
        logPrefix: 'integration',
        captureScreenshots: true,
      })

      const environment = await tryReuseExistingEnvironment({
        verbose: false,
        captureScreenshots: true,
        logPrefix: 'integration',
        forceRebuild: false,
      })

      expect(environment).not.toBeNull()
      expect(environment).toMatchObject({
        baseUrl,
        port: 5001,
        ownedByCurrentProcess: false,
      })
    } finally {
      fetchSpy.mockRestore()
    }
  }, REUSE_ENV_TEST_TIMEOUT_MS)

  it('reuses an existing environment when /login returns healthy HTML without static asset references', async () => {
    const baseUrl = 'http://127.0.0.1:5001'
    const fetchSpy = mockHealthyReadinessFetch({
      loginPageResponse: {
        status: 200,
        text: '<!doctype html><html><body><form data-auth-ready="0"></form></body></html>',
      },
    })

    try {
      await writeEphemeralEnvironmentState({
        baseUrl,
        port: 5001,
        databaseUrl: 'postgres://integration:integration@127.0.0.1:5432/open_mercato',
        queueBaseDir: '/tmp/open-mercato-queue',
        logPrefix: 'integration',
        captureScreenshots: false,
      })

      const environment = await tryReuseExistingEnvironment({
        verbose: false,
        captureScreenshots: false,
        logPrefix: 'integration',
        forceRebuild: false,
      })

      expect(environment).not.toBeNull()
      expect(environment).toMatchObject({
        baseUrl,
        port: 5001,
        ownedByCurrentProcess: false,
      })
    } finally {
      fetchSpy.mockRestore()
    }
  }, REUSE_ENV_TEST_TIMEOUT_MS)

  it('falls back to rebuilding when the ephemeral environment state is unreachable', async () => {
    const baseUrl = 'http://127.0.0.1:5001'
    const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue({ status: 500 } as unknown as Response)

    try {
      await writeEphemeralEnvironmentState({
        baseUrl,
        port: 5001,
        databaseUrl: 'postgres://integration:integration@127.0.0.1:5432/open_mercato',
        queueBaseDir: '/tmp/open-mercato-queue',
        logPrefix: 'integration',
        captureScreenshots: false,
      })

      const environment = await tryReuseExistingEnvironment({
        verbose: false,
        captureScreenshots: false,
        logPrefix: 'integration',
        forceRebuild: false,
      })

      expect(environment).toBeNull()

      const remainingState = await readEphemeralEnvironmentState()
      expect(remainingState).toBeNull()
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it('does not reuse an existing ephemeral environment when source requirement does not match', async () => {
    const baseUrl = 'http://127.0.0.1:5001'
    const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue({ status: 200 } as unknown as Response)

    try {
      await writeEphemeralEnvironmentState({
        baseUrl,
        port: 5001,
        databaseUrl: 'postgres://integration:integration@127.0.0.1:5432/open_mercato',
        queueBaseDir: '/tmp/open-mercato-queue',
        logPrefix: 'integration',
        captureScreenshots: true,
      })

      const environment = await tryReuseExistingEnvironment({
        verbose: false,
        captureScreenshots: true,
        logPrefix: 'coverage',
        forceRebuild: false,
        requiredExistingSource: 'coverage',
      })

      expect(environment).toBeNull()
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it('starts fresh when legacy runtime state has no initialized bootstrap credential', async () => {
    await writeFile(ephemeralEnvFilePath, JSON.stringify({
      status: 'running',
      baseUrl: 'http://127.0.0.1:5001',
      port: 5001,
      databaseUrl: 'postgres://integration:integration@127.0.0.1:5432/open_mercato',
      queueBaseDir: '/tmp/open-mercato-queue',
      source: 'integration',
      captureScreenshots: false,
      startedAt: new Date().toISOString(),
    }))
    const fetchSpy = jest.spyOn(global, 'fetch')
    try {
      expect(await readEphemeralEnvironmentState()).not.toBeNull()
      expect(await tryReuseExistingEnvironment({
        verbose: false,
        captureScreenshots: false,
        logPrefix: 'integration',
      })).toBeNull()
      expect(fetchSpy).not.toHaveBeenCalled()
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it('parses --force-rebuild and --no-reuse-env for integration test commands', () => {
    expect(parseOptions(['--force-rebuild'])).toMatchObject({ forceRebuild: true })
    expect(parseOptions(['--no-reuse-env'])).toMatchObject({ reuseExisting: false })
    expect(parseEphemeralAppOptions(['--force-rebuild'])).toMatchObject({ forceRebuild: true })
    expect(parseEphemeralAppOptions(['--no-reuse-env'])).toMatchObject({ reuseExisting: false })
    expect(parseInteractiveIntegrationOptions(['--no-reuse-env'])).toMatchObject({ reuseExisting: false })
    expect(parseIntegrationCoverageOptions(['--force-rebuild'])).toMatchObject({ forceRebuild: true })
    expect(parseIntegrationCoverageOptions(['--no-reuse-env'])).toMatchObject({ reuseExisting: false })
  })

  it('uses isolated port for fresh environment when reuse is disabled or stale state exists', () => {
    const existingState = {
      status: 'running' as const,
      baseUrl: 'http://127.0.0.1:5001',
      port: 5001,
      source: 'integration',
      captureScreenshots: true,
      startedAt: new Date().toISOString(),
    }

    expect(
      shouldUseIsolatedPortForFreshEnvironment({
        reuseExisting: false,
        existingStateBeforeReuseAttempt: null,
      }),
    ).toBe(true)

    expect(
      shouldUseIsolatedPortForFreshEnvironment({
        reuseExisting: true,
        existingStateBeforeReuseAttempt: existingState,
      }),
    ).toBe(true)

    expect(
      shouldUseIsolatedPortForFreshEnvironment({
        reuseExisting: true,
        existingStateBeforeReuseAttempt: null,
      }),
    ).toBe(false)
  })

  it('resolves build cache TTL from env variable', () => {
    delete process.env[CACHE_TTL_ENV_VAR]
    expect(resolveBuildCacheTtlSeconds('integration')).toBe(600)

    process.env[CACHE_TTL_ENV_VAR] = '180'
    expect(resolveBuildCacheTtlSeconds('integration')).toBe(180)

    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {})
    process.env[CACHE_TTL_ENV_VAR] = 'invalid'
    expect(resolveBuildCacheTtlSeconds('integration')).toBe(600)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Invalid'))
    warn.mockRestore()
  })

  it('resolves app readiness timeout from env variable', () => {
    delete process.env[APP_READY_TIMEOUT_ENV_VAR]
    expect(resolveAppReadyTimeoutMs('integration')).toBe(90_000)

    process.env[APP_READY_TIMEOUT_ENV_VAR] = '180'
    expect(resolveAppReadyTimeoutMs('integration')).toBe(180_000)

    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {})
    process.env[APP_READY_TIMEOUT_ENV_VAR] = '0'
    expect(resolveAppReadyTimeoutMs('integration')).toBe(90_000)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Invalid'))
    warn.mockRestore()
  })

  it('defaults the ephemeral Postgres image to a pgvector-enabled build', () => {
    expect(resolveEphemeralPostgresImage({})).toBe('pgvector/pgvector:pg16')
    expect(resolveEphemeralPostgresImage({ OM_INTEGRATION_POSTGRES_IMAGE: '   ' })).toBe(
      'pgvector/pgvector:pg16',
    )
  })

  it('honors an OM_INTEGRATION_POSTGRES_IMAGE override for the ephemeral Postgres image', () => {
    expect(
      resolveEphemeralPostgresImage({ OM_INTEGRATION_POSTGRES_IMAGE: 'pgvector/pgvector:pg17' }),
    ).toBe('pgvector/pgvector:pg17')
  })

  it('falls back to a generated ephemeral JWT secret when the inherited one is missing, a placeholder, or too short', () => {
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      const fallback = resolveEphemeralJwtSecret({})
      expect(fallback).toMatch(/^[0-9a-f]{64}$/)
      expect(fallback).not.toBe('om-ephemeral-integration-jwt-secret')
      expect(resolveEphemeralJwtSecret({})).toBe(fallback)
      expect(warnSpy).not.toHaveBeenCalled()
      expect(resolveEphemeralJwtSecret({ JWT_SECRET: 'change-me-dev-secret' })).toBe(fallback)
      expect(resolveEphemeralJwtSecret({ JWT_SECRET: 'om-ephemeral-integration-jwt-secret' })).toBe(fallback)
      expect(resolveEphemeralJwtSecret({ JWT_SECRET: 'short-secret' })).toBe(fallback)
      expect(warnSpy).toHaveBeenCalledTimes(3)
      expect(warnSpy.mock.calls.flat().join(' ')).not.toContain(fallback)
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('keeps a safe operator-provided JWT secret for the ephemeral environment and rejects published CI placeholders', () => {
    const fallback = resolveEphemeralJwtSecret({})
    const strongSecret = 'f'.repeat(64)
    expect(resolveEphemeralJwtSecret({ JWT_SECRET: strongSecret })).toBe(strongSecret)
    expect(resolveEphemeralJwtSecret({ JWT_SECRET: 'operator-custom-jwt-secret-value-not-published' })).toBe(
      'operator-custom-jwt-secret-value-not-published',
    )
    expect(resolveEphemeralJwtSecret({ JWT_SECRET: 'ci-ephemeral-test-jwt-secret-32-chars-min' })).toBe(fallback)
  })

  it('clears unset or unsafe inherited AUTH_SECRET variants in disposable mode while keeping safe values and leaving preview mode untouched', () => {
    expect(resolveEphemeralAuthSecretOverrides({
      AUTH_SECRET: 'change-me-dev-auth-secret',
      AUTH_TOKEN_SECRET: 'short',
    })).toEqual({
      AUTH_TOKEN_SECRET: '',
      AUTH_SECRET: '',
      NEXTAUTH_SECRET: '',
    })
    const safeSecret = 'a'.repeat(40)
    expect(resolveEphemeralAuthSecretOverrides({
      AUTH_SECRET: safeSecret,
    })).toEqual({
      AUTH_TOKEN_SECRET: '',
      NEXTAUTH_SECRET: '',
    })
    expect(resolveEphemeralAuthSecretOverrides({
      OM_PREVIEW_DEPLOYMENT: '1',
      AUTH_SECRET: 'change-me-dev-auth-secret',
    })).toEqual({})
  })

  it('supplies a production-valid superadmin password when the inherited one is missing or a placeholder', () => {
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      const fallback = resolveEphemeralSuperadminPassword({})
      expect(fallback).not.toBe('Om-Ephemeral-Superadmin-2026!')
      expect(resolveEphemeralSuperadminPassword({})).toBe(fallback)
      expect(() =>
        resolveInitSuperadminCredentials([], { NODE_ENV: 'production', OM_INIT_SUPERADMIN_PASSWORD: fallback }),
      ).not.toThrow()
      expect(warnSpy).not.toHaveBeenCalled()
      expect(resolveEphemeralSuperadminPassword({ OM_INIT_SUPERADMIN_PASSWORD: 'secret' })).toBe(fallback)
      expect(warnSpy).toHaveBeenCalledTimes(1)
      expect(warnSpy.mock.calls.flat().join(' ')).not.toContain(fallback)
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('generates a different bootstrap credential for independent runner instances', () => {
    let firstPassword = ''
    let secondPassword = ''
    jest.isolateModules(() => {
      firstPassword = require('../integration').resolveEphemeralSuperadminPassword({})
    })
    jest.isolateModules(() => {
      secondPassword = require('../integration').resolveEphemeralSuperadminPassword({})
    })
    expect(firstPassword).not.toBe(secondPassword)
  })

  it.each(['69', '70', '71', '72'])('satisfies strict inherited password policies with OM_PASSWORD_MIN_LENGTH=%s', (minLength) => {
    const policyEnv = { OM_PASSWORD_MIN_LENGTH: minLength }
    const fallback = resolveEphemeralSuperadminPassword(policyEnv)
    expect(fallback.length).toBe(72)
    expect(Buffer.byteLength(fallback, 'utf8')).toBeLessThanOrEqual(72)
    expect(() =>
      resolveInitSuperadminCredentials([], {
        ...policyEnv,
        NODE_ENV: 'production',
        OM_INIT_SUPERADMIN_PASSWORD: fallback,
      }),
    ).not.toThrow()
  })

  it('attaches from an independent runner process and authenticates with the original generated superadmin credential', async () => {
    const http = await import('node:http')
    const generatedPassword = resolveEphemeralSuperadminPassword({})
    const receivedLogins: Array<{ email?: string; password?: string }> = []
    const server = http.createServer(async (req, res) => {
      if (req.url === '/login' && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end('<!doctype html><script src="/_next/static/chunks/app-healthcheck.js"></script>')
        return
      }
      if (req.url === '/_next/static/chunks/app-healthcheck.js' && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/javascript' })
        res.end('')
        return
      }
      if (req.url === '/api/auth/profile' && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ email: 'admin@acme.com', name: null, roles: ['admin'] }))
        return
      }
      if (req.url === '/backend' && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end('<!doctype html><html><body>Backend</body></html>')
        return
      }
      if (req.url === '/api/auth/login' && req.method === 'POST') {
        const chunks: Buffer[] = []
        for await (const chunk of req) chunks.push(Buffer.from(chunk))
        const raw = Buffer.concat(chunks).toString('utf8')
        const contentType = String(req.headers['content-type'] ?? '')
        let body: { email?: string; password?: string }
        if (contentType.includes('application/json')) {
          body = JSON.parse(raw) as { email?: string; password?: string }
        } else {
          const params = new URLSearchParams(raw)
          body = { email: params.get('email') ?? undefined, password: params.get('password') ?? undefined }
        }
        if (body.email === 'admin@acme.com') {
          res.writeHead(200, {
            'content-type': 'application/json',
            'set-cookie': [
              'auth_token=test-auth-token; Path=/; HttpOnly; SameSite=Lax',
              'session_token=test-session-token; Path=/; HttpOnly; SameSite=Lax',
            ],
          })
          res.end(JSON.stringify({ ok: true, token: 'probe-token' }))
          return
        }
        receivedLogins.push(body)
        if (body.email === 'superadmin@acme.com' && body.password === generatedPassword) {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ ok: true, token: 'session-token' }))
        } else {
          res.writeHead(401, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: 'Invalid credentials' }))
        }
        return
      }
      res.writeHead(404)
      res.end()
    })

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    const address = server.address()
    const port = typeof address === 'object' && address ? address.port : 0
    const baseUrl = `http://127.0.0.1:${port}`
    const previousCacheEnv = process.env.ENABLE_CRUD_API_CACHE
    const previousPasswordEnv = process.env.OM_INIT_SUPERADMIN_PASSWORD

    try {
      delete process.env.OM_INIT_SUPERADMIN_PASSWORD
      process.env.ENABLE_CRUD_API_CACHE = 'true'
      await writeEphemeralEnvironmentState({
        baseUrl,
        port,
        databaseUrl: 'postgres://integration:integration@127.0.0.1:5432/open_mercato',
        queueBaseDir: '/tmp/open-mercato-queue',
        logPrefix: 'integration',
        captureScreenshots: false,
        superadminPassword: generatedPassword,
      })

      // Simulate an independent second process (fresh module instance with its own distinct generated fallback)
      let attachedEnv: NodeJS.ProcessEnv | null = null
      let secondProcessFallback = ''
      await new Promise<void>((resolve, reject) => {
        jest.isolateModules(() => {
          const secondInstance = require('../integration') as typeof import('../integration')
          secondProcessFallback = secondInstance.resolveEphemeralSuperadminPassword({})
          secondInstance.tryReuseExistingEnvironment({
            verbose: false,
            captureScreenshots: false,
            logPrefix: 'integration',
          }).then((env) => {
            attachedEnv = env?.commandEnvironment ?? null
            resolve()
          }).catch(reject)
        })
      })

      expect(secondProcessFallback).not.toBe(generatedPassword)
      expect(attachedEnv).not.toBeNull()
      expect(attachedEnv!.OM_INIT_SUPERADMIN_PASSWORD).toBe(generatedPassword)

      const loginResponse = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          email: 'superadmin@acme.com',
          password: attachedEnv!.OM_INIT_SUPERADMIN_PASSWORD,
        }),
      })
      expect(loginResponse.status).toBe(200)
      expect(receivedLogins).toContainEqual({ email: 'superadmin@acme.com', password: generatedPassword })
    } finally {
      if (previousCacheEnv === undefined) delete process.env.ENABLE_CRUD_API_CACHE
      else process.env.ENABLE_CRUD_API_CACHE = previousCacheEnv
      if (previousPasswordEnv === undefined) delete process.env.OM_INIT_SUPERADMIN_PASSWORD
      else process.env.OM_INIT_SUPERADMIN_PASSWORD = previousPasswordEnv
      await clearEphemeralEnvironmentState()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('keeps a production-valid operator-provided superadmin password', () => {
    expect(resolveEphemeralSuperadminPassword({ OM_INIT_SUPERADMIN_PASSWORD: 'Operator-Chosen-Pass-42!' })).toBe(
      'Operator-Chosen-Pass-42!',
    )
  })

  it('points every Resend client at the example stub with fixed test-only values', () => {
    const inherited = { ...process.env }
    process.env.RESEND_API_KEY = 're_live_should_never_reach_the_harness'
    process.env.RESEND_WEBHOOK_SIGNING_SECRET = [
      'whsec',
      Buffer.from('should-never-reach-the-harness', 'utf8').toString('base64'),
    ].join('_')
    try {
      expect(buildResendStubEnvironment('http://127.0.0.1:5001/')).toEqual({
        OM_ENABLE_RESEND_STUB: 'true',
        INBOX_OPS_ATTACHMENTS_ALLOW_UNGUARDED_READERS: 'true',
        RESEND_BASE_URL: 'http://127.0.0.1:5001/api/example/resend-stub',
        RESEND_API_KEY: RESEND_STUB_TEST_API_KEY,
        RESEND_WEBHOOK_SIGNING_SECRET: RESEND_STUB_TEST_WEBHOOK_SIGNING_SECRET,
      })
    } finally {
      process.env = inherited
    }
    expect(buildResendStubEnvironment('http://127.0.0.1:5001', { OM_PREVIEW_DEPLOYMENT: '1' })).toEqual({})
    expect(RESEND_STUB_TEST_API_KEY.startsWith('re_stub_')).toBe(true)
    expect(RESEND_STUB_TEST_WEBHOOK_SIGNING_SECRET).toMatch(/^whsec_[A-Za-z0-9+/]+=*$/)
    const expectedPrefix = ['wh', 'sec_'].join('')
    const expectedSeed = 'open-mercato-integration-resend-webhook-secret'
    expect(RESEND_STUB_TEST_WEBHOOK_SIGNING_SECRET.startsWith(expectedPrefix)).toBe(true)
    expect(
      Buffer.from(RESEND_STUB_TEST_WEBHOOK_SIGNING_SECRET.slice(expectedPrefix.length), 'base64').toString('utf8'),
    ).toBe(expectedSeed)
    expect(RESEND_STUB_TEST_WEBHOOK_SIGNING_SECRET).toBe(
      `${expectedPrefix}${Buffer.from(expectedSeed, 'utf8').toString('base64')}`,
    )
  })

  it('refuses published or missing credentials when OM_PREVIEW_DEPLOYMENT=1', () => {
    const previewEnv = { OM_PREVIEW_DEPLOYMENT: '1' }
    expect(isPreviewDeploymentEnvironment(previewEnv)).toBe(true)
    expect(isPreviewDeploymentEnvironment({})).toBe(false)

    expect(() => resolveEphemeralJwtSecret(previewEnv)).toThrow(/JWT_SECRET/)
    expect(() =>
      resolveEphemeralJwtSecret({ ...previewEnv, JWT_SECRET: 'om-ephemeral-integration-jwt-secret' }),
    ).toThrow(/JWT_SECRET/)
    expect(() =>
      resolveEphemeralJwtSecret({ ...previewEnv, JWT_SECRET: 'ci-ephemeral-test-jwt-secret-32-chars-min' }),
    ).toThrow(/JWT_SECRET/)
    expect(resolveEphemeralJwtSecret({ ...previewEnv, JWT_SECRET: 'a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6' })).toBe(
      'a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6',
    )

    expect(() => resolveEphemeralSuperadminPassword(previewEnv)).toThrow(/OM_INIT_SUPERADMIN_PASSWORD/)
    expect(() =>
      resolveEphemeralSuperadminPassword({
        ...previewEnv,
        OM_INIT_SUPERADMIN_PASSWORD: 'Om-Ephemeral-Superadmin-2026!',
      }),
    ).toThrow(/OM_INIT_SUPERADMIN_PASSWORD/)
    expect(
      resolveEphemeralSuperadminPassword({
        ...previewEnv,
        OM_INIT_SUPERADMIN_PASSWORD: 'Preview-Super-Unique-94!',
      }),
    ).toBe('Preview-Super-Unique-94!')

    expect(() => resolveEphemeralDerivedPassword('OM_INIT_ADMIN_PASSWORD', previewEnv)).toThrow(
      /OM_INIT_ADMIN_PASSWORD/,
    )
    expect(() =>
      resolveEphemeralDerivedPassword('OM_INIT_ADMIN_PASSWORD', {
        ...previewEnv,
        OM_INIT_ADMIN_PASSWORD: 'secret',
      }),
    ).toThrow(/OM_INIT_ADMIN_PASSWORD/)
    expect(
      resolveEphemeralDerivedPassword('OM_INIT_ADMIN_PASSWORD', {
        ...previewEnv,
        OM_INIT_ADMIN_PASSWORD: 'Preview-Admin-Unique-94!',
      }),
    ).toBe('Preview-Admin-Unique-94!')
    expect(resolveEphemeralDerivedPassword('OM_INIT_ADMIN_PASSWORD', {})).toBe('secret')

    expect(() =>
      resolveEphemeralSecretValue(
        'OM_SECURITY_MFA_SETUP_SECRET',
        'om-ephemeral-integration-mfa-setup-secret',
        { ...previewEnv, OM_SECURITY_MFA_SETUP_SECRET: 'om-ephemeral-integration-mfa-setup-secret' },
      ),
    ).toThrow(/OM_SECURITY_MFA_SETUP_SECRET/)
    const generated = resolveEphemeralSecretValue(
      'OM_SECURITY_MFA_SETUP_SECRET',
      'om-ephemeral-integration-mfa-setup-secret',
      previewEnv,
    )
    expect(generated).toMatch(/^[0-9a-f]{64}$/)
    expect(generated).not.toBe('om-ephemeral-integration-mfa-setup-secret')
  })

  it('creates the vector and pgcrypto extensions in the ephemeral init SQL', () => {
    const sql = ephemeralPostgresInitSql()
    expect(sql).toContain('CREATE EXTENSION IF NOT EXISTS vector')
    expect(sql).toContain('CREATE EXTENSION IF NOT EXISTS pgcrypto')
    // Extensions are also seeded into template1 so future databases inherit them.
    expect(sql).toContain('\\connect template1')
  })

  it('reuses build artifacts only with matching source fingerprint and fresh cache state', async () => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'om-int-cache-test-'))
    try {
      const sourceDir = path.join(tempRoot, 'src')
      const sourceFile = path.join(sourceDir, 'index.ts')
      const artifactPath = path.join(tempRoot, 'artifact.txt')
      const cacheStatePath = path.join(tempRoot, 'cache.json')

      await mkdir(sourceDir, { recursive: true })
      await writeFile(sourceFile, 'const value = 1')
      await writeFile(artifactPath, 'artifact output')

      const initialFingerprint = await resolveBuildCacheFingerprint(tempRoot, sourceFile)
      await writeFile(
        cacheStatePath,
        `${JSON.stringify({
          version: 2,
          builtAt: Date.now(),
          sourceFingerprint: initialFingerprint,
          environmentFingerprint: 'enterprise=off',
          artifactPaths: [artifactPath],
          projectRoot: tempRoot,
        }, null, 2)}\n`,
        'utf8',
      )

      await expect(
        shouldReuseBuildArtifacts(120, 'integration', {
          inputPaths: [sourceFile],
          artifactPaths: [artifactPath],
          cacheStatePath,
          environmentFingerprint: 'enterprise=off',
          projectRoot: tempRoot,
        }),
      ).resolves.toBe(true)

      await rm(sourceFile, { force: true })
      await expect(
        shouldReuseBuildArtifacts(120, 'integration', {
          inputPaths: [sourceFile],
          artifactPaths: [artifactPath],
          cacheStatePath,
          environmentFingerprint: 'enterprise=off',
          projectRoot: tempRoot,
        }),
      ).resolves.toBe(false)

      await writeFile(sourceFile, 'const value = 1')
      await writeFile(sourceFile, 'const value = 22')
      await expect(
        shouldReuseBuildArtifacts(120, 'integration', {
          inputPaths: [sourceFile],
          artifactPaths: [artifactPath],
          cacheStatePath,
          environmentFingerprint: 'enterprise=off',
          projectRoot: tempRoot,
        }),
      ).resolves.toBe(false)

      await writeFile(sourceFile, 'const value = 1')
      const refreshedFingerprint = await resolveBuildCacheFingerprint(tempRoot, sourceFile)
      await writeFile(
        cacheStatePath,
        `${JSON.stringify({
          version: 2,
          builtAt: Date.now() - 240_000,
          sourceFingerprint: refreshedFingerprint,
          environmentFingerprint: 'enterprise=off',
          artifactPaths: [artifactPath],
          projectRoot: tempRoot,
        }, null, 2)}\n`,
        'utf8',
      )
      await expect(
        shouldReuseBuildArtifacts(120, 'integration', {
          inputPaths: [sourceFile],
          artifactPaths: [artifactPath],
          cacheStatePath,
          environmentFingerprint: 'enterprise=off',
          projectRoot: tempRoot,
        }),
      ).resolves.toBe(false)

      await writeFile(
        cacheStatePath,
        `${JSON.stringify({
          version: 2,
          builtAt: Date.now(),
          sourceFingerprint: refreshedFingerprint,
          environmentFingerprint: 'enterprise=off',
          artifactPaths: [artifactPath],
          projectRoot: tempRoot,
        }, null, 2)}\n`,
        'utf8',
      )
      await expect(
        shouldReuseBuildArtifacts(120, 'integration', {
          inputPaths: [sourceFile],
          artifactPaths: [artifactPath],
          cacheStatePath,
          environmentFingerprint: 'enterprise=on',
          projectRoot: tempRoot,
        }),
      ).resolves.toBe(false)
    } finally {
      await rm(tempRoot, { recursive: true, force: true })
    }
  })

  it('disables the build cache when every Next.js BUILD_ID candidate disappears after a failed build', async () => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'om-int-cache-build-id-'))
    try {
      const sourceFile = path.join(tempRoot, 'src', 'index.ts')
      const mercatoBuildId = path.join(tempRoot, '.mercato', 'next', 'BUILD_ID')
      const legacyBuildId = path.join(tempRoot, '.next', 'BUILD_ID')
      const cacheStatePath = path.join(tempRoot, 'cache.json')
      await mkdir(path.dirname(sourceFile), { recursive: true })
      await mkdir(path.dirname(mercatoBuildId), { recursive: true })
      await writeFile(sourceFile, 'const value = 1')
      await writeFile(mercatoBuildId, 'build-id')

      const sourceFingerprint = await resolveBuildCacheFingerprint(tempRoot, sourceFile)
      await writeFile(
        cacheStatePath,
        `${JSON.stringify({
          version: 2,
          builtAt: Date.now(),
          sourceFingerprint,
          environmentFingerprint: 'enterprise=off',
          artifactPaths: [mercatoBuildId],
          projectRoot: tempRoot,
        }, null, 2)}\n`,
        'utf8',
      )
      const cacheOptions = {
        inputPaths: [sourceFile],
        artifactRequirements: [
          { label: 'Next.js build output (BUILD_ID)', anyOf: [mercatoBuildId, legacyBuildId] },
        ],
        cacheStatePath,
        environmentFingerprint: 'enterprise=off',
        projectRoot: tempRoot,
      }

      await expect(shouldReuseBuildArtifacts(120, 'integration', cacheOptions)).resolves.toBe(true)

      await rm(mercatoBuildId, { force: true })
      await expect(shouldReuseBuildArtifacts(120, 'integration', cacheOptions)).resolves.toBe(false)

      await mkdir(path.dirname(legacyBuildId), { recursive: true })
      await writeFile(legacyBuildId, 'build-id')
      await expect(shouldReuseBuildArtifacts(120, 'integration', cacheOptions)).resolves.toBe(true)
    } finally {
      await rm(tempRoot, { recursive: true, force: true })
    }
  })

  it('prevents a second owned ephemeral run from acquiring the workspace runtime lock', async () => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'om-int-runtime-lock-'))
    const lockPath = path.join(tempRoot, 'ephemeral-runtime.lock')

    try {
      const firstLock = await acquireEphemeralRuntimeLock('integration', {
        lockPath,
      })

      await expect(
        acquireEphemeralRuntimeLock('ephemeral', {
          lockPath,
        }),
      ).rejects.toThrow(/Another ephemeral environment is already active/)

      await firstLock.release()
    } finally {
      await rm(tempRoot, { recursive: true, force: true })
    }
  })

  it('clears stale runtime locks owned by exited processes before reacquiring them', async () => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'om-int-runtime-stale-'))
    const lockPath = path.join(tempRoot, 'ephemeral-runtime.lock')
    const warn = jest.spyOn(console, 'log').mockImplementation(() => {})

    try {
      await mkdir(lockPath, { recursive: true })
      await writeFile(
        path.join(lockPath, 'owner.json'),
        `${JSON.stringify({ pid: 999_999, source: 'integration', acquiredAt: new Date().toISOString() }, null, 2)}\n`,
        'utf8',
      )

      const lock = await acquireEphemeralRuntimeLock('integration', {
        lockPath,
        isProcessRunning: () => false,
      })

      expect(warn).toHaveBeenCalledWith(expect.stringContaining('Removed stale ephemeral runtime lock'))
      await lock.release()
    } finally {
      warn.mockRestore()
      await rm(tempRoot, { recursive: true, force: true })
    }
  })
})

describe('waitForApplicationReadiness', () => {
  const makeFakeProcess = (): ChildProcess => new EventEmitter() as unknown as ChildProcess
  const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

  const mockAppWithoutCustomersModule = (profileStatus: number) => {
    const requestedUrls: string[] = []
    let profileAuthorization: string | null = null
    const fetchSpy = jest.spyOn(global, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : String(input)
      requestedUrls.push(url)
      if (url.endsWith('/api/auth/login')) {
        return {
          status: 200,
          ok: true,
          headers: makeSetCookieHeaders([
            'auth_token=test-auth-token; Path=/; HttpOnly; SameSite=Lax',
            'session_token=test-session-token; Path=/; HttpOnly; SameSite=Lax',
          ]),
          text: async () => JSON.stringify({ token: 'test-admin-token' }),
        } as unknown as Response
      }
      if (url.endsWith('/api/auth/profile')) {
        const headers = init?.headers as Record<string, string> | undefined
        profileAuthorization = headers?.Authorization ?? null
        return {
          status: profileStatus,
          ok: profileStatus === 200,
          text: async () => (profileStatus === 200 ? JSON.stringify({ email: 'admin@acme.com', name: null, roles: ['admin'] }) : ''),
        } as unknown as Response
      }
      if (url.endsWith('/login')) {
        return {
          status: 200,
          ok: true,
          text: async () => '<!doctype html><script src="/_next/static/chunks/app.js"></script>',
        } as unknown as Response
      }
      if (url.endsWith('/backend') || url.includes('/_next/static/')) {
        return { status: 200, ok: true, text: async () => '' } as unknown as Response
      }
      return { status: 404, ok: false, text: async () => '' } as unknown as Response
    })
    return { fetchSpy, requestedUrls, getProfileAuthorization: () => profileAuthorization }
  }

  it('becomes ready without the customers module by probing the always-present auth profile route', async () => {
    const { fetchSpy, requestedUrls, getProfileAuthorization } = mockAppWithoutCustomersModule(200)

    try {
      await waitForApplicationReadiness('http://127.0.0.1:5001', makeFakeProcess(), {
        timeoutMs: 1_000,
        intervalMs: 5,
        stabilizationMs: 10,
      })
      expect(requestedUrls).toContain('http://127.0.0.1:5001/api/auth/profile')
      expect(requestedUrls.some((url) => url.includes('/api/customers/'))).toBe(false)
      expect(getProfileAuthorization()).toBe('Bearer test-admin-token')
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it.each([200, 503])('preserves the auth rate-limit fixture quota when infrastructure returns %i', async (status) => {
    const env = jest.replaceProperty(process, 'env', {
      ...process.env,
      OM_INTEGRATION_AUTH_RATE_LIMIT_FIXTURE: '1',
      OM_TEST_RATE_LIMIT_MODE: 'enabled',
      OM_PREVIEW_DEPLOYMENT: '0',
    })
    const fetchSpy = jest.spyOn(global, 'fetch').mockImplementation(async (input) => {
      const { pathname } = new URL(String(input))
      if (pathname === '/api/healthz') return new Response(null, { status })
      if (pathname === '/login') return new Response('<!doctype html><script src="/_next/static/chunks/app.js"></script>')
      throw new Error(`[internal] Unexpected fixture readiness probe: ${pathname}`)
    })

    try {
      const readiness = waitForApplicationReadiness('http://127.0.0.1:5001', makeFakeProcess(), {
        timeoutMs: 80,
        intervalMs: 5,
        stabilizationMs: 0,
      })
      if (status === 200) {
        await expect(readiness).resolves.toBeUndefined()
      } else {
        await expect(readiness).rejects.toThrow('GET /api/healthz returned 503')
      }
      const paths = fetchSpy.mock.calls.map(([url]) => new URL(String(url)).pathname)
      expect(new Set(paths)).toEqual(new Set(['/login', '/api/healthz']))
    } finally {
      fetchSpy.mockRestore()
      env.restore()
    }
  })

  it('reports the auth profile probe status when the authenticated API check fails', async () => {
    const { fetchSpy } = mockAppWithoutCustomersModule(401)

    try {
      await expect(
        waitForApplicationReadiness('http://127.0.0.1:5001', makeFakeProcess(), {
          timeoutMs: 50,
          intervalMs: 5,
          stabilizationMs: 10,
        }),
      ).rejects.toThrow(/Authenticated GET \/api\/auth\/profile returned 401/)
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it('verifies backend browser navigation with cookies returned by login', async () => {
    let backendCookieHeader: string | null = null

    const fetchSpy = jest.spyOn(global, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : String(input)
      const body = typeof init?.body === 'string' ? init.body : ''

      if (url.endsWith('/api/auth/login')) {
        if (body.includes('email=admin%40acme.com')) {
          return {
            status: 200,
            ok: true,
            headers: makeSetCookieHeaders([
              'auth_token=secret-auth-value; Path=/; HttpOnly; SameSite=Lax',
              'session_token=secret-session-value; Path=/; HttpOnly; SameSite=Lax',
            ]),
            text: async () => JSON.stringify({ token: 'token' }),
          } as unknown as Response
        }
        return { status: 401, ok: false, text: async () => '' } as unknown as Response
      }
      if (url.endsWith('/login')) {
        return {
          status: 200,
          ok: true,
          text: async () => '<!doctype html><script src="/_next/static/chunks/app.js"></script>',
        } as unknown as Response
      }
      if (url.endsWith('/api/auth/profile')) {
        return { status: 200, ok: true, text: async () => JSON.stringify({ email: 'admin@acme.com', name: null, roles: ['admin'] }) } as unknown as Response
      }
      if (url.endsWith('/backend')) {
        backendCookieHeader = typeof init?.headers === 'object'
          && init.headers !== null
          && !Array.isArray(init.headers)
          ? String((init.headers as Record<string, unknown>).Cookie ?? '')
          : ''
        return { status: backendCookieHeader ? 200 : 307, ok: Boolean(backendCookieHeader), text: async () => '' } as unknown as Response
      }
      return { status: 200, ok: true, text: async () => '' } as unknown as Response
    })

    try {
      await waitForApplicationReadiness('http://127.0.0.1:5001', makeFakeProcess(), {
        timeoutMs: 1_000,
        intervalMs: 5,
        stabilizationMs: 10,
      })
      expect(backendCookieHeader).toContain('auth_token=secret-auth-value')
      expect(backendCookieHeader).toContain('session_token=secret-session-value')
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it('reports backend auth redirect loops without leaking cookie values', async () => {
    const fetchSpy = jest.spyOn(global, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : String(input)
      const body = typeof init?.body === 'string' ? init.body : ''

      if (url.endsWith('/api/auth/login')) {
        if (body.includes('email=admin%40acme.com')) {
          return {
            status: 200,
            ok: true,
            headers: makeSetCookieHeaders([
              'auth_token=secret-auth-value; Path=/; HttpOnly; SameSite=Lax',
              'session_token=secret-session-value; Path=/; HttpOnly; SameSite=Lax',
            ]),
            text: async () => JSON.stringify({ token: 'token' }),
          } as unknown as Response
        }
        return { status: 401, ok: false, text: async () => '' } as unknown as Response
      }
      if (url.endsWith('/login')) {
        return {
          status: 200,
          ok: true,
          text: async () => '<!doctype html><script src="/_next/static/chunks/app.js"></script>',
        } as unknown as Response
      }
      if (url.endsWith('/api/auth/profile')) {
        return { status: 200, ok: true, text: async () => JSON.stringify({ email: 'admin@acme.com', name: null, roles: ['admin'] }) } as unknown as Response
      }
      if (url.endsWith('/backend')) {
        return {
          status: 307,
          ok: false,
          headers: {
            get: (name: string) => (name.toLowerCase() === 'location' ? '/api/auth/session/refresh' : null),
            getSetCookie: () => [],
          },
          text: async () => '',
        } as unknown as Response
      }
      if (url.endsWith('/api/auth/session/refresh')) {
        return {
          status: 307,
          ok: false,
          headers: {
            get: (name: string) => (name.toLowerCase() === 'location' ? '/backend' : null),
            getSetCookie: () => ['auth_token=rotated-secret-value; Path=/; HttpOnly; SameSite=Lax'],
          },
          text: async () => '',
        } as unknown as Response
      }
      return { status: 200, ok: true, text: async () => '' } as unknown as Response
    })

    try {
      let error: Error | null = null
      try {
        await waitForApplicationReadiness('http://127.0.0.1:5001', makeFakeProcess(), {
          timeoutMs: 50,
          intervalMs: 5,
          stabilizationMs: 10,
        })
      } catch (caught) {
        error = caught instanceof Error ? caught : new Error(String(caught))
      }

      expect(error).not.toBeNull()
      expect(error?.message).toMatch(/Backend browser auth probe detected redirect loop/)
      expect(error?.message).not.toMatch(/secret-(auth|session)|rotated-secret/)
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it('rejects unsafe backend auth redirects without following them', async () => {
    let externalRedirectFetches = 0
    const fetchSpy = jest.spyOn(global, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : String(input)
      const body = typeof init?.body === 'string' ? init.body : ''

      if (url.includes('evil.example')) {
        externalRedirectFetches += 1
        return { status: 200, ok: true, text: async () => '' } as unknown as Response
      }
      if (url.endsWith('/api/auth/login')) {
        if (body.includes('email=admin%40acme.com')) {
          return {
            status: 200,
            ok: true,
            headers: makeSetCookieHeaders([
              'auth_token=secret-auth-value; Path=/; HttpOnly; SameSite=Lax',
              'session_token=secret-session-value; Path=/; HttpOnly; SameSite=Lax',
            ]),
            text: async () => JSON.stringify({ token: 'token' }),
          } as unknown as Response
        }
        return { status: 401, ok: false, text: async () => '' } as unknown as Response
      }
      if (url.endsWith('/login')) {
        return {
          status: 200,
          ok: true,
          text: async () => '<!doctype html><script src="/_next/static/chunks/app.js"></script>',
        } as unknown as Response
      }
      if (url.endsWith('/api/auth/profile')) {
        return { status: 200, ok: true, text: async () => JSON.stringify({ email: 'admin@acme.com', name: null, roles: ['admin'] }) } as unknown as Response
      }
      if (url.endsWith('/backend')) {
        return {
          status: 307,
          ok: false,
          headers: {
            get: (name: string) => (name.toLowerCase() === 'location' ? '//evil.example/session' : null),
            getSetCookie: () => [],
          },
          text: async () => '',
        } as unknown as Response
      }
      return { status: 200, ok: true, text: async () => '' } as unknown as Response
    })

    try {
      let error: Error | null = null
      try {
        await waitForApplicationReadiness('http://127.0.0.1:5001', makeFakeProcess(), {
          timeoutMs: 50,
          intervalMs: 5,
          stabilizationMs: 10,
        })
      } catch (caught) {
        error = caught instanceof Error ? caught : new Error(String(caught))
      }

      expect(error).not.toBeNull()
      expect(error?.message).toMatch(/unsafe redirect: protocol-relative redirect/)
      expect(error?.message).not.toMatch(/secret-(auth|session)/)
      expect(externalRedirectFetches).toBe(0)
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it('serializes probe cycles so slow probes never pile up concurrent login attempts', async () => {
    let inFlight = 0
    let maxInFlight = 0
    let loginPageCycles = 0

    const fetchSpy = jest.spyOn(global, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : String(input)
      inFlight += 1
      maxInFlight = Math.max(maxInFlight, inFlight)
      try {
        // Each probe fetch is slower than the retry interval; the old race-against-a-tick loop
        // would launch overlapping cycles here and blow past one cycle's concurrent requests.
        await sleep(40)
        const isLoginPage = url.endsWith('/login') && !url.endsWith('/api/auth/login')
        if (isLoginPage) {
          loginPageCycles += 1
          if (loginPageCycles <= 2) {
            return { status: 503, ok: false, text: async () => '' } as unknown as Response
          }
          return {
            status: 200,
            ok: true,
            text: async () => '<!doctype html><script src="/_next/static/chunks/app.js"></script>',
          } as unknown as Response
        }
        if (url.endsWith('/api/auth/login')) {
          return {
            status: 200,
            ok: true,
            headers: makeSetCookieHeaders([
              'auth_token=test-auth-token; Path=/; HttpOnly; SameSite=Lax',
              'session_token=test-session-token; Path=/; HttpOnly; SameSite=Lax',
            ]),
            text: async () => JSON.stringify({ token: 'token' }),
          } as unknown as Response
        }
        if (url.endsWith('/api/auth/profile')) {
          return { status: 200, ok: true, text: async () => JSON.stringify({ email: 'admin@acme.com', name: null, roles: ['admin'] }) } as unknown as Response
        }
        if (url.endsWith('/backend')) {
          return { status: 200, ok: true, text: async () => '' } as unknown as Response
        }
        return { status: 200, ok: true, text: async () => '' } as unknown as Response
      } finally {
        inFlight -= 1
      }
    })

    try {
      await waitForApplicationReadiness('http://127.0.0.1:5001', makeFakeProcess(), {
        timeoutMs: 5_000,
        intervalMs: 5,
        stabilizationMs: 10,
      })
      // One cycle issues exactly four parallel probe fetches (login page, backend login,
      // authenticated API, and backend browser-cookie navigation). Serialized cycles keep the
      // peak at four; overlap would exceed it.
      expect(maxInFlight).toBeLessThanOrEqual(4)
      expect(loginPageCycles).toBeGreaterThanOrEqual(3)
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it('fails fast when the application process exits before becoming ready', async () => {
    const fetchSpy = jest.spyOn(global, 'fetch').mockImplementation(async () => {
      await sleep(20)
      return { status: 503, ok: false, text: async () => '' } as unknown as Response
    })
    const fakeProcess = makeFakeProcess()

    try {
      const readiness = waitForApplicationReadiness('http://127.0.0.1:5001', fakeProcess, {
        timeoutMs: 5_000,
        intervalMs: 5,
      })
      setTimeout(() => fakeProcess.emit('exit', 1), 30)
      await expect(readiness).rejects.toThrow(/exited before readiness check \(exit 1\)/)
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it('includes the captured stderr tail when the application process exits unexpectedly', async () => {
    const fetchSpy = jest.spyOn(global, 'fetch').mockImplementation(async () => {
      await sleep(20)
      return { status: 503, ok: false, text: async () => '' } as unknown as Response
    })
    const fakeProcess = makeFakeProcess() as CapturedOutputProcess
    fakeProcess.readCapturedOutput = () => 'Error: listen EADDRINUSE: address already in use :::5001'

    try {
      const readiness = waitForApplicationReadiness('http://127.0.0.1:5001', fakeProcess, {
        timeoutMs: 5_000,
        intervalMs: 5,
      })
      setTimeout(() => fakeProcess.emit('exit', 1), 30)
      await expect(readiness).rejects.toThrow(/exited before readiness check \(exit 1\)/)
      await expect(readiness).rejects.toThrow(/EADDRINUSE/)
    } finally {
      fetchSpy.mockRestore()
    }
  })
})

describe('createBoundedOutputBuffer', () => {
  it('keeps the most recent output and drops the oldest once the cap is exceeded', () => {
    const buffer = createBoundedOutputBuffer()
    const lineCount = 200

    for (let index = 0; index < lineCount; index += 1) {
      buffer.append(`line-${index}:${'x'.repeat(500)}\n`)
    }

    const result = buffer.read()
    expect(result).toContain('…(truncated)…')
    expect(result).toContain(`line-${lineCount - 1}:`)
    expect(result).not.toContain('line-0:')
    expect(result.length).toBeLessThanOrEqual(CAPTURED_OUTPUT_MAX_LENGTH + '…(truncated)…'.length)
  })

  it('returns the raw output untouched when it stays under the cap', () => {
    const buffer = createBoundedOutputBuffer()
    buffer.append('hello ')
    buffer.append('world')
    expect(buffer.read()).toBe('hello world')
  })
})

describe('killProcessTree', () => {
  it('kills the POSIX process group via a negated pid', () => {
    const calls: Array<[number, NodeJS.Signals]> = []
    killProcessTree(4242, 'SIGTERM', {
      platform: 'linux',
      killPosixProcessGroup: (pid, signal) => {
        calls.push([pid, signal])
      },
    })
    expect(calls).toEqual([[4242, 'SIGTERM']])
  })

  it('asks Windows for a graceful process-tree kill on SIGTERM', () => {
    const calls: Array<[number, { forced: boolean }]> = []
    killProcessTree(4242, 'SIGTERM', {
      platform: 'win32',
      killWindowsProcessTree: (pid, options) => {
        calls.push([pid, options])
      },
    })
    expect(calls).toEqual([[4242, { forced: false }]])
  })

  it('escalates to a forced Windows process-tree kill on SIGKILL', () => {
    const calls: Array<[number, { forced: boolean }]> = []
    killProcessTree(4242, 'SIGKILL', {
      platform: 'win32',
      killWindowsProcessTree: (pid, options) => {
        calls.push([pid, options])
      },
    })
    expect(calls).toEqual([[4242, { forced: true }]])
  })

  it('negates the pid when falling back to the default POSIX killer', () => {
    const killSpy = jest.spyOn(process, 'kill').mockImplementation(() => true)
    try {
      killProcessTree(4242, 'SIGTERM', { platform: 'linux' })
      expect(killSpy).toHaveBeenCalledWith(-4242, 'SIGTERM')
    } finally {
      killSpy.mockRestore()
    }
  })
})

describe('terminateProcessTree', () => {
  const makeFakeProcessWithPid = (pid: number): CapturedOutputProcess => {
    const fakeProcess = new EventEmitter() as unknown as CapturedOutputProcess
    fakeProcess.pid = pid
    return fakeProcess
  }

  it('does not throw when the process already exited on its own (ESRCH)', async () => {
    const fakeProcess = makeFakeProcessWithPid(4242)
    const esrchError = Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' })

    await expect(
      terminateProcessTree(fakeProcess, {
        platform: 'linux',
        gracePeriodMs: 10,
        killPosixProcessGroup: () => {
          throw esrchError
        },
      }),
    ).resolves.toBeUndefined()
  })

  it('still kills the group of a process that already reported its exit, without waiting on it', async () => {
    const fakeProcess = makeFakeProcessWithPid(4242)
    fakeProcess.exitCode = 1
    const calls: NodeJS.Signals[] = []

    const startedAt = Date.now()
    await terminateProcessTree(fakeProcess, {
      platform: 'linux',
      gracePeriodMs: 5_000,
      killPosixProcessGroup: (_pid, signal) => {
        calls.push(signal)
      },
    })

    // A reaped leader means no `'exit'` event will ever settle the wait, not that its group is
    // empty — the descendants it spawned are exactly the orphan #5333 is about.
    expect(calls).toEqual(['SIGKILL'])
    expect(Date.now() - startedAt).toBeLessThan(1_000)
  })

  it('resolves as soon as the process exits, without burning the rest of the grace period', async () => {
    const fakeProcess = makeFakeProcessWithPid(4242)
    const calls: NodeJS.Signals[] = []

    const startedAt = Date.now()
    const termination = terminateProcessTree(fakeProcess, {
      platform: 'linux',
      gracePeriodMs: 5_000,
      killPosixProcessGroup: (_pid, signal) => {
        calls.push(signal)
      },
    })
    setTimeout(() => fakeProcess.emit('exit', 0), 10)
    await termination

    expect(calls).toEqual(['SIGTERM'])
    expect(Date.now() - startedAt).toBeLessThan(1_000)
  })

  it('escalates to SIGKILL when the tree outlives the grace period', async () => {
    // A live pid the escalation's `isProcessRunning` guard will confirm, without signalling anything
    // real — the injected killer records instead of killing.
    const fakeProcess = makeFakeProcessWithPid(process.pid)
    const calls: NodeJS.Signals[] = []

    await terminateProcessTree(fakeProcess, {
      platform: 'linux',
      gracePeriodMs: 10,
      killPosixProcessGroup: (_pid, signal) => {
        calls.push(signal)
      },
    })

    expect(calls).toEqual(['SIGTERM', 'SIGKILL'])
  })

  it('propagates a non-ESRCH failure from the killer', async () => {
    const fakeProcess = makeFakeProcessWithPid(4242)
    const permissionError = Object.assign(new Error('kill EPERM'), { code: 'EPERM' })

    await expect(
      terminateProcessTree(fakeProcess, {
        platform: 'linux',
        killPosixProcessGroup: () => {
          throw permissionError
        },
      }),
    ).rejects.toThrow(/EPERM/)
  })
})

describe('formatCapturedOutput', () => {
  it('keeps the stdout tail visible when stderr also captured output', () => {
    expect(formatCapturedOutput('a deprecation warning', 'the real failure')).toBe(
      '--- stderr ---\na deprecation warning\n--- stdout ---\nthe real failure',
    )
  })

  it('returns the single populated stream unlabelled', () => {
    expect(formatCapturedOutput('only stderr', '')).toBe('only stderr')
    expect(formatCapturedOutput('', 'only stdout')).toBe('only stdout')
    expect(formatCapturedOutput('', '')).toBe('')
  })
})

describe('withoutCoverageEnvironment', () => {
  it('drops NODE_V8_COVERAGE and keeps every other key', () => {
    const environment: NodeJS.ProcessEnv = {
      NODE_V8_COVERAGE: '/tmp/coverage/raw',
      DATABASE_URL: 'postgres://localhost/test',
      NEXT_PUBLIC_FLAG: '1',
    }

    expect(withoutCoverageEnvironment(environment)).toEqual({
      DATABASE_URL: 'postgres://localhost/test',
      NEXT_PUBLIC_FLAG: '1',
    })
  })

  it('does not mutate the input environment', () => {
    const environment: NodeJS.ProcessEnv = { NODE_V8_COVERAGE: '/tmp/coverage/raw', PORT: '3000' }

    const result = withoutCoverageEnvironment(environment)

    expect(result).not.toBe(environment)
    expect(environment).toEqual({ NODE_V8_COVERAGE: '/tmp/coverage/raw', PORT: '3000' })
  })

  it('returns an equal copy when coverage is not configured', () => {
    const environment: NodeJS.ProcessEnv = { PORT: '3000' }

    expect(withoutCoverageEnvironment(environment)).toEqual({ PORT: '3000' })
  })
})

describe('createOnceAsync', () => {
  it('makes a concurrent second caller await the in-flight teardown instead of returning early', async () => {
    let runCount = 0
    let finishTeardown: () => void = () => {}
    const stop = createOnceAsync(async () => {
      runCount += 1
      await new Promise<void>((resolve) => {
        finishTeardown = resolve
      })
    })

    const signalStop = stop()
    let catchStopSettled = false
    const catchStop = stop().then(() => {
      catchStopSettled = true
    })
    await Promise.resolve()
    expect(catchStopSettled).toBe(false)

    finishTeardown()
    await Promise.all([signalStop, catchStop])
    expect(catchStopSettled).toBe(true)
    expect(runCount).toBe(1)

    await stop()
    expect(runCount).toBe(1)
  })
})

describe('registerEphemeralShutdownHandlers', () => {
  const makeProcessRef = () => {
    const listeners = new Map<string, Array<() => void>>()
    const raised: Array<[number, NodeJS.Signals]> = []
    const processRef: ShutdownProcessRef = {
      pid: 9999,
      once: ((event: string, handler: () => void) => {
        listeners.set(event, [...(listeners.get(event) ?? []), handler])
        return processRef
      }) as ShutdownProcessRef['once'],
      off: ((event: string, handler: () => void) => {
        listeners.set(event, (listeners.get(event) ?? []).filter((entry) => entry !== handler))
        return processRef
      }) as ShutdownProcessRef['off'],
      removeAllListeners: ((event: string) => {
        listeners.delete(event)
        return processRef
      }) as ShutdownProcessRef['removeAllListeners'],
      kill: ((pid: number, signal: NodeJS.Signals) => {
        raised.push([pid, signal])
        return true
      }) as ShutdownProcessRef['kill'],
    }
    const emit = (event: string) => {
      for (const handler of [...(listeners.get(event) ?? [])]) handler()
    }
    const listenerCount = (event: string) => (listeners.get(event) ?? []).length
    return { processRef, emit, raised, listenerCount }
  }

  // The regression guard for the interrupt path: `detached: true` puts the app tree in its own
  // session, so unless the runner tears it down on SIGINT the tree survives Ctrl+C holding
  // `server-start.lock` — the exact orphan this harness exists to prevent.
  it.each<NodeJS.Signals>(['SIGINT', 'SIGTERM'])(
    'stops the environment and re-raises %s so the runner still exits on the signal',
    async (signal) => {
      const { processRef, emit, raised } = makeProcessRef()
      let stopCallCount = 0
      registerEphemeralShutdownHandlers({
        stop: async () => {
          stopCallCount += 1
        },
        killApplicationTree: () => {},
        processRef,
      })

      emit(signal)
      await new Promise((resolve) => setImmediate(resolve))

      expect(stopCallCount).toBe(1)
      expect(raised).toEqual([[9999, signal]])
    },
  )

  it('re-raises the signal even when stopping the environment fails', async () => {
    const { processRef, emit, raised } = makeProcessRef()
    registerEphemeralShutdownHandlers({
      stop: async () => {
        throw new Error('teardown blew up')
      },
      killApplicationTree: () => {},
      processRef,
    })

    emit('SIGINT')
    await new Promise((resolve) => setImmediate(resolve))

    expect(raised).toEqual([[9999, 'SIGINT']])
  })

  it('kills the application tree on the hard-exit sweep', () => {
    const { processRef, emit } = makeProcessRef()
    let killCallCount = 0
    registerEphemeralShutdownHandlers({
      stop: async () => {},
      killApplicationTree: () => {
        killCallCount += 1
      },
      processRef,
    })

    emit('exit')
    expect(killCallCount).toBe(1)
  })

  // The environment is restarted on retry, so handlers that are never removed stack one dead
  // closure per attempt until Node warns about a listener leak.
  it('removes every listener on dispose so repeated environment starts do not stack them', () => {
    const { processRef, listenerCount } = makeProcessRef()
    const first = registerEphemeralShutdownHandlers({
      stop: async () => {},
      killApplicationTree: () => {},
      processRef,
    })
    expect(listenerCount('exit')).toBe(1)
    expect(listenerCount('SIGINT')).toBe(1)

    first.dispose()
    expect(listenerCount('exit')).toBe(0)
    expect(listenerCount('SIGINT')).toBe(0)
    expect(listenerCount('SIGTERM')).toBe(0)

    registerEphemeralShutdownHandlers({
      stop: async () => {},
      killApplicationTree: () => {},
      processRef,
    }).dispose()
    expect(listenerCount('exit')).toBe(0)
  })
})

// Every other process-lifecycle test here drives injected fakes, so nothing pins down the part
// that can only fail against the real OS: whether `detached: true` plus a negated-pid signal
// actually reaps the grandchildren the wrapper spawned. `sh` stands in for the `yarn start`
// wrapper and `sleep` for the `mercato start`/Next tree it would leave behind.
const describeOnPosix = process.platform === 'win32' ? describe.skip : describe

describeOnPosix('terminateProcessTree against a real detached process tree', () => {
  const isProcessAlive = (pid: number): boolean => {
    try {
      process.kill(pid, 0)
      return true
    } catch (error) {
      return (error as NodeJS.ErrnoException).code !== 'ESRCH'
    }
  }

  const waitUntilGone = async (pid: number, timeoutMs = 5_000): Promise<boolean> => {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (!isProcessAlive(pid)) return true
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    return !isProcessAlive(pid)
  }

  it('kills the grandchild the wrapper spawned, not just the wrapper itself', async () => {
    const resolvedSpawn = resolveSpawnCommand('/bin/sh', ['-c', 'sleep 30 & echo $!; wait'], {
      detached: true,
    })
    const wrapperProcess = spawn(resolvedSpawn.command, resolvedSpawn.args, {
      stdio: ['ignore', 'pipe', 'ignore'],
      ...resolvedSpawn.spawnOptions,
    }) as CapturedOutputProcess

    let grandchildPid = 0
    try {
      grandchildPid = await new Promise<number>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('timed out waiting for the grandchild pid')), 5_000)
        wrapperProcess.stdout?.once('data', (chunk: Buffer) => {
          clearTimeout(timer)
          resolve(Number.parseInt(chunk.toString().trim(), 10))
        })
      })

      expect(Number.isInteger(grandchildPid)).toBe(true)
      // The detached spawn puts the wrapper in its own process group, so the group id is its pid.
      expect(grandchildPid).not.toBe(wrapperProcess.pid)
      expect(isProcessAlive(grandchildPid)).toBe(true)

      await terminateProcessTree(wrapperProcess, { gracePeriodMs: 1_000 })

      await expect(waitUntilGone(grandchildPid)).resolves.toBe(true)
      await expect(waitUntilGone(wrapperProcess.pid as number)).resolves.toBe(true)
    } finally {
      for (const pid of [grandchildPid, wrapperProcess.pid ?? 0]) {
        if (pid && isProcessAlive(pid)) {
          try {
            process.kill(pid, 'SIGKILL')
          } catch {}
        }
      }
    }
  }, 20_000)

  // The shape `waitForApplicationReadiness` reports: the `yarn` wrapper dies non-zero (port in use,
  // broken build, worker dead on boot) while the `mercato start`/Next tree it spawned lives on. The
  // leader is already reaped by the time teardown runs, so this is the case an exit short-circuit in
  // `terminateProcessTree` silently skips — leaving the orphan that still holds `server-start.lock`.
  it('kills a grandchild that outlived its already-exited wrapper', async () => {
    const resolvedSpawn = resolveSpawnCommand('/bin/sh', ['-c', 'sleep 30 & echo $!; exit 1'], {
      detached: true,
    })
    const wrapperProcess = spawn(resolvedSpawn.command, resolvedSpawn.args, {
      stdio: ['ignore', 'pipe', 'ignore'],
      ...resolvedSpawn.spawnOptions,
    }) as CapturedOutputProcess

    let grandchildPid = 0
    try {
      // `'exit'` and the stdout `'data'` carrying the pid are independent events with no ordering
      // guarantee, so both are awaited separately. Waiting for `'close'` instead would deadlock:
      // the detached grandchild inherits this stdout pipe and holds it open for its whole lifetime.
      const withTimeout = <T,>(label: string, subscribe: (resolve: (value: T) => void) => void) =>
        new Promise<T>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error(`timed out waiting for ${label}`)), 5_000)
          subscribe((value) => {
            clearTimeout(timer)
            resolve(value)
          })
        })

      const [pidText] = await Promise.all([
        withTimeout<string>('the grandchild pid', (resolve) =>
          wrapperProcess.stdout?.once('data', (chunk: Buffer) => resolve(chunk.toString())),
        ),
        withTimeout<void>('the wrapper to exit', (resolve) => wrapperProcess.once('exit', () => resolve())),
      ])
      grandchildPid = Number.parseInt(pidText.trim(), 10)

      expect(Number.isInteger(grandchildPid)).toBe(true)
      expect(wrapperProcess.exitCode).toBe(1)
      expect(isProcessAlive(grandchildPid)).toBe(true)

      await terminateProcessTree(wrapperProcess, { gracePeriodMs: 1_000 })

      await expect(waitUntilGone(grandchildPid)).resolves.toBe(true)
    } finally {
      for (const pid of [grandchildPid, wrapperProcess.pid ?? 0]) {
        if (pid && isProcessAlive(pid)) {
          try {
            process.kill(pid, 'SIGKILL')
          } catch {}
        }
      }
    }
  }, 20_000)
})

describe('isolated initialization password policy', () => {
  it.each([undefined, '', '   '])('keeps ephemeral login fixtures available with an unset email (%p)', (email) => {
    const runtime = {
      NODE_ENV: 'production',
      OM_INIT_FLOW: 'true',
      SELF_SERVICE_ONBOARDING_ENABLED: 'true',
      DEMO_MODE: 'false',
      OM_INIT_SUPERADMIN_EMAIL: email,
      OM_INIT_SUPERADMIN_PASSWORD: 'Isolated-Fixture-Password-42!',
    }
    const initialization = buildEphemeralInitializationEnvironment(runtime)
    expect(initialization.DEMO_MODE).toBe('true')
    expect(initialization.OM_INIT_SUPERADMIN_EMAIL).toBe('superadmin@acme.com')
    expect(initialization.SELF_SERVICE_ONBOARDING_ENABLED).toBe('false')
    expect(runtime.SELF_SERVICE_ONBOARDING_ENABLED).toBe('true')
    expect(initialization.OM_INIT_SUPERADMIN_PASSWORD).toBe(runtime.OM_INIT_SUPERADMIN_PASSWORD)
    expect(runtime.DEMO_MODE).toBe('false')
    expect(runtime.OM_INIT_SUPERADMIN_EMAIL).toBe(email)
  })

  it('preserves the configured fixture identity and production credential validation', () => {
    const runtime = {
      NODE_ENV: 'production',
      DEMO_MODE: 'false',
      OM_INIT_SUPERADMIN_EMAIL: 'isolated-admin@example.test',
    }
    const initialization = buildEphemeralInitializationEnvironment(runtime)
    expect(initialization.OM_INIT_SUPERADMIN_EMAIL).toBe(runtime.OM_INIT_SUPERADMIN_EMAIL)
    expect(() => resolveInitSuperadminCredentials([], initialization)).toThrow()
    expect(() => resolveInitSuperadminCredentials([], {
      ...initialization,
      OM_INIT_SUPERADMIN_PASSWORD: 'secret',
    })).toThrow()
    expect(runtime.DEMO_MODE).toBe('false')
  })

  it('validates historical fixtures against an explicit initialization-only policy', async () => {
    const { buildPasswordSchema, getPasswordPolicy } = await import('@open-mercato/shared/lib/auth/passwordPolicy')
    const runtime = {
      OM_INTEGRATION_TEST: 'true',
      OM_PASSWORD_MIN_LENGTH: '12',
      OM_PASSWORD_REQUIRE_DIGIT: 'true',
      OM_PASSWORD_REQUIRE_UPPERCASE: 'true',
      OM_PASSWORD_REQUIRE_SPECIAL: 'true',
    }
    const initialization = buildEphemeralInitializationEnvironment(runtime)
    expect(buildPasswordSchema({ policy: getPasswordPolicy(initialization) }).safeParse('secret').success).toBe(true)
    expect(buildPasswordSchema({ policy: getPasswordPolicy(runtime) }).safeParse('secret').success).toBe(false)
    expect(runtime.OM_PASSWORD_MIN_LENGTH).toBe('12')
    expect(runtime.OM_PASSWORD_REQUIRE_DIGIT).toBe('true')
  })

  it('preserves isolated database and credential overrides without mutating runtime configuration', () => {
    const runtime = { DATABASE_URL: 'isolated-fixture-database', OM_INIT_ADMIN_PASSWORD: 'Custom-Test-1!' }
    const initialization = buildEphemeralInitializationEnvironment(runtime)
    expect(initialization.DATABASE_URL).toBe(runtime.DATABASE_URL)
    expect(initialization.OM_INIT_ADMIN_PASSWORD).toBe(runtime.OM_INIT_ADMIN_PASSWORD)
    expect(runtime).not.toHaveProperty('OM_PASSWORD_MIN_LENGTH')
  })

  it('keeps initialize resource-usage snapshots out of the app directory traced by the concurrent next build', () => {
    const initialization = buildEphemeralInitializationEnvironment({})
    const snapshotDirectory = initialization.OM_MODULE_RESOURCE_USAGE_DIR ?? ''
    expect(snapshotDirectory.split(path.sep).slice(-3)).toEqual(['.ai', 'qa', 'ephemeral-initialize-module-resource-usage'])
    expect(snapshotDirectory.includes(`${path.sep}apps${path.sep}mercato${path.sep}`)).toBe(false)
  })

  it('keeps an explicitly configured resource-usage snapshot directory', () => {
    const initialization = buildEphemeralInitializationEnvironment({ OM_MODULE_RESOURCE_USAGE_DIR: '/tmp/custom-usage' })
    expect(initialization.OM_MODULE_RESOURCE_USAGE_DIR).toBe('/tmp/custom-usage')
  })

  it('disables self-service onboarding only during non-preview ephemeral initialization so seeded test fixtures remain active', () => {
    const runtime = { SELF_SERVICE_ONBOARDING_ENABLED: 'true', DEMO_MODE: 'false' }
    const initialization = buildEphemeralInitializationEnvironment(runtime)
    expect(initialization.SELF_SERVICE_ONBOARDING_ENABLED).toBe('false')
    expect(runtime.SELF_SERVICE_ONBOARDING_ENABLED).toBe('true')

    const previewRuntime = { OM_PREVIEW_DEPLOYMENT: 'true', SELF_SERVICE_ONBOARDING_ENABLED: 'true' }
    const previewInitialization = buildEphemeralInitializationEnvironment(previewRuntime)
    expect(previewInitialization.SELF_SERVICE_ONBOARDING_ENABLED).toBe('true')
  })
})

describe('buildCoverageReportEnvironment', () => {
  it('defaults to an 8 GB heap outside GitHub Actions', () => {
    expect(buildCoverageReportEnvironment({ NODE_ENV: 'test' })).toEqual({
      NODE_ENV: 'test',
      NODE_OPTIONS: '--max-old-space-size=8192',
    })
  })

  it('raises only the report heap to 12 GB on GitHub Actions', () => {
    const environment = { GITHUB_ACTIONS: 'true', NODE_OPTIONS: '--enable-source-maps --max-old-space-size=8192' }
    expect(buildCoverageReportEnvironment(environment)).toEqual({
      GITHUB_ACTIONS: 'true',
      NODE_OPTIONS: '--enable-source-maps --max-old-space-size=8192 --max-old-space-size=12288',
    })
    expect(environment.NODE_OPTIONS).toBe('--enable-source-maps --max-old-space-size=8192')
  })

  it('keeps existing NODE_OPTIONS and overrides an earlier heap limit', () => {
    const environment = { NODE_ENV: 'test', NODE_OPTIONS: '--enable-source-maps --max-old-space-size=4096' } as const

    expect(buildCoverageReportEnvironment(environment).NODE_OPTIONS).toBe(
      '--enable-source-maps --max-old-space-size=4096 --max-old-space-size=8192',
    )
    expect(environment.NODE_OPTIONS).toBe('--enable-source-maps --max-old-space-size=4096')
  })
})

describe('buildEphemeralAppBuildEnvironment', () => {
  it('leaves OM_BUILD_NODE_OPTIONS untouched when optional heavy modules are disabled', () => {
    const environment = { NODE_ENV: 'production', OM_ENABLE_ENTERPRISE_MODULES: 'true' }
    expect(buildEphemeralAppBuildEnvironment(environment)).toBe(environment)
  })

  it.each([
    { OM_ENABLE_ENTERPRISE_MODULES_AGENTS: 'true' },
    { OM_ENABLE_MARKETING_AUTOMATION: 'true' },
    {
      OM_ENABLE_ENTERPRISE_MODULES: 'true',
      OM_ENABLE_ENTERPRISE_MODULES_AGENTS: 'true',
      OM_ENABLE_MARKETING_AUTOMATION: 'true',
    },
  ])('raises OM_BUILD_NODE_OPTIONS to 12 GB when opt-in heavy modules are enabled (%j)', (flags) => {
    const result = buildEphemeralAppBuildEnvironment({ NODE_ENV: 'production', ...flags })
    expect(result.OM_BUILD_NODE_OPTIONS).toBe('--max-old-space-size=12288')
  })

  it('preserves an explicit caller OM_BUILD_NODE_OPTIONS override', () => {
    const environment = {
      NODE_ENV: 'production',
      OM_ENABLE_ENTERPRISE_MODULES_AGENTS: 'true',
      OM_ENABLE_MARKETING_AUTOMATION: 'true',
      OM_BUILD_NODE_OPTIONS: '--max-old-space-size=6144',
    }
    expect(buildEphemeralAppBuildEnvironment(environment)).toBe(environment)
  })
})

describe('ephemeral encryption keys (create, reuse, attach, stale state)', () => {
  const ephemeralEnvFilePath = path.join(projectRootDirectory, '.ai', 'qa', 'ephemeral-env.json')
  const integrationSourcePath = path.resolve(__dirname, '../integration.ts')
  const PUBLISHED_INTEGRATION_TENANT_PROBE = 'om-ephemeral-integration-fallback-key'
  const PUBLISHED_INTEGRATION_FORMS_HEX_PROBE =
    '6f6d2d657068656d6572616c2d696e746567726174696f6e2d666f726d732d31'

  let originalEphemeralEnvState: string | null = null
  const originalTenantFallbackKey = process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY
  const originalTenantLegacyKey = process.env.TENANT_DATA_ENCRYPTION_KEY
  const originalFormsMasterKey = process.env.FORMS_ENCRYPTION_MASTER_KEY

  beforeEach(async () => {
    originalEphemeralEnvState = await readFile(ephemeralEnvFilePath, 'utf8').catch(() => null)
    await clearEphemeralEnvironmentState()
  })

  afterEach(async () => {
    if (originalTenantFallbackKey === undefined) delete process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY
    else process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY = originalTenantFallbackKey
    if (originalTenantLegacyKey === undefined) delete process.env.TENANT_DATA_ENCRYPTION_KEY
    else process.env.TENANT_DATA_ENCRYPTION_KEY = originalTenantLegacyKey
    if (originalFormsMasterKey === undefined) delete process.env.FORMS_ENCRYPTION_MASTER_KEY
    else process.env.FORMS_ENCRYPTION_MASTER_KEY = originalFormsMasterKey

    await clearEphemeralEnvironmentState()
    if (originalEphemeralEnvState !== null) {
      await writeFile(ephemeralEnvFilePath, originalEphemeralEnvState, 'utf8')
    }
  })

  it('removes published integration encryption key defaults from integration.ts source', async () => {
    const source = await readFile(integrationSourcePath, 'utf8')
    expect(source).not.toContain(PUBLISHED_INTEGRATION_TENANT_PROBE)
    expect(source.toLowerCase()).not.toContain(PUBLISHED_INTEGRATION_FORMS_HEX_PROBE)
  })

  it('creates unique policy-compliant fixture keys per environment and never imports host credentials in disposable mode', () => {
    const hostTenantKey = 'host-non-ephemeral-tenant-key-0123456789abcdef'
    const hostLegacyKey = 'host-legacy-tenant-key-0123456789abcdef012345'
    const hostFormsKey = '0123456789abcdef1032547698badcfe21436587a9cbed0f32547698badcfe10'

    const first = resolveEphemeralEncryptionKeys({
      TENANT_DATA_ENCRYPTION_FALLBACK_KEY: hostTenantKey,
      TENANT_DATA_ENCRYPTION_KEY: hostLegacyKey,
      FORMS_ENCRYPTION_MASTER_KEY: hostFormsKey,
    })
    const second = resolveEphemeralEncryptionKeys({
      TENANT_DATA_ENCRYPTION_FALLBACK_KEY: PUBLISHED_INTEGRATION_TENANT_PROBE,
      FORMS_ENCRYPTION_MASTER_KEY: PUBLISHED_INTEGRATION_FORMS_HEX_PROBE,
    })

    for (const keys of [first, second]) {
      expect(keys.tenantEncryptionKey).toMatch(/^[0-9a-f]{64}$/)
      expect(keys.formsEncryptionMasterKey).toMatch(/^[0-9a-f]{64}$/)
      expect(keys.tenantEncryptionKey).not.toBe(hostTenantKey)
      expect(keys.tenantEncryptionKey).not.toBe(PUBLISHED_INTEGRATION_TENANT_PROBE)
      expect(keys.formsEncryptionMasterKey).not.toBe(hostFormsKey)
      expect(keys.formsEncryptionMasterKey).not.toBe(PUBLISHED_INTEGRATION_FORMS_HEX_PROBE)
      expect(
        inspectTenantEncryptionSecret({ TENANT_DATA_ENCRYPTION_FALLBACK_KEY: keys.tenantEncryptionKey }),
      ).toBe('ok')
      expect(isPublishedFormsMasterKey(keys.formsEncryptionMasterKey)).toBe(false)
    }
    expect(first.tenantEncryptionKey).not.toBe(second.tenantEncryptionKey)
    expect(first.formsEncryptionMasterKey).not.toBe(second.formsEncryptionMasterKey)

    const applied = applyEphemeralEncryptionKeysToEnvironment(
      {
        TENANT_DATA_ENCRYPTION_FALLBACK_KEY: hostTenantKey,
        TENANT_DATA_ENCRYPTION_KEY: hostLegacyKey,
        FORMS_ENCRYPTION_MASTER_KEY: hostFormsKey,
      },
      first,
    )
    expect(applied.TENANT_DATA_ENCRYPTION_FALLBACK_KEY).toBe(first.tenantEncryptionKey)
    expect(applied.FORMS_ENCRYPTION_MASTER_KEY).toBe(first.formsEncryptionMasterKey)
    expect(applied.TENANT_DATA_ENCRYPTION_KEY).toBeUndefined()
  })

  it('enforces non-published high-entropy encryption keys in preview deployment mode', () => {
    const previewEnv = { OM_PREVIEW_DEPLOYMENT: 'true' }
    const strongTenant = 'preview-unique-tenant-secret-0123456789abcdef'
    const strongForms = 'fedcba9876543210fedcba98765432100123456789abcdef0123456789abcdef'

    expect(() =>
      resolveEphemeralEncryptionKeys({
        ...previewEnv,
        TENANT_DATA_ENCRYPTION_FALLBACK_KEY: PUBLISHED_INTEGRATION_TENANT_PROBE,
        FORMS_ENCRYPTION_MASTER_KEY: strongForms,
      }),
    ).toThrow(/TENANT_DATA_ENCRYPTION_FALLBACK_KEY/)

    expect(() =>
      resolveEphemeralEncryptionKeys({
        ...previewEnv,
        TENANT_DATA_ENCRYPTION_FALLBACK_KEY: 'too-short',
        FORMS_ENCRYPTION_MASTER_KEY: strongForms,
      }),
    ).toThrow(/TENANT_DATA_ENCRYPTION_FALLBACK_KEY/)

    expect(() =>
      resolveEphemeralEncryptionKeys({
        ...previewEnv,
        TENANT_DATA_ENCRYPTION_FALLBACK_KEY: strongTenant,
        FORMS_ENCRYPTION_MASTER_KEY: PUBLISHED_INTEGRATION_FORMS_HEX_PROBE,
      }),
    ).toThrow(/FORMS_ENCRYPTION_MASTER_KEY/)

    expect(() =>
      resolveEphemeralEncryptionKeys({
        ...previewEnv,
        TENANT_DATA_ENCRYPTION_FALLBACK_KEY: strongTenant,
        FORMS_ENCRYPTION_MASTER_KEY: 'deadbeef',
      }),
    ).toThrow(/FORMS_ENCRYPTION_MASTER_KEY/)

    expect(
      resolveEphemeralEncryptionKeys({
        ...previewEnv,
        TENANT_DATA_ENCRYPTION_FALLBACK_KEY: strongTenant,
        FORMS_ENCRYPTION_MASTER_KEY: strongForms,
      }),
    ).toEqual({
      tenantEncryptionKey: strongTenant,
      formsEncryptionMasterKey: strongForms,
    })

    const generated = resolveEphemeralEncryptionKeys(previewEnv)
    expect(
      inspectTenantEncryptionSecret({ TENANT_DATA_ENCRYPTION_FALLBACK_KEY: generated.tenantEncryptionKey }),
    ).toBe('ok')
    expect(isPublishedFormsMasterKey(generated.formsEncryptionMasterKey)).toBe(false)
  })

  it('persists generated fixture keys in ephemeral-env.json and keeps them identical across reuse and attach', async () => {
    const baseUrl = 'http://127.0.0.1:5001'
    const createdKeys = generateEphemeralEncryptionKeys()
    const fetchSpy = mockHealthyReadinessFetch()
    const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation(() => {})
    const previousJwtSecret = process.env.JWT_SECRET

    try {
      await writeEphemeralEnvironmentState({
        baseUrl,
        port: 5001,
        databaseUrl: 'postgres://integration:integration@127.0.0.1:5432/open_mercato',
        queueBaseDir: '/tmp/open-mercato-queue',
        logPrefix: 'integration',
        captureScreenshots: false,
        tenantEncryptionKey: createdKeys.tenantEncryptionKey,
        formsEncryptionMasterKey: createdKeys.formsEncryptionMasterKey,
        jwtSecret: 'ephemeral-jwt-secret-persisted',
        authTokenSecret: 'ephemeral-auth-token-secret-persisted',
      })

      const stored = await readEphemeralEnvironmentState()
      expect(stored?.tenantEncryptionKey).toBe(createdKeys.tenantEncryptionKey)
      expect(stored?.formsEncryptionMasterKey).toBe(createdKeys.formsEncryptionMasterKey)
      expect(stored?.jwtSecret).toBe('ephemeral-jwt-secret-persisted')
      expect(stored?.authTokenSecret).toBe('ephemeral-auth-token-secret-persisted')

      // Simulate reusing/attaching from a shell with unrelated/published host env vars
      process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY = PUBLISHED_INTEGRATION_TENANT_PROBE
      process.env.TENANT_DATA_ENCRYPTION_KEY = 'host-legacy-key-must-not-leak-0123456789abcdef'
      process.env.FORMS_ENCRYPTION_MASTER_KEY = PUBLISHED_INTEGRATION_FORMS_HEX_PROBE
      process.env.JWT_SECRET = 'unrelated-host-jwt-secret-must-not-override-1234567890'

      const reused = await tryReuseExistingEnvironment({
        verbose: false,
        captureScreenshots: false,
        logPrefix: 'integration',
        forceRebuild: false,
      })

      expect(reused).not.toBeNull()
      expect(reused?.ownedByCurrentProcess).toBe(false)
      expect(reused?.commandEnvironment.TENANT_DATA_ENCRYPTION_FALLBACK_KEY).toBe(createdKeys.tenantEncryptionKey)
      expect(reused?.commandEnvironment.FORMS_ENCRYPTION_MASTER_KEY).toBe(createdKeys.formsEncryptionMasterKey)
      expect(reused?.commandEnvironment.TENANT_DATA_ENCRYPTION_KEY).toBeUndefined()
      expect(reused?.commandEnvironment.JWT_SECRET).toBe('ephemeral-jwt-secret-persisted')
      expect(reused?.commandEnvironment.AUTH_TOKEN_SECRET).toBe('ephemeral-auth-token-secret-persisted')

      let attachedEnv: NodeJS.ProcessEnv | null = null
      await runIntegrationTestsInEphemeralEnvironment([], {
        runSuiteWithRecovery: async (startOptions) => {
          const attached = await tryReuseExistingEnvironment({
            ...startOptions,
            logPrefix: 'integration',
          })
          expect(attached).not.toBeNull()
          attachedEnv = attached!.commandEnvironment
          return {
            environment: attached!,
            testRunResult: { retried: false, error: null },
          }
        },
      })

      expect(attachedEnv?.TENANT_DATA_ENCRYPTION_FALLBACK_KEY).toBe(createdKeys.tenantEncryptionKey)
      expect(attachedEnv?.FORMS_ENCRYPTION_MASTER_KEY).toBe(createdKeys.formsEncryptionMasterKey)
      expect(attachedEnv?.TENANT_DATA_ENCRYPTION_KEY).toBeUndefined()
      expect(attachedEnv?.JWT_SECRET).toBe('ephemeral-jwt-secret-persisted')
      expect(attachedEnv?.AUTH_TOKEN_SECRET).toBe('ephemeral-auth-token-secret-persisted')
      expect(consoleLogSpy).toHaveBeenCalledWith(
        '[integration] Attached to an already running ephemeral environment from .ai/qa/ephemeral-env.json.',
      )
    } finally {
      if (previousJwtSecret === undefined) delete process.env.JWT_SECRET
      else process.env.JWT_SECRET = previousJwtSecret
      consoleLogSpy.mockRestore()
      fetchSpy.mockRestore()
    }
  }, 60000)

  it('omits jwtSecret from ephemeral-env.json in preview deployment mode', async () => {
    const previousPreview = process.env.OM_PREVIEW_DEPLOYMENT
    process.env.OM_PREVIEW_DEPLOYMENT = 'true'
    try {
      const createdKeys = generateEphemeralEncryptionKeys()
      await writeEphemeralEnvironmentState({
        baseUrl: 'http://127.0.0.1:5001',
        port: 5001,
        databaseUrl: 'postgres://integration:integration@127.0.0.1:5432/open_mercato',
        queueBaseDir: '/tmp/open-mercato-queue',
        logPrefix: 'preview',
        captureScreenshots: false,
        tenantEncryptionKey: createdKeys.tenantEncryptionKey,
        formsEncryptionMasterKey: createdKeys.formsEncryptionMasterKey,
        superadminPassword: 'Unique-Preview-Password-2026!',
        jwtSecret: 'preview-jwt-secret-must-not-be-written',
        authTokenSecret: 'preview-auth-token-secret-must-not-be-written',
      })
      const stored = await readEphemeralEnvironmentState()
      expect(stored?.jwtSecret).toBeUndefined()
      expect(stored?.authTokenSecret).toBeUndefined()

      // Defense-in-depth: even if a state file on disk carries jwtSecret, preview mode ignores it.
      await writeFile(
        ephemeralEnvFilePath,
        JSON.stringify({
          status: 'running',
          baseUrl: 'http://127.0.0.1:5001',
          port: 5001,
          databaseUrl: 'postgres://integration:integration@127.0.0.1:5432/open_mercato',
          queueBaseDir: '/tmp/open-mercato-queue',
          source: 'preview',
          crudApiCache: 'true',
          captureScreenshots: false,
          startedAt: new Date().toISOString(),
          tenantEncryptionKey: createdKeys.tenantEncryptionKey,
          formsEncryptionMasterKey: createdKeys.formsEncryptionMasterKey,
          superadminPassword: 'Unique-Preview-Password-2026!',
          jwtSecret: 'preview-on-disk-jwt-secret-must-be-ignored',
          authTokenSecret: 'preview-on-disk-auth-token-secret-must-be-ignored',
        }),
        'utf8',
      )
      expect((await readEphemeralEnvironmentState())?.jwtSecret).toBeUndefined()
      expect((await readEphemeralEnvironmentState())?.authTokenSecret).toBeUndefined()
    } finally {
      if (previousPreview === undefined) delete process.env.OM_PREVIEW_DEPLOYMENT
      else process.env.OM_PREVIEW_DEPLOYMENT = previousPreview
    }
  })

  it.each([
    ['missing both keys', {}],
    ['missing tenant key', { formsEncryptionMasterKey: generateEphemeralEncryptionKeys().formsEncryptionMasterKey }],
    ['missing forms key', { tenantEncryptionKey: generateEphemeralEncryptionKeys().tenantEncryptionKey }],
    [
      'published tenant key',
      {
        tenantEncryptionKey: PUBLISHED_INTEGRATION_TENANT_PROBE,
        formsEncryptionMasterKey: generateEphemeralEncryptionKeys().formsEncryptionMasterKey,
      },
    ],
    [
      'weak tenant key',
      {
        tenantEncryptionKey: 'too-short',
        formsEncryptionMasterKey: generateEphemeralEncryptionKeys().formsEncryptionMasterKey,
      },
    ],
    [
      'published forms key',
      {
        tenantEncryptionKey: generateEphemeralEncryptionKeys().tenantEncryptionKey,
        formsEncryptionMasterKey: PUBLISHED_INTEGRATION_FORMS_HEX_PROBE,
      },
    ],
    [
      'invalid-length forms key',
      {
        tenantEncryptionKey: generateEphemeralEncryptionKeys().tenantEncryptionKey,
        formsEncryptionMasterKey: 'deadbeef',
      },
    ],
  ])('treats stored ephemeral state with %s as stale, clears it, and triggers recreation', async (_label, keyFields) => {
    const fetchSpy = mockHealthyReadinessFetch()
    const logs: string[] = []

    try {
      await mkdir(path.dirname(ephemeralEnvFilePath), { recursive: true })
      await writeFile(
        ephemeralEnvFilePath,
        `${JSON.stringify({
          status: 'running',
          baseUrl: 'http://127.0.0.1:5001',
          port: 5001,
          databaseUrl: 'postgres://integration:integration@127.0.0.1:5432/open_mercato',
          queueBaseDir: '/tmp/open-mercato-queue',
          source: 'integration',
          crudApiCache: 'true',
          captureScreenshots: false,
          startedAt: new Date().toISOString(),
          ownerPid: 424242,
          ...keyFields,
        }, null, 2)}\n`,
        'utf8',
      )

      // Raw state remains readable for stop/isolated-port detection prior to reuse validation
      const beforeReuse = await readEphemeralEnvironmentState()
      expect(beforeReuse?.ownerPid).toBe(424242)
      expect(
        shouldUseIsolatedPortForFreshEnvironment({
          reuseExisting: true,
          existingStateBeforeReuseAttempt: beforeReuse,
        }),
      ).toBe(true)

      const reused = await tryReuseExistingEnvironment({
        verbose: false,
        captureScreenshots: false,
        logPrefix: 'integration',
        forceRebuild: false,
        log: (message) => logs.push(message),
      })

      expect(reused).toBeNull()
      expect(await readEphemeralEnvironmentState()).toBeNull()
      expect(logs.some((line) => line.includes('without valid encryption keys'))).toBe(true)
      expect(fetchSpy).not.toHaveBeenCalled()
    } finally {
      fetchSpy.mockRestore()
    }
  })
})
