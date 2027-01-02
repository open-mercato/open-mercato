import type { ChildProcess, StdioOptions } from 'node:child_process'
import { spawn as nodeSpawn, spawnSync } from 'node:child_process'
import { createServer } from 'node:net'
import { closeSync, existsSync, openSync, readFileSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import { createHash, randomBytes } from 'node:crypto'
import path from 'node:path'
import { createInterface, type Interface } from 'node:readline/promises'
import { stdin as input, stdout as output } from 'node:process'
import spawn from 'cross-spawn'
import { fetchWithTimeout, type FetchWithTimeoutInit } from '@open-mercato/shared/lib/http/fetchWithTimeout'
import { isUnsafeJwtSecret } from '@open-mercato/shared/lib/auth/jwt'
import {
  inspectTenantEncryptionSecret,
  isPublishedFormsMasterKey,
} from '@open-mercato/shared/lib/encryption/keyPolicy'
import { parseBooleanToken, parseBooleanWithDefault } from '@open-mercato/shared/lib/boolean'
import { resolveEnvironment } from '../resolver'
import { resolveInitSuperadminCredentials } from '../init-secrets'
import { resolveSpawnCommand } from '../spawn'
import {
  APP_ONLY_INTEGRATION_ENV_VAR,
  SKIP_METADATA_FILTERS_INTEGRATION_ENV_VAR,
  DISCOVERY_SELECTION_REPORT_INTEGRATION_ENV_VAR,
  discoverIntegrationSpecFiles as discoverIntegrationSpecFilesShared,
  isAppOwnedIntegrationSpecPath,
} from './integration-discovery'
import { resolveDockerHostFromContext, runCommandAndCapture } from './runtime-utils'
import { assertStrictNativeLifecycleUnavailable, createNativeLifecycle, cleanupNativeEnvironment, finalizeNativeSetup, executeEphemeralBootPipeline, NativeLifecycleError, type NativeLifecycle, type NativeLifecycleSnapshot } from './native-lifecycle'

type EphemeralRuntimeOptions = {
  verbose: boolean
  captureScreenshots: boolean
  logPrefix: string
  forceRebuild?: boolean
  reuseExisting?: boolean
  requiredExistingSource?: string
  loopbackHost?: '127.0.0.1' | '[::1]'
  environmentOverrides?: NodeJS.ProcessEnv
  log?: (message: string) => void
  databaseStartAttempts?: 1 | 3
  nativeLifecycle?: NativeLifecycle
  strictNativeLifecycle?: true
}

const TEST_EMAIL_CAPTURE_ACCESS_TOKEN =
  process.env.OM_TEST_EMAIL_CAPTURE_ACCESS_TOKEN ?? randomBytes(32).toString('hex')
const TEST_EMAIL_CAPTURE_CORRELATION_TOKEN =
  process.env.OM_TEST_EMAIL_CAPTURE_CORRELATION_TOKEN ?? randomBytes(32).toString('hex')

export type EphemeralEnvironmentHandle = {
  baseUrl: string
  port: number
  databaseUrl: string
  commandEnvironment: NodeJS.ProcessEnv
  ownedByCurrentProcess: boolean
  stop: () => Promise<void>
  getNativeLifecycleSnapshot?: () => NativeLifecycleSnapshot
}

type IntegrationOptions = {
  keep: boolean
  filter: string | null
  captureScreenshots: boolean
  verbose: boolean
  forceRebuild: boolean
  reuseExisting: boolean
  appOnly: boolean
  help: boolean
}

type IntegrationSuiteOptions = IntegrationOptions & {
  appOnlySpecPaths: string[] | null
}

export const NO_APP_OWNED_INTEGRATION_SPECS_MESSAGE = 'No app-owned integration specs found'
export const UNREPORTED_APP_OWNED_INTEGRATION_SPECS_MESSAGE =
  'the Playwright config does not report its spec files through discoverIntegrationSpecFiles, so app-owned specs are resolved after the environment starts'
export const NO_RUNNABLE_APP_OWNED_INTEGRATION_SPECS_MESSAGE =
  'No app-owned integration specs are runnable in the ephemeral environment: every one is skipped by its requiredModules/requiredEnvVars metadata'

export const INTEGRATION_TEST_USAGE = [
  'Usage: mercato test:integration [filter] [options]',
  '',
  'Boots an ephemeral environment (Postgres, built app) and runs the Playwright integration suite.',
  '',
  'Options:',
  '  --filter <pattern>   Run only specs matching the pattern (also accepted as a bare first argument)',
  '  --app-only           Run only app-owned specs (outside node_modules/). Exits 0 without starting',
  '                       anything when the app has none',
  '  --keep               Leave the app and database running after the suite finishes',
  '  --screenshots        Capture screenshots for every test (default outside CI)',
  '  --no-screenshots     Capture screenshots only on failure (default in CI)',
  '  --verbose            Stream build and server output',
  '  --force-rebuild      Rebuild the app even when cached build artifacts are fresh',
  '  --no-reuse-env       Always boot a fresh ephemeral environment',
  '  -h, --help           Show this help',
].join('\n')

export const EPHEMERAL_APP_USAGE = [
  'Usage: mercato test:ephemeral [options]',
  '       mercato test:ephemeral stop [--json]',
  '       mercato test:ephemeral:stop [--json]',
  '',
  'Boots (or reuses) an isolated ephemeral app + Postgres environment for QA and exploration.',
  '',
  'Options:',
  '  --detach             Start in a detached background session, wait for readiness, and print result',
  '  --json               Print detached start/stop result as JSON (requires --detach on start)',
  '  --screenshots        Capture screenshots for every test (default outside CI)',
  '  --no-screenshots     Capture screenshots only on failure (default in CI)',
  '  --verbose            Stream build and server output (or log full output in detached mode)',
  '  --force-rebuild      Rebuild the app even when cached build artifacts are fresh',
  '  --no-reuse-env       Always boot a fresh ephemeral environment',
  '  -h, --help           Show this help',
].join('\n')

export const EPHEMERAL_STOP_USAGE = [
  'Usage: mercato test:ephemeral:stop [options]',
  '       mercato test:ephemeral stop [options]',
  '',
  'Stops the ephemeral environment owned by the current checkout.',
  '',
  'Options:',
  '  --json               Print stop result as JSON',
  '  -h, --help           Show this help',
].join('\n')

type EphemeralAppOptions = {
  verbose: boolean
  captureScreenshots: boolean
  forceRebuild: boolean
  reuseExisting: boolean
  detach: boolean
  json: boolean
  help: boolean
}

type EphemeralStopOptions = {
  json: boolean
  help: boolean
}

export type DetachedEphemeralResult = {
  status: 'running'
  baseUrl: string
  reused: boolean
  pid: number | null
  logPath: string | null
  statePath: string
}

export type StopEphemeralResult = {
  status: 'stopped' | 'already-stopped'
  pid: number | null
  baseUrl: string | null
  statePath: string
}

type InteractiveIntegrationOptions = {
  verbose: boolean
  captureScreenshots: boolean
  workers: number | null
  retries: number | null
  forceRebuild: boolean
  reuseExisting: boolean
}

type IntegrationSpecTarget = {
  path: string
  description: string
}

type DiscoveredIntegrationSpecFile = {
  path: string
  moduleName: string | null
  isOverlay: boolean
  requiredModules: string[]
}

type IntegrationCoverageOptions = {
  filter: string | null
  captureScreenshots: boolean
  verbose: boolean
  workers: number | null
  retries: number | null
  shard: string | null
  json: boolean
  keepRawV8: boolean
  forceRebuild: boolean
  reuseExisting: boolean
}

type IntegrationSpecCoverageOptions = {
  json: boolean
  strict: boolean
}

type IntegrationCoverageReport = {
  generatedAt: string
  testRun: IntegrationTestRunSummary | null
  scenarios: {
    total: number
    covered: number
    uncovered: number
    coveragePercent: number
  }
  tests: {
    total: number
    withScenario: number
    withoutScenario: number
  }
  categories: Array<{
    code: string
    scenarioCount: number
    coveredScenarioCount: number
    testCount: number
    coveragePercent: number | null
  }>
  requiredTestFolders: {
    present: string[]
    missing: string[]
  }
  uncoveredScenarioIds: string[]
  testsWithoutScenarioIds: string[]
}

type IntegrationTestRunSummary = {
  status: 'passed' | 'failed'
  total: number
  passed: number
  failed: number
  flaky: number
  skipped: number
  durationMs: number | null
  startTime: string | null
}

export function shouldUseIsolatedPortForFreshEnvironment(options: {
  reuseExisting: boolean | undefined
  existingStateBeforeReuseAttempt: EphemeralEnvironmentState | null
}): boolean {
  return options.reuseExisting === false || options.existingStateBeforeReuseAttempt !== null
}

export type EphemeralEncryptionKeys = {
  tenantEncryptionKey: string
  formsEncryptionMasterKey: string
}

type EphemeralEnvironmentState = {
  crudApiCache: string
  status: 'running'
  baseUrl: string
  port: number
  databaseUrl: string
  queueBaseDir: string
  source: string
  captureScreenshots: boolean
  startedAt: string
  tenantEncryptionKey?: string
  formsEncryptionMasterKey?: string
  ownerPid?: number
  logPath?: string
  superadminPassword?: string
  jwtSecret?: string
  authTokenSecret?: string
}

type PlaywrightRunOptions = Pick<InteractiveIntegrationOptions, 'verbose' | 'captureScreenshots' | 'workers' | 'retries'> & {
  shard?: string | null
}

const DEFAULT_APP_READY_TIMEOUT_MS = 90_000
const APP_READY_INTERVAL_MS = 1_000
const DEFAULT_DETACHED_EPHEMERAL_TIMEOUT_SECONDS = 900
const DETACHED_EPHEMERAL_POLL_INTERVAL_MS = 1_000
const DETACHED_EPHEMERAL_PROGRESS_INTERVAL_MS = 30_000
const DETACHED_EPHEMERAL_STOP_GRACE_PERIOD_MS = 15_000
const DETACHED_EPHEMERAL_KILL_WAIT_MS = 3_000
const DEFAULT_EPHEMERAL_APP_PORT = 5001
const EPHEMERAL_ENV_LOCK_TIMEOUT_MS = 5 * 60_000
const EPHEMERAL_ENV_LOCK_POLL_MS = 500
const DEFAULT_BUILD_CACHE_TTL_SECONDS = 600
const APP_READY_TIMEOUT_ENV_VAR = 'OM_INTEGRATION_APP_READY_TIMEOUT_SECONDS'
const DETACHED_EPHEMERAL_TIMEOUT_ENV_VAR = 'OM_EPHEMERAL_DETACH_TIMEOUT_SECONDS'
const DETACHED_EPHEMERAL_OWNER_ENV_VAR = 'OM_EPHEMERAL_DETACHED_OWNER'
const DETACHED_EPHEMERAL_RESULT_PATH_ENV_VAR = 'OM_EPHEMERAL_DETACHED_RESULT_PATH'
const DETACHED_EPHEMERAL_LOG_PATH_ENV_VAR = 'OM_EPHEMERAL_DETACHED_LOG_PATH'
const BUILD_CACHE_TTL_ENV_VAR = 'OM_INTEGRATION_BUILD_CACHE_TTL_SECONDS'
export const PREBUILT_ARTIFACTS_ENV_VAR = 'OM_INTEGRATION_PREBUILT_ARTIFACTS'
export const CONCURRENT_BOOT_ENV_VAR = 'OM_INTEGRATION_CONCURRENT_BOOT'
const EPHEMERAL_POSTGRES_IMAGE_ENV_VAR = 'OM_INTEGRATION_POSTGRES_IMAGE'
// Dev/prod and the dev container run pgvector-enabled Postgres (see docker-compose*.yml,
// docker/postgres-init.sh, .devcontainer/docker-compose.yml). The ephemeral integration DB
// MUST match so that `CREATE EXTENSION vector` (packages/search/src/vector/drivers/pgvector)
// and any vector-search code path succeed. A plain `postgres:*` image lacks the extension
// files. Stay on pg16 to avoid behavioral drift in the existing suite; only add pgvector.
const DEFAULT_EPHEMERAL_POSTGRES_IMAGE = 'pgvector/pgvector:pg16'
// Eagerly create the extensions the platform relies on so they are guaranteed present in the
// fresh database, not merely available in the image. The ephemeral superuser can run these.
// Mirrors docker/postgres-init.sh (default DB + template1 so any future DB inherits them).
const EPHEMERAL_POSTGRES_INIT_SQL = `CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS pgcrypto;
\\connect template1
CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS pgcrypto;
`

export function resolveConcurrentBootEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return parseBooleanWithDefault(env[CONCURRENT_BOOT_ENV_VAR], true)
}

export function resolveEphemeralPostgresImage(env: NodeJS.ProcessEnv = process.env): string {
  const override = env[EPHEMERAL_POSTGRES_IMAGE_ENV_VAR]?.trim()
  return override && override.length > 0 ? override : DEFAULT_EPHEMERAL_POSTGRES_IMAGE
}

export function ephemeralPostgresInitSql(): string {
  return EPHEMERAL_POSTGRES_INIT_SQL
}

export function buildEphemeralInitializationEnvironment(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const isPreview = isPreviewDeploymentEnvironment(environment)
  return {
    ...environment,
    DEMO_MODE: 'true',
    OM_INIT_SUPERADMIN_EMAIL: environment.OM_INIT_SUPERADMIN_EMAIL?.trim() || 'superadmin@acme.com',
    OM_PASSWORD_MIN_LENGTH: '6',
    OM_PASSWORD_REQUIRE_DIGIT: 'false',
    OM_PASSWORD_REQUIRE_UPPERCASE: 'false',
    OM_PASSWORD_REQUIRE_SPECIAL: 'false',
    // Keep seeded integration fixture accounts (admin@/employee@) active during
    // `yarn initialize` while leaving `yarn build` and `yarn start` with
    // SELF_SERVICE_ONBOARDING_ENABLED=true so onboarding E2E specs still run.
    // Preview deployments preserve the caller's flag so fail-closed onboarding holds.
    ...(isPreview ? {} : { SELF_SERVICE_ONBOARDING_ENABLED: 'false' }),
    OM_MODULE_RESOURCE_USAGE_DIR: environment.OM_MODULE_RESOURCE_USAGE_DIR?.trim()
      || path.join(projectRootDirectory, '.ai', 'qa', 'ephemeral-initialize-module-resource-usage'),
  }
}

const RESEND_STUB_TEST_WEBHOOK_SIGNING_SECRET_SEED = 'open-mercato-integration-resend-webhook-secret'

export const RESEND_STUB_TEST_API_KEY = 're_stub_open-mercato-integration'
export const RESEND_STUB_TEST_WEBHOOK_SIGNING_SECRET = [
  'whsec',
  Buffer.from(RESEND_STUB_TEST_WEBHOOK_SIGNING_SECRET_SEED, 'utf8').toString('base64'),
].join('_')

/**
 * Test-only Resend settings (spec `2026-10-25-inbox-ops-inbound-attachments.md`): every Resend SDK
 * client of the app, its workers and the Playwright process talks to the `example` module's stub
 * at `<baseUrl>/api/example/resend-stub` instead of api.resend.com. The values are fixed, never
 * inherited, so a developer's real `RESEND_API_KEY` can never reach an ephemeral environment.
 * `INBOX_OPS_ATTACHMENTS_ALLOW_UNGUARDED_READERS` is the D19 opt-out, honored only next to
 * `OM_ENABLE_RESEND_STUB`, because enterprise CI enables `agent_orchestrator`.
 * A preview deployment (`OM_PREVIEW_DEPLOYMENT`) gets none of them, like every other test-only
 * flag: the stub key and signing secret are published, and the operator's `RESEND_*` must win.
 */
export function buildResendStubEnvironment(baseUrl: string, env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  if (isPreviewDeploymentEnvironment(env)) return {}
  return {
    OM_ENABLE_RESEND_STUB: 'true',
    INBOX_OPS_ATTACHMENTS_ALLOW_UNGUARDED_READERS: 'true',
    RESEND_BASE_URL: `${baseUrl.replace(/\/+$/, '')}/api/example/resend-stub`,
    RESEND_API_KEY: RESEND_STUB_TEST_API_KEY,
    RESEND_WEBHOOK_SIGNING_SECRET: RESEND_STUB_TEST_WEBHOOK_SIGNING_SECRET,
  }
}

const PUBLISHED_EPHEMERAL_JWT_SECRET = 'om-ephemeral-integration-jwt-secret'
const DEFAULT_EPHEMERAL_JWT_SECRET = randomBytes(32).toString('hex')
const DEFAULT_EPHEMERAL_AUTH_TOKEN_SECRET = randomBytes(32).toString('hex')
const EPHEMERAL_OPTIONAL_AUTH_SECRET_KEYS = [
  'AUTH_TOKEN_SECRET',
  'AUTH_SECRET',
  'NEXTAUTH_SECRET',
] as const
const PUBLISHED_PREVIEW_JWT_SECRETS = new Set([
  PUBLISHED_EPHEMERAL_JWT_SECRET,
  'ci-ephemeral-test-jwt-secret-32-chars-min',
])
const PUBLISHED_EPHEMERAL_SUPERADMIN_PASSWORD = 'Om-Ephemeral-Superadmin-2026!'
const DEFAULT_EPHEMERAL_SUPERADMIN_PASSWORD = `${randomBytes(34).toString('hex')}Aa1!`
const PREVIEW_GENERATED_SECRETS = new Map<string, string>()

export function isPreviewDeploymentEnvironment(env: NodeJS.ProcessEnv = process.env): boolean {
  return parseBooleanToken(env.OM_PREVIEW_DEPLOYMENT ?? '') === true
}

export function resolveEphemeralAuthSecretOverrides(
  env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  if (isPreviewDeploymentEnvironment(env)) {
    return {}
  }
  const overrides: NodeJS.ProcessEnv = {}
  for (const key of EPHEMERAL_OPTIONAL_AUTH_SECRET_KEYS) {
    const inherited = env[key]?.trim()
    if (!inherited || isUnsafeJwtSecret(inherited)) {
      // Pin to empty string so child processes running dotenv against a developer's
      // apps/mercato/.env do not re-inject published placeholders like change-me-dev-auth-secret.
      overrides[key] = ''
    }
  }
  return overrides
}

export function resolveEphemeralJwtSecret(env: NodeJS.ProcessEnv = process.env): string {
  const inherited = env.JWT_SECRET?.trim()
  const isPreview = isPreviewDeploymentEnvironment(env)
  if (isPreview) {
    if (!inherited || isUnsafeJwtSecret(inherited) || PUBLISHED_PREVIEW_JWT_SECRETS.has(inherited.toLowerCase())) {
      throw new Error(
        '[preview] Refusing to start without a unique per-environment JWT_SECRET (at least 32 high-entropy bytes; published defaults are forbidden).',
      )
    }
    return inherited
  }
  if (inherited && !isUnsafeJwtSecret(inherited)) return inherited
  if (inherited !== undefined) {
    console.warn(
      '[integration] Ignoring the inherited JWT_SECRET: it is a placeholder or too short and the ephemeral app runs with NODE_ENV=production. Using a generated ephemeral secret instead.',
    )
  }
  return DEFAULT_EPHEMERAL_JWT_SECRET
}

export function resolveEphemeralAuthTokenSecret(env: NodeJS.ProcessEnv = process.env): string {
  const inherited = env.AUTH_TOKEN_SECRET?.trim()
  if (inherited && !isUnsafeJwtSecret(inherited)) return inherited
  return DEFAULT_EPHEMERAL_AUTH_TOKEN_SECRET
}

export function resolveEphemeralSuperadminPassword(env: NodeJS.ProcessEnv = process.env): string {
  const inherited = env.OM_INIT_SUPERADMIN_PASSWORD?.trim()
  const isPreview = isPreviewDeploymentEnvironment(env)
  if (isPreview) {
    if (!inherited || inherited.toLowerCase() === PUBLISHED_EPHEMERAL_SUPERADMIN_PASSWORD.toLowerCase()) {
      throw new Error(
        '[preview] Refusing to start without a unique per-environment OM_INIT_SUPERADMIN_PASSWORD (published defaults are forbidden).',
      )
    }
    try {
      resolveInitSuperadminCredentials([], { ...env, NODE_ENV: 'production', OM_INIT_SUPERADMIN_PASSWORD: inherited })
      return inherited
    } catch {
      throw new Error(
        '[preview] Refusing to start: OM_INIT_SUPERADMIN_PASSWORD fails the production password policy.',
      )
    }
  }
  if (inherited !== undefined && inherited.length > 0) {
    try {
      resolveInitSuperadminCredentials([], { ...env, NODE_ENV: 'production', OM_INIT_SUPERADMIN_PASSWORD: inherited })
      return inherited
    } catch {
      console.warn(
        '[integration] Ignoring the inherited OM_INIT_SUPERADMIN_PASSWORD: it is a placeholder or fails the password policy and the ephemeral app initializes with NODE_ENV=production. Using a generated ephemeral credential instead.',
      )
    }
  }
  resolveInitSuperadminCredentials([], {
    ...env,
    NODE_ENV: 'production',
    OM_INIT_SUPERADMIN_PASSWORD: DEFAULT_EPHEMERAL_SUPERADMIN_PASSWORD,
  })
  return DEFAULT_EPHEMERAL_SUPERADMIN_PASSWORD
}

export function resolveEphemeralDerivedPassword(
  envKey: 'OM_INIT_ADMIN_PASSWORD' | 'OM_INIT_EMPLOYEE_PASSWORD',
  env: NodeJS.ProcessEnv = process.env,
): string {
  const inherited = env[envKey]?.trim()
  if (!isPreviewDeploymentEnvironment(env)) {
    return inherited && inherited.length > 0 ? inherited : 'secret'
  }
  if (!inherited || inherited.toLowerCase() === PUBLISHED_EPHEMERAL_SUPERADMIN_PASSWORD.toLowerCase()) {
    throw new Error(
      `[preview] Refusing to start without a unique per-environment ${envKey} (published defaults are forbidden).`,
    )
  }
  try {
    resolveInitSuperadminCredentials([], { ...env, NODE_ENV: 'production', OM_INIT_SUPERADMIN_PASSWORD: inherited })
    return inherited
  } catch {
    throw new Error(
      `[preview] Refusing to start: ${envKey} fails the production password policy.`,
    )
  }
}

export function resolveEphemeralSecretValue(
  envKey: string,
  defaultValue: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const inherited = env[envKey]?.trim()
  if (!isPreviewDeploymentEnvironment(env)) {
    return inherited && inherited.length > 0 ? inherited : defaultValue
  }
  if (inherited && inherited.length > 0) {
    if (inherited.toLowerCase() === defaultValue.toLowerCase()) {
      throw new Error(
        `[preview] Refusing to start: ${envKey} must not use the published ephemeral default.`,
      )
    }
    return inherited
  }
  const existing = PREVIEW_GENERATED_SECRETS.get(envKey)
  if (existing) return existing
  const generated = randomBytes(32).toString('hex')
  PREVIEW_GENERATED_SECRETS.set(envKey, generated)
  return generated
}

const EPHEMERAL_FORMS_MASTER_KEY_BYTES = 32

function decodeEphemeralFormsMasterKey(encoded: string): Buffer | null {
  const trimmed = encoded.trim()
  if (!trimmed) return null
  if (/^[0-9a-fA-F]+$/.test(trimmed) && trimmed.length % 2 === 0) {
    const hex = Buffer.from(trimmed, 'hex')
    if (hex.length === trimmed.length / 2) return hex
  }
  if (/^[A-Za-z0-9+/=_-]+$/.test(trimmed)) {
    const base64 = Buffer.from(trimmed, 'base64')
    if (base64.length > 0) return base64
  }
  return null
}

function isValidEphemeralTenantKey(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const trimmed = value.trim()
  if (!trimmed) return false
  return inspectTenantEncryptionSecret({ TENANT_DATA_ENCRYPTION_FALLBACK_KEY: trimmed }) === 'ok'
}

function isValidEphemeralFormsMasterKey(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const trimmed = value.trim()
  if (!trimmed) return false
  const decoded = decodeEphemeralFormsMasterKey(trimmed)
  if (!decoded || decoded.length !== EPHEMERAL_FORMS_MASTER_KEY_BYTES) return false
  return !isPublishedFormsMasterKey(trimmed)
}

function generateValidEphemeralTenantKey(): string {
  let candidate = randomBytes(32).toString('hex')
  while (!isValidEphemeralTenantKey(candidate)) {
    candidate = randomBytes(32).toString('hex')
  }
  return candidate
}

function generateValidEphemeralFormsMasterKey(): string {
  let candidate = randomBytes(32).toString('hex')
  while (!isValidEphemeralFormsMasterKey(candidate)) {
    candidate = randomBytes(32).toString('hex')
  }
  return candidate
}

export function generateEphemeralEncryptionKeys(): EphemeralEncryptionKeys {
  return {
    tenantEncryptionKey: generateValidEphemeralTenantKey(),
    formsEncryptionMasterKey: generateValidEphemeralFormsMasterKey(),
  }
}

export function resolveEphemeralEncryptionKeys(
  env: NodeJS.ProcessEnv = process.env,
): EphemeralEncryptionKeys {
  if (isPreviewDeploymentEnvironment(env)) {
    const inheritedTenant = env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY?.trim()
    let tenantEncryptionKey: string
    if (inheritedTenant && inheritedTenant.length > 0) {
      if (!isValidEphemeralTenantKey(inheritedTenant)) {
        throw new Error(
          '[preview] Refusing to start: TENANT_DATA_ENCRYPTION_FALLBACK_KEY must be a unique non-published high-entropy key.',
        )
      }
      tenantEncryptionKey = inheritedTenant
    } else {
      tenantEncryptionKey = generateValidEphemeralTenantKey()
    }

    const inheritedForms = env.FORMS_ENCRYPTION_MASTER_KEY?.trim()
    let formsEncryptionMasterKey: string
    if (inheritedForms && inheritedForms.length > 0) {
      if (!isValidEphemeralFormsMasterKey(inheritedForms)) {
        throw new Error(
          '[preview] Refusing to start: FORMS_ENCRYPTION_MASTER_KEY must be a unique non-published 32-byte key.',
        )
      }
      formsEncryptionMasterKey = inheritedForms
    } else {
      formsEncryptionMasterKey = generateValidEphemeralFormsMasterKey()
    }

    return { tenantEncryptionKey, formsEncryptionMasterKey }
  }

  // Disposable integration environments generate their own per-environment fixture keys
  // rather than reusing host credentials or published defaults.
  return generateEphemeralEncryptionKeys()
}

function resolveStoredEphemeralEncryptionKeys(
  state: Pick<EphemeralEnvironmentState, 'tenantEncryptionKey' | 'formsEncryptionMasterKey'>,
): EphemeralEncryptionKeys | null {
  if (
    !isValidEphemeralTenantKey(state.tenantEncryptionKey)
    || !isValidEphemeralFormsMasterKey(state.formsEncryptionMasterKey)
  ) {
    return null
  }
  return {
    tenantEncryptionKey: state.tenantEncryptionKey.trim(),
    formsEncryptionMasterKey: state.formsEncryptionMasterKey.trim(),
  }
}

export function applyEphemeralEncryptionKeysToEnvironment(
  environment: NodeJS.ProcessEnv,
  keys: EphemeralEncryptionKeys,
  options?: { preserveLegacyTenantKey?: boolean },
): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {
    ...environment,
    TENANT_DATA_ENCRYPTION_FALLBACK_KEY: keys.tenantEncryptionKey,
    FORMS_ENCRYPTION_MASTER_KEY: keys.formsEncryptionMasterKey,
  }
  if (!options?.preserveLegacyTenantKey) {
    delete result.TENANT_DATA_ENCRYPTION_KEY
  }
  return result
}

function resolveEphemeralProbeAdminCredentials(env: NodeJS.ProcessEnv = process.env): { email: string; password: string } {
  const superadminEmail = env.OM_INIT_SUPERADMIN_EMAIL?.trim() || 'superadmin@acme.com'
  const domain = superadminEmail.split('@')[1] || 'acme.com'
  const email = env.OM_INIT_ADMIN_EMAIL?.trim() || `admin@${domain}`
  const password = resolveEphemeralDerivedPassword('OM_INIT_ADMIN_PASSWORD', env)
  return { email, password }
}

const PLAYWRIGHT_ENV_UNAVAILABLE_PATTERNS: RegExp[] = [
  /net::ERR_CONNECTION_REFUSED/i,
  /Failed to connect to .* (localhost|127\.0\.0\.1)/i,
  /Error: connect ECONNREFUSED/i,
  /Error: read ECONNRESET/i,
  /socket hang up/i,
  /ERR_CONNECTION_RESET/i,
  /ERR_ADDRESS_UNREACHABLE/i,
]
const PLAYWRIGHT_QUICK_FAILURE_THRESHOLD = 6
const PLAYWRIGHT_QUICK_FAILURE_MAX_DURATION_MS = 1_500
const PLAYWRIGHT_HEALTH_PROBE_INTERVAL_MS = 3_000
const ANSI_ESCAPE_REGEX = /\x1b\[[0-?]*[ -/]*[@-~]/g // NOSONAR — ANSI escape sequence pattern
const env = resolveEnvironment()
const projectRootDirectory = env.rootDir
const appDirectory = env.appDir
const corePackageRootDirectory = env.packageRoot('@open-mercato/core')
const uiPackageRootDirectory = env.packageRoot('@open-mercato/ui')
const EPHEMERAL_RUNTIME_LOCK_PATH = path.join(projectRootDirectory, '.ai', 'qa', 'ephemeral-runtime.lock')

function resolveFirstExistingPath(...candidates: string[]): string | null {
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate
    }
  }
  return null
}

function collectExistingPaths(candidates: Array<string | null | undefined>): string[] {
  const collected = new Set<string>()
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) {
      collected.add(candidate)
    }
  }
  return Array.from(collected)
}

function isLikelyNextAppDirectory(candidate: string): boolean {
  if (!existsSync(path.join(candidate, 'package.json'))) {
    return false
  }
  return resolveFirstExistingPath(
    path.join(candidate, 'next.config.ts'),
    path.join(candidate, 'next.config.js'),
    path.join(candidate, 'next.config.mjs'),
    path.join(candidate, 'src', 'modules.ts'),
  ) !== null
}

function resolveDefaultPrivateAttachmentsAppDirectory(): string {
  const candidates = [
    appDirectory,
    path.join(projectRootDirectory, 'apps', 'mercato'),
    path.join(projectRootDirectory, 'apps', 'app'),
  ]
  for (const candidate of candidates) {
    if (isLikelyNextAppDirectory(candidate)) {
      return candidate
    }
  }
  return appDirectory
}

function readPackageScripts(packageRoot: string): Record<string, string> {
  try {
    const raw = JSON.parse(readFileSync(path.join(packageRoot, 'package.json'), 'utf8')) as {
      scripts?: Record<string, string>
    }
    return raw.scripts ?? {}
  } catch {
    return {}
  }
}

const projectScripts = readPackageScripts(projectRootDirectory)
const appNextConfigPath = resolveFirstExistingPath(
  path.join(appDirectory, 'next.config.ts'),
  path.join(appDirectory, 'next.config.js'),
  path.join(appDirectory, 'next.config.mjs'),
)
const APP_MODULES_CHECKSUM_PATH = path.join(appDirectory, '.mercato', 'generated', 'modules.generated.checksum')
const PROJECT_SUPPORTS_PACKAGE_BUILDS = typeof projectScripts['build:packages'] === 'string'
const EPHEMERAL_ENV_FILE_PATH = path.join(projectRootDirectory, '.ai', 'qa', 'ephemeral-env.json')
const EPHEMERAL_ENV_LOCK_PATH = path.join(projectRootDirectory, '.ai', 'qa', 'ephemeral-env.lock')
const EPHEMERAL_DETACHED_LOG_PATH = path.join(projectRootDirectory, '.ai', 'qa', 'ephemeral-env.log')
const LEGACY_EPHEMERAL_ENV_FILE_PATH = path.join(projectRootDirectory, '.ai', 'qa', 'ephemeral-env.md')
const EPHEMERAL_BUILD_CACHE_STATE_PATH = path.join(projectRootDirectory, '.ai', 'qa', 'ephemeral-build-cache.json')
const EPHEMERAL_CACHE_DB_PATH = path.join(projectRootDirectory, '.ai', 'qa', 'ephemeral-cache.sqlite')
const EPHEMERAL_EMAIL_CAPTURE_PATH = path.join(projectRootDirectory, '.ai', 'qa', 'email-capture.jsonl')
const EPHEMERAL_QUEUE_BASE_DIR = path.join(appDirectory, '.mercato', 'queue')
// The Communications Hub keeps its own tenant-scoped capture, in runtime state rather than in the
// repo: its record shape differs from the unscoped `shared/lib/email/send` capture above, and the
// repo ships a committed fixture copy of that one. One file for both would make each mechanism
// read the other's records.
const EPHEMERAL_SYSTEM_EMAIL_CAPTURE_PATH = path.join(appDirectory, '.mercato', 'test-email-capture.jsonl')
const PRIVATE_ATTACHMENTS_PARTITION_ENV_KEY = 'ATTACHMENTS_PARTITION_PRIVATE_ATTACHMENTS_ROOT'
const EPHEMERAL_PRIVATE_ATTACHMENTS_ROOT = path.join(
  resolveDefaultPrivateAttachmentsAppDirectory(),
  'storage',
  'attachments',
  'privateAttachments',
)
const PLAYWRIGHT_INTEGRATION_CONFIG_PATH = '.ai/qa/tests/playwright.config.ts'
const PLAYWRIGHT_RESULTS_JSON_PATH = path.join(projectRootDirectory, '.ai', 'qa', 'test-results', 'results.json')
const LEGACY_INTEGRATION_TEST_ROOT = path.join(projectRootDirectory, '.ai', 'qa', 'tests')
const NEXT_BUILD_OUTPUT_DIRECTORIES = [
  path.join(appDirectory, '.mercato', 'next'),
  path.join(appDirectory, '.next'),
]
function collectExistingAppBuildArtifacts(): string[] {
  return collectExistingPaths([
    path.join(appDirectory, '.mercato', 'next', 'BUILD_ID'),
    path.join(appDirectory, '.next', 'BUILD_ID'),
    path.join(appDirectory, '.mercato', 'generated', 'modules.generated.ts'),
    path.join(corePackageRootDirectory, 'dist', 'index.js'),
    path.join(corePackageRootDirectory, 'dist', 'generated', 'entities.ids.generated.js'),
    path.join(uiPackageRootDirectory, 'dist', 'index.js'),
  ])
}
const APP_BUILD_INPUT_PATHS = collectExistingPaths([
  path.join(appDirectory, 'src'),
  path.join(appDirectory, 'package.json'),
  appNextConfigPath,
  path.join(appDirectory, 'tsconfig.json'),
  resolveFirstExistingPath(path.join(corePackageRootDirectory, 'src'), path.join(corePackageRootDirectory, 'dist')),
  path.join(corePackageRootDirectory, 'package.json'),
  path.join(corePackageRootDirectory, 'tsconfig.json'),
  resolveFirstExistingPath(path.join(uiPackageRootDirectory, 'src'), path.join(uiPackageRootDirectory, 'dist')),
  path.join(uiPackageRootDirectory, 'package.json'),
  path.join(uiPackageRootDirectory, 'tsconfig.json'),
  path.join(projectRootDirectory, 'package.json'),
  path.join(projectRootDirectory, 'tsconfig.base.json'),
  path.join(projectRootDirectory, 'yarn.lock'),
])
const EXPECTED_TEST_FOLDERS = ['auth', 'catalog', 'crm', 'sales', 'admin', 'api', 'integration'] as const
const FOLDER_TO_CATEGORY_CODE: Record<string, string> = {
  admin: 'ADMIN',
  auth: 'AUTH',
  catalog: 'CAT',
  crm: 'CRM',
  sales: 'SALES',
  api: 'API',
  integration: 'INT',
}
const BACKEND_BROWSER_AUTH_REDIRECT_LIMIT = 6
const AUTHENTICATED_API_PROBE_PATH = '/api/auth/profile'
const BUILD_CACHE_STATE_VERSION = 2
// Variables that change what `yarn generate` / `next build` emit, besides the NEXT_PUBLIC_* values
// Next inlines. Both the runner's own build cache and the prebuilt-artifact check key on this list.
const BUILD_SHAPING_ENV_KEYS = [
  'OM_ENABLE_ENTERPRISE_MODULES',
  'OM_ENABLE_ENTERPRISE_MODULES_SSO',
  'OM_ENABLE_ENTERPRISE_MODULES_SECURITY',
  'OM_ENABLE_ENTERPRISE_MODULES_AGENTS',
  'OM_ENABLE_ENTERPRISE_MODULES_BACKUPS',
  'OM_ENABLE_ENTERPRISE_MODULES_APM',
  'OM_ENABLE_ENTERPRISE_MODULES_DATA_EXIT',
  'OM_ENABLE_MARKETING_AUTOMATION',
  'OM_ENABLE_STORAGE_S3',
  'OM_INTEGRATION_TEST',
  'SELF_SERVICE_ONBOARDING_ENABLED',
] as const
const BUILD_CACHE_ENV_KEYS = ['NODE_ENV', ...BUILD_SHAPING_ENV_KEYS] as const
const IGNORED_EPHEMERAL_BUILD_CACHE_DIRS = new Set([
  'node_modules',
  '.next',
  'dist',
  '.turbo',
  '.yarn',
  '.cache',
  'tmp',
  'temp',
  'coverage',
  '.git',
  '.ai',
])

type BuildCacheState = {
  version: number
  builtAt: number
  sourceFingerprint: string
  environmentFingerprint: string
  artifactPaths: string[]
  projectRoot: string
}

type BuildCacheOptions = {
  artifactPaths?: string[]
  artifactRequirements?: PrebuiltArtifactRequirement[]
  inputPaths?: string[]
  cacheStatePath?: string
  projectRoot?: string
  precomputedSourceFingerprint?: string
  environmentFingerprint?: string
}

type CommandOutputMonitoringResult = {
  exitCode: number | null
  output: string
  environmentUnavailableFromOutput: boolean
}

type IntegrationCommandError = Error & {
  environmentUnavailableFromOutput?: boolean
  commandOutput?: string
}

type CommandMonitoringOptions = {
  detectEnvironmentUnavailable?: boolean
  abortOnEnvironmentUnavailable?: boolean
  playwrightFailureHealthCheck?: PlaywrightFailureHealthCheckOptions
}

type LoginPageProbeResult = {
  status: number | null
  healthy: boolean
  detail: string
}

type BackendLoginProbeResult = {
  status: number | null
  healthy: boolean
  detail: string
}

type AuthenticatedApiProbeResult = {
  loginStatus: number | null
  apiStatus: number | null
  healthy: boolean
  detail: string
}

type BackendBrowserAuthProbeResult = {
  loginStatus: number | null
  backendStatus: number | null
  healthy: boolean
  detail: string
}

type ApplicationReadinessProbeResult = {
  ready: boolean
  frontend: LoginPageProbeResult
  backend: BackendLoginProbeResult
  authenticated: AuthenticatedApiProbeResult
  backendBrowserAuth: BackendBrowserAuthProbeResult
}

type PlaywrightFailureHealthCheckOptions = {
  baseUrl: string
  consecutiveFailureThreshold?: number
  quickFailureMaxDurationMs?: number
  minProbeIntervalMs?: number
}

export type TimedStepOptions = {
  expectedSeconds: number
  updateIntervalSeconds?: number
  isTTY?: boolean
}

const DEFAULT_TIMED_STEP_TTY_INTERVAL_SECONDS = 2
const DEFAULT_TIMED_STEP_NON_TTY_INTERVAL_SECONDS = 30

function resolveYarnBinary(): string {
  return process.platform === 'win32' ? 'yarn.cmd' : 'yarn'
}

function buildEnvironment(overrides: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return {
    ...process.env,
    ENABLE_CRUD_API_CACHE: process.env.ENABLE_CRUD_API_CACHE ?? 'true',
    ...overrides,
  }
}

export function withoutCoverageEnvironment(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = { ...environment }
  delete result.NODE_V8_COVERAGE
  return result
}

export function buildEnvironmentFingerprint(environment: NodeJS.ProcessEnv): string {
  const publicKeys = Object.keys(environment)
    .filter((key) => key.startsWith('NEXT_PUBLIC_'))
    .sort((left, right) => left.localeCompare(right))
  const keys = Array.from(new Set([...BUILD_CACHE_ENV_KEYS, ...publicKeys]))
  const fingerprintParts = keys.map((key) => `${key}=${environment[key] ?? ''}`)
  return createHash('sha256').update(fingerprintParts.join('\n'), 'utf8').digest('hex')
}

async function resetNextBuildOutputDirectories(logPrefix: string): Promise<void> {
  for (const outputDirectory of NEXT_BUILD_OUTPUT_DIRECTORIES) {
    if (!existsSync(outputDirectory)) {
      continue
    }
    await rm(outputDirectory, { recursive: true, force: true })
    console.log(`[${logPrefix}] Reset Next build output directory at ${outputDirectory}.`)
  }
}

type YarnCommandOptions = {
  silent?: boolean
  signal?: AbortSignal
  onSpawn?: (child: ChildProcess) => void
  onExit?: (child: ChildProcess) => void
}

function runYarnCommand(
  args: string[],
  environment: NodeJS.ProcessEnv,
  opts: YarnCommandOptions = {},
  cwd: string = projectRootDirectory,
): Promise<void> {
  return runYarnRawCommand(['run', ...args], environment, opts, cwd)
}

export async function runTimedStep<T>(
  logPrefix: string,
  label: string,
  options: TimedStepOptions,
  task: () => Promise<T>,
): Promise<T> {
  const startedAt = Date.now()
  const isTTY = options.isTTY ?? Boolean(process.stdout.isTTY)
  const defaultIntervalSeconds = isTTY
    ? DEFAULT_TIMED_STEP_TTY_INTERVAL_SECONDS
    : DEFAULT_TIMED_STEP_NON_TTY_INTERVAL_SECONDS
  const intervalMs = Math.max(1, options.updateIntervalSeconds ?? defaultIntervalSeconds) * 1000
  const timer = setInterval(() => {
    const elapsedSeconds = Math.max(1, Math.floor((Date.now() - startedAt) / 1000))
    const remainingSeconds = options.expectedSeconds - elapsedSeconds
    const progressDetail = remainingSeconds > 0
      ? `${elapsedSeconds}s elapsed, ~${remainingSeconds}s left`
      : `${elapsedSeconds}s elapsed`
    console.log(`[${logPrefix}] ${label}... ${progressDetail}`)
  }, intervalMs)

  try {
    const result = await task()
    const durationSeconds = Math.max(1, Math.floor((Date.now() - startedAt) / 1000))
    console.log(`[${logPrefix}] ${label} completed in ${durationSeconds}s.`)
    return result
  } finally {
    clearInterval(timer)
  }
}

function isPlaywrightEnvironmentUnavailableChunk(chunk: string): boolean {
  return PLAYWRIGHT_ENV_UNAVAILABLE_PATTERNS.some((pattern) => pattern.test(chunk))
}

function stripAnsiSequences(value: string): string {
  return value.replace(ANSI_ESCAPE_REGEX, '')
}

function parsePlaywrightResultLine(line: string): { kind: 'pass' | 'fail'; durationMs: number } | null {
  const normalized = line.trim()
  if (!normalized) {
    return null
  }

  const symbolMatch = normalized.match(/^\s*([✓✔✘xX])\s+\d+\s+/u)
  if (!symbolMatch) {
    return null
  }

  const durationMatches = Array.from(normalized.matchAll(/\(([\d.]+)(ms|s)\)/g))
  const lastDurationMatch = durationMatches.at(-1)
  if (!lastDurationMatch) {
    return null
  }

  const symbol = symbolMatch[1]
  const rawDuration = Number.parseFloat(lastDurationMatch[1] ?? '')
  const unit = lastDurationMatch[2]
  if (!Number.isFinite(rawDuration) || rawDuration < 0) {
    return null
  }

  const durationMs = unit === 's' ? Math.round(rawDuration * 1000) : Math.round(rawDuration)
  return {
    kind: symbol === '✘' || symbol.toLowerCase() === 'x' ? 'fail' : 'pass',
    durationMs,
  }
}

async function runCommandWithOutputMonitoring(
  command: string,
  commandArgs: string[],
  environment: NodeJS.ProcessEnv,
  opts: CommandMonitoringOptions = {},
): Promise<CommandOutputMonitoringResult> {
  return new Promise((resolve, reject) => {
    const resolvedSpawn = resolveSpawnCommand(command, commandArgs)
    const commandHandle = spawn(resolvedSpawn.command, resolvedSpawn.args, {
      cwd: projectRootDirectory,
      env: environment,
      stdio: ['ignore', 'pipe', 'pipe'],
      ...resolvedSpawn.spawnOptions,
    })

    let output = ''
    let environmentUnavailableFromOutput = false
    let terminatedByOutput = false
    let trailingOutputLine = ''
    let consecutiveQuickFailures = 0
    let lastHealthProbeAt = 0
    let healthProbeQueue: Promise<void> = Promise.resolve()

    const failureHealthCheck = opts.playwrightFailureHealthCheck
    const quickFailureThreshold = failureHealthCheck?.consecutiveFailureThreshold ?? PLAYWRIGHT_QUICK_FAILURE_THRESHOLD
    const quickFailureMaxDurationMs = failureHealthCheck?.quickFailureMaxDurationMs ?? PLAYWRIGHT_QUICK_FAILURE_MAX_DURATION_MS
    const minProbeIntervalMs = failureHealthCheck?.minProbeIntervalMs ?? PLAYWRIGHT_HEALTH_PROBE_INTERVAL_MS

    const maybeProbeEnvironmentHealth = () => {
      if (!failureHealthCheck || terminatedByOutput || environmentUnavailableFromOutput) {
        return
      }
      if (consecutiveQuickFailures < quickFailureThreshold) {
        return
      }
      const now = Date.now()
      if (now - lastHealthProbeAt < minProbeIntervalMs) {
        return
      }
      lastHealthProbeAt = now
      healthProbeQueue = healthProbeQueue
        .then(async () => {
          const unavailable = await isEnvironmentUnavailable(failureHealthCheck.baseUrl)
          if (unavailable && !terminatedByOutput) {
            environmentUnavailableFromOutput = true
            terminatedByOutput = true
            commandHandle.kill('SIGTERM')
          }
        })
        .catch(() => undefined)
    }

    const processOutputLine = (line: string) => {
      const parsed = parsePlaywrightResultLine(line)
      if (!parsed) {
        return
      }
      if (parsed.kind === 'pass') {
        consecutiveQuickFailures = 0
        return
      }

      if (parsed.durationMs <= quickFailureMaxDurationMs) {
        consecutiveQuickFailures += 1
        maybeProbeEnvironmentHealth()
        return
      }

      consecutiveQuickFailures = 0
    }

    const handleChunk = (chunk: Buffer | string, stream: 'stdout' | 'stderr') => {
      const text = chunk.toString()
      const normalizedText = stripAnsiSequences(text)
      if (stream === 'stdout') {
        process.stdout.write(text)
      } else {
        process.stderr.write(text)
      }

      output += text
      if (output.length > 120_000) {
        output = output.slice(-80_000)
      }

      if (
        !environmentUnavailableFromOutput &&
        opts.detectEnvironmentUnavailable &&
        isPlaywrightEnvironmentUnavailableChunk(normalizedText)
      ) {
        environmentUnavailableFromOutput = true
        if (opts.abortOnEnvironmentUnavailable) {
          terminatedByOutput = true
          commandHandle.kill('SIGTERM')
        }
      }

      trailingOutputLine += normalizedText
      let newlineIndex = trailingOutputLine.indexOf('\n')
      while (newlineIndex >= 0) {
        const currentLine = trailingOutputLine.slice(0, newlineIndex).replace(/\r$/, '')
        processOutputLine(currentLine)
        trailingOutputLine = trailingOutputLine.slice(newlineIndex + 1)
        newlineIndex = trailingOutputLine.indexOf('\n')
      }
    }

    commandHandle.stdout?.on('data', (chunk) => {
      handleChunk(chunk, 'stdout')
    })
    commandHandle.stderr?.on('data', (chunk) => {
      handleChunk(chunk, 'stderr')
    })
    commandHandle.on('error', reject)
    commandHandle.on('exit', (code: number | null) => {
      if (trailingOutputLine.trim().length > 0) {
        processOutputLine(trailingOutputLine.trimEnd())
      }
      healthProbeQueue.finally(() => {
        resolve({
          exitCode: code,
          output: output.trim(),
          environmentUnavailableFromOutput: environmentUnavailableFromOutput || terminatedByOutput,
        })
      })
    })
  })
}

function createMonitoredCommandError(
  commandLabel: string,
  args: string[],
  result: CommandOutputMonitoringResult,
): IntegrationCommandError {
  const error = new Error(
    `Command failed: ${commandLabel} ${args.join(' ')} (exit ${result.exitCode ?? 'unknown'}).`,
  ) as IntegrationCommandError
  error.environmentUnavailableFromOutput = result.environmentUnavailableFromOutput
  error.commandOutput = result.output
  return error
}

async function runYarnCommandWithOutputMonitoring(
  args: string[],
  environment: NodeJS.ProcessEnv,
  opts: CommandMonitoringOptions = {},
): Promise<void> {
  const result = await runCommandWithOutputMonitoring(resolveYarnBinary(), ['run', ...args], environment, {
    detectEnvironmentUnavailable: opts.detectEnvironmentUnavailable,
    abortOnEnvironmentUnavailable: opts.abortOnEnvironmentUnavailable,
    playwrightFailureHealthCheck: opts.playwrightFailureHealthCheck,
  })

  if (result.exitCode === 0) {
    return
  }

  throw createMonitoredCommandError('yarn', ['run', ...args], result)
}

async function runNpxCommandWithOutputMonitoring(
  args: string[],
  environment: NodeJS.ProcessEnv,
  opts: CommandMonitoringOptions = {},
): Promise<void> {
  const binary = process.platform === 'win32' ? 'npx.cmd' : 'npx'
  const result = await runCommandWithOutputMonitoring(binary, args, environment, {
    detectEnvironmentUnavailable: opts.detectEnvironmentUnavailable,
    abortOnEnvironmentUnavailable: opts.abortOnEnvironmentUnavailable,
    playwrightFailureHealthCheck: opts.playwrightFailureHealthCheck,
  })

  if (result.exitCode === 0) {
    return
  }

  throw createMonitoredCommandError('npx', args, result)
}

function runYarnRawCommand(
  commandArgs: string[],
  environment: NodeJS.ProcessEnv,
  opts: YarnCommandOptions = {},
  cwd: string = projectRootDirectory,
): Promise<void> {
  const createAbortedError = () => {
    const error = new Error(`Command aborted: yarn ${commandArgs.join(' ')}`)
    error.name = 'AbortError'
    return error
  }
  if (opts.signal?.aborted) {
    return Promise.reject(createAbortedError())
  }
  return new Promise((resolve, reject) => {
    const outputMode: StdioOptions = opts.silent ? ['ignore', 'pipe', 'pipe'] : 'inherit'
    const detached = Boolean(opts.signal || opts.onSpawn)
    const resolvedSpawn = resolveSpawnCommand(resolveYarnBinary(), commandArgs, { detached })
    const command: ChildProcess = spawn(resolvedSpawn.command, resolvedSpawn.args, {
      cwd,
      env: environment,
      stdio: outputMode,
      ...resolvedSpawn.spawnOptions,
    })
    opts.onSpawn?.(command)
    let bufferedOutput = ''
    let aborted = false
    if (opts.silent) {
      command.stdout?.on('data', (chunk: Buffer | string) => {
        bufferedOutput += chunk.toString()
      })
      command.stderr?.on('data', (chunk: Buffer | string) => {
        bufferedOutput += chunk.toString()
      })
    }
    const handleAbort = () => {
      aborted = true
      void terminateProcessTree(command).catch(() => undefined)
    }
    opts.signal?.addEventListener('abort', handleAbort, { once: true })
    const cleanup = () => {
      opts.signal?.removeEventListener('abort', handleAbort)
      opts.onExit?.(command)
    }
    command.on('error', (error) => {
      cleanup()
      reject(aborted ? createAbortedError() : error)
    })
    command.on('exit', (code: number | null) => {
      cleanup()
      if (aborted) {
        reject(createAbortedError())
        return
      }
      if (code === 0) {
        resolve()
        return
      }
      const extra = opts.silent && bufferedOutput.trim().length > 0
        ? `\nLast output:\n${bufferedOutput.trim().split('\n').slice(-20).join('\n')}`
        : ''
      reject(new Error(`Command failed: yarn ${commandArgs.join(' ')} (exit ${code ?? 'unknown'})${extra}`))
    })
  })
}

function runNpxCommand(args: string[], environment: NodeJS.ProcessEnv): Promise<void> {
  const binary = process.platform === 'win32' ? 'npx.cmd' : 'npx'
  return new Promise((resolve, reject) => {
    const resolvedSpawn = resolveSpawnCommand(binary, args)
    const command = spawn(resolvedSpawn.command, resolvedSpawn.args, {
      cwd: projectRootDirectory,
      env: environment,
      stdio: 'inherit',
      ...resolvedSpawn.spawnOptions,
    })
    command.on('error', reject)
    command.on('exit', (code) => {
      if (code === 0) {
        resolve()
        return
      }
      reject(new Error(`Command failed: npx ${args.join(' ')} (exit ${code ?? 'unknown'})`))
    })
  })
}

export type CapturedOutputProcess = ChildProcess & {
  readCapturedOutput?: () => string
}

export const CAPTURED_OUTPUT_MAX_LENGTH = 64 * 1024

export function createBoundedOutputBuffer(): { append: (chunk: Buffer | string) => void; read: () => string } {
  let buffered = ''
  return {
    append: (chunk: Buffer | string) => {
      buffered += chunk.toString()
      if (buffered.length > CAPTURED_OUTPUT_MAX_LENGTH) {
        buffered = `…(truncated)…${buffered.slice(-CAPTURED_OUTPUT_MAX_LENGTH)}`
      }
    },
    read: () => buffered,
  }
}

// Both streams are returned when both carry output: a single stderr deprecation notice must not
// hide the stdout tail that usually holds the real startup failure. The 20-line tail in
// `exitError()` does the trimming.
export function formatCapturedOutput(stderrText: string, stdoutText: string): string {
  if (stderrText && stdoutText) {
    return `--- stderr ---\n${stderrText}\n--- stdout ---\n${stdoutText}`
  }
  return stderrText || stdoutText
}

function startYarnRawCommand(
  commandArgs: string[],
  environment: NodeJS.ProcessEnv,
  opts: { silent?: boolean; detached?: boolean } = {},
  cwd: string = projectRootDirectory,
): CapturedOutputProcess {
  const outputMode: StdioOptions = opts.silent ? ['ignore', 'pipe', 'pipe'] : 'inherit'
  const resolvedSpawn = resolveSpawnCommand(resolveYarnBinary(), commandArgs, { detached: opts.detached })
  const processHandle: CapturedOutputProcess = spawn(resolvedSpawn.command, resolvedSpawn.args, {
    cwd,
    env: environment,
    stdio: outputMode,
    ...resolvedSpawn.spawnOptions,
  })
  if (opts.silent) {
    const stdoutBuffer = createBoundedOutputBuffer()
    const stderrBuffer = createBoundedOutputBuffer()
    processHandle.stdout?.on('data', (chunk: Buffer | string) => stdoutBuffer.append(chunk))
    processHandle.stderr?.on('data', (chunk: Buffer | string) => stderrBuffer.append(chunk))
    processHandle.readCapturedOutput = () =>
      formatCapturedOutput(stderrBuffer.read().trim(), stdoutBuffer.read().trim())
  }
  return processHandle
}

function startYarnCommand(
  args: string[],
  environment: NodeJS.ProcessEnv,
  opts: { silent?: boolean; detached?: boolean } = {},
  cwd: string = projectRootDirectory,
): CapturedOutputProcess {
  return startYarnRawCommand(['run', ...args], environment, opts, cwd)
}

async function assertContainerRuntimeAvailable(): Promise<void> {
  const dockerInfoResult = await runCommandAndCapture('docker', ['info'])
  if (dockerInfoResult.code === 0) {
    return
  }

  const normalizedError = dockerInfoResult.stderr.trim()
  let guidance = 'Container runtime is unavailable. Start Docker Desktop (or another Docker-compatible runtime) and retry.'
  if (dockerInfoResult.code === -1) {
    guidance = 'Docker CLI is not available in PATH. Install Docker Desktop (or Docker CLI + runtime), then retry.'
  } else if (normalizedError.includes('Cannot connect to the Docker daemon')) {
    guidance = 'Docker CLI is installed but daemon is not running. Start Docker Desktop, wait until it is healthy, then run `docker info` and retry.'
  }

  throw new Error(
    [
      'Unable to start ephemeral integration environment.',
      `Cause: ${normalizedError || 'docker info failed'}`,
      `What to do: ${guidance}`,
    ].join(' '),
  )
}

function assertNode24Runtime(): void {
  const major = Number.parseInt(process.versions.node.split('.')[0] ?? '0', 10)
  if (major >= 24) {
    return
  }
  throw new Error(
    [
      'Unsupported Node.js runtime for ephemeral integration tests.',
      `Cause: Detected Node ${process.versions.node}, but this repository requires Node 24.x.`,
      'What to do: switch your shell to Node 24 (for example `nvm use 24`), reinstall dependencies (`yarn install`), then retry `yarn test:integration:ephemeral`.',
    ].join(' '),
  )
}

function getProcessExitPromise(command: ChildProcess): Promise<number | null> {
  return new Promise((resolve, reject) => {
    command.on('error', reject)
    command.on('exit', (code) => resolve(code))
  })
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, milliseconds)
  })
}

// Each readiness probe fetch is bounded so a single stuck connection cannot consume the whole
// readiness budget; on timeout it surfaces as a probe failure and the next cycle retries.
const READINESS_PROBE_FETCH_TIMEOUT_MS = 15_000

function probeFetch(input: string, init: FetchWithTimeoutInit = {}): Promise<Response> {
  return fetchWithTimeout(input, { timeoutMs: READINESS_PROBE_FETCH_TIMEOUT_MS, ...init })
}

export function resolveBuildCacheTtlSeconds(logPrefix: string): number {
  const rawValue = process.env[BUILD_CACHE_TTL_ENV_VAR]
  if (!rawValue) {
    return DEFAULT_BUILD_CACHE_TTL_SECONDS
  }
  const parsed = Number.parseInt(rawValue, 10)
  if (!Number.isFinite(parsed) || parsed < 0) {
    console.warn(
      `[${logPrefix}] Invalid ${BUILD_CACHE_TTL_ENV_VAR} value "${rawValue}". Using default ${DEFAULT_BUILD_CACHE_TTL_SECONDS}s.`,
    )
    return DEFAULT_BUILD_CACHE_TTL_SECONDS
  }
  return parsed
}

export function resolveAppReadyTimeoutMs(logPrefix: string): number {
  const rawValue = process.env[APP_READY_TIMEOUT_ENV_VAR]
  if (!rawValue) {
    return DEFAULT_APP_READY_TIMEOUT_MS
  }
  const parsedSeconds = Number.parseInt(rawValue, 10)
  if (!Number.isFinite(parsedSeconds) || parsedSeconds < 1) {
    console.warn(
      `[${logPrefix}] Invalid ${APP_READY_TIMEOUT_ENV_VAR} value "${rawValue}". Using default ${DEFAULT_APP_READY_TIMEOUT_MS / 1000}s.`,
    )
    return DEFAULT_APP_READY_TIMEOUT_MS
  }
  return parsedSeconds * 1000
}

export function resolveDetachedEphemeralTimeoutMs(
  logPrefix: string,
  envVars: NodeJS.ProcessEnv = process.env,
): number {
  const rawValue = envVars[DETACHED_EPHEMERAL_TIMEOUT_ENV_VAR]?.trim()
  if (!rawValue) {
    return DEFAULT_DETACHED_EPHEMERAL_TIMEOUT_SECONDS * 1000
  }
  const parsedSeconds = Number.parseInt(rawValue, 10)
  if (!Number.isFinite(parsedSeconds) || parsedSeconds < 1) {
    console.warn(
      `[${logPrefix}] Invalid ${DETACHED_EPHEMERAL_TIMEOUT_ENV_VAR} value "${rawValue}". Using default ${DEFAULT_DETACHED_EPHEMERAL_TIMEOUT_SECONDS}s.`,
    )
    return DEFAULT_DETACHED_EPHEMERAL_TIMEOUT_SECONDS * 1000
  }
  return parsedSeconds * 1000
}

function buildCacheDefaults(overrides: BuildCacheOptions = {}): {
  artifactPaths: string[]
  inputPaths: string[]
  cacheStatePath: string
  projectRoot: string
} {
  return {
    artifactPaths: overrides.artifactPaths ?? collectExistingAppBuildArtifacts(),
    inputPaths: overrides.inputPaths ?? APP_BUILD_INPUT_PATHS,
    cacheStatePath: overrides.cacheStatePath ?? EPHEMERAL_BUILD_CACHE_STATE_PATH,
    projectRoot: overrides.projectRoot ?? projectRootDirectory,
  }
}

function isIgnoredBuildCacheDirectory(entryName: string): boolean {
  return IGNORED_EPHEMERAL_BUILD_CACHE_DIRS.has(entryName) || entryName.startsWith('.')
}

async function getAllBuildInputFiles(inputPath: string, projectRoot: string): Promise<string[]> {
  const normalized = path.normalize(inputPath)
  const pathStats = await stat(normalized)
  if (pathStats.isFile()) {
    return [path.relative(projectRoot, normalized)]
  }
  if (!pathStats.isDirectory()) {
    return []
  }

  const entries = await readdir(normalized, { withFileTypes: true })
  const files: string[] = []
  for (const entry of entries) {
    if (entry.isDirectory() && isIgnoredBuildCacheDirectory(entry.name)) {
      continue
    }
    if (entry.isDirectory()) {
      const nested = await getAllBuildInputFiles(path.join(normalized, entry.name), projectRoot)
      files.push(...nested)
      continue
    }
    if (!entry.isFile()) {
      continue
    }
    files.push(path.join(normalized, entry.name))
  }
  return files
}

async function buildSourceFingerprint(options: BuildCacheOptions = {}): Promise<string | null> {
  const { inputPaths, projectRoot } = buildCacheDefaults(options)
  const seenPaths = new Set<string>()
  const absoluteFiles: string[] = []

  for (const inputPath of inputPaths) {
    let collected: string[]
    try {
      collected = await getAllBuildInputFiles(inputPath, projectRoot)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return null
      }
      throw error
    }

    for (const filePath of collected) {
      const resolvedPath = path.isAbsolute(filePath) ? filePath : path.resolve(projectRoot, filePath)
      if (!seenPaths.has(resolvedPath)) {
        seenPaths.add(resolvedPath)
        absoluteFiles.push(resolvedPath)
      }
    }
  }

  if (absoluteFiles.length === 0) {
    return null
  }

  const fingerprintParts: string[] = []
  for (const filePath of absoluteFiles.sort((a, b) => a.localeCompare(b))) {
    const fileStat = await stat(filePath)
    if (!fileStat.isFile()) {
      continue
    }
    const relativePath = path.relative(projectRoot, filePath).split(path.sep).join('/')
    fingerprintParts.push(`${relativePath}:${fileStat.size}:${Math.floor(fileStat.mtimeMs)}`)
  }

  if (fingerprintParts.length === 0) {
    return null
  }

  return createHash('sha256').update(fingerprintParts.join('\n'), 'utf8').digest('hex')
}

async function hasBuildInputChangesSince(
  timestampMs: number,
  options: BuildCacheOptions = {},
): Promise<boolean> {
  const { inputPaths, projectRoot } = buildCacheDefaults(options)
  const seenPaths = new Set<string>()

  for (const inputPath of inputPaths) {
    let collected: string[]
    try {
      collected = await getAllBuildInputFiles(inputPath, projectRoot)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        continue
      }
      throw error
    }

    for (const filePath of collected) {
      const resolvedPath = path.isAbsolute(filePath) ? filePath : path.resolve(projectRoot, filePath)
      if (seenPaths.has(resolvedPath)) {
        continue
      }
      seenPaths.add(resolvedPath)

      let fileStat: Awaited<ReturnType<typeof stat>>
      try {
        fileStat = await stat(resolvedPath)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          return true
        }
        throw error
      }
      if (fileStat.isFile() && fileStat.mtimeMs > timestampMs) {
        return true
      }
    }
  }

  return false
}

async function readBuildCacheState(cacheStatePath: string): Promise<BuildCacheState | null> {
  let rawText: string
  try {
    rawText = await readFile(cacheStatePath, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return null
    }
    throw error
  }

  let parsed: unknown = null
  try {
    parsed = JSON.parse(rawText)
  } catch {
    return null
  }

  if (!parsed || typeof parsed !== 'object') {
    return null
  }
  const maybeState = parsed as Partial<BuildCacheState>
  if (maybeState.version !== BUILD_CACHE_STATE_VERSION) {
    return null
  }
  if (typeof maybeState.builtAt !== 'number' || !Number.isFinite(maybeState.builtAt)) {
    return null
  }
  if (typeof maybeState.sourceFingerprint !== 'string' || maybeState.sourceFingerprint.length === 0) {
    return null
  }
  if (typeof maybeState.environmentFingerprint !== 'string' || maybeState.environmentFingerprint.length === 0) {
    return null
  }
  if (!Array.isArray(maybeState.artifactPaths) || maybeState.artifactPaths.length === 0) {
    return null
  }
  if (typeof maybeState.projectRoot !== 'string' || maybeState.projectRoot.length === 0) {
    return null
  }

  return {
    version: BUILD_CACHE_STATE_VERSION,
    builtAt: maybeState.builtAt,
    sourceFingerprint: maybeState.sourceFingerprint,
    environmentFingerprint: maybeState.environmentFingerprint,
    artifactPaths: maybeState.artifactPaths.filter((entry): entry is string => typeof entry === 'string'),
    projectRoot: maybeState.projectRoot,
  }
}

async function writeBuildCacheState(
  sourceFingerprint: string,
  options: BuildCacheOptions = {},
): Promise<void> {
  const defaults = buildCacheDefaults(options)
  const environmentFingerprint = options.environmentFingerprint ?? ''
  if (!environmentFingerprint) {
    throw new Error('Build cache state requires an environment fingerprint.')
  }
  await mkdir(path.dirname(defaults.cacheStatePath), { recursive: true })
  await writeFile(
    defaults.cacheStatePath,
    `${JSON.stringify(
      {
        version: BUILD_CACHE_STATE_VERSION,
        builtAt: Date.now(),
        sourceFingerprint,
        environmentFingerprint,
        artifactPaths: defaults.artifactPaths,
        projectRoot: defaults.projectRoot,
      },
      null,
      2,
    )}\n`,
    'utf8',
  )
}

async function isBuildArtifactMissing(filePath: string): Promise<boolean> {
  try {
    const artifactStats = await stat(filePath)
    return !artifactStats.isFile() || artifactStats.size <= 0
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return true
    }
    throw error
  }
}

export async function shouldReuseBuildArtifacts(
  ttlSeconds: number,
  logPrefix: string,
  options: BuildCacheOptions = {},
): Promise<boolean> {
  if (ttlSeconds <= 0) {
    console.log(`[${logPrefix}] Build cache disabled: ${BUILD_CACHE_TTL_ENV_VAR} is set to ${ttlSeconds}.`)
    return false
  }

  const defaults = buildCacheDefaults(options)
  const currentSourceFingerprint = options.precomputedSourceFingerprint ?? (await buildSourceFingerprint(defaults))
  const currentEnvironmentFingerprint = options.environmentFingerprint ?? ''
  if (!currentSourceFingerprint) {
    console.log(
      `[${logPrefix}] Build cache disabled: unable to collect source fingerprints from tracked sources.`,
    )
    return false
  }
  if (!currentEnvironmentFingerprint) {
    console.log(`[${logPrefix}] Build cache disabled: missing environment fingerprint for cache validation.`)
    return false
  }

  const state = await readBuildCacheState(defaults.cacheStatePath)
  if (!state) {
    console.log(`[${logPrefix}] Build cache disabled: missing or invalid cache metadata (${defaults.cacheStatePath}).`)
    return false
  }

  if (state.projectRoot !== defaults.projectRoot) {
    console.log(`[${logPrefix}] Build cache disabled: project root changed since cache creation.`)
    return false
  }

  const buildAgeSeconds = Math.floor((Date.now() - state.builtAt) / 1000)
  if (buildAgeSeconds > ttlSeconds) {
    console.log(
      `[${logPrefix}] Build cache disabled: last build age ${buildAgeSeconds}s exceeds ${BUILD_CACHE_TTL_ENV_VAR}=${ttlSeconds}s.`,
    )
    return false
  }

  if (state.sourceFingerprint !== currentSourceFingerprint) {
    console.log(`[${logPrefix}] Build cache disabled: source files changed since last build.`)
    return false
  }
  if (state.environmentFingerprint !== currentEnvironmentFingerprint) {
    console.log(`[${logPrefix}] Build cache disabled: build-shaping environment changed since last build.`)
    return false
  }

  if (options.artifactPaths) {
    for (const artifactPath of defaults.artifactPaths) {
      if (await isBuildArtifactMissing(artifactPath)) {
        console.log(`[${logPrefix}] Build cache disabled: missing build artifact ${artifactPath}.`)
        return false
      }
    }
  } else {
    const missingRequirements = await findMissingPrebuiltArtifacts(
      options.artifactRequirements ?? resolvePrebuiltArtifactRequirements(),
    )
    if (missingRequirements.length > 0) {
      const details = missingRequirements
        .map((requirement) => `${requirement.label} (${requirement.anyOf.join(' or ')})`)
        .join('; ')
      console.log(`[${logPrefix}] Build cache disabled: missing required build artifacts: ${details}.`)
      return false
    }
  }

  console.log(
    `[${logPrefix}] Reusing existing build artifacts (last build age ${buildAgeSeconds}s, TTL ${ttlSeconds}s).`,
  )
  return true
}

export async function shouldRebuildBuildArtifacts(
  ttlSeconds: number,
  logPrefix: string,
  options: BuildCacheOptions = {},
): Promise<boolean> {
  return !(await shouldReuseBuildArtifacts(ttlSeconds, logPrefix, options))
}

// In prebuilt mode the build ran outside this runner (CI `prepare`). `mercato test record-build-env`
// stores the build-shaping values that build used next to its output, and the runner refuses to start
// when its own values differ, so the app under test cannot silently differ from the one it would build.
// The record also pins the git commit the build came from, so an older build is never run against newer
// test or app code. Only a build from a clean tree can be pinned; uncommitted changes in the runner's
// checkout only warn, because a test run itself may touch tracked files between runner invocations.
export const PREBUILT_BUILD_ENV_RECORD_FILE = 'om-integration-build-env.json'
const PREBUILT_BUILD_ENV_RECORD_VERSION = 2
// The runner points this at the per-run port, so no prebuilt bundle can match it. Client code prefers an
// inlined value over the browser origin, so the build must leave it unset; it is recorded and rejected
// when set instead of being compared.
const PREBUILT_RUNTIME_ONLY_PUBLIC_KEYS = new Set(['NEXT_PUBLIC_APP_URL'])
const PREBUILT_CHANGED_FILES_PREVIEW_LIMIT = 10

export type PrebuiltSourceRevision = {
  commit: string
  changedFiles: string[]
}

export type PrebuiltArtifactRequirement = {
  label: string
  anyOf: string[]
}

export type PrebuiltBuildEnvironmentRecord = {
  recordPath: string
  environment: Record<string, string>
  source: { commit: string }
}

export function resolvePrebuiltArtifactsMode(env: NodeJS.ProcessEnv = process.env): boolean {
  return parseBooleanWithDefault(env[PREBUILT_ARTIFACTS_ENV_VAR], false)
}

export function resolvePrebuiltArtifactRequirements(): PrebuiltArtifactRequirement[] {
  const requirements: PrebuiltArtifactRequirement[] = [
    {
      label: 'Next.js build output (BUILD_ID)',
      anyOf: NEXT_BUILD_OUTPUT_DIRECTORIES.map((directory) => path.join(directory, 'BUILD_ID')),
    },
    {
      label: 'generated module registry',
      anyOf: [path.join(appDirectory, '.mercato', 'generated', 'modules.generated.ts')],
    },
  ]
  if (PROJECT_SUPPORTS_PACKAGE_BUILDS) {
    requirements.push(
      { label: 'core package dist', anyOf: [path.join(corePackageRootDirectory, 'dist', 'index.js')] },
      {
        label: 'core generated entity IDs',
        anyOf: [path.join(corePackageRootDirectory, 'dist', 'generated', 'entities.ids.generated.js')],
      },
      { label: 'ui package dist', anyOf: [path.join(uiPackageRootDirectory, 'dist', 'index.js')] },
    )
  }
  return requirements
}

export async function findMissingPrebuiltArtifacts(
  requirements: PrebuiltArtifactRequirement[],
): Promise<PrebuiltArtifactRequirement[]> {
  const missing: PrebuiltArtifactRequirement[] = []
  for (const requirement of requirements) {
    let found = false
    for (const candidate of requirement.anyOf) {
      if (!(await isBuildArtifactMissing(candidate))) {
        found = true
        break
      }
    }
    if (!found) missing.push(requirement)
  }
  return missing
}

function isBuildShapingEnvKey(key: string): boolean {
  return (BUILD_SHAPING_ENV_KEYS as readonly string[]).includes(key) || key.startsWith('NEXT_PUBLIC_')
}

function isComparedBuildShapingEnvKey(key: string): boolean {
  return isBuildShapingEnvKey(key) && !PREBUILT_RUNTIME_ONLY_PUBLIC_KEYS.has(key)
}

export function pickBuildShapingEnvironment(environment: NodeJS.ProcessEnv): Record<string, string> {
  const picked: Record<string, string> = {}
  for (const key of Object.keys(environment).sort((left, right) => left.localeCompare(right))) {
    const value = environment[key]
    if (value !== undefined && isBuildShapingEnvKey(key)) picked[key] = value
  }
  return picked
}

export function findPrebuiltBuildEnvironmentMismatches(
  builtEnvironment: NodeJS.ProcessEnv,
  runtimeEnvironment: NodeJS.ProcessEnv,
): string[] {
  const publicKeys = [...Object.keys(builtEnvironment), ...Object.keys(runtimeEnvironment)]
    .filter((key) => key.startsWith('NEXT_PUBLIC_') && isComparedBuildShapingEnvKey(key))
  const keys = Array.from(new Set<string>([...BUILD_SHAPING_ENV_KEYS, ...publicKeys]))
    .sort((left, right) => left.localeCompare(right))
  return keys.filter((key) => (
    normalizePrebuiltEnvValue(key, builtEnvironment[key])
    !== normalizePrebuiltEnvValue(key, runtimeEnvironment[key])
  ))
}

function normalizePrebuiltEnvValue(key: string, raw: string | undefined): string | undefined {
  if (key.startsWith('NEXT_PUBLIC_') || key === 'SELF_SERVICE_ONBOARDING_ENABLED') return raw
  const trimmed = raw?.trim() ?? ''
  if (!trimmed) return 'false'
  const parsed = parseBooleanToken(trimmed)
  return parsed === null ? trimmed : String(parsed)
}

export function resolvePrebuiltSourceRevision(cwd: string = projectRootDirectory): PrebuiltSourceRevision | null {
  const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8' })
  const commit = head.status === 0 ? head.stdout.trim() : ''
  if (!commit) return null
  const diff = spawnSync('git', ['diff', 'HEAD', '--name-only', '-z', '--no-ext-diff'], { cwd, encoding: 'utf8' })
  if (diff.status !== 0) return null
  const changedFiles = diff.stdout.split('\0').filter((file) => file.length > 0).sort((left, right) => left.localeCompare(right))
  return { commit, changedFiles }
}

function describeChangedFiles(changedFiles: string[]): string {
  const preview = changedFiles.slice(0, PREBUILT_CHANGED_FILES_PREVIEW_LIMIT).join(', ')
  const remaining = changedFiles.length - PREBUILT_CHANGED_FILES_PREVIEW_LIMIT
  return remaining > 0 ? `${preview} and ${remaining} more` : preview
}

async function findNextBuildOutputDirectory(directories: readonly string[]): Promise<string | null> {
  for (const directory of directories) {
    if (!(await isBuildArtifactMissing(path.join(directory, 'BUILD_ID')))) return directory
  }
  return null
}

export async function writePrebuiltBuildEnvironmentRecord(options: {
  environment?: NodeJS.ProcessEnv
  buildOutputDirectories?: readonly string[]
  resolveSourceRevision?: () => PrebuiltSourceRevision | null
} = {}): Promise<PrebuiltBuildEnvironmentRecord> {
  const directories = options.buildOutputDirectories ?? NEXT_BUILD_OUTPUT_DIRECTORIES
  const directory = await findNextBuildOutputDirectory(directories)
  if (!directory) {
    throw new Error(
      `[internal] No Next.js build output (BUILD_ID) found in ${directories.join(' or ')}. Build the app first (yarn build:app), then record its environment.`,
    )
  }
  const source = (options.resolveSourceRevision ?? (() => resolvePrebuiltSourceRevision()))()
  if (!source) {
    throw new Error(
      '[internal] Cannot determine the source revision of the build (git rev-parse HEAD / git diff HEAD failed). Record the build environment from inside the git checkout the app was built from.',
    )
  }
  if (source.changedFiles.length > 0) {
    throw new Error(
      `[internal] Cannot record a build made from uncommitted changes (${describeChangedFiles(source.changedFiles)}): the prebuilt app could not be matched to a commit. Commit or stash them, rebuild, then record.`,
    )
  }
  const environment = pickBuildShapingEnvironment(options.environment ?? process.env)
  const recordPath = path.join(directory, PREBUILT_BUILD_ENV_RECORD_FILE)
  const contents = { version: PREBUILT_BUILD_ENV_RECORD_VERSION, environment, source: { commit: source.commit } }
  await writeFile(recordPath, `${JSON.stringify(contents, null, 2)}\n`, 'utf8')
  return { recordPath, environment, source: { commit: source.commit } }
}

function parsePrebuiltBuildEnvironmentRecord(
  raw: string,
  recordPath: string,
): Pick<PrebuiltBuildEnvironmentRecord, 'environment' | 'source'> {
  const invalid = new Error(`[internal] ${recordPath} is not a valid build environment record. Record it again after the app build.`)
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw invalid
  }
  if (!parsed || typeof parsed !== 'object') throw invalid
  const { version, environment, source } = parsed as { version?: unknown; environment?: unknown; source?: unknown }
  if (version !== PREBUILT_BUILD_ENV_RECORD_VERSION || !environment || typeof environment !== 'object') throw invalid
  const entries = Object.entries(environment)
  if (entries.some(([, value]) => typeof value !== 'string')) throw invalid
  if (!source || typeof source !== 'object') throw invalid
  const { commit } = source as { commit?: unknown }
  if (typeof commit !== 'string' || !commit) throw invalid
  return {
    environment: Object.fromEntries(entries) as Record<string, string>,
    source: { commit },
  }
}

export async function readPrebuiltBuildEnvironmentRecord(
  buildOutputDirectories: readonly string[] = NEXT_BUILD_OUTPUT_DIRECTORIES,
): Promise<PrebuiltBuildEnvironmentRecord | null> {
  const directory = await findNextBuildOutputDirectory(buildOutputDirectories)
  if (!directory) return null
  const recordPath = path.join(directory, PREBUILT_BUILD_ENV_RECORD_FILE)
  let raw: string
  try {
    raw = await readFile(recordPath, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
  return { recordPath, ...parsePrebuiltBuildEnvironmentRecord(raw, recordPath) }
}

export async function assertPrebuiltArtifactsUsable(options: {
  runtimeEnvironment: NodeJS.ProcessEnv
  requirements?: PrebuiltArtifactRequirement[]
  buildOutputDirectories?: readonly string[]
  resolveSourceRevision?: () => PrebuiltSourceRevision | null
}): Promise<void> {
  const missing = await findMissingPrebuiltArtifacts(options.requirements ?? resolvePrebuiltArtifactRequirements())
  if (missing.length > 0) {
    const details = missing.map((requirement) => `${requirement.label} (${requirement.anyOf.join(' or ')})`).join('; ')
    throw new Error(
      `[internal] ${PREBUILT_ARTIFACTS_ENV_VAR} is set but prebuilt artifacts are missing: ${details}. Build them first (yarn build:packages && yarn generate && yarn build:packages && yarn build:app && yarn mercato test record-build-env) or unset ${PREBUILT_ARTIFACTS_ENV_VAR}.`,
    )
  }
  const record = await readPrebuiltBuildEnvironmentRecord(options.buildOutputDirectories)
  if (!record) {
    throw new Error(
      `[internal] ${PREBUILT_ARTIFACTS_ENV_VAR} is set but the prebuilt app has no ${PREBUILT_BUILD_ENV_RECORD_FILE} next to its BUILD_ID. Run "yarn mercato test record-build-env" right after the app build, with the same environment, or unset ${PREBUILT_ARTIFACTS_ENV_VAR}.`,
    )
  }
  const currentSource = (options.resolveSourceRevision ?? (() => resolvePrebuiltSourceRevision()))()
  if (!currentSource) {
    throw new Error(
      `[internal] ${PREBUILT_ARTIFACTS_ENV_VAR} is set but the current source revision cannot be determined (git rev-parse HEAD / git diff HEAD failed), so the prebuilt app cannot be matched to it. Run from the git checkout or unset ${PREBUILT_ARTIFACTS_ENV_VAR}.`,
    )
  }
  if (currentSource.commit !== record.source.commit) {
    throw new Error(
      `[internal] ${PREBUILT_ARTIFACTS_ENV_VAR} is set but the prebuilt app was built from commit ${record.source.commit} and the checkout is at ${currentSource.commit}. Rebuild the artifacts from the current checkout or unset ${PREBUILT_ARTIFACTS_ENV_VAR}.`,
    )
  }
  if (currentSource.changedFiles.length > 0) {
    console.warn(
      `[integration] ${PREBUILT_ARTIFACTS_ENV_VAR}: the checkout has uncommitted changes the prebuilt app does not include: ${describeChangedFiles(currentSource.changedFiles)}.`,
    )
  }
  const bakedAppUrl = Array.from(PREBUILT_RUNTIME_ONLY_PUBLIC_KEYS)
    .filter((key) => (record.environment[key] ?? '').length > 0)
  if (bakedAppUrl.length > 0) {
    const details = bakedAppUrl.map((key) => `${key} (built "${record.environment[key]}")`).join('; ')
    throw new Error(
      `[internal] ${PREBUILT_ARTIFACTS_ENV_VAR} is set but the prebuilt app inlined a fixed app URL: ${details}. The runner serves the app on a per-run port, so rebuild with it unset or unset ${PREBUILT_ARTIFACTS_ENV_VAR}.`,
    )
  }
  const mismatches = findPrebuiltBuildEnvironmentMismatches(record.environment, options.runtimeEnvironment)
  if (mismatches.length > 0) {
    const details = mismatches
      .map((key) => `${key} (built "${record.environment[key] ?? ''}", runner "${options.runtimeEnvironment[key] ?? ''}")`)
      .join('; ')
    throw new Error(
      `[internal] ${PREBUILT_ARTIFACTS_ENV_VAR} is set but the prebuilt app was built with different build-shaping environment than the integration runner uses: ${details}. Rebuild the artifacts with the runner values or unset ${PREBUILT_ARTIFACTS_ENV_VAR}.`,
    )
  }
}

export type EphemeralBuildDecision = {
  mode: 'prebuilt' | 'cached' | 'rebuild'
  sourceFingerprint: string | null
  shouldPersistBuildCache: boolean
}

export type EphemeralBuildDecisionDependencies = {
  assertPrebuiltArtifactsUsable?: typeof assertPrebuiltArtifactsUsable
  buildSourceFingerprint?: () => Promise<string | null>
  shouldRebuildBuildArtifacts?: typeof shouldRebuildBuildArtifacts
}

export async function resolveEphemeralBuildDecision(
  options: {
    logPrefix: string
    forceRebuild: boolean
    buildCacheTtlSeconds: number
    environmentFingerprint: string
    buildToolEnvironment: NodeJS.ProcessEnv
    prebuiltArtifactsRequested: boolean
  },
  dependencies: EphemeralBuildDecisionDependencies = {},
): Promise<EphemeralBuildDecision> {
  if (options.prebuiltArtifactsRequested && options.forceRebuild) {
    console.log(`[${options.logPrefix}] --force-rebuild overrides ${PREBUILT_ARTIFACTS_ENV_VAR}.`)
  }
  if (options.prebuiltArtifactsRequested && !options.forceRebuild) {
    await (dependencies.assertPrebuiltArtifactsUsable ?? assertPrebuiltArtifactsUsable)({
      runtimeEnvironment: options.buildToolEnvironment,
    })
    return { mode: 'prebuilt', sourceFingerprint: null, shouldPersistBuildCache: false }
  }
  try {
    const sourceFingerprint = await (dependencies.buildSourceFingerprint ?? (() => buildSourceFingerprint()))()
    const needsBuild = options.forceRebuild
      ? true
      : await (dependencies.shouldRebuildBuildArtifacts ?? shouldRebuildBuildArtifacts)(
          options.buildCacheTtlSeconds,
          options.logPrefix,
          {
            environmentFingerprint: options.environmentFingerprint,
            precomputedSourceFingerprint: sourceFingerprint ?? undefined,
          },
        )
    return { mode: needsBuild ? 'rebuild' : 'cached', sourceFingerprint, shouldPersistBuildCache: true }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    console.warn(`[${options.logPrefix}] Build cache check failed (${message}). Rebuilding with cache bypass.`)
    return { mode: 'rebuild', sourceFingerprint: null, shouldPersistBuildCache: false }
  }
}

export async function runRecordPrebuiltBuildEnvironment(args: string[] = []): Promise<void> {
  if (args.length > 0) {
    throw new Error(`[internal] record-build-env takes no arguments (received: ${args.join(' ')}).`)
  }
  const { recordPath, environment, source } = await writePrebuiltBuildEnvironmentRecord()
  const keys = Object.keys(environment)
  console.log(`[integration] Recorded the build environment in ${recordPath} (${keys.length > 0 ? keys.join(', ') : 'no build-shaping values set'}; source ${source.commit}).`)
}

async function getFreePort(): Promise<number> {
  const tryListen = (host: string): Promise<number | null> => new Promise((resolve, reject) => {
    const server = createServer()
    server.on('error', (error) => {
      const errorCode = (error as NodeJS.ErrnoException).code
      if (errorCode === 'EAFNOSUPPORT') {
        resolve(null)
        return
      }
      reject(error)
    })
    server.listen(0, host, () => {
      const address = server.address()
      if (!address || typeof address === 'string') {
        server.close()
        reject(new Error('Unable to allocate free port'))
        return
      }
      const port = address.port
      server.close((closeError) => {
        if (closeError) {
          reject(closeError)
          return
        }
        resolve(port)
      })
    })
  })

  return (await tryListen('::')) ?? await tryListen('127.0.0.1') ?? Promise.reject(new Error('Unable to allocate free port'))
}

async function isPortAvailable(port: number): Promise<boolean> {
  const canBind = (host: string): Promise<boolean | null> => new Promise((resolve) => {
    const server = createServer()
    server.once('error', (error) => {
      const errorCode = (error as NodeJS.ErrnoException).code
      if (errorCode === 'EAFNOSUPPORT') {
        resolve(null)
        return
      }
      resolve(false)
    })
    server.listen(port, host, () => {
      server.close(() => {
        resolve(true)
      })
    })
  })

  const wildcardIpv6Availability = await canBind('::')
  if (wildcardIpv6Availability === false) {
    return false
  }

  const ipv4Availability = await canBind('127.0.0.1')
  if (ipv4Availability === false) {
    return false
  }

  return wildcardIpv6Availability === true || ipv4Availability === true
}

async function getPreferredPort(preferredPort: number): Promise<number> {
  if (await isPortAvailable(preferredPort)) {
    return preferredPort
  }
  const fallbackPort = await getFreePort()
  console.log(`[ephemeral] Port ${preferredPort} is busy, using fallback port ${fallbackPort}.`)
  return fallbackPort
}

export async function writeEphemeralEnvironmentState(input: {
  crudApiCache?: string
  baseUrl: string
  port: number
  databaseUrl: string
  queueBaseDir: string
  logPrefix: string
  captureScreenshots: boolean
  tenantEncryptionKey?: string
  formsEncryptionMasterKey?: string
  ownerPid?: number
  logPath?: string
  superadminPassword?: string
  jwtSecret?: string
  authTokenSecret?: string
}): Promise<void> {
  const providedTenantKey = input.tenantEncryptionKey?.trim()
  const providedFormsKey = input.formsEncryptionMasterKey?.trim()
  const providedJwtSecret = !isPreviewDeploymentEnvironment() && input.jwtSecret?.trim()
    ? input.jwtSecret
    : undefined
  const providedAuthTokenSecret = !isPreviewDeploymentEnvironment() && input.authTokenSecret?.trim()
    ? input.authTokenSecret
    : undefined
  const generatedKeys =
    !providedTenantKey || !providedFormsKey
      ? generateEphemeralEncryptionKeys()
      : null
  const content: EphemeralEnvironmentState = {
    status: 'running',
    baseUrl: input.baseUrl,
    port: input.port,
    databaseUrl: input.databaseUrl,
    queueBaseDir: input.queueBaseDir,
    source: input.logPrefix,
    crudApiCache: input.crudApiCache ?? process.env.ENABLE_CRUD_API_CACHE ?? 'true',
    captureScreenshots: input.captureScreenshots,
    startedAt: new Date().toISOString(),
    superadminPassword: input.superadminPassword ?? resolveEphemeralSuperadminPassword(),
    tenantEncryptionKey: providedTenantKey || generatedKeys!.tenantEncryptionKey,
    formsEncryptionMasterKey: providedFormsKey || generatedKeys!.formsEncryptionMasterKey,
    ...(providedJwtSecret !== undefined ? { jwtSecret: providedJwtSecret } : {}),
    ...(providedAuthTokenSecret !== undefined ? { authTokenSecret: providedAuthTokenSecret } : {}),
    ...(typeof input.ownerPid === 'number' && Number.isInteger(input.ownerPid) && input.ownerPid > 0
      ? { ownerPid: input.ownerPid }
      : {}),
    ...(typeof input.logPath === 'string' && input.logPath.length > 0
      ? { logPath: input.logPath }
      : {}),
  }
  await mkdir(path.dirname(EPHEMERAL_ENV_FILE_PATH), { recursive: true })
  const temporaryStatePath = `${EPHEMERAL_ENV_FILE_PATH}.${randomBytes(16).toString('hex')}.tmp`
  try {
    await writeFile(temporaryStatePath, `${JSON.stringify(content, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
      flag: 'wx',
    })
    await rename(temporaryStatePath, EPHEMERAL_ENV_FILE_PATH)
  } finally {
    await rm(temporaryStatePath, { force: true })
  }
}

export async function clearEphemeralEnvironmentState(): Promise<void> {
  await rm(EPHEMERAL_ENV_FILE_PATH, { force: true })
  await rm(LEGACY_EPHEMERAL_ENV_FILE_PATH, { force: true })
}

export async function readEphemeralEnvironmentState(): Promise<EphemeralEnvironmentState | null> {
  let sourceText = ''
  try {
    sourceText = await readFile(EPHEMERAL_ENV_FILE_PATH, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return null
    }
    throw error
  }

  let parsed: unknown = null
  try {
    parsed = JSON.parse(sourceText)
  } catch {
    return null
  }

  if (!parsed || typeof parsed !== 'object') {
    return null
  }

  const record = parsed as Partial<EphemeralEnvironmentState>
  if (record.status !== 'running') {
    return null
  }
  if (typeof record.baseUrl !== 'string' || record.baseUrl.length === 0) {
    return null
  }
  if (typeof record.port !== 'number' || !Number.isFinite(record.port) || record.port < 1) {
    return null
  }
  if (typeof record.databaseUrl !== 'string' || record.databaseUrl.length === 0) {
    return null
  }
  if (typeof record.queueBaseDir !== 'string' || record.queueBaseDir.length === 0) {
    return null
  }
  if (typeof record.source !== 'string' || record.source.length === 0) {
    return null
  }
  if (typeof record.captureScreenshots !== 'boolean') {
    return null
  }
  if (typeof record.startedAt !== 'string' || record.startedAt.length === 0) {
    return null
  }

  const tenantEncryptionKey =
    typeof record.tenantEncryptionKey === 'string' && record.tenantEncryptionKey.trim().length > 0
      ? record.tenantEncryptionKey.trim()
      : undefined
  const formsEncryptionMasterKey =
    typeof record.formsEncryptionMasterKey === 'string' && record.formsEncryptionMasterKey.trim().length > 0
      ? record.formsEncryptionMasterKey.trim()
      : undefined
  const ownerPid =
    typeof record.ownerPid === 'number' && Number.isInteger(record.ownerPid) && record.ownerPid > 0
      ? record.ownerPid
      : undefined
  const jwtSecret =
    !isPreviewDeploymentEnvironment() &&
    typeof record.jwtSecret === 'string' &&
    record.jwtSecret.trim().length > 0
      ? record.jwtSecret
      : undefined
  const authTokenSecret =
    !isPreviewDeploymentEnvironment() &&
    typeof record.authTokenSecret === 'string' &&
    record.authTokenSecret.trim().length > 0
      ? record.authTokenSecret
      : undefined
  const logPath = typeof record.logPath === 'string' && record.logPath.length > 0 ? record.logPath : undefined

  return {
    status: 'running',
    baseUrl: record.baseUrl,
    port: record.port,
    databaseUrl: record.databaseUrl,
    queueBaseDir: record.queueBaseDir,
    source: record.source,
    crudApiCache: record.crudApiCache ?? 'true',
    captureScreenshots: record.captureScreenshots,
    startedAt: record.startedAt,
    superadminPassword: typeof record.superadminPassword === 'string' && record.superadminPassword.length > 0
      ? record.superadminPassword
      : undefined,
    ...(jwtSecret !== undefined ? { jwtSecret } : {}),
    ...(authTokenSecret !== undefined ? { authTokenSecret } : {}),
    ...(tenantEncryptionKey !== undefined ? { tenantEncryptionKey } : {}),
    ...(formsEncryptionMasterKey !== undefined ? { formsEncryptionMasterKey } : {}),
    ...(ownerPid !== undefined ? { ownerPid } : {}),
    ...(logPath !== undefined ? { logPath } : {}),
  }
}

function isLoginHtmlHealthy(html: string): boolean {
  return !/Application error: a client-side exception has occurred/i.test(html)
}

function isSuccessfulBrowserNavigationStatus(status: number): boolean {
  return status === 200 || (status >= 300 && status < 400)
}

async function probeLoginPage(baseUrl: string): Promise<LoginPageProbeResult> {
  try {
    const response = await probeFetch(`${baseUrl}/login`, {
      method: 'GET',
      redirect: 'manual',
    })
    if (!isSuccessfulBrowserNavigationStatus(response.status)) {
      return {
        status: response.status,
        healthy: false,
        detail: `GET /login returned ${response.status}`,
      }
    }
    if (response.status !== 200) {
      return {
        status: response.status,
        healthy: true,
        detail: `GET /login returned redirect ${response.status}`,
      }
    }
    const html = await response.text().catch(() => '')
    if (!isLoginHtmlHealthy(html)) {
      return {
        status: response.status,
        healthy: false,
        detail: 'GET /login returned client-side exception HTML',
      }
    }
    return {
      status: response.status,
      healthy: true,
      detail: 'GET /login returned healthy HTML',
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return {
      status: null,
      healthy: false,
      detail: `GET /login failed: ${message}`,
    }
  }
}

async function probeBackendLoginEndpoint(baseUrl: string): Promise<BackendLoginProbeResult> {
  try {
    const form = new URLSearchParams()
    form.set('email', 'integration-healthcheck@example.invalid')
    form.set('password', 'invalid-password')
    const response = await probeFetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: form.toString(),
    })

    const healthy = response.status === 200 || response.status === 400 || response.status === 401 || response.status === 403
    return {
      status: response.status,
      healthy,
      detail: healthy
        ? `POST /api/auth/login returned ${response.status}`
        : `POST /api/auth/login returned unexpected ${response.status}`,
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return {
      status: null,
      healthy: false,
      detail: `POST /api/auth/login failed: ${message}`,
    }
  }
}

async function probeAuthenticatedApi(baseUrl: string): Promise<AuthenticatedApiProbeResult> {
  try {
    const credentials = resolveEphemeralProbeAdminCredentials()
    const form = new URLSearchParams()
    form.set('email', credentials.email)
    form.set('password', credentials.password)
    const loginResponse = await probeFetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: form.toString(),
    })

    const rawBody = await loginResponse.text().catch(() => '')
    let token: string | null = null
    if (rawBody) {
      try {
        const parsed = JSON.parse(rawBody) as { token?: unknown }
        token = typeof parsed.token === 'string' && parsed.token.length > 0 ? parsed.token : null
      } catch {
        token = null
      }
    }

    if (!loginResponse.ok || !token) {
      return {
        loginStatus: loginResponse.status,
        apiStatus: null,
        healthy: false,
        detail: loginResponse.ok
          ? 'POST /api/auth/login did not return an auth token'
          : `POST /api/auth/login returned ${loginResponse.status}`,
      }
    }

    const apiResponse = await probeFetch(`${baseUrl}${AUTHENTICATED_API_PROBE_PATH}`, {
      headers: {
        Authorization: `Bearer ${token}`,
      },
    })

    const healthy = apiResponse.status === 200
    return {
      loginStatus: loginResponse.status,
      apiStatus: apiResponse.status,
      healthy,
      detail: healthy
        ? `Authenticated GET ${AUTHENTICATED_API_PROBE_PATH} returned 200`
        : `Authenticated GET ${AUTHENTICATED_API_PROBE_PATH} returned ${apiResponse.status}`,
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return {
      loginStatus: null,
      apiStatus: null,
      healthy: false,
      detail: `Authenticated readiness probe failed: ${message}`,
    }
  }
}

type HeadersWithSetCookie = Headers & {
  getSetCookie?: () => string[]
}

function splitSetCookieHeader(header: string): string[] {
  return header
    .split(/,(?=\s*[^;,\s=]+=)/)
    .map((value) => value.trim())
    .filter((value) => value.length > 0)
}

function getSetCookieHeaders(headers: Headers | undefined): string[] {
  if (!headers) {
    return []
  }

  const setCookieGetter = (headers as HeadersWithSetCookie).getSetCookie
  if (typeof setCookieGetter === 'function') {
    return setCookieGetter.call(headers)
      .map((value) => value.trim())
      .filter((value) => value.length > 0)
  }

  const combined = headers.get('set-cookie')
  return combined ? splitSetCookieHeader(combined) : []
}

function parseSetCookiePair(header: string): { name: string; value: string } | null {
  const pair = header.split(';', 1)[0]?.trim()
  if (!pair) {
    return null
  }
  const equalsIndex = pair.indexOf('=')
  if (equalsIndex <= 0) {
    return null
  }
  const name = pair.slice(0, equalsIndex).trim()
  if (!name) {
    return null
  }
  return {
    name,
    value: pair.slice(equalsIndex + 1),
  }
}

function addSetCookieHeadersToJar(jar: Map<string, string>, headers: Headers | undefined): void {
  for (const setCookieHeader of getSetCookieHeaders(headers)) {
    const pair = parseSetCookiePair(setCookieHeader)
    if (pair) {
      jar.set(pair.name, pair.value)
    }
  }
}

function serializeCookieJar(jar: Map<string, string>): string {
  return [...jar.entries()].map(([name, value]) => `${name}=${value}`).join('; ')
}

function formatCookieNames(jar: Map<string, string>): string {
  const names = [...jar.keys()].sort((left, right) => left.localeCompare(right))
  return names.length > 0 ? names.join(', ') : 'none'
}

function toReadinessPath(url: URL): string {
  return url.pathname || '/'
}

function resolveReadinessRedirect(
  baseUrl: URL,
  currentUrl: URL,
  rawLocation: string | null,
): { url: URL; path: string } | { error: string } {
  const location = rawLocation?.trim()
  if (!location) {
    return { error: 'missing Location header' }
  }
  if (location.startsWith('//')) {
    return { error: 'protocol-relative redirect' }
  }

  let nextUrl: URL
  try {
    nextUrl = new URL(location, currentUrl)
  } catch {
    return { error: 'invalid Location header' }
  }

  if (nextUrl.origin !== baseUrl.origin) {
    return { error: 'cross-origin redirect' }
  }

  return {
    url: nextUrl,
    path: toReadinessPath(nextUrl),
  }
}

async function probeBackendBrowserAuth(baseUrl: string): Promise<BackendBrowserAuthProbeResult> {
  try {
    const base = new URL(baseUrl)
    const credentials = resolveEphemeralProbeAdminCredentials()
    const form = new URLSearchParams()
    form.set('email', credentials.email)
    form.set('password', credentials.password)
    const loginResponse = await probeFetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: form.toString(),
    })

    if (!loginResponse.ok) {
      return {
        loginStatus: loginResponse.status,
        backendStatus: null,
        healthy: false,
        detail: `Backend browser auth login returned ${loginResponse.status}`,
      }
    }

    const cookieJar = new Map<string, string>()
    addSetCookieHeadersToJar(cookieJar, loginResponse.headers)
    if (cookieJar.size === 0) {
      return {
        loginStatus: loginResponse.status,
        backendStatus: null,
        healthy: false,
        detail: 'Backend browser auth login returned no cookies',
      }
    }

    let currentUrl = new URL('/backend', base)
    let backendStatus: number | null = null
    const visitedPaths = new Set<string>()
    const trace: string[] = []

    for (let redirectCount = 0; redirectCount <= BACKEND_BROWSER_AUTH_REDIRECT_LIMIT; redirectCount += 1) {
      const currentPath = toReadinessPath(currentUrl)
      visitedPaths.add(currentPath)
      const response = await probeFetch(currentUrl.toString(), {
        method: 'GET',
        redirect: 'manual',
        headers: {
          Cookie: serializeCookieJar(cookieJar),
        },
      })
      backendStatus = response.status
      addSetCookieHeadersToJar(cookieJar, response.headers)

      const location = response.headers?.get('location') ?? null
      const traceRedirect = location ? resolveReadinessRedirect(base, currentUrl, location) : null
      const statusAndLocation = traceRedirect && !('error' in traceRedirect)
        ? `${currentPath} ${response.status} -> ${traceRedirect.path}`
        : `${currentPath} ${response.status}${location ? ' -> [unsafe]' : ''}`
      trace.push(statusAndLocation)

      if (response.status === 200 && currentPath === '/backend') {
        return {
          loginStatus: loginResponse.status,
          backendStatus,
          healthy: true,
          detail: `Cookie-backed GET /backend returned 200 (cookies: ${formatCookieNames(cookieJar)})`,
        }
      }

      if (response.status < 300 || response.status >= 400) {
        return {
          loginStatus: loginResponse.status,
          backendStatus,
          healthy: false,
          detail: `Cookie-backed GET ${currentPath} returned ${response.status} (cookies: ${formatCookieNames(cookieJar)}; trace: ${trace.join(' | ')})`,
        }
      }

      const redirect = traceRedirect ?? resolveReadinessRedirect(base, currentUrl, location)
      if ('error' in redirect) {
        return {
          loginStatus: loginResponse.status,
          backendStatus,
          healthy: false,
          detail: `Backend browser auth probe followed unsafe redirect: ${redirect.error} (cookies: ${formatCookieNames(cookieJar)}; trace: ${trace.join(' | ')})`,
        }
      }

      if (visitedPaths.has(redirect.path)) {
        trace.push(redirect.path)
        return {
          loginStatus: loginResponse.status,
          backendStatus,
          healthy: false,
          detail: `Backend browser auth probe detected redirect loop: ${trace.join(' | ')} (cookies: ${formatCookieNames(cookieJar)})`,
        }
      }

      currentUrl = redirect.url
    }

    return {
      loginStatus: loginResponse.status,
      backendStatus,
      healthy: false,
      detail: `Backend browser auth probe exceeded ${BACKEND_BROWSER_AUTH_REDIRECT_LIMIT} redirects (cookies: ${formatCookieNames(cookieJar)}; trace: ${trace.join(' | ')})`,
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return {
      loginStatus: null,
      backendStatus: null,
      healthy: false,
      detail: `Backend browser auth probe failed: ${message}`,
    }
  }
}

async function probeInfrastructureHealth(baseUrl: string): Promise<BackendLoginProbeResult> {
  try {
    const response = await probeFetch(`${baseUrl}/api/healthz`, { redirect: 'manual' })
    return {
      status: response.status,
      healthy: response.status === 200,
      detail: `GET /api/healthz returned ${response.status}`,
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { status: null, healthy: false, detail: `GET /api/healthz failed: ${message}` }
  }
}

async function probeApplicationReadiness(baseUrl: string): Promise<ApplicationReadinessProbeResult> {
  if (
    process.env.OM_INTEGRATION_AUTH_RATE_LIMIT_FIXTURE === '1' &&
    process.env.OM_TEST_RATE_LIMIT_MODE === 'enabled' &&
    !isPreviewDeploymentEnvironment()
  ) {
    const [frontend, backend] = await Promise.all([
      probeLoginPage(baseUrl),
      probeInfrastructureHealth(baseUrl),
    ])
    const authDetail = 'Login requests are reserved for the dedicated auth rate-limit fixture'
    return {
      ready: frontend.healthy && backend.healthy,
      frontend,
      backend,
      authenticated: { loginStatus: null, apiStatus: null, healthy: true, detail: authDetail },
      backendBrowserAuth: { loginStatus: null, backendStatus: null, healthy: true, detail: authDetail },
    }
  }

  const [frontend, backend, authenticated, backendBrowserAuth] = await Promise.all([
    probeLoginPage(baseUrl),
    probeBackendLoginEndpoint(baseUrl),
    probeAuthenticatedApi(baseUrl),
    probeBackendBrowserAuth(baseUrl),
  ])

  return {
    ready: frontend.healthy && backend.healthy && authenticated.healthy && backendBrowserAuth.healthy,
    frontend,
    backend,
    authenticated,
    backendBrowserAuth,
  }
}

async function acquireEphemeralEnvironmentLock(logPrefix: string): Promise<{ release: () => Promise<void> }> {
  await mkdir(path.dirname(EPHEMERAL_ENV_LOCK_PATH), { recursive: true })
  const deadlineTimestamp = Date.now() + EPHEMERAL_ENV_LOCK_TIMEOUT_MS
  let waitingLogged = false

  while (true) {
    try {
      await mkdir(EPHEMERAL_ENV_LOCK_PATH)
      const lockOwnerPath = path.join(EPHEMERAL_ENV_LOCK_PATH, 'owner.json')
      await writeFile(
        lockOwnerPath,
        `${JSON.stringify({ pid: process.pid, source: logPrefix, acquiredAt: new Date().toISOString() }, null, 2)}\n`,
        'utf8',
      )
      return {
        release: async () => {
          await rm(EPHEMERAL_ENV_LOCK_PATH, { recursive: true, force: true })
        },
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        throw error
      }
      if (await clearStaleEphemeralEnvironmentLock(logPrefix)) {
        continue
      }
    }

    const remainingMilliseconds = deadlineTimestamp - Date.now()
    if (remainingMilliseconds <= 0) {
      throw new Error(
        `Timed out after ${EPHEMERAL_ENV_LOCK_TIMEOUT_MS / 1000}s waiting for ephemeral environment setup lock at ${EPHEMERAL_ENV_LOCK_PATH}.`,
      )
    }

    if (!waitingLogged) {
      console.log(`[${logPrefix}] Waiting for another process to finish preparing the ephemeral environment...`)
      waitingLogged = true
    }
    await delay(Math.min(EPHEMERAL_ENV_LOCK_POLL_MS, remainingMilliseconds))
  }
}

function isProcessRunning(processId: number): boolean {
  try {
    process.kill(processId, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

export type ProcessTreeKillDependencies = {
  platform?: NodeJS.Platform
  killPosixProcessGroup?: (pid: number, signal: NodeJS.Signals) => void
  killWindowsProcessTree?: (pid: number, options: { forced: boolean }) => void
  gracePeriodMs?: number
}

function defaultKillPosixProcessGroup(pid: number, signal: NodeJS.Signals): void {
  process.kill(-pid, signal)
}

// `/f` is added only on escalation so the Windows path mirrors the POSIX SIGTERM → grace → SIGKILL
// sequence: the first attempt lets the tree shut down cleanly, the second forces it.
function defaultKillWindowsProcessTree(pid: number, options: { forced: boolean }): void {
  spawnSync('taskkill', ['/pid', String(pid), '/t', ...(options.forced ? ['/f'] : [])])
}

export function killProcessTree(
  pid: number,
  signal: NodeJS.Signals,
  dependencies: ProcessTreeKillDependencies = {},
): void {
  const platform = dependencies.platform ?? process.platform
  if (platform === 'win32') {
    const killWindowsProcessTree = dependencies.killWindowsProcessTree ?? defaultKillWindowsProcessTree
    killWindowsProcessTree(pid, { forced: signal === 'SIGKILL' })
    return
  }
  const killPosixProcessGroup = dependencies.killPosixProcessGroup ?? defaultKillPosixProcessGroup
  killPosixProcessGroup(pid, signal)
}

const PROCESS_TREE_KILL_GRACE_PERIOD_MS = 3_000

function killProcessTreeIfRunning(
  pid: number,
  signal: NodeJS.Signals,
  dependencies: ProcessTreeKillDependencies,
): void {
  try {
    killProcessTree(pid, signal, dependencies)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') {
      throw error
    }
  }
}

// `getProcessExitPromise` only observes *future* events, so a process that already exited would
// never settle it and the caller would stall for the whole grace period. This waiter detaches both
// listeners and clears the timer whichever way it settles, so nothing is left pending and a late
// `'error'` cannot surface as an unhandled rejection.
function waitForProcessExitWithin(childProcess: ChildProcess, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const settle = (exited: boolean) => {
      clearTimeout(gracePeriodTimer)
      childProcess.off('exit', onExit)
      childProcess.off('error', onError)
      resolve(exited)
    }
    const onExit = () => settle(true)
    const onError = () => settle(false)
    const gracePeriodTimer = setTimeout(() => settle(false), timeoutMs)
    childProcess.on('exit', onExit)
    childProcess.on('error', onError)
  })
}

// A `ChildProcess` reports `null` on both fields while it is alive, so a non-null value means the
// exit has already happened and its `'exit'` event will never fire again.
function hasProcessAlreadyExited(childProcess: ChildProcess): boolean {
  return (childProcess.exitCode ?? null) !== null || (childProcess.signalCode ?? null) !== null
}

export async function terminateProcessTree(
  childProcess: CapturedOutputProcess,
  dependencies: ProcessTreeKillDependencies = {},
): Promise<void> {
  const pid = childProcess.pid
  if (!pid) return
  // A reaped leader answers only "waiting for its `'exit'` event can never settle" — without this the
  // crash path would stall the whole teardown for the grace period waiting for an event that already
  // fired. It does *not* mean the process group is empty: on the readiness-failure path the `yarn`
  // wrapper exits non-zero while the `mercato start`/Next/worker descendants it spawned stay in its
  // group, so the group still has to be signalled or #5333's orphan survives verbatim. POSIX keeps
  // the group id reserved while any member holds it, so signalling it after the leader is reaped is
  // both safe and effective. Skip the wait, never the signal — and go straight to SIGKILL, since
  // there is no leader left to coordinate a graceful shutdown or to report the exit we would await.
  if (hasProcessAlreadyExited(childProcess)) {
    killProcessTreeIfRunning(pid, 'SIGKILL', dependencies)
    return
  }

  killProcessTreeIfRunning(pid, 'SIGTERM', dependencies)

  const gracePeriodMs = dependencies.gracePeriodMs ?? PROCESS_TREE_KILL_GRACE_PERIOD_MS
  const exitedBeforeGracePeriod = await waitForProcessExitWithin(childProcess, gracePeriodMs)

  if (!exitedBeforeGracePeriod && isProcessRunning(pid)) {
    killProcessTreeIfRunning(pid, 'SIGKILL', dependencies)
  }
}

const EPHEMERAL_SHUTDOWN_SIGNALS: NodeJS.Signals[] = ['SIGINT', 'SIGTERM']

export type ShutdownProcessRef = Pick<NodeJS.Process, 'once' | 'off' | 'removeAllListeners' | 'kill' | 'pid'>

export type EphemeralShutdownHandlers = { dispose: () => void }

// The application is spawned `detached: true`, which puts its whole tree in a new session. A
// terminal Ctrl+C only reaches the foreground process group of the controlling terminal, so the
// tree never sees the signal and would outlive the run holding `server-start.lock` — exactly the
// orphan this harness exists to prevent. Node also skips `'exit'` listeners when it dies from a
// signal, so the crash sweep cannot cover this path either. The runner therefore forwards the
// interrupt itself: stop the environment, then re-raise the signal so the process still exits with
// the conventional 130/143 instead of a synthetic success.
export function createOnceAsync(task: () => Promise<void>): () => Promise<void> {
  let pending: Promise<void> | null = null
  return () => {
    pending ??= task()
    return pending
  }
}

export function registerEphemeralShutdownHandlers(options: {
  stop: () => Promise<void>
  killApplicationTree: () => void
  onSignal?: (signal: NodeJS.Signals) => void
  processRef?: ShutdownProcessRef
}): EphemeralShutdownHandlers {
  const processRef = options.processRef ?? process
  const onProcessExit = () => options.killApplicationTree()
  const signalHandlers = new Map<NodeJS.Signals, () => void>()

  // Registered per `startEphemeralEnvironment()` call, and the environment is restarted on retry,
  // so the handlers must come back off in `stop()` or a retried run stacks dead closures until it
  // trips MaxListenersExceededWarning.
  const dispose = () => {
    processRef.off('exit', onProcessExit)
    for (const [signal, handler] of signalHandlers) {
      processRef.off(signal, handler)
    }
    signalHandlers.clear()
  }

  for (const signal of EPHEMERAL_SHUTDOWN_SIGNALS) {
    const handler = () => {
      void (async () => {
        options.onSignal?.(signal)
        try {
          await options.stop()
        } catch (error) {
          // A teardown failure must not become an unhandled rejection, and must not swallow the
          // signal: report it and still re-raise so the runner exits the way the shell expects.
          console.error(`Failed to stop the ephemeral environment on ${signal}:`, error)
        } finally {
          dispose()
          // Load-bearing, not cleanup: `dispose()` already detached this module's `once` handler, so
          // the only listeners left belong to somebody else (testcontainers, Playwright, a host CLI).
          // Any survivor would swallow the re-raised signal and turn the interrupt back into the
          // synthetic success this whole path exists to avoid, so they come off before the re-raise.
          processRef.removeAllListeners(signal)
          processRef.kill(processRef.pid as number, signal)
        }
      })()
    }
    signalHandlers.set(signal, handler)
    processRef.once(signal, handler)
  }

  processRef.once('exit', onProcessExit)
  return { dispose }
}

async function getPathAgeMilliseconds(targetPath: string): Promise<number | null> {
  try {
    const stats = await stat(targetPath)
    return Date.now() - stats.mtimeMs
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return null
    }
    throw error
  }
}

async function clearStaleEphemeralEnvironmentLock(logPrefix: string): Promise<boolean> {
  const lockOwnerPath = path.join(EPHEMERAL_ENV_LOCK_PATH, 'owner.json')
  let ownerPid: number | null = null

  let ownerReadFailed = false
  try {
    const ownerSource = await readFile(lockOwnerPath, 'utf8')
    const parsed = JSON.parse(ownerSource) as { pid?: unknown }
    if (typeof parsed.pid === 'number' && Number.isInteger(parsed.pid) && parsed.pid > 0) {
      ownerPid = parsed.pid
    }
  } catch {
    ownerReadFailed = true
  }

  if (ownerPid === null) {
    const lockAge = await getPathAgeMilliseconds(EPHEMERAL_ENV_LOCK_PATH)
    if (lockAge === null) {
      return false
    }
    if (ownerReadFailed && lockAge > EPHEMERAL_ENV_LOCK_TIMEOUT_MS) {
      await rm(EPHEMERAL_ENV_LOCK_PATH, { recursive: true, force: true })
      console.log(`[${logPrefix}] Removed stale ephemeral environment lock with invalid owner metadata.`)
      return true
    }
    return false
  }

  if (isProcessRunning(ownerPid)) {
    return false
  }

  await rm(EPHEMERAL_ENV_LOCK_PATH, { recursive: true, force: true })
  console.log(`[${logPrefix}] Removed stale ephemeral environment lock from exited process ${ownerPid}.`)
  return true
}

type EphemeralRuntimeLockOptions = {
  lockPath?: string
  isProcessRunning?: (processId: number) => boolean
}

type EphemeralRuntimeLockOwner = {
  pid: number
  source?: string
  acquiredAt?: string
}

async function readEphemeralRuntimeLockOwner(lockPath: string): Promise<EphemeralRuntimeLockOwner | null> {
  const ownerPath = path.join(lockPath, 'owner.json')
  let ownerSource = ''
  try {
    ownerSource = await readFile(ownerPath, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return null
    }
    throw error
  }

  let parsed: unknown = null
  try {
    parsed = JSON.parse(ownerSource)
  } catch {
    return null
  }

  if (!parsed || typeof parsed !== 'object') {
    return null
  }

  const record = parsed as Partial<EphemeralRuntimeLockOwner>
  if (typeof record.pid !== 'number' || !Number.isInteger(record.pid) || record.pid < 1) {
    return null
  }

  return {
    pid: record.pid,
    source: typeof record.source === 'string' ? record.source : undefined,
    acquiredAt: typeof record.acquiredAt === 'string' ? record.acquiredAt : undefined,
  }
}

async function clearStaleEphemeralRuntimeLock(
  logPrefix: string,
  options: Required<EphemeralRuntimeLockOptions>,
): Promise<boolean> {
  const owner = await readEphemeralRuntimeLockOwner(options.lockPath)
  const lockAge = await getPathAgeMilliseconds(options.lockPath)
  if (!owner) {
    if (lockAge !== null && lockAge > EPHEMERAL_ENV_LOCK_TIMEOUT_MS) {
      await rm(options.lockPath, { recursive: true, force: true })
      console.log(`[${logPrefix}] Removed stale ephemeral runtime lock with invalid owner metadata.`)
      return true
    }
    return false
  }

  if (options.isProcessRunning(owner.pid)) {
    return false
  }

  await rm(options.lockPath, { recursive: true, force: true })
  console.log(`[${logPrefix}] Removed stale ephemeral runtime lock from exited process ${owner.pid}.`)
  return true
}

export async function acquireEphemeralRuntimeLock(
  logPrefix: string,
  options: EphemeralRuntimeLockOptions = {},
): Promise<{ release: () => Promise<void> }> {
  const resolvedOptions: Required<EphemeralRuntimeLockOptions> = {
    lockPath: options.lockPath ?? EPHEMERAL_RUNTIME_LOCK_PATH,
    isProcessRunning: options.isProcessRunning ?? isProcessRunning,
  }

  await mkdir(path.dirname(resolvedOptions.lockPath), { recursive: true })

  try {
    await mkdir(resolvedOptions.lockPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
      throw error
    }

    if (await clearStaleEphemeralRuntimeLock(logPrefix, resolvedOptions)) {
      return acquireEphemeralRuntimeLock(logPrefix, resolvedOptions)
    }

    const owner = await readEphemeralRuntimeLockOwner(resolvedOptions.lockPath)
    const ownerSource = owner?.source ? ` started by "${owner.source}"` : ''
    const ownerPid = owner?.pid ? ` (pid ${owner.pid})` : ''
    throw new Error(
      `[${logPrefix}] Another ephemeral environment is already active${ownerSource}${ownerPid}. Reuse the running environment or stop it before starting a fresh ephemeral run, because a second build/generate pipeline would overwrite shared workspace artifacts.`,
    )
  }

  const ownerPath = path.join(resolvedOptions.lockPath, 'owner.json')
  await writeFile(
    ownerPath,
    `${JSON.stringify({ pid: process.pid, source: logPrefix, acquiredAt: new Date().toISOString() }, null, 2)}\n`,
    'utf8',
  )

  return {
    release: async () => {
      await rm(resolvedOptions.lockPath, { recursive: true, force: true })
    },
  }
}

function buildReusableEnvironment(
  baseUrl: string,
  databaseUrl: string,
  queueBaseDir: string,
  captureScreenshots: boolean,
  superadminPassword: string,
  encryptionKeys: EphemeralEncryptionKeys,
  jwtSecret?: string,
  authTokenSecret?: string,
): NodeJS.ProcessEnv {
  const isPreview = isPreviewDeploymentEnvironment()
  const enterpriseModulesFlag = process.env.OM_ENABLE_ENTERPRISE_MODULES ?? 'false'
  const privateAttachmentsRoot = resolvePrivateAttachmentsRootForQueueBaseDir(queueBaseDir)
  return applyEphemeralEncryptionKeysToEnvironment(
    buildEnvironment({
      DATABASE_URL: databaseUrl,
      BASE_URL: baseUrl,
      APP_URL: baseUrl,
      NEXT_PUBLIC_APP_URL: baseUrl,
      PLATFORM_PORTAL_BASE_URL: baseUrl,
      NODE_ENV: 'production',
      // Share the app server's cache backend with the test process and the
      // queue-drain runners it spawns (drainIntegrationQueue children inherit
      // this env). Without it those processes default to the in-memory cache
      // strategy, their invalidateCrudCache calls never reach the app's sqlite
      // cache, and any test whose drain-runner wins the job race then polls a
      // stale CRUD response until the TTL (TC-CRM-028/079, TC-SX-001).
      CACHE_STRATEGY: 'sqlite',
      CACHE_SQLITE_PATH: EPHEMERAL_CACHE_DB_PATH,
      ...resolveEphemeralAuthSecretOverrides(),
      ...(!isPreview
        ? { AUTH_TOKEN_SECRET: authTokenSecret || resolveEphemeralAuthTokenSecret() }
        : {}),
      JWT_SECRET: !isPreview && jwtSecret ? jwtSecret : resolveEphemeralJwtSecret(),
      OM_SECURITY_MFA_SETUP_SECRET: resolveEphemeralSecretValue(
        'OM_SECURITY_MFA_SETUP_SECRET',
        'om-ephemeral-integration-mfa-setup-secret',
      ),
      // The forms module refuses its DEV-ONLY deterministic KMS adapter under
      // NODE_ENV=production (which is how this app runs), so without a master key
      // `formsEncryptionService` fails to resolve and every encrypted-payload
      // route answers a bare 500: the whole public/portal runtime, the submissions
      // inbox, revisions, audit, anonymize, export, PDF and analytics. Admin CRUD
      // keeps working, which is what makes the omission easy to miss.
      FORMS_ENCRYPTION_MASTER_KEY: encryptionKeys.formsEncryptionMasterKey,
      // Integration probe + tests expect `admin@acme.com / secret` and
      // `employee@acme.com / secret` in local/CI runs. Preview deployments require
      // unique per-environment passwords and fail closed when unset.
      OM_INIT_ADMIN_PASSWORD: resolveEphemeralDerivedPassword('OM_INIT_ADMIN_PASSWORD'),
      OM_INIT_EMPLOYEE_PASSWORD: resolveEphemeralDerivedPassword('OM_INIT_EMPLOYEE_PASSWORD'),
      OM_INIT_SUPERADMIN_PASSWORD: superadminPassword,
      OM_INTEGRATION_TEST: isPreview ? 'false' : 'true',
      RATE_LIMIT_ENABLED: isPreview
        ? (process.env.RATE_LIMIT_ENABLED ?? 'true')
        : (process.env.OM_TEST_RATE_LIMIT_MODE === 'enabled' ? 'true' : 'false'),
      OM_ENABLE_ENTERPRISE_MODULES: enterpriseModulesFlag,
      OM_ENABLE_ENTERPRISE_MODULES_SSO: process.env.OM_ENABLE_ENTERPRISE_MODULES_SSO ?? enterpriseModulesFlag,
      OM_ENABLE_ENTERPRISE_MODULES_SECURITY: process.env.OM_ENABLE_ENTERPRISE_MODULES_SECURITY ?? enterpriseModulesFlag,
      RATE_LIMIT_TRUST_PROXY_DEPTH: process.env.RATE_LIMIT_TRUST_PROXY_DEPTH ?? '1',
      OM_TEST_MODE: isPreview ? '0' : '1',
      OM_LOGIN_DEMO_ACCOUNTS: isPreview ? 'false' : (process.env.OM_LOGIN_DEMO_ACCOUNTS ?? 'false'),
      OM_TEST_EMAIL_CAPTURE_PATH: process.env.OM_TEST_EMAIL_CAPTURE_PATH ?? EPHEMERAL_EMAIL_CAPTURE_PATH,
      OM_TEST_AUTH_RATE_LIMIT_MODE: 'opt-in',
      // Browser RUM is an environment-wide env switch, so without a per-request opt-in a spec
      // could only cover the enabled path by booting the OTel web SDK on every page of every
      // other spec. Same shape as the auth rate-limit escape hatch above: inert unless a request
      // also carries the `om_test_browser_telemetry=on` cookie, which only TC-TELEMETRY-002 sets.
      OM_TEST_BROWSER_TELEMETRY_MODE: 'opt-in',
      OM_DISABLE_EMAIL_DELIVERY: '0',
      OM_ENABLE_TEST_CHANNEL_SEEDING: isPreview ? 'false' : 'true',
      OM_ENABLE_TEST_OAUTH_GRANTS: isPreview ? 'false' : 'true',
      OM_ENABLE_TEST_EMAIL_CAPTURE_DELIVERY: isPreview ? 'false' : 'true',
      OM_TEST_SYSTEM_EMAIL_CAPTURE_PATH: EPHEMERAL_SYSTEM_EMAIL_CAPTURE_PATH,
      OM_TEST_EMAIL_CAPTURE_ACCESS_TOKEN: TEST_EMAIL_CAPTURE_ACCESS_TOKEN,
      OM_TEST_EMAIL_CAPTURE_CORRELATION_TOKEN: TEST_EMAIL_CAPTURE_CORRELATION_TOKEN,
      SYSTEM_EMAIL_PROVIDER: '__test_seed__',
      // Queued system email specs wait on real retries; keep the backoff short.
      OM_SYSTEM_EMAIL_RETRY_BASE_MS: '500',
      EMAIL_FROM: process.env.EMAIL_FROM ?? 'system@test-seed.local',
      NOTIFICATIONS_EMAIL_FROM: process.env.NOTIFICATIONS_EMAIL_FROM ?? 'notifications@test-seed.local',
      ADMIN_EMAIL: process.env.ADMIN_EMAIL ?? 'admin@test-seed.local',
      // Register the test-only `push_stub` channel adapter in the reused Playwright
      // process (and any drain/worker child it spawns) so push integration specs can
      // drive real delivery. Production-safe + inert unless a delivery row carries
      // `provider='push_stub'`. Mirrors the fresh-environment app server env below.
      OM_ENABLE_PUSH_STUB_ADAPTER: process.env.OM_ENABLE_PUSH_STUB_ADAPTER ?? '1',
      // Swap the FCM/APNs/Expo SDK clients for network-free fakes so the REAL provider
      // adapters run end-to-end. Unlike `push_stub` (which replaces the whole adapter),
      // this replaces only each SDK client. Mirrors the fresh-environment env below.
      OM_PUSH_FAKE_PROVIDERS: process.env.OM_PUSH_FAKE_PROVIDERS ?? '1',
      // Network-free Shopify Admin API fake for sync_shopify import integration tests.
      OM_SYNC_SHOPIFY_FAKE_API: process.env.OM_SYNC_SHOPIFY_FAKE_API ?? '1',
      // Expo's receipt reaper ignores rows younger than 15 minutes by default, which no
      // integration test can wait out. Poll immediately instead.
      OM_PUSH_RECEIPT_MIN_AGE_MINUTES: process.env.OM_PUSH_RECEIPT_MIN_AGE_MINUTES ?? '0',
      // Tests assert on access_logs immediately after CRUD reads; keep the
      // blocking write path on inside the integration runtime so tests do
      // not have to call flushPendingCrudAccessLogs() explicitly.
      OM_CRUD_ACCESS_LOG_BLOCKING: process.env.OM_CRUD_ACCESS_LOG_BLOCKING ?? '1',
      OM_WEBHOOKS_ALLOW_PRIVATE_URLS: isPreview ? '0' : (process.env.OM_WEBHOOKS_ALLOW_PRIVATE_URLS ?? '1'),
      // TC-ONB-001/002 drive the self-service signup flow, whose routes are not
      // mounted while the feature is off. `apps/mercato/.env` ships it disabled,
      // so both specs 404'd on every local run while CI stayed green — it exports
      // the var at the workflow level, the same gap the MOCK_INBOUND_WEBHOOK_SECRET
      // note below describes. Keep in sync with the app-server env block.
      SELF_SERVICE_ONBOARDING_ENABLED: isPreview
        ? (process.env.SELF_SERVICE_ONBOARDING_ENABLED ?? 'false')
        : (process.env.SELF_SERVICE_ONBOARDING_ENABLED ?? 'true'),
      // Keep the bus in the Playwright process (used by in-test queue-drain helpers)
      // on the same delivery mode as the app server it drives: inline persistent
      // delivery so event side effects are deterministic for assertions. See the
      // matching OM_EVENTS_SINGLE_DELIVERY note on the app server environment below.
      OM_EVENTS_SINGLE_DELIVERY: process.env.OM_EVENTS_SINGLE_DELIVERY ?? 'false',
      MOCK_GATEWAY_WEBHOOK_SECRET: resolveEphemeralSecretValue(
        'MOCK_GATEWAY_WEBHOOK_SECRET',
        'open-mercato-mock-dev-webhook-secret',
      ),
      MOCK_CARRIER_WEBHOOK_SECRET: resolveEphemeralSecretValue(
        'MOCK_CARRIER_WEBHOOK_SECRET',
        'open-mercato-mock-dev-carrier-webhook-secret',
      ),
      MOCK_INBOUND_WEBHOOK_SECRET: resolveEphemeralSecretValue(
        'MOCK_INBOUND_WEBHOOK_SECRET',
        'open-mercato-mock-dev-inbound-webhook-secret',
      ),
      ...buildResendStubEnvironment(baseUrl),
      NEXT_PUBLIC_UMES_DEVTOOLS: 'true',
      CI: 'true',
      TENANT_DATA_ENCRYPTION_FALLBACK_KEY: encryptionKeys.tenantEncryptionKey,
      OM_CLI_QUIET: '1',
      MERCATO_QUIET: '1',
      QUEUE_BASE_DIR: queueBaseDir,
      [PRIVATE_ATTACHMENTS_PARTITION_ENV_KEY]:
        process.env[PRIVATE_ATTACHMENTS_PARTITION_ENV_KEY] ?? privateAttachmentsRoot,
      NODE_NO_WARNINGS: '1',
      PW_CAPTURE_SCREENSHOTS: captureScreenshots ? '1' : '0',
    }),
    encryptionKeys,
  )
}

function resolvePrivateAttachmentsRootForQueueBaseDir(queueBaseDir: string): string {
  const resolvedQueueBaseDir = path.resolve(queueBaseDir)
  const queueParent = path.dirname(resolvedQueueBaseDir)
  if (path.basename(resolvedQueueBaseDir) === 'queue' && path.basename(queueParent) === '.mercato') {
    const queueAppDirectory = path.dirname(queueParent)
    if (isLikelyNextAppDirectory(queueAppDirectory)) {
      return path.join(queueAppDirectory, 'storage', 'attachments', 'privateAttachments')
    }
  }
  return EPHEMERAL_PRIVATE_ATTACHMENTS_ROOT
}

export async function tryReuseExistingEnvironment(options: EphemeralRuntimeOptions): Promise<EphemeralEnvironmentHandle | null> {
  const log = options.log ?? console.log
  const state = await readEphemeralEnvironmentState()
  if (!state) {
    return null
  }

  if (options.requiredExistingSource && state.source !== options.requiredExistingSource) {
    log(
      `[${options.logPrefix}] Existing ephemeral environment source "${state.source}" does not match required "${options.requiredExistingSource}".`,
    )
    return null
  }

  const storedEncryptionKeys = resolveStoredEphemeralEncryptionKeys(state)
  if (!storedEncryptionKeys) {
    log(
      `[${options.logPrefix}] Found stale ephemeral state without valid encryption keys. Clearing ${EPHEMERAL_ENV_FILE_PATH}.`,
    )
    await clearEphemeralEnvironmentState()
    return null
  }

  if (!state.superadminPassword) {
    return null
  }

  const unavailable = await isEnvironmentUnavailable(state.baseUrl)
  if (unavailable) {
    log(`[${options.logPrefix}] Found stale ephemeral state. Clearing ${EPHEMERAL_ENV_FILE_PATH}.`)
    await clearEphemeralEnvironmentState()
    return null
  }

  const cacheTtlSeconds = resolveBuildCacheTtlSeconds(options.logPrefix)
  const startedAtMs = Date.parse(state.startedAt)
  if (Number.isFinite(startedAtMs)) {
    const environmentAgeSeconds = Math.floor((Date.now() - startedAtMs) / 1000)
    if (environmentAgeSeconds > cacheTtlSeconds) {
      log(
        `[${options.logPrefix}] Existing ephemeral environment is ${environmentAgeSeconds}s old, exceeding ${BUILD_CACHE_TTL_ENV_VAR}=${cacheTtlSeconds}s. Rebuilding.`,
      )
      await clearEphemeralEnvironmentState()
      return null
    }

    const sourceChangedSinceStart = await hasBuildInputChangesSince(startedAtMs)
    if (sourceChangedSinceStart) {
      log(
        `[${options.logPrefix}] Source files changed since the current ephemeral environment started. Rebuilding.`,
      )
      await clearEphemeralEnvironmentState()
      return null
    }
  }

  const serverCacheEnabled = parseBooleanWithDefault(state.crudApiCache, false)
  const requestedCacheEnabled = parseBooleanWithDefault(process.env.ENABLE_CRUD_API_CACHE ?? 'true', false)
  if (serverCacheEnabled !== requestedCacheEnabled) {
    throw new Error('The running integration server uses a different ENABLE_CRUD_API_CACHE setting. Stop it before starting a new environment.')
  }

  if (options.captureScreenshots !== state.captureScreenshots) {
    log(
      `[${options.logPrefix}] Reusing screenshot capture setting from ${EPHEMERAL_ENV_FILE_PATH}: ${state.captureScreenshots ? 'enabled' : 'disabled'}.`,
    )
  }
  log(`[${options.logPrefix}] Reusing existing ephemeral environment at ${state.baseUrl}.`)
  return {
    baseUrl: state.baseUrl,
    port: state.port,
    databaseUrl: state.databaseUrl,
    commandEnvironment: buildReusableEnvironment(
      state.baseUrl,
      state.databaseUrl,
      state.queueBaseDir,
      state.captureScreenshots,
      state.superadminPassword,
      storedEncryptionKeys,
      state.jwtSecret,
      state.authTokenSecret,
    ),
    ownedByCurrentProcess: false,
    stop: async () => {},
  }
}

export async function waitForApplicationReadiness(
  baseUrl: string,
  appProcess: CapturedOutputProcess,
  options: { timeoutMs: number; intervalMs?: number; stabilizationMs?: number },
): Promise<void> {
  const startTimestamp = Date.now()
  const intervalMs = options.intervalMs ?? APP_READY_INTERVAL_MS
  const readinessStabilizationMs = options.stabilizationMs ?? 600
  let lastProbe: ApplicationReadinessProbeResult | null = null

  // Wrap process exit into a single never-rejecting promise so we can race it without piling up
  // rejection handlers or losing the exit code across loop iterations.
  let exitCode: number | null = null
  const exitSignal = getProcessExitPromise(appProcess).then(
    (code) => {
      exitCode = code ?? null
      return { exited: true as const }
    },
    () => {
      exitCode = null
      return { exited: true as const }
    },
  )
  const exitError = () => {
    const capturedOutput = appProcess.readCapturedOutput?.().trim()
    const capturedOutputTail = capturedOutput
      ? `\nCaptured output:\n${capturedOutput.split('\n').slice(-20).join('\n')}`
      : ''
    return new Error(
      `Application process exited before readiness check (exit ${exitCode ?? 'unknown'})${capturedOutputTail}`,
    )
  }

  while (Date.now() - startTimestamp < options.timeoutMs) {
    // Run one probe cycle to completion before starting the next. Overlapping cycles (the previous
    // race-against-a-1s-tick design) abandoned slow probes without cancelling them, so every second
    // a fresh /api/auth/login attempt piled onto the most expensive endpoint — amplifying the very
    // contention that delays readiness when 15 ephemeral shards boot in parallel. Each fetch is
    // independently bounded by fetchWithTimeout, so a stuck connection cannot stall the cycle.
    const cycle = await Promise.race([
      probeApplicationReadiness(baseUrl).then((probe) => ({ probe })),
      exitSignal,
    ])

    if ('exited' in cycle) {
      throw exitError()
    }

    lastProbe = cycle.probe
    if (cycle.probe.ready) {
      const processExited = await Promise.race([
        exitSignal.then(() => true),
        delay(readinessStabilizationMs).then(() => false),
      ])
      if (processExited) {
        throw new Error('Application process exited immediately after readiness probe.')
      }
      return
    }

    const remainingMs = options.timeoutMs - (Date.now() - startTimestamp)
    if (remainingMs <= 0) break
    const waited = await Promise.race([
      exitSignal,
      delay(Math.min(intervalMs, remainingMs)).then(() => null),
    ])
    if (waited && 'exited' in waited) {
      throw exitError()
    }
  }

  const lastFrontendDetail = lastProbe?.frontend.detail ?? 'GET /login was never observed'
  const lastBackendDetail = lastProbe?.backend.detail ?? 'POST /api/auth/login was never observed'
  const lastAuthenticatedDetail = lastProbe?.authenticated.detail ?? 'Authenticated API probe was never observed'
  const lastBackendBrowserAuthDetail = lastProbe?.backendBrowserAuth.detail ?? 'Backend browser auth probe was never observed'
  throw new Error(
    `Application did not become ready within ${options.timeoutMs / 1000} seconds. ` +
    `Last probe: ${lastFrontendDetail}; ${lastBackendDetail}; ${lastAuthenticatedDetail}; ${lastBackendBrowserAuthDetail}`,
  )
}

export function parseOptions(rawArgs: string[]): IntegrationOptions {
  let keep = false
  let filter: string | null = null
  let captureScreenshots: boolean | null = null
  let verbose = false
  let forceRebuild = false
  let reuseExisting = true
  let appOnly = false
  let help = false

  for (let index = 0; index < rawArgs.length; index += 1) {
    const argument = rawArgs[index]
    if (argument === '--keep') {
      keep = true
      continue
    }
    if (argument === '--app-only') {
      appOnly = true
      continue
    }
    if (argument === '--help' || argument === '-h') {
      help = true
      continue
    }
    if (argument === '--screenshots') {
      captureScreenshots = true
      continue
    }
    if (argument === '--no-screenshots') {
      captureScreenshots = false
      continue
    }
    if (argument === '--verbose') {
      verbose = true
      continue
    }
    if (argument === '--force-rebuild') {
      forceRebuild = true
      continue
    }
    if (argument === '--no-reuse-env') {
      reuseExisting = false
      continue
    }
    if (argument === '--filter') {
      const nextValue = rawArgs[index + 1]
      if (!nextValue || nextValue.startsWith('--')) {
        throw new Error('Missing value for --filter')
      }
      filter = nextValue
      index += 1
      continue
    }
    if (argument.startsWith('--filter=')) {
      const filterValue = argument.slice('--filter='.length).trim()
      if (!filterValue) {
        throw new Error('Missing value for --filter')
      }
      filter = filterValue
      continue
    }
    if (!argument.startsWith('--') && !filter) {
      filter = argument
      continue
    }
    if (argument.startsWith('--')) {
      throw new Error(`Unknown option: ${argument}`)
    }
  }

  const defaultCaptureScreenshots = process.env.CI !== 'true'
  return {
    keep,
    filter,
    captureScreenshots: captureScreenshots ?? defaultCaptureScreenshots,
    verbose,
    forceRebuild,
    reuseExisting,
    appOnly,
    help,
  }
}

function matchesPlaywrightFileFilter(relativePath: string, filter: string): boolean {
  let pattern: RegExp
  try {
    pattern = new RegExp(filter, 'i')
  } catch {
    return relativePath.toLowerCase().includes(filter.toLowerCase())
  }
  return pattern.test(relativePath)
}

export function resolveAppOwnedIntegrationSpecPaths(
  discoveredSpecs: ReadonlyArray<{ path: string }>,
  filter: string | null,
): string[] {
  const appOwned = discoveredSpecs
    .map((entry) => entry.path)
    .filter((specPath) => isAppOwnedIntegrationSpecPath(specPath))
  if (!filter) {
    return appOwned
  }
  const matching = appOwned.filter((specPath) => matchesPlaywrightFileFilter(specPath, filter))
  if (appOwned.length > 0 && matching.length === 0) {
    throw new Error(`No app-owned integration specs match filter "${filter}"`)
  }
  return matching
}

export function buildAppOnlyPlaywrightFileFilters(specPaths: readonly string[]): string[] {
  return specPaths.map((specPath) => `/${specPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`)
}

export function parseEphemeralAppOptions(rawArgs: string[]): EphemeralAppOptions {
  let verbose = false
  let captureScreenshots: boolean | null = null
  let forceRebuild = false
  let reuseExisting = true
  let detach = false
  let json = false
  let help = false

  for (const argument of rawArgs) {
    if (argument === '--verbose') {
      verbose = true
      continue
    }
    if (argument === '--screenshots') {
      captureScreenshots = true
      continue
    }
    if (argument === '--no-screenshots') {
      captureScreenshots = false
      continue
    }
    if (argument === '--force-rebuild') {
      forceRebuild = true
      continue
    }
    if (argument === '--no-reuse-env') {
      reuseExisting = false
      continue
    }
    if (argument === '--detach') {
      detach = true
      continue
    }
    if (argument === '--json') {
      json = true
      continue
    }
    if (argument === '-h' || argument === '--help') {
      help = true
      continue
    }
    throw new Error(`Unknown option: ${argument}`)
  }

  if (json && !detach && !help) {
    throw new Error('Option --json requires --detach.')
  }

  const defaultCaptureScreenshots = process.env.CI !== 'true'
  return {
    verbose,
    captureScreenshots: captureScreenshots ?? defaultCaptureScreenshots,
    forceRebuild,
    reuseExisting,
    detach,
    json,
    help,
  }
}

export function parseEphemeralStopOptions(rawArgs: string[]): EphemeralStopOptions {
  let json = false
  let help = false

  for (const argument of rawArgs) {
    if (argument === '--json') {
      json = true
      continue
    }
    if (argument === '-h' || argument === '--help') {
      help = true
      continue
    }
    throw new Error(`Unknown option: ${argument}`)
  }

  return { json, help }
}

export function buildDetachedOwnerArgs(options: Pick<EphemeralAppOptions, 'verbose' | 'captureScreenshots' | 'forceRebuild' | 'reuseExisting'>): string[] {
  const args: string[] = []
  if (options.verbose) {
    args.push('--verbose')
  }
  args.push(options.captureScreenshots ? '--screenshots' : '--no-screenshots')
  if (options.forceRebuild) {
    args.push('--force-rebuild')
  }
  if (!options.reuseExisting) {
    args.push('--no-reuse-env')
  }
  return args
}

export function formatDetachedEphemeralResult(
  result: DetachedEphemeralResult,
  options: { json?: boolean } = {},
): string {
  if (options.json) {
    return JSON.stringify(result, null, 2)
  }
  return [
    `status=${result.status}`,
    `baseUrl=${result.baseUrl}`,
    `reused=${result.reused}`,
    `pid=${result.pid ?? ''}`,
    `logPath=${result.logPath ?? ''}`,
    `statePath=${result.statePath}`,
  ].join('\n')
}

export function formatStopEphemeralResult(
  result: StopEphemeralResult,
  options: { json?: boolean } = {},
): string {
  if (options.json) {
    return JSON.stringify(result, null, 2)
  }
  return [
    `status=${result.status}`,
    `pid=${result.pid ?? ''}`,
    `baseUrl=${result.baseUrl ?? ''}`,
    `statePath=${result.statePath}`,
  ].join('\n')
}

export function parseInteractiveIntegrationOptions(rawArgs: string[]): InteractiveIntegrationOptions {
  let verbose = false
  let captureScreenshots: boolean | null = null
  let workers: number | null = null
  let retries: number | null = null
  let forceRebuild = false
  let reuseExisting = true

  for (let index = 0; index < rawArgs.length; index += 1) {
    const argument = rawArgs[index]
    if (argument === '--verbose') {
      verbose = true
      continue
    }
    if (argument === '--screenshots') {
      captureScreenshots = true
      continue
    }
    if (argument === '--no-screenshots') {
      captureScreenshots = false
      continue
    }
    if (argument === '--force-rebuild') {
      forceRebuild = true
      continue
    }
    if (argument === '--no-reuse-env') {
      reuseExisting = false
      continue
    }
    if (argument === '--workers') {
      const value = rawArgs[index + 1]
      if (!value || value.startsWith('--')) {
        throw new Error('Missing value for --workers')
      }
      const parsed = Number.parseInt(value, 10)
      if (!Number.isFinite(parsed) || parsed < 1) {
        throw new Error(`Invalid --workers value: ${value}`)
      }
      workers = parsed
      index += 1
      continue
    }
    if (argument.startsWith('--workers=')) {
      const value = argument.slice('--workers='.length)
      const parsed = Number.parseInt(value, 10)
      if (!Number.isFinite(parsed) || parsed < 1) {
        throw new Error(`Invalid --workers value: ${value}`)
      }
      workers = parsed
      continue
    }
    if (argument === '--retries') {
      const value = rawArgs[index + 1]
      if (!value || value.startsWith('--')) {
        throw new Error('Missing value for --retries')
      }
      const parsed = Number.parseInt(value, 10)
      if (!Number.isFinite(parsed) || parsed < 0) {
        throw new Error(`Invalid --retries value: ${value}`)
      }
      retries = parsed
      index += 1
      continue
    }
    if (argument.startsWith('--retries=')) {
      const value = argument.slice('--retries='.length)
      const parsed = Number.parseInt(value, 10)
      if (!Number.isFinite(parsed) || parsed < 0) {
        throw new Error(`Invalid --retries value: ${value}`)
      }
      retries = parsed
      continue
    }
    throw new Error(`Unknown option: ${argument}`)
  }

  const defaultCaptureScreenshots = process.env.CI !== 'true'
  return {
    verbose,
    captureScreenshots: captureScreenshots ?? defaultCaptureScreenshots,
    workers,
    retries,
    forceRebuild,
    reuseExisting,
  }
}

export function parseIntegrationCoverageOptions(rawArgs: string[]): IntegrationCoverageOptions {
  let filter: string | null = null
  let captureScreenshots: boolean | null = null
  let verbose = false
  let workers: number | null = null
  let retries: number | null = null
  let shard: string | null = null
  let json = false
  let keepRawV8 = false
  let forceRebuild = false
  let reuseExisting = true

  for (let index = 0; index < rawArgs.length; index += 1) {
    const argument = rawArgs[index]
    if (argument === '--filter') {
      const nextValue = rawArgs[index + 1]
      if (!nextValue || nextValue.startsWith('--')) {
        throw new Error('Missing value for --filter')
      }
      filter = nextValue
      index += 1
      continue
    }
    if (argument.startsWith('--filter=')) {
      const filterValue = argument.slice('--filter='.length).trim()
      if (!filterValue) {
        throw new Error('Missing value for --filter')
      }
      filter = filterValue
      continue
    }
    if (!argument.startsWith('--') && !filter) {
      filter = argument
      continue
    }
    if (argument === '--verbose') {
      verbose = true
      continue
    }
    if (argument === '--screenshots') {
      captureScreenshots = true
      continue
    }
    if (argument === '--no-screenshots') {
      captureScreenshots = false
      continue
    }
    if (argument === '--workers') {
      const value = rawArgs[index + 1]
      if (!value || value.startsWith('--')) {
        throw new Error('Missing value for --workers')
      }
      const parsed = Number.parseInt(value, 10)
      if (!Number.isFinite(parsed) || parsed < 1) {
        throw new Error(`Invalid --workers value: ${value}`)
      }
      workers = parsed
      index += 1
      continue
    }
    if (argument.startsWith('--workers=')) {
      const value = argument.slice('--workers='.length)
      const parsed = Number.parseInt(value, 10)
      if (!Number.isFinite(parsed) || parsed < 1) {
        throw new Error(`Invalid --workers value: ${value}`)
      }
      workers = parsed
      continue
    }
    if (argument === '--retries') {
      const value = rawArgs[index + 1]
      if (!value || value.startsWith('--')) {
        throw new Error('Missing value for --retries')
      }
      const parsed = Number.parseInt(value, 10)
      if (!Number.isFinite(parsed) || parsed < 0) {
        throw new Error(`Invalid --retries value: ${value}`)
      }
      retries = parsed
      index += 1
      continue
    }
    if (argument.startsWith('--retries=')) {
      const value = argument.slice('--retries='.length)
      const parsed = Number.parseInt(value, 10)
      if (!Number.isFinite(parsed) || parsed < 0) {
        throw new Error(`Invalid --retries value: ${value}`)
      }
      retries = parsed
      continue
    }
    if (argument === '--shard') {
      const value = rawArgs[index + 1]
      if (!value || value.startsWith('--')) {
        throw new Error('Missing value for --shard')
      }
      if (!/^\d+\/\d+$/.test(value)) {
        throw new Error(`Invalid --shard value: ${value}. Expected format: N/M`)
      }
      shard = value
      index += 1
      continue
    }
    if (argument.startsWith('--shard=')) {
      const value = argument.slice('--shard='.length)
      if (!/^\d+\/\d+$/.test(value)) {
        throw new Error(`Invalid --shard value: ${value}. Expected format: N/M`)
      }
      shard = value
      continue
    }
    if (argument === '--json') {
      json = true
      continue
    }
    if (argument === '--keep-raw-v8') {
      keepRawV8 = true
      continue
    }
    if (argument === '--force-rebuild') {
      forceRebuild = true
      continue
    }
    if (argument === '--no-reuse-env') {
      reuseExisting = false
      continue
    }
    throw new Error(`Unknown option: ${argument}`)
  }

  const defaultCaptureScreenshots = process.env.CI !== 'true'
  return {
    filter,
    captureScreenshots: captureScreenshots ?? defaultCaptureScreenshots,
    verbose,
    workers,
    retries,
    shard,
    json,
    keepRawV8,
    forceRebuild,
    reuseExisting,
  }
}

function parseIntegrationSpecCoverageOptions(rawArgs: string[]): IntegrationSpecCoverageOptions {
  let json = false
  let strict = false
  for (const argument of rawArgs) {
    if (argument === '--json') {
      json = true
      continue
    }
    if (argument === '--strict') {
      strict = true
      continue
    }
    throw new Error(`Unknown option: ${argument}`)
  }
  return { json, strict }
}

function normalizePath(filePath: string): string {
  return filePath.split(path.sep).join('/')
}

async function discoverIntegrationSpecFiles(): Promise<DiscoveredIntegrationSpecFile[]> {
  return discoverIntegrationSpecFilesShared(projectRootDirectory, LEGACY_INTEGRATION_TEST_ROOT)
}

export type PlaywrightSpecLister = (environment: NodeJS.ProcessEnv, fileFilters: readonly string[]) => Promise<string[]>

export type PlaywrightConfigSelectionLister = (environment: NodeJS.ProcessEnv) => Promise<string[] | null>

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function parsePlaywrightListedSpecPaths(report: unknown, projectRoot: string): string[] {
  if (!isRecord(report) || !Array.isArray(report.suites)) {
    throw new Error('[internal] Playwright --list report has no suites')
  }
  const rootDir = isRecord(report.config) && typeof report.config.rootDir === 'string'
    ? report.config.rootDir
    : projectRoot
  const listed = new Set<string>()
  for (const suite of report.suites) {
    if (!isRecord(suite) || typeof suite.file !== 'string' || suite.file.length === 0) continue
    listed.add(normalizePath(path.relative(projectRoot, path.resolve(rootDir, suite.file))))
  }
  return Array.from(listed).sort((left, right) => left.localeCompare(right))
}

function runQuietNpxCommand(args: string[], environment: NodeJS.ProcessEnv, cwd: string): Promise<void> {
  const binary = process.platform === 'win32' ? 'npx.cmd' : 'npx'
  return new Promise((resolve, reject) => {
    const resolvedSpawn = resolveSpawnCommand(binary, args)
    const command = spawn(resolvedSpawn.command, resolvedSpawn.args, {
      cwd,
      env: environment,
      stdio: ['ignore', 'ignore', 'pipe'],
      ...resolvedSpawn.spawnOptions,
    })
    let stderr = ''
    command.stderr?.on('data', (chunk: Buffer | string) => {
      stderr += chunk.toString()
    })
    command.on('error', reject)
    command.on('exit', (code) => {
      if (code === 0) {
        resolve()
        return
      }
      reject(new Error(`Command failed: npx ${args.join(' ')} (exit ${code ?? 'unknown'})\n${stderr.trim()}`))
    })
  })
}

export function parseDiscoverySelectionReport(report: unknown, projectRoot: string): string[] {
  if (!isRecord(report) || !Array.isArray(report.paths)) {
    throw new Error('[internal] Integration discovery selection report has no paths')
  }
  const reportRoot = typeof report.projectRoot === 'string' ? report.projectRoot : projectRoot
  const selected = new Set<string>()
  for (const entry of report.paths) {
    if (typeof entry !== 'string' || entry.length === 0) continue
    selected.add(normalizePath(path.relative(projectRoot, path.resolve(reportRoot, entry))))
  }
  return Array.from(selected).sort((left, right) => left.localeCompare(right))
}

export type PlaywrightListTarget = {
  projectRoot: string
  configPath: string
}

const DEFAULT_PLAYWRIGHT_LIST_TARGET: PlaywrightListTarget = {
  projectRoot: projectRootDirectory,
  configPath: PLAYWRIGHT_INTEGRATION_CONFIG_PATH,
}

const PLAYWRIGHT_NO_SPEC_FILE_FILTER = '/__om_app_only_preflight_no_spec__$'

async function runPlaywrightList<T>(
  environment: NodeJS.ProcessEnv,
  fileFilters: readonly string[],
  target: PlaywrightListTarget,
  readResult: (files: { listFile: string; selectionFile: string }) => Promise<T>,
): Promise<T> {
  const outputDirectory = await mkdtemp(path.join(os.tmpdir(), 'om-integration-list-'))
  const files = {
    listFile: path.join(outputDirectory, 'list.json'),
    selectionFile: path.join(outputDirectory, 'selection.json'),
  }
  try {
    await runQuietNpxCommand(
      ['playwright', 'test', '--config', target.configPath, '--list', '--reporter=json', '--pass-with-no-tests', ...fileFilters],
      {
        ...environment,
        PLAYWRIGHT_JSON_OUTPUT_FILE: files.listFile,
        [DISCOVERY_SELECTION_REPORT_INTEGRATION_ENV_VAR]: files.selectionFile,
      },
      target.projectRoot,
    )
    return await readResult(files)
  } finally {
    await rm(outputDirectory, { recursive: true, force: true }).catch(() => undefined)
  }
}

export function listPlaywrightSelectedSpecPaths(
  environment: NodeJS.ProcessEnv,
  fileFilters: readonly string[] = [],
  target: PlaywrightListTarget = DEFAULT_PLAYWRIGHT_LIST_TARGET,
): Promise<string[]> {
  return runPlaywrightList(environment, fileFilters, target, async ({ listFile }) =>
    parsePlaywrightListedSpecPaths(JSON.parse(await readFile(listFile, 'utf8')), target.projectRoot),
  )
}

export function listPlaywrightConfigSelectedSpecPaths(
  environment: NodeJS.ProcessEnv,
  target: PlaywrightListTarget = DEFAULT_PLAYWRIGHT_LIST_TARGET,
): Promise<string[] | null> {
  return runPlaywrightList(environment, [PLAYWRIGHT_NO_SPEC_FILE_FILTER], target, async ({ selectionFile }) =>
    existsSync(selectionFile)
      ? parseDiscoverySelectionReport(JSON.parse(await readFile(selectionFile, 'utf8')), target.projectRoot)
      : null,
  )
}

function buildAppOnlyEnvironment(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...environment, [APP_ONLY_INTEGRATION_ENV_VAR]: '1' }
}

export async function listAppOwnedIntegrationSpecCandidates(
  listConfigSelection: PlaywrightConfigSelectionLister = listPlaywrightConfigSelectedSpecPaths,
): Promise<Array<{ path: string }> | null> {
  const environment = { ...buildAppOnlyEnvironment(process.env), [SKIP_METADATA_FILTERS_INTEGRATION_ENV_VAR]: '1' }
  const selected = await listConfigSelection(environment)
  return selected ? selected.map((specPath) => ({ path: specPath })) : null
}

export type AppOnlySuiteRun = {
  fileFilters: string[]
  commandEnvironment: NodeJS.ProcessEnv
}

export async function resolveAppOnlySuiteRun(
  appOnlySpecPaths: readonly string[] | null,
  environment: Pick<EphemeralEnvironmentHandle, 'commandEnvironment'>,
  listSpecs: PlaywrightSpecLister = listPlaywrightSelectedSpecPaths,
  filter: string | null = null,
): Promise<AppOnlySuiteRun | null> {
  const commandEnvironment = buildAppOnlyEnvironment(environment.commandEnvironment)
  const fileFilters = appOnlySpecPaths ? buildAppOnlyPlaywrightFileFilters(appOnlySpecPaths) : filter ? [filter] : []
  const listed = await listSpecs(commandEnvironment, fileFilters)
  const runnable = new Set(listed)
  const selected = appOnlySpecPaths
    ? appOnlySpecPaths.filter((specPath) => runnable.has(specPath))
    : resolveAppOwnedIntegrationSpecPaths(listed.map((specPath) => ({ path: specPath })), null)
  if (selected.length === 0) {
    if (!appOnlySpecPaths && filter) {
      throw new Error(`No app-owned integration specs match filter "${filter}"`)
    }
    return null
  }
  return { fileFilters: buildAppOnlyPlaywrightFileFilters(selected), commandEnvironment }
}

async function extractSpecDescription(relativePath: string): Promise<string> {
  const absolutePath = path.join(projectRootDirectory, relativePath)
  try {
    const source = await readFile(absolutePath, 'utf8')
    const describeTitleMatch = source.match(/test\.describe\(\s*['"`]([^'"`]+)['"`]/)
    if (describeTitleMatch?.[1]) {
      return describeTitleMatch[1].trim()
    }
    const testCaseTitleMatch = source.match(/TC-[A-Z]+-\d+\s*:\s*([^\n*]+)/)
    if (testCaseTitleMatch?.[1]) {
      return testCaseTitleMatch[1].trim()
    }
  } catch {
    return path.basename(relativePath, '.spec.ts')
  }
  return path.basename(relativePath, '.spec.ts')
}

async function listIntegrationSpecFiles(): Promise<IntegrationSpecTarget[]> {
  const discoveredSpecs = await discoverIntegrationSpecFiles()
  const sortedFiles = discoveredSpecs.map((entry) => entry.path)
  const targets = await Promise.all(
    sortedFiles.map(async (filePath) => ({
      path: filePath,
      description: await extractSpecDescription(filePath),
    })),
  )
  return targets
}

async function collectFilesByExtension(
  directoryPath: string,
  extension: string,
  rootPath: string,
): Promise<string[]> {
  let entries
  try {
    entries = await readdir(directoryPath, { withFileTypes: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return []
    }
    throw error
  }
  const collected: string[] = []
  for (const entry of entries) {
    const absolutePath = path.join(directoryPath, entry.name)
    if (entry.isDirectory()) {
      const nestedFiles = await collectFilesByExtension(absolutePath, extension, rootPath)
      collected.push(...nestedFiles)
      continue
    }
    if (!entry.isFile() || !entry.name.endsWith(extension)) {
      continue
    }
    const relativePath = path.relative(rootPath, absolutePath)
    collected.push(normalizePath(relativePath))
  }
  return collected
}

function extractTestCaseId(value: string): string | null {
  const match = value.match(/TC-([A-Z]+)-(\d{3})/i)
  if (!match) {
    return null
  }
  const category = match[1]?.toUpperCase()
  const sequence = match[2]
  if (!category || !sequence) {
    return null
  }
  return `TC-${category}-${sequence}`
}

function findFolderSegmentFromPath(relativePath: string): string {
  const normalized = normalizePath(relativePath)
  const marker = `${normalizePath(path.relative(projectRootDirectory, LEGACY_INTEGRATION_TEST_ROOT))}/`
  const markerIndex = normalized.indexOf(marker)
  if (markerIndex === -1) {
    return ''
  }
  const trailing = normalized.slice(markerIndex + marker.length)
  return trailing.split('/')[0] ?? ''
}

function extractCategoryCodeFromCaseId(caseId: string): string | null {
  const match = caseId.match(/^TC-([A-Z]+)-\d{3}$/)
  return match?.[1] ?? null
}

function computePercent(numerator: number, denominator: number): number {
  if (denominator <= 0) {
    return 100
  }
  return Math.round((numerator / denominator) * 10000) / 100
}

function formatPercent(value: number | null): string {
  if (value === null) {
    return 'n/a'
  }
  return `${value.toFixed(2)}%`
}

export async function runIntegrationSpecCoverageReport(rawArgs: string[]): Promise<void> {
  const options = parseIntegrationSpecCoverageOptions(rawArgs)
  const scenarioRoot = path.join(projectRootDirectory, '.ai', 'qa', 'scenarios')
  const testFiles = (await discoverIntegrationSpecFiles()).map((entry) => entry.path)
  const scenarioFiles = await collectFilesByExtension(scenarioRoot, '.md', projectRootDirectory)
  const testRunSummary = await readIntegrationTestRunSummary()

  const testCaseIds = new Set<string>()
  const scenarioCaseIds = new Set<string>()
  const testsByFolder = new Map<string, number>()

  for (const testFile of testFiles) {
    const caseId = extractTestCaseId(path.basename(testFile))
    const categoryCode = caseId ? extractCategoryCodeFromCaseId(caseId) : null
    if (caseId) {
      testCaseIds.add(caseId)
    }
    const folder = categoryCode
      ? Object.entries(FOLDER_TO_CATEGORY_CODE).find(([, mappedCategoryCode]) => mappedCategoryCode === categoryCode)?.[0]
      : findFolderSegmentFromPath(testFile)
    if (folder) {
      testsByFolder.set(folder, (testsByFolder.get(folder) ?? 0) + 1)
    }
  }

  for (const scenarioFile of scenarioFiles) {
    const caseId = extractTestCaseId(path.basename(scenarioFile))
    if (caseId) {
      scenarioCaseIds.add(caseId)
    }
  }

  const coveredScenarioIds = Array.from(scenarioCaseIds).filter((id) => testCaseIds.has(id))
  const uncoveredScenarioIds = Array.from(scenarioCaseIds)
    .filter((id) => !testCaseIds.has(id))
    .sort((left, right) => left.localeCompare(right))
  const testsWithoutScenarioIds = Array.from(testCaseIds)
    .filter((id) => !scenarioCaseIds.has(id))
    .sort((left, right) => left.localeCompare(right))

  const categories = new Set<string>()
  for (const scenarioId of scenarioCaseIds) {
    const category = extractCategoryCodeFromCaseId(scenarioId)
    if (category) {
      categories.add(category)
    }
  }
  for (const testId of testCaseIds) {
    const category = extractCategoryCodeFromCaseId(testId)
    if (category) {
      categories.add(category)
    }
  }

  const categoryRows = Array.from(categories)
    .sort((left, right) => left.localeCompare(right))
    .map((categoryCode) => {
      const scenarioCount = Array.from(scenarioCaseIds).filter((id) => id.startsWith(`TC-${categoryCode}-`)).length
      const coveredScenarioCount = coveredScenarioIds.filter((id) => id.startsWith(`TC-${categoryCode}-`)).length
      const testCount = Array.from(testCaseIds).filter((id) => id.startsWith(`TC-${categoryCode}-`)).length
      const coveragePercent = scenarioCount > 0 ? computePercent(coveredScenarioCount, scenarioCount) : null
      return {
        code: categoryCode,
        scenarioCount,
        coveredScenarioCount,
        testCount,
        coveragePercent,
      }
    })

  const presentRequiredFolders = EXPECTED_TEST_FOLDERS.filter((folder) => (testsByFolder.get(folder) ?? 0) > 0)
  const missingRequiredFolders = EXPECTED_TEST_FOLDERS.filter((folder) => (testsByFolder.get(folder) ?? 0) === 0)
  const coveragePercent = computePercent(coveredScenarioIds.length, scenarioCaseIds.size)

  const report: IntegrationCoverageReport = {
    generatedAt: new Date().toISOString(),
    testRun: testRunSummary,
    scenarios: {
      total: scenarioCaseIds.size,
      covered: coveredScenarioIds.length,
      uncovered: uncoveredScenarioIds.length,
      coveragePercent,
    },
    tests: {
      total: testCaseIds.size,
      withScenario: testCaseIds.size - testsWithoutScenarioIds.length,
      withoutScenario: testsWithoutScenarioIds.length,
    },
    categories: categoryRows,
    requiredTestFolders: {
      present: presentRequiredFolders,
      missing: missingRequiredFolders,
    },
    uncoveredScenarioIds,
    testsWithoutScenarioIds,
  }

  if (options.json) {
    console.log(JSON.stringify(report, null, 2))
  } else {
    console.log('[coverage] Integration test coverage report')
    console.log(`[coverage] Generated at: ${report.generatedAt}`)
    logIntegrationTestRunSummary(report.testRun)
    console.log(
      `[coverage] Scenario coverage: ${report.scenarios.covered}/${report.scenarios.total} (${formatPercent(report.scenarios.coveragePercent)})`,
    )
    console.log(`[coverage] Tests discovered: ${report.tests.total}`)
    console.log(`[coverage] Tests linked to scenarios: ${report.tests.withScenario}`)
    console.log(`[coverage] Tests without scenarios: ${report.tests.withoutScenario}`)
    console.log(
      `[coverage] Required folders with tests: ${report.requiredTestFolders.present.length}/${EXPECTED_TEST_FOLDERS.length} (${report.requiredTestFolders.present.join(', ') || '-'})`,
    )
    if (report.requiredTestFolders.missing.length > 0) {
      console.log(`[coverage] Missing required folders: ${report.requiredTestFolders.missing.join(', ')}`)
    }
    console.log('[coverage] Category breakdown:')
    for (const category of report.categories) {
      const folder = Object.entries(FOLDER_TO_CATEGORY_CODE).find(([, code]) => code === category.code)?.[0]
      const folderLabel = folder ? ` (${folder})` : ''
      console.log(
        `  - ${category.code}${folderLabel}: scenarios ${category.coveredScenarioCount}/${category.scenarioCount}, tests ${category.testCount}, coverage ${formatPercent(category.coveragePercent)}`,
      )
    }
    if (report.uncoveredScenarioIds.length > 0) {
      console.log('[coverage] Missing test implementations for scenarios:')
      for (const scenarioId of report.uncoveredScenarioIds) {
        console.log(`  - ${scenarioId}`)
      }
    }
    if (report.testsWithoutScenarioIds.length > 0) {
      console.log('[coverage] Tests without matching scenario files:')
      for (const testId of report.testsWithoutScenarioIds) {
        console.log(`  - ${testId}`)
      }
    }
    logIntegrationTestRunOneLineSummary(report.testRun)
  }

  if (options.strict && (report.uncoveredScenarioIds.length > 0 || report.requiredTestFolders.missing.length > 0)) {
    throw new Error(
      `Coverage check failed in strict mode: uncovered scenarios=${report.uncoveredScenarioIds.length}, missing required folders=${report.requiredTestFolders.missing.length}`,
    )
  }
}

async function resetDirectory(directoryPath: string): Promise<void> {
  await rm(directoryPath, { recursive: true, force: true })
  await mkdir(directoryPath, { recursive: true })
}

function getCoveragePaths(): { rawDirectory: string; reportDirectory: string } {
  const rawDirectory = path.join(projectRootDirectory, '.ai', 'qa', 'test-results', 'coverage', 'raw-v8')
  const reportDirectory = path.join(projectRootDirectory, '.ai', 'qa', 'test-results', 'coverage', 'code')
  return { rawDirectory, reportDirectory }
}

// Enabling optional heavy module suites (e.g. Enterprise Agents + Marketing Automation) expands
// Next.js's JS TypeScript 6.0 check past apps/mercato/scripts/build-next.mjs's 8 GB default heap
// (~9.2 GB peak observed). Raise OM_BUILD_NODE_OPTIONS only when those opt-in flags are active and
// the caller did not specify a custom heap bound.
const OPT_IN_MODULES_APP_BUILD_HEAP_OPTION = '--max-old-space-size=12288'

export function buildEphemeralAppBuildEnvironment(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (environment.OM_BUILD_NODE_OPTIONS?.trim()) {
    return environment
  }
  const hasOptInHeavyModules =
    parseBooleanToken(environment.OM_ENABLE_ENTERPRISE_MODULES_AGENTS) === true ||
    parseBooleanToken(environment.OM_ENABLE_MARKETING_AUTOMATION) === true
  if (!hasOptInHeavyModules) {
    return environment
  }
  return {
    ...environment,
    OM_BUILD_NODE_OPTIONS: OPT_IN_MODULES_APP_BUILD_HEAP_OPTION,
  }
}

// `c8 report` holds every process's raw V8 coverage in memory at once, and each extra app server a
// spec starts adds about 200 MB. Shard 15 now exceeds 8 GB on GitHub Actions.
const COVERAGE_REPORT_HEAP_OPTION = '--max-old-space-size=8192'
const GITHUB_COVERAGE_REPORT_HEAP_OPTION = '--max-old-space-size=12288'

export function buildCoverageReportEnvironment(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const heapOption = environment.GITHUB_ACTIONS === 'true'
    ? GITHUB_COVERAGE_REPORT_HEAP_OPTION
    : COVERAGE_REPORT_HEAP_OPTION
  return {
    ...environment,
    NODE_OPTIONS: [environment.NODE_OPTIONS, heapOption].filter(Boolean).join(' '),
  }
}

async function generateC8CoverageReport(environment: NodeJS.ProcessEnv, rawDirectory: string, reportDirectory: string): Promise<void> {
  const c8Args = [
    'c8',
    'report',
    '--temp-directory',
    rawDirectory,
    '--report-dir',
    reportDirectory,
    '--reporter',
    'text-summary',
    '--reporter',
    'json-summary',
    '--reporter',
    'lcov',
    '--reporter',
    'html',
    '--exclude-after-remap',
    '--exclude',
    '**/node_modules/**',
    '--exclude',
    '**/*.spec.ts',
    '--exclude',
    '.ai/**',
    '--exclude',
    'apps/docs/**',
    '--exclude',
    'packages/cli/**',
    '--exclude',
    'coverage/**',
  ]
  await runNpxCommand(c8Args, buildCoverageReportEnvironment(environment))
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function readOptionalNumber(record: Record<string, unknown>, key: string): number | null {
  const value = record[key]
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return null
  }
  return value
}

function readOptionalString(record: Record<string, unknown>, key: string): string | null {
  const value = record[key]
  return typeof value === 'string' ? value : null
}

async function readIntegrationTestRunSummary(): Promise<IntegrationTestRunSummary | null> {
  let resultsRaw: string
  try {
    resultsRaw = await readFile(PLAYWRIGHT_RESULTS_JSON_PATH, 'utf8')
  } catch {
    return null
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(resultsRaw)
  } catch {
    return null
  }

  if (!isObjectRecord(parsed)) {
    return null
  }
  const statsValue = parsed.stats
  if (!isObjectRecord(statsValue)) {
    return null
  }

  const passed = readOptionalNumber(statsValue, 'expected') ?? 0
  const failed = readOptionalNumber(statsValue, 'unexpected') ?? 0
  const flaky = readOptionalNumber(statsValue, 'flaky') ?? 0
  const skipped = readOptionalNumber(statsValue, 'skipped') ?? 0

  return {
    status: failed > 0 ? 'failed' : 'passed',
    total: passed + failed + flaky + skipped,
    passed,
    failed,
    flaky,
    skipped,
    durationMs: readOptionalNumber(statsValue, 'duration'),
    startTime: readOptionalString(statsValue, 'startTime'),
  }
}

function logIntegrationTestRunSummary(summary: IntegrationTestRunSummary | null): void {
  if (!summary) {
    console.log('[coverage] Integration test results: unavailable (.ai/qa/test-results/results.json missing or invalid)')
    return
  }
  console.log('[coverage] Integration test results:')
  console.log(`  status: ${summary.status}`)
  console.log(`  passed: ${summary.passed}`)
  console.log(`  failed: ${summary.failed}`)
  console.log(`  flaky: ${summary.flaky}`)
  console.log(`  skipped: ${summary.skipped}`)
  console.log(`  total: ${summary.total}`)
}

function logIntegrationTestRunOneLineSummary(summary: IntegrationTestRunSummary | null): void {
  if (!summary) {
    return
  }
  console.log(
    `[coverage] Test run summary: passed=${summary.passed}, failed=${summary.failed}, flaky=${summary.flaky}, skipped=${summary.skipped}, total=${summary.total}`,
  )
}

export async function runIntegrationCoverageReport(rawArgs: string[]): Promise<void> {
  const options = parseIntegrationCoverageOptions(rawArgs)
  const coveragePaths = getCoveragePaths()
  await resetDirectory(coveragePaths.rawDirectory)
  await resetDirectory(coveragePaths.reportDirectory)

  const startOptions: EphemeralRuntimeOptions = {
    verbose: options.verbose,
    captureScreenshots: options.captureScreenshots,
    forceRebuild: options.forceRebuild,
    reuseExisting: options.reuseExisting,
    logPrefix: 'coverage',
    environmentOverrides: {
      NODE_V8_COVERAGE: coveragePaths.rawDirectory,
    },
  }

  let testRunError: Error | null = null
  const runCoverageAttempt = async (environment: EphemeralEnvironmentHandle): Promise<Error | null> => {
    console.log('[coverage] Running Playwright integration suite with V8 coverage enabled...')
    console.log('[coverage] Ensuring Playwright Chromium is installed...')
    await runNpxCommand(['playwright', 'install', 'chromium'], environment.commandEnvironment)
    try {
      await runPlaywrightSelection(
        environment,
        options.filter,
        {
          verbose: options.verbose,
          captureScreenshots: options.captureScreenshots,
          workers: options.workers,
          retries: options.retries,
          shard: options.shard,
        },
      )
      return null
    } catch (error) {
      const coverageRunError = error instanceof Error ? error : new Error(String(error))
      if (isEnvironmentUnavailableError(coverageRunError)) {
        console.error('[coverage] Playwright output indicates connection loss to the ephemeral app during coverage run.')
      }
      console.error(`[coverage] Playwright run failed: ${coverageRunError.message}`)
      console.error('[coverage] Continuing to generate coverage report from collected V8 data...')
      return coverageRunError
    }
  }

  let environment = await startEphemeralEnvironment(startOptions)
  try {
    testRunError = await runCoverageAttempt(environment)
    if (testRunError && isEnvironmentUnavailableError(testRunError)) {
      console.log('[coverage] Rebuilding ephemeral environment and retrying coverage run once...')
      await environment.stop()
      environment = await startEphemeralEnvironment(startOptions)
      testRunError = await runCoverageAttempt(environment)
    }
  } finally {
    await environment.stop()
  }

  console.log('[coverage] Generating code coverage report...')
  let coverageReportError: Error | null = null
  try {
    await generateC8CoverageReport(environment.commandEnvironment, coveragePaths.rawDirectory, coveragePaths.reportDirectory)
  } catch (error) {
    coverageReportError = error instanceof Error ? error : new Error(String(error))
  }

  if (coverageReportError) {
    if (!options.keepRawV8) {
      await rm(coveragePaths.rawDirectory, { recursive: true, force: true })
    }
    throw coverageReportError
  }

  const summaryPath = path.join(coveragePaths.reportDirectory, 'coverage-summary.json')
  const summaryRaw = await readFile(summaryPath, 'utf8')
  const summary = JSON.parse(summaryRaw) as {
    total?: {
      lines?: { total?: number; covered?: number; pct?: number }
      statements?: { total?: number; covered?: number; pct?: number }
      functions?: { total?: number; covered?: number; pct?: number }
      branches?: { total?: number; covered?: number; pct?: number }
    }
  }
  const totals = summary.total ?? {}
  const testRunSummary = await readIntegrationTestRunSummary()
  const output = {
    generatedAt: new Date().toISOString(),
    reportDirectory: normalizePath(path.relative(projectRootDirectory, coveragePaths.reportDirectory)),
    rawCoverageDirectory: normalizePath(path.relative(projectRootDirectory, coveragePaths.rawDirectory)),
    testRun: testRunSummary,
    totals: {
      lines: totals.lines ?? null,
      statements: totals.statements ?? null,
      functions: totals.functions ?? null,
      branches: totals.branches ?? null,
    },
  }

  const linePct = output.totals.lines?.pct ?? 0
  const statementPct = output.totals.statements?.pct ?? 0
  const functionPct = output.totals.functions?.pct ?? 0
  const branchPct = output.totals.branches?.pct ?? 0
  const lineCovered = output.totals.lines?.covered ?? 0
  const lineTotal = output.totals.lines?.total ?? 0
  const statementCovered = output.totals.statements?.covered ?? 0
  const statementTotal = output.totals.statements?.total ?? 0
  const functionCovered = output.totals.functions?.covered ?? 0
  const functionTotal = output.totals.functions?.total ?? 0
  const branchCovered = output.totals.branches?.covered ?? 0
  const branchTotal = output.totals.branches?.total ?? 0

  if (!options.keepRawV8) {
    await rm(coveragePaths.rawDirectory, { recursive: true, force: true })
  }

  console.log('[coverage] Coverage totals:')
  console.log(`  lines: ${lineCovered}/${lineTotal} (${linePct}%)`)
  console.log(`  statements: ${statementCovered}/${statementTotal} (${statementPct}%)`)
  console.log(`  functions: ${functionCovered}/${functionTotal} (${functionPct}%)`)
  console.log(`  branches: ${branchCovered}/${branchTotal} (${branchPct}%)`)
  logIntegrationTestRunSummary(output.testRun)
  console.log(`[coverage] HTML report: ${output.reportDirectory}/index.html`)

  if (options.json) {
    console.log(JSON.stringify(output, null, 2))
    if (testRunError) {
      throw testRunError
    }
    return
  }

  console.log(`[coverage] Code coverage summary: lines=${linePct}%, statements=${statementPct}%, functions=${functionPct}%, branches=${branchPct}%`)
  logIntegrationTestRunOneLineSummary(output.testRun)
  console.log('[coverage] Use --json for machine-readable output or --keep-raw-v8 to keep raw process coverage files.')

  if (testRunError) {
    throw testRunError
  }
}

async function runPlaywrightSelection(
  environment: EphemeralEnvironmentHandle,
  selection: string | string[] | null,
  options: PlaywrightRunOptions,
): Promise<void> {
  const args = ['playwright', 'test', '--config', PLAYWRIGHT_INTEGRATION_CONFIG_PATH]
  if (options.workers !== null) {
    args.push('--workers', String(options.workers))
  }
  if (options.retries !== null) {
    args.push('--retries', String(options.retries))
  }
  if (options.shard) {
    args.push('--shard', options.shard)
  }
  if (Array.isArray(selection) && selection.length > 0) {
    args.push(...selection)
  } else if (typeof selection === 'string' && selection.length > 0) {
    args.push(selection)
  }
  await runNpxCommandWithOutputMonitoring(args, environment.commandEnvironment, {
    detectEnvironmentUnavailable: true,
    abortOnEnvironmentUnavailable: true,
    playwrightFailureHealthCheck: {
      baseUrl: environment.baseUrl,
    },
  })
}

type IntegrationTestRunResult = {
  retried: boolean
  error: Error | null
}

async function runIntegrationTestSuiteOnce(
  environment: EphemeralEnvironmentHandle,
  options: IntegrationSuiteOptions,
): Promise<void> {
  const testArgs = ['test:integration']
  let commandEnvironment = environment.commandEnvironment
  if (options.appOnly) {
    const appOnlyRun = await resolveAppOnlySuiteRun(
      options.appOnlySpecPaths,
      environment,
      listPlaywrightSelectedSpecPaths,
      options.filter,
    )
    if (!appOnlyRun) {
      console.log(`[integration] ${NO_RUNNABLE_APP_OWNED_INTEGRATION_SPECS_MESSAGE}.`)
      return
    }
    testArgs.push(...appOnlyRun.fileFilters)
    commandEnvironment = appOnlyRun.commandEnvironment
  } else if (options.filter) {
    testArgs.push(options.filter)
  }
  await runYarnCommandWithOutputMonitoring(testArgs, commandEnvironment, {
    detectEnvironmentUnavailable: true,
    abortOnEnvironmentUnavailable: true,
    playwrightFailureHealthCheck: {
      baseUrl: environment.baseUrl,
    },
  })
}

async function isEnvironmentUnavailable(baseUrl: string): Promise<boolean> {
  const readiness = await probeApplicationReadiness(baseUrl)
  return !readiness.ready
}

function isEnvironmentUnavailableError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false
  }
  return (error as IntegrationCommandError).environmentUnavailableFromOutput === true
}

function normalizeError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error))
}

async function runIntegrationTestAttempt(
  environment: EphemeralEnvironmentHandle,
  integrationOptions: IntegrationSuiteOptions,
  prepareTestEnvironment: (environment: EphemeralEnvironmentHandle) => Promise<void>,
): Promise<Error | null> {
  try {
    await prepareTestEnvironment(environment)
    await runIntegrationTestSuiteOnce(environment, integrationOptions)
    return null
  } catch (error) {
    return normalizeError(error)
  }
}

async function detectEnvironmentFailure(
  error: Error,
  baseUrl: string,
): Promise<{ unavailable: boolean; fromOutput: boolean }> {
  const fromOutput = isEnvironmentUnavailableError(error)
  if (fromOutput) {
    return { unavailable: true, fromOutput: true }
  }
  return {
    unavailable: await isEnvironmentUnavailable(baseUrl),
    fromOutput: false,
  }
}

async function runIntegrationTestSuiteWithRecovery(
  startOptions: Pick<EphemeralRuntimeOptions, 'verbose' | 'captureScreenshots' | 'forceRebuild' | 'reuseExisting'>,
  integrationOptions: IntegrationSuiteOptions,
  prepareTestEnvironment: (environment: EphemeralEnvironmentHandle) => Promise<void>,
): Promise<{
  environment: EphemeralEnvironmentHandle
  testRunResult: IntegrationTestRunResult
}> {
  let environment = await startEphemeralEnvironment({
    ...startOptions,
    logPrefix: 'integration',
  })

  const firstAttemptError = await runIntegrationTestAttempt(environment, integrationOptions, prepareTestEnvironment)
  if (!firstAttemptError) {
    return { environment, testRunResult: { retried: false, error: null } }
  }

  const failure = await detectEnvironmentFailure(firstAttemptError, environment.baseUrl)
  if (!failure.unavailable) {
    return { environment, testRunResult: { retried: false, error: firstAttemptError } }
  }

  if (failure.fromOutput) {
    console.error('[integration] Playwright output indicates connection loss to the app. Restarting environment.')
  }
  console.error('[integration] The ephemeral integration environment became unreachable while tests were running.')
  console.error('[integration] Rebuilding ephemeral environment and rerunning tests.')

  try {
    await environment.stop()
  } catch (stopError) {
    console.error(`[integration] Failed to stop old ephemeral environment before restart: ${normalizeError(stopError).message}`)
  }

  environment = await startEphemeralEnvironment({
    ...startOptions,
    logPrefix: 'integration',
  })
  const retryError = await runIntegrationTestAttempt(environment, integrationOptions, prepareTestEnvironment)
  return {
    environment,
    testRunResult: {
      retried: true,
      error: retryError,
    },
  }
}

async function openIntegrationHtmlReport(environment: EphemeralEnvironmentHandle): Promise<void> {
  await runNpxCommand(['playwright', 'show-report', '.ai/qa/test-results/html'], environment.commandEnvironment)
}

async function promptAfterRun(
  rl: Interface,
  environment: EphemeralEnvironmentHandle,
): Promise<'menu' | 'quit'> {
  const followUpChoice = (
    await rl.question(
      '\n[interactive] 🔁 Press any key then Enter to return to menu, 📊 "h" for HTML report, or 🚪 "q" to quit: ',
    )
  )
    .trim()
    .toLowerCase()

  if (followUpChoice === 'h') {
    console.log('[interactive] 📊 Opening HTML report...')
    try {
      await openIntegrationHtmlReport(environment)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      console.error(`[interactive] ❌ Failed to open report: ${message}`)
    }
    return 'menu'
  }

  if (followUpChoice === 'q') {
    return 'quit'
  }

  return 'menu'
}

export { executeEphemeralBootPipeline } from './native-lifecycle'
export type { EphemeralBootPipelineOptions } from './native-lifecycle'

export async function startEphemeralEnvironment(options: EphemeralRuntimeOptions): Promise<EphemeralEnvironmentHandle> {
  assertStrictNativeLifecycleUnavailable(options.strictNativeLifecycle)
  if (options.databaseStartAttempts !== undefined && ![1, 3].includes(options.databaseStartAttempts)) {
    throw new Error('[internal] Native database start attempts must be 1 or 3.')
  }
  const lifecycle = options.nativeLifecycle ?? createNativeLifecycle()
  assertNode24Runtime()

  // Auto-detect Docker socket from active context for non-standard setups (e.g., Colima)
  const dockerConfig = await resolveDockerHostFromContext(options.logPrefix)
  if (dockerConfig) {
    process.env.DOCKER_HOST = dockerConfig.dockerHost
    process.env.TESTCONTAINERS_DOCKER_SOCKET_OVERRIDE = dockerConfig.socketOverride
  }

  await assertContainerRuntimeAvailable()

  const setupLock = await acquireEphemeralEnvironmentLock(options.logPrefix)
  const releaseSetupLock = createOnceAsync(() => setupLock.release())
  let bootFailed = false
  let bootFailure: unknown
  let stopAfterSetupFailure: (() => Promise<void>) | null = null
  try {
    const existingStateBeforeReuseAttempt = await readEphemeralEnvironmentState()
    if (options.reuseExisting === false) {
      console.log(
        `[${options.logPrefix}] --no-reuse-env enabled. Skipping reuse checks and starting a new ephemeral environment.`,
      )
    }
    if (options.reuseExisting !== false) {
      const existingEnvironment = await tryReuseExistingEnvironment(options)
      if (existingEnvironment) {
        return existingEnvironment
      }
    }

    const shouldUseIsolatedPort = shouldUseIsolatedPortForFreshEnvironment({
      reuseExisting: options.reuseExisting,
      existingStateBeforeReuseAttempt,
    })
    const applicationPort = shouldUseIsolatedPort
      ? await getFreePort()
      : await getPreferredPort(DEFAULT_EPHEMERAL_APP_PORT)
    if (options.reuseExisting === false) {
      console.log(
        `[${options.logPrefix}] Starting a fresh ephemeral instance on isolated port ${applicationPort} because --no-reuse-env is enabled.`,
      )
    } else if (shouldUseIsolatedPort) {
      console.log(
        `[${options.logPrefix}] Existing ephemeral environment could not be reused. Starting a fresh instance on isolated port ${applicationPort}.`,
      )
    }
    const applicationBaseUrl = `http://${options.loopbackHost ?? '127.0.0.1'}:${applicationPort}`
    const databaseName = 'mercato_test'
    const databaseUser = 'mercato'
    const databasePassword = 'secret'

    // Remove the WAL/SHM sidecars together with the main DB file: a fresh
    // sqlite database paired with a stale -shm/-wal from a previous run fails
    // to initialize, and the cache service silently falls back to per-process
    // memory — the app then serves stale CRUD reads that queue workers can no
    // longer invalidate cross-process (TC-CRM-028/079, TC-SX-001 staleness).
    await rm(EPHEMERAL_CACHE_DB_PATH, { force: true }).catch(() => undefined)
    await rm(`${EPHEMERAL_CACHE_DB_PATH}-wal`, { force: true }).catch(() => undefined)
    await rm(`${EPHEMERAL_CACHE_DB_PATH}-shm`, { force: true }).catch(() => undefined)
    await rm(EPHEMERAL_QUEUE_BASE_DIR, { recursive: true, force: true }).catch(() => undefined)
    const isPreview = isPreviewDeploymentEnvironment()
    const enterpriseModulesFlag = process.env.OM_ENABLE_ENTERPRISE_MODULES ?? 'false'
    const encryptionKeys = resolveEphemeralEncryptionKeys()
    const baseCommandEnvironment = applyEphemeralEncryptionKeysToEnvironment(
      buildEnvironment({
        CACHE_STRATEGY: 'sqlite',
        CACHE_SQLITE_PATH: EPHEMERAL_CACHE_DB_PATH,
        BASE_URL: applicationBaseUrl,
        APP_URL: applicationBaseUrl,
        NEXT_PUBLIC_APP_URL: applicationBaseUrl,
        PLATFORM_PORTAL_BASE_URL: applicationBaseUrl,
        ...resolveEphemeralAuthSecretOverrides(),
        ...(!isPreview ? { AUTH_TOKEN_SECRET: resolveEphemeralAuthTokenSecret() } : {}),
        JWT_SECRET: resolveEphemeralJwtSecret(),
        OM_SECURITY_MFA_SETUP_SECRET: resolveEphemeralSecretValue(
          'OM_SECURITY_MFA_SETUP_SECRET',
          'om-ephemeral-integration-mfa-setup-secret',
        ),
        // The forms module refuses its DEV-ONLY deterministic KMS adapter under
        // NODE_ENV=production (which is how this app runs), so without a master key
        // `formsEncryptionService` fails to resolve and every encrypted-payload
        // route answers a bare 500: the whole public/portal runtime, the submissions
        // inbox, revisions, audit, anonymize, export, PDF and analytics. Admin CRUD
        // keeps working, which is what makes the omission easy to miss.
        FORMS_ENCRYPTION_MASTER_KEY: encryptionKeys.formsEncryptionMasterKey,
      NODE_ENV: 'production',
      // See the auth-probe block above: pin derived-user passwords to the
      // documented 'secret' in local/CI runs; preview deployments require
      // unique per-environment passwords and fail closed when unset.
      OM_INIT_ADMIN_PASSWORD: resolveEphemeralDerivedPassword('OM_INIT_ADMIN_PASSWORD'),
      OM_INIT_EMPLOYEE_PASSWORD: resolveEphemeralDerivedPassword('OM_INIT_EMPLOYEE_PASSWORD'),
      // Production init refuses a missing or placeholder superadmin password
      // (#8896). Integration auth helpers read OM_INIT_SUPERADMIN_PASSWORD, so
      // the Playwright runner logs in with the same value.
      OM_INIT_SUPERADMIN_PASSWORD: resolveEphemeralSuperadminPassword(),
      // Pool sizing for the ephemeral integration runtime. Defaults were once
      // very aggressive (max=5, idle=1000) which exposed flaky 'timeout exceeded
      // when trying to connect' errors on `progressService.createJob`-backed
      // endpoints (sync_excel.import, data_sync.run, progress.jobs) — each
      // request acquires a transaction connection plus a separate connection
      // for the encryption subscriber's fetchMap probe, and with 1s idle close
      // the pool thrashes faster than pg-pool can repopulate. These values
      // still keep the pool tighter than production but give enough headroom
      // for the legitimate query bursts.
      DB_POOL_MIN: '2',
      DB_POOL_MAX: '20',
      DB_POOL_IDLE_TIMEOUT: '10000',
      DB_POOL_ACQUIRE_TIMEOUT: '15000',
      DB_IDLE_SESSION_TIMEOUT_MS: '30000',
      DB_IDLE_IN_TRANSACTION_TIMEOUT_MS: '30000',
      OM_INTEGRATION_TEST: isPreview ? 'false' : 'true',
      RATE_LIMIT_ENABLED: isPreview
        ? (process.env.RATE_LIMIT_ENABLED ?? 'true')
        : (process.env.OM_TEST_RATE_LIMIT_MODE === 'enabled' ? 'true' : 'false'),
      OM_ENABLE_ENTERPRISE_MODULES: enterpriseModulesFlag,
      OM_ENABLE_ENTERPRISE_MODULES_SSO: process.env.OM_ENABLE_ENTERPRISE_MODULES_SSO ?? enterpriseModulesFlag,
      OM_ENABLE_ENTERPRISE_MODULES_SECURITY: process.env.OM_ENABLE_ENTERPRISE_MODULES_SECURITY ?? enterpriseModulesFlag,
      RATE_LIMIT_TRUST_PROXY_DEPTH: process.env.RATE_LIMIT_TRUST_PROXY_DEPTH ?? '1',
      OM_TEST_MODE: isPreview ? '0' : '1',
      OM_LOGIN_DEMO_ACCOUNTS: isPreview ? 'false' : (process.env.OM_LOGIN_DEMO_ACCOUNTS ?? 'false'),
      OM_TEST_EMAIL_CAPTURE_PATH: process.env.OM_TEST_EMAIL_CAPTURE_PATH ?? EPHEMERAL_EMAIL_CAPTURE_PATH,
      OM_TEST_AUTH_RATE_LIMIT_MODE: 'opt-in',
      // Browser RUM is an environment-wide env switch, so without a per-request opt-in a spec
      // could only cover the enabled path by booting the OTel web SDK on every page of every
      // other spec. Same shape as the auth rate-limit escape hatch above: inert unless a request
      // also carries the `om_test_browser_telemetry=on` cookie, which only TC-TELEMETRY-002 sets.
      OM_TEST_BROWSER_TELEMETRY_MODE: 'opt-in',
      OM_ENABLE_TEST_CHANNEL_SEEDING: isPreview ? 'false' : 'true',
      OM_ENABLE_TEST_OAUTH_GRANTS: isPreview ? 'false' : 'true',
      OM_ENABLE_TEST_EMAIL_CAPTURE_DELIVERY: isPreview ? 'false' : 'true',
      OM_TEST_SYSTEM_EMAIL_CAPTURE_PATH: EPHEMERAL_SYSTEM_EMAIL_CAPTURE_PATH,
      OM_TEST_EMAIL_CAPTURE_ACCESS_TOKEN: TEST_EMAIL_CAPTURE_ACCESS_TOKEN,
      OM_TEST_EMAIL_CAPTURE_CORRELATION_TOKEN: TEST_EMAIL_CAPTURE_CORRELATION_TOKEN,
      SYSTEM_EMAIL_PROVIDER: '__test_seed__',
      // Queued system email specs wait on real retries; keep the backoff short.
      OM_SYSTEM_EMAIL_RETRY_BASE_MS: '500',
      EMAIL_FROM: process.env.EMAIL_FROM ?? 'system@test-seed.local',
      NOTIFICATIONS_EMAIL_FROM: process.env.NOTIFICATIONS_EMAIL_FROM ?? 'notifications@test-seed.local',
      ADMIN_EMAIL: process.env.ADMIN_EMAIL ?? 'admin@test-seed.local',
      // Register the network-free `push_stub` channel adapter so push integration
      // specs (TC-PUSH-003) can drive the strategy → delivery-row → send-push worker
      // → sendMessage chain end-to-end without a real FCM/APNs/Expo provider. The
      // adapter is production-safe (registered only under this flag) and inert unless
      // a delivery row carries `provider='push_stub'` — i.e. a test seeded a matching
      // push channel + device. Applies to the app server, the Playwright process, and
      // any drain/worker child that inherits this environment.
      OM_ENABLE_PUSH_STUB_ADAPTER: process.env.OM_ENABLE_PUSH_STUB_ADAPTER ?? '1',
      // Swap the FCM/APNs/Expo SDK clients for network-free fakes (TC-CHANNEL-PUSH-005+) so the REAL
      // provider adapters — native message construction, credential parsing, client caching, and every
      // error → `device_unregistered` mapping — run end-to-end without live keys. Unlike
      // `push_stub`, which replaces the whole adapter, this replaces only each SDK client, and is
      // registered only under this flag. Applies to the app server, the Playwright process, and any
      // drain/worker child that inherits this environment.
      OM_PUSH_FAKE_PROVIDERS: process.env.OM_PUSH_FAKE_PROVIDERS ?? '1',
      // Network-free Shopify Admin API fake for sync_shopify import integration tests.
      OM_SYNC_SHOPIFY_FAKE_API: process.env.OM_SYNC_SHOPIFY_FAKE_API ?? '1',
      // Expo's receipt reaper ignores rows younger than 15 minutes by default (it polls a real
      // provider's async receipts). No integration test can wait that out — poll immediately.
      OM_PUSH_RECEIPT_MIN_AGE_MINUTES: process.env.OM_PUSH_RECEIPT_MIN_AGE_MINUTES ?? '0',
      // Delivery stays ON here (it was '1' before the pluggable-provider work) because
      // `SYSTEM_EMAIL_PROVIDER='__test_seed__'` above routes every send into the local
      // capture file rather than a network provider. The email integration specs assert
      // on those captured messages, so disabling delivery would black-hole them.
      OM_DISABLE_EMAIL_DELIVERY: '0',
      OM_WEBHOOKS_ALLOW_PRIVATE_URLS: isPreview ? '0' : (process.env.OM_WEBHOOKS_ALLOW_PRIVATE_URLS ?? '1'),
      // Read at build time as well as at runtime, so this block has to carry it:
      // the app build and `yarn start` both run with this environment. See the
      // matching note on the Playwright-process env block above.
      SELF_SERVICE_ONBOARDING_ENABLED: isPreview
        ? (process.env.SELF_SERVICE_ONBOARDING_ENABLED ?? 'false')
        : (process.env.SELF_SERVICE_ONBOARDING_ENABLED ?? 'true'),
      MOCK_GATEWAY_WEBHOOK_SECRET: resolveEphemeralSecretValue(
        'MOCK_GATEWAY_WEBHOOK_SECRET',
        'open-mercato-mock-dev-webhook-secret',
      ),
      MOCK_CARRIER_WEBHOOK_SECRET: resolveEphemeralSecretValue(
        'MOCK_CARRIER_WEBHOOK_SECRET',
        'open-mercato-mock-dev-carrier-webhook-secret',
      ),
      // The mock inbound adapter refuses the dev-secret fallback under
      // NODE_ENV=production; without this the app 400s every mock_inbound
      // verification and the TC-WEBHOOK suite fails locally (CI exports the
      // var at the workflow level, masking the gap). Keep in sync with the
      // Playwright-process env block above.
      MOCK_INBOUND_WEBHOOK_SECRET: resolveEphemeralSecretValue(
        'MOCK_INBOUND_WEBHOOK_SECRET',
        'open-mercato-mock-dev-inbound-webhook-secret',
      ),
      // The communication_channels hub fails closed under NODE_ENV=production
      // instead of deriving the OAuth state-cookie key from JWT_SECRET
      // (lib/oauth-state.ts), so without a dedicated key every provider's
      // happy-path `/oauth/<provider>/initiate` 500s in this runtime. Test-only
      // value; real deployments set OM_HUB_OAUTH_STATE_KEY or KMS_MASTER_KEY.
      OM_HUB_OAUTH_STATE_KEY: resolveEphemeralSecretValue(
        'OM_HUB_OAUTH_STATE_KEY',
        'om-ephemeral-integration-oauth-state-key',
      ),
      // Resend stub for the inbox_ops inbound-attachment specs. Side effect: with RESEND_API_KEY
      // set, the inbox reply send route leaves its "not configured" branch and stops at
      // OM_TEST_MODE ("delivery disabled"); channel_resend seeds nothing because
      // SYSTEM_EMAIL_PROVIDER is `__test_seed__`. Keep in sync with the Playwright block above.
      ...buildResendStubEnvironment(applicationBaseUrl),
      NEXT_PUBLIC_UMES_DEVTOOLS: 'true',
      CI: 'true',
      TENANT_DATA_ENCRYPTION_FALLBACK_KEY: encryptionKeys.tenantEncryptionKey,
      AUTO_SPAWN_WORKERS: process.env.AUTO_SPAWN_WORKERS ?? 'true',
      // Process persistent event subscribers INLINE in the request that emits
      // the event (legacy dual-dispatch), rather than the production default of
      // worker-only single delivery. Integration specs assert event side effects
      // (sync mappings, workflow-trigger instances, notifications) immediately
      // after the emitting API call and poll for them on short budgets; routing
      // those subscribers through the async events worker makes the side effect
      // race the poll under the 15-shard CI load, which surfaced as flaky
      // timeouts in TC-CRM-028 (inbound sync mapping) and TC-WF-008 (event-
      // triggered workflow) once single-delivery became default-ON. Inline
      // delivery makes the side effects deterministic for tests; production keeps
      // the single-delivery default. Honor an explicit override if the caller set one.
      OM_EVENTS_SINGLE_DELIVERY: process.env.OM_EVENTS_SINGLE_DELIVERY ?? 'false',
      AUTO_SPAWN_SCHEDULER: 'false',
      // Hide the demo feedback floating action button — it lives at
      // `fixed bottom-6 right-6 z-banner` and consistently intercepts pointer
      // events on row-action menus and other bottom-of-viewport UI elements
      // (e.g. TC-WF-006 Delete menuitem click). The widget is already gated
      // on `DEMO_MODE !== 'false'` in the backend layout, so opting out here
      // only affects the integration test runtime — dev + prod stay unchanged.
      DEMO_MODE: 'false',
      // Disable the feature-toggle resolution cache. Tests flip overrides
      // (e.g. example_customers_sync enabled/bidirectional) between cases; the
      // 1-minute resolution cache can serve a stale value across set/clear
      // under fast churn, which made the example.todo.* persistent subscribers
      // skip enqueueing inbound sync jobs (TC-CRM-028 inbound trio flake).
      // Fresh DB reads make flag-gated sync deterministic in tests only.
      OM_FEATURE_TOGGLES_CACHE_DISABLED: '1',
      OM_CLI_QUIET: '1',
      MERCATO_QUIET: '1',
      QUEUE_BASE_DIR: EPHEMERAL_QUEUE_BASE_DIR,
      [PRIVATE_ATTACHMENTS_PARTITION_ENV_KEY]:
        process.env[PRIVATE_ATTACHMENTS_PARTITION_ENV_KEY] ?? EPHEMERAL_PRIVATE_ATTACHMENTS_ROOT,
      NODE_NO_WARNINGS: '1',
      PORT: String(applicationPort),
      PW_CAPTURE_SCREENSHOTS: options.captureScreenshots ? '1' : '0',
      ...(options.environmentOverrides ?? {}),
    }),
    {
      tenantEncryptionKey:
        options.environmentOverrides?.TENANT_DATA_ENCRYPTION_FALLBACK_KEY?.trim()
        || encryptionKeys.tenantEncryptionKey,
      formsEncryptionMasterKey:
        options.environmentOverrides?.FORMS_ENCRYPTION_MASTER_KEY?.trim()
        || encryptionKeys.formsEncryptionMasterKey,
    },
    {
      preserveLegacyTenantKey: Boolean(
        options.environmentOverrides && 'TENANT_DATA_ENCRYPTION_KEY' in options.environmentOverrides,
      ),
    },
    )

    // Import before registering shutdown handlers: testcontainers loads `signal-exit`, whose
    // SIGINT/SIGTERM listener re-raises immediately if it runs after our `once` listener has
    // already detached itself (seeing `listeners(signal).length === 1`), cutting `stop()` short.
    const { LoopbackPostgresContainer } = await import('./loopback-postgres-container')
    const runtimeLock = await acquireEphemeralRuntimeLock(options.logPrefix)
    let applicationProcess: CapturedOutputProcess | null = null
    const activeBootProcesses = new Set<ChildProcess>()
    type StartedEphemeralDatabase = {
      stop: () => Promise<unknown>
      host: string
      port: number
      url: string
    }
    let databaseStartPromise: Promise<StartedEphemeralDatabase> | null = null
    let databaseOwner: InstanceType<typeof LoopbackPostgresContainer> | null = null
    let isStopping = false
    let stopRequestedBySignal = false
    let shutdownHandlers: EphemeralShutdownHandlers | null = null
    // Memoized, not boolean-guarded: a signal-driven `stop()` and the boot `catch` both await it,
    // so the second caller waits for the in-flight teardown instead of racing to `process.exit()`.
    const stop = createOnceAsync(async (): Promise<void> => {
      isStopping = true
      const report = await cleanupNativeEnvironment({
        lifecycle,
        bootProcesses: Array.from(activeBootProcesses).map((child) => async () => {
          if (!child.killed) await terminateProcessTree(child)
        }),
        stopApplication: async () => {
          if (applicationProcess && !applicationProcess.killed) await terminateProcessTree(applicationProcess)
        },
        databaseStart: databaseStartPromise,
        cleanupObservedDatabase: async () => { await databaseOwner?.cleanupObservedContainers() },
        clearState: async () => {
          activeBootProcesses.clear()
          await clearEphemeralEnvironmentState()
        },
        releaseRuntimeLock: () => runtimeLock.release(),
        releaseSetupLock,
        dispose: () => shutdownHandlers?.dispose(),
      })
      if (report.cleanupFailures.length) throw new NativeLifecycleError(report.startupFailure, report.cleanupFailures)
    })
    stopAfterSetupFailure = stop
    shutdownHandlers = registerEphemeralShutdownHandlers({
      stop,
      onSignal: (signal) => {
        stopRequestedBySignal = true
        console.log(`[${options.logPrefix}] Received ${signal}, stopping ephemeral environment...`)
      },
      // Deliberately not guarded on `isStopped`: `startEphemeralEnvironment`'s own catch already ran
      // `stop()` before rethrowing, so the guard made the sweep dead on exactly the paths that need
      // it. After a successful `stop()` the extra group kill is a harmless `ESRCH` this swallows.
      killApplicationTree: () => {
        for (const bootProcess of activeBootProcesses) {
          if (!bootProcess.pid) continue
          try {
            killProcessTree(bootProcess.pid, 'SIGKILL')
          } catch {}
        }
        const pid = applicationProcess?.pid
        if (!pid) return
        try {
          killProcessTree(pid, 'SIGKILL')
        } catch {}
      },
    })

    try {
      const appReadyTimeoutMs = resolveAppReadyTimeoutMs(options.logPrefix)
      const buildCacheTtlSeconds = resolveBuildCacheTtlSeconds(options.logPrefix)
      const environmentFingerprint = buildEnvironmentFingerprint(baseCommandEnvironment)
      const buildToolEnvironment = withoutCoverageEnvironment(baseCommandEnvironment)
      const buildDecision = await resolveEphemeralBuildDecision({
        logPrefix: options.logPrefix,
        forceRebuild: options.forceRebuild === true,
        buildCacheTtlSeconds,
        environmentFingerprint,
        buildToolEnvironment,
        prebuiltArtifactsRequested: resolvePrebuiltArtifactsMode(),
      })
      const concurrentBoot = resolveConcurrentBootEnabled()
      const assertNotStopping = (): void => {
        if (isStopping) {
          throw new Error('[internal] Ephemeral environment is stopping; skipping remaining boot steps.')
        }
      }
      const trackBootCommand = (signal?: AbortSignal): YarnCommandOptions => {
        assertNotStopping()
        return {
          silent: !options.verbose,
          signal,
          onSpawn: (child) => {
            activeBootProcesses.add(child)
            lifecycle.trackChildExit('boot-child-exit', child)
          },
          onExit: (child) => {
            activeBootProcesses.delete(child)
          },
        }
      }

      if (buildDecision.mode === 'prebuilt') {
        console.log(
          `[${options.logPrefix}] ${PREBUILT_ARTIFACTS_ENV_VAR} is set. Skipping build pipeline and using the prebuilt artifacts.`,
        )
      } else if (buildDecision.mode === 'cached') {
        console.log(
          `[${options.logPrefix}] Build cache valid (within ${BUILD_CACHE_TTL_ENV_VAR}=${buildCacheTtlSeconds}s). Skipping build pipeline.`,
        )
      } else {
        if (options.forceRebuild) {
          console.log(`[${options.logPrefix}] --force-rebuild enabled. Running full build pipeline.`)
        } else {
          console.log(`[${options.logPrefix}] Build artifacts missing, stale, or out of date; rebuilding artifacts.`)
        }
        if (!concurrentBoot) {
          console.log(`[${options.logPrefix}] ${CONCURRENT_BOOT_ENV_VAR} is disabled. Running boot steps sequentially.`)
        }
      }

      const startDatabase = (): Promise<StartedEphemeralDatabase> => {
        assertNotStopping()
        databaseOwner = new LoopbackPostgresContainer(resolveEphemeralPostgresImage(), { maxStartAttempts: options.databaseStartAttempts, lifecycle })
        const owner = databaseOwner
        const promise = (async () => {
          const databaseContainer = await owner
            .withEnvironment({
              POSTGRES_DB: databaseName,
              POSTGRES_USER: databaseUser,
              POSTGRES_PASSWORD: databasePassword,
            })
            // Guarantee the pgvector (and pgcrypto) extensions exist in the fresh database before the
            // app boots, so vector-search code paths and `CREATE EXTENSION vector` succeed. The
            // Postgres entrypoint runs *.sql files under /docker-entrypoint-initdb.d/ on first init.
            .withCopyContentToContainer([
              {
                content: ephemeralPostgresInitSql(),
                target: '/docker-entrypoint-initdb.d/00-open-mercato-extensions.sql',
              },
            ])
            .withExposedPorts(5432)
            .start()
          const host = databaseContainer.getHost()
          const port = databaseContainer.getMappedPort(5432)
          const url = `postgres://${databaseUser}:${databasePassword}@${host}:${port}/${databaseName}`
          return {
            stop: () => databaseContainer.stop(),
            host,
            port,
            url,
          }
        })()
        databaseStartPromise = promise
        return promise
      }

      const buildCommandEnvironmentForDatabase = (database: StartedEphemeralDatabase): NodeJS.ProcessEnv => ({
        ...baseCommandEnvironment,
        DATABASE_URL: options.environmentOverrides?.DATABASE_URL ?? database.url,
      })

      const startedDatabase = await executeEphemeralBootPipeline({
        lifecycle,
        buildMode: buildDecision.mode,
        concurrentBoot,
        startDatabase,
        onDatabaseReady: (database) => {
          console.log(`[${options.logPrefix}] Ephemeral database ready at ${database.host}:${database.port}`)
        },
        runPackageBuildPipeline: async (signal) => {
          if (PROJECT_SUPPORTS_PACKAGE_BUILDS) {
            console.log(`[${options.logPrefix}] Building packages...`)
            await lifecycle.run('build-before', () => runTimedStep(options.logPrefix, 'Building packages', { expectedSeconds: 20 }, async () =>
              runYarnCommand(['build:packages'], buildToolEnvironment, trackBootCommand(signal))))
          } else {
            console.log(`[${options.logPrefix}] Skipping package build step (no build:packages script at project root).`)
          }

          assertNotStopping()
          console.log(`[${options.logPrefix}] Regenerating module artifacts...`)
          await lifecycle.run('generate', async () => {
            await rm(APP_MODULES_CHECKSUM_PATH, { force: true })
            await runTimedStep(options.logPrefix, 'Regenerating module artifacts', { expectedSeconds: 12 }, async () =>
              runYarnCommand(['generate'], buildToolEnvironment, trackBootCommand(signal), appDirectory))
          })

          if (PROJECT_SUPPORTS_PACKAGE_BUILDS) {
            console.log(`[${options.logPrefix}] Rebuilding packages after generation...`)
            await lifecycle.run('build-after', () => runTimedStep(options.logPrefix, 'Rebuilding packages after generation', { expectedSeconds: 2 }, async () =>
              runYarnCommand(['build:packages'], buildToolEnvironment, trackBootCommand(signal))))
          }
        },
        runInitialize: async (database, signal) => {
          assertNotStopping()
          const initializeEnvironment = buildEphemeralInitializationEnvironment(
            buildCommandEnvironmentForDatabase(database),
          )
          console.log(`[${options.logPrefix}] Initializing application data (includes migrations)...`)
          await runTimedStep(options.logPrefix, 'Initializing application data', { expectedSeconds: 60 }, async () =>
            runYarnCommand(['initialize'], initializeEnvironment, trackBootCommand(signal), appDirectory))
        },
        runAppBuild: async (signal) => {
          assertNotStopping()
          console.log(`[${options.logPrefix}] Building application...`)
          await resetNextBuildOutputDirectories(options.logPrefix)
          const appBuildEnvironment = buildEphemeralAppBuildEnvironment(buildToolEnvironment)
          await runTimedStep(options.logPrefix, 'Building application', { expectedSeconds: 140 }, async () =>
            runYarnCommand(['build'], appBuildEnvironment, trackBootCommand(signal), appDirectory))
        },
      })

      const databaseUrl = startedDatabase.url
      const commandEnvironment = buildCommandEnvironmentForDatabase(startedDatabase)

      if (buildDecision.shouldPersistBuildCache && buildDecision.sourceFingerprint) {
        await writeBuildCacheState(buildDecision.sourceFingerprint, { environmentFingerprint })
      }

      assertNotStopping()
      console.log(`[${options.logPrefix}] Starting application on ${applicationBaseUrl}...`)
      const startedAppProcess = await lifecycle.run('app-start', async () => {
        assertNotStopping()
        const child = startYarnCommand(['start'], commandEnvironment, { silent: !options.verbose, detached: true }, appDirectory)
        applicationProcess = child
        lifecycle.trackChildExit('app-child-exit', child)
        return child
      })

      await runTimedStep(
        options.logPrefix,
        'Waiting for application readiness',
        { expectedSeconds: Math.min(12, Math.max(1, Math.ceil(appReadyTimeoutMs / 1000))) },
        async () =>
          waitForApplicationReadiness(applicationBaseUrl, startedAppProcess, {
            timeoutMs: appReadyTimeoutMs,
          }),
      )
      console.log(`[${options.logPrefix}] Application is ready at ${applicationBaseUrl}`)
      await writeEphemeralEnvironmentState({
        baseUrl: applicationBaseUrl,
        port: applicationPort,
        databaseUrl,
        crudApiCache: commandEnvironment.ENABLE_CRUD_API_CACHE,
        queueBaseDir: EPHEMERAL_QUEUE_BASE_DIR,
        logPrefix: options.logPrefix,
        captureScreenshots: options.captureScreenshots,
        tenantEncryptionKey: commandEnvironment.TENANT_DATA_ENCRYPTION_FALLBACK_KEY,
        formsEncryptionMasterKey: commandEnvironment.FORMS_ENCRYPTION_MASTER_KEY,
        ownerPid: process.pid,
        logPath: process.env[DETACHED_EPHEMERAL_LOG_PATH_ENV_VAR]?.trim() || undefined,
        superadminPassword: commandEnvironment.OM_INIT_SUPERADMIN_PASSWORD,
        jwtSecret: isPreview ? undefined : commandEnvironment.JWT_SECRET,
        authTokenSecret: isPreview ? undefined : commandEnvironment.AUTH_TOKEN_SECRET,
      })
      return {
        baseUrl: applicationBaseUrl,
        port: applicationPort,
        databaseUrl,
        commandEnvironment,
        ownedByCurrentProcess: true,
        getNativeLifecycleSnapshot: () => lifecycle.snapshot(),
        stop,
      }
    } catch (error) {
      try {
        await stop()
      } catch (cleanupError) {
        if (!stopRequestedBySignal) {
          console.error(`[${options.logPrefix}] Failed to stop the ephemeral environment after a boot error:`, cleanupError)
        }
      }
      if (stopRequestedBySignal) {
        // The signal handler re-raises the signal once `stop()` settles; rethrowing here would let
        // the CLI report a bogus `💥 Failed` and `process.exit(1)` before that re-raise lands.
        await keepEnvironmentRunningForever()
      }
      throw lifecycle.failure(error)
    }
  } catch (error) {
    bootFailed = true
    bootFailure = error
    throw error
  } finally {
    await finalizeNativeSetup({ lifecycle, releaseSetupLock, stop: stopAfterSetupFailure, bootFailed, bootFailure })
  }
}

// Interrupt handling belongs to `startEphemeralEnvironment`, which owns the detached tree and now
// registers SIGINT/SIGTERM handlers for every run — not just the `--keep` ones. Registering a
// second pair here would race them: both fire on the same signal, and this one's `process.exit()`
// would cut the environment's teardown short mid-await.
async function keepEnvironmentRunningForever(): Promise<void> {
  await new Promise<void>(() => {})
}

export type IntegrationTestRunDependencies = {
  discoverSpecs?: () => Promise<ReadonlyArray<{ path: string }> | null>
  runSuiteWithRecovery?: typeof runIntegrationTestSuiteWithRecovery
}

export async function runIntegrationTestsInEphemeralEnvironment(
  rawArgs: string[],
  dependencies: IntegrationTestRunDependencies = {},
): Promise<void> {
  const options = parseOptions(rawArgs)
  if (options.help) {
    console.log(INTEGRATION_TEST_USAGE)
    return
  }
  let appOnlySpecPaths: string[] | null = null
  if (options.appOnly) {
    const discoverSpecs = dependencies.discoverSpecs ?? (() => listAppOwnedIntegrationSpecCandidates())
    const candidates = await discoverSpecs()
    if (candidates) {
      appOnlySpecPaths = resolveAppOwnedIntegrationSpecPaths(candidates, options.filter)
      if (appOnlySpecPaths.length === 0) {
        console.log(NO_APP_OWNED_INTEGRATION_SPECS_MESSAGE)
        return
      }
      console.log(`[integration] --app-only enabled: running ${appOnlySpecPaths.length} app-owned spec file(s).`)
    } else {
      console.log(`[integration] --app-only enabled: ${UNREPORTED_APP_OWNED_INTEGRATION_SPECS_MESSAGE}.`)
    }
  }
  const runSuiteWithRecovery = dependencies.runSuiteWithRecovery ?? runIntegrationTestSuiteWithRecovery
  const startOptions: Pick<EphemeralRuntimeOptions, 'verbose' | 'captureScreenshots' | 'forceRebuild' | 'reuseExisting'> = {
    verbose: options.verbose,
    captureScreenshots: options.captureScreenshots,
    forceRebuild: options.forceRebuild,
    reuseExisting: options.reuseExisting,
  }
  let environment: EphemeralEnvironmentHandle | null = null
  let testRunResult: IntegrationTestRunResult

  try {
    console.log('[integration] Running Playwright suite...')
    if (options.reuseExisting) {
      console.log('[integration] Checking whether an existing ephemeral environment can be reused...')
    } else {
      console.log('[integration] --no-reuse-env enabled: always booting a fresh ephemeral environment.')
    }
    const environmentState = await runSuiteWithRecovery(
      startOptions,
      { ...options, appOnlySpecPaths },
      async (runtimeEnvironment) => {
        console.log('[integration] Ensuring Playwright Chromium is installed...')
        await runNpxCommand(['playwright', 'install', 'chromium'], runtimeEnvironment.commandEnvironment)
      },
    )
    environment = environmentState.environment
    testRunResult = environmentState.testRunResult

    if (!environment.ownedByCurrentProcess) {
      console.log('[integration] Attached to an already running ephemeral environment from .ai/qa/ephemeral-env.json.')
    }
    if (testRunResult.retried) {
      console.log('[integration] Retried integration tests after restarting ephemeral environment.')
    }
    const effectiveCaptureScreenshots = environment.commandEnvironment.PW_CAPTURE_SCREENSHOTS === '1'
    console.log(
      `[integration] Screenshot capture is ${effectiveCaptureScreenshots ? 'enabled' : 'disabled'} (override with --screenshots / --no-screenshots)`,
    )

    if (testRunResult.error) {
      throw testRunResult.error
    }

    if (options.keep) {
      console.log('[integration] --keep enabled: leaving app and database running. Press Ctrl+C to stop.')
      await keepEnvironmentRunningForever()
    }
  } finally {
    if (!options.keep) {
      await environment?.stop()
    }
  }
}

type DetachedHandshakePayload =
  | DetachedEphemeralResult
  | {
      status: 'failed'
      error: string
    }

async function writeDetachedHandshakeFile(
  resultPath: string,
  payload: DetachedHandshakePayload,
): Promise<void> {
  await mkdir(path.dirname(resultPath), { recursive: true })
  const tempPath = `${resultPath}.tmp-${process.pid}`
  await writeFile(tempPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
  await rename(tempPath, resultPath)
}

async function readDetachedHandshakeFile(resultPath: string): Promise<DetachedHandshakePayload | null> {
  let raw = ''
  try {
    raw = await readFile(resultPath, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return null
    }
    throw error
  }
  try {
    const parsed = JSON.parse(raw) as Partial<DetachedHandshakePayload>
    if (parsed && typeof parsed === 'object') {
      if (parsed.status === 'failed' && typeof parsed.error === 'string') {
        return { status: 'failed', error: parsed.error }
      }
      if (
        parsed.status === 'running' &&
        typeof parsed.baseUrl === 'string' &&
        parsed.baseUrl.length > 0 &&
        typeof parsed.reused === 'boolean' &&
        typeof parsed.statePath === 'string' &&
        parsed.statePath.length > 0
      ) {
        return {
          status: 'running',
          baseUrl: parsed.baseUrl,
          reused: parsed.reused,
          pid: typeof parsed.pid === 'number' && Number.isInteger(parsed.pid) && parsed.pid > 0 ? parsed.pid : null,
          logPath: typeof parsed.logPath === 'string' && parsed.logPath.length > 0 ? parsed.logPath : null,
          statePath: parsed.statePath,
        }
      }
    }
  } catch {
    return null
  }
  return null
}

async function readLogTail(logPath: string, maxLines = 20): Promise<string> {
  try {
    const raw = await readFile(logPath, 'utf8')
    const lines = stripAnsiSequences(raw)
      .split(/\r?\n/)
      .map((line) => line.trimEnd())
      .filter((line) => line.length > 0)
    return lines.slice(-maxLines).join('\n')
  } catch {
    return ''
  }
}

async function readLatestLogMilestone(logPath: string): Promise<string | null> {
  try {
    const raw = await readFile(logPath, 'utf8')
    const lines = stripAnsiSequences(raw)
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      const line = lines[index]
      if (line.startsWith('[ephemeral]') || line.startsWith('[integration]')) {
        return line.replace(/^\[[^\]]+\]\s*/, '')
      }
    }
    return lines.at(-1) ?? null
  } catch {
    return null
  }
}

export type WaitForDetachedEphemeralOptions = {
  resultPath: string
  logPath: string
  statePath: string
  ownerPid: number
  timeoutMs: number
  pollIntervalMs?: number
  progressIntervalMs?: number
  isProcessRunning?: (pid: number) => boolean
  probeReadiness?: (baseUrl: string) => Promise<ApplicationReadinessProbeResult>
  writeProgress?: (line: string) => void
  onTimeout?: () => Promise<void>
  now?: () => number
  sleep?: (ms: number) => Promise<void>
}

export async function waitForDetachedEphemeralReady(
  options: WaitForDetachedEphemeralOptions,
): Promise<DetachedEphemeralResult> {
  const pollIntervalMs = options.pollIntervalMs ?? DETACHED_EPHEMERAL_POLL_INTERVAL_MS
  const progressIntervalMs = options.progressIntervalMs ?? DETACHED_EPHEMERAL_PROGRESS_INTERVAL_MS
  const checkProcessRunning = options.isProcessRunning ?? isProcessRunning
  const probeReadiness = options.probeReadiness ?? probeApplicationReadiness
  const writeProgress = options.writeProgress ?? ((line: string) => {
    process.stderr.write(`${line}\n`)
  })
  const now = options.now ?? Date.now
  const sleep = options.sleep ?? delay

  const startedAt = now()
  let lastProgressAt = startedAt
  const timeoutSeconds = Math.max(1, Math.ceil(options.timeoutMs / 1000))

  const finalizeRunningHandshake = async (handshake: DetachedEphemeralResult): Promise<DetachedEphemeralResult> => {
    const probe = await probeReadiness(handshake.baseUrl)
    if (!probe.ready) {
      const tail = await readLogTail(options.logPath)
      const tailSection = tail ? `\nLast log output (${options.logPath}):\n${tail}` : ''
      throw new Error(
        `Detached ephemeral environment at ${handshake.baseUrl} did not answer readiness probes (${probe.frontend.detail}; ${probe.backend.detail}; ${probe.authenticated.detail}; ${probe.backendBrowserAuth.detail}).${tailSection}`,
      )
    }
    return {
      ...handshake,
      statePath: handshake.statePath || options.statePath,
    }
  }

  while (true) {
    const handshake = await readDetachedHandshakeFile(options.resultPath)
    if (handshake) {
      if (handshake.status === 'failed') {
        const tail = await readLogTail(options.logPath)
        const tailSection = tail ? `\nLast log output (${options.logPath}):\n${tail}` : ''
        throw new Error(`Detached ephemeral environment failed to start: ${handshake.error}${tailSection}`)
      }
      return finalizeRunningHandshake(handshake)
    }

    if (!checkProcessRunning(options.ownerPid)) {
      // Re-check once after exit in case the owner wrote the handshake file and exited cleanly (e.g. reuse).
      const postExitHandshake = await readDetachedHandshakeFile(options.resultPath)
      if (postExitHandshake) {
        if (postExitHandshake.status === 'failed') {
          const tail = await readLogTail(options.logPath)
          const tailSection = tail ? `\nLast log output (${options.logPath}):\n${tail}` : ''
          throw new Error(`Detached ephemeral environment failed to start: ${postExitHandshake.error}${tailSection}`)
        }
        return finalizeRunningHandshake(postExitHandshake)
      }
      const tail = await readLogTail(options.logPath)
      const tailSection = tail ? `\nLast log output (${options.logPath}):\n${tail}` : ''
      throw new Error(
        `Detached ephemeral environment owner (pid ${options.ownerPid}) exited before reporting readiness.${tailSection}`,
      )
    }

    const elapsedMs = now() - startedAt
    if (elapsedMs >= options.timeoutMs) {
      if (options.onTimeout) {
        await options.onTimeout()
      }
      const tail = await readLogTail(options.logPath)
      const tailSection = tail ? `\nLast log output (${options.logPath}):\n${tail}` : ''
      throw new Error(
        `Timed out after ${timeoutSeconds}s waiting for detached ephemeral environment readiness (override with ${DETACHED_EPHEMERAL_TIMEOUT_ENV_VAR}; log: ${options.logPath}).${tailSection}`,
      )
    }

    if (now() - lastProgressAt >= progressIntervalMs) {
      lastProgressAt = now()
      const elapsedSeconds = Math.max(1, Math.floor(elapsedMs / 1000))
      const milestone = await readLatestLogMilestone(options.logPath)
      const milestoneSuffix = milestone ? ` — ${milestone}` : ''
      writeProgress(
        `[ephemeral] Waiting for detached environment... ${elapsedSeconds}s/${timeoutSeconds}s elapsed (pid ${options.ownerPid}, log ${options.logPath})${milestoneSuffix}`,
      )
    }

    const remainingMs = Math.max(0, options.timeoutMs - (now() - startedAt))
    await sleep(Math.min(pollIntervalMs, Math.max(1, remainingMs)))
  }
}

export type TerminateDetachedOwnerDependencies = ProcessTreeKillDependencies & {
  signalPosixProcess?: (pid: number, signal: NodeJS.Signals) => void
  isProcessRunning?: (pid: number) => boolean
  sleep?: (ms: number) => Promise<void>
  now?: () => number
  pollIntervalMs?: number
  killWaitMs?: number
}

function defaultSignalPosixProcess(pid: number, signal: NodeJS.Signals): void {
  process.kill(pid, signal)
}

export async function terminateDetachedOwnerByPid(
  ownerPid: number,
  dependencies: TerminateDetachedOwnerDependencies = {},
): Promise<boolean> {
  const platform = dependencies.platform ?? process.platform
  const checkProcessRunning = dependencies.isProcessRunning ?? isProcessRunning
  const signalPosixProcess = dependencies.signalPosixProcess ?? defaultSignalPosixProcess
  const sleep = dependencies.sleep ?? delay
  const now = dependencies.now ?? Date.now
  const gracePeriodMs = dependencies.gracePeriodMs ?? DETACHED_EPHEMERAL_STOP_GRACE_PERIOD_MS
  const pollIntervalMs = dependencies.pollIntervalMs ?? 200
  const killWaitMs = dependencies.killWaitMs ?? DETACHED_EPHEMERAL_KILL_WAIT_MS

  if (!checkProcessRunning(ownerPid)) {
    return false
  }

  if (platform === 'win32') {
    killProcessTreeIfRunning(ownerPid, 'SIGTERM', dependencies)
  } else {
    try {
      signalPosixProcess(ownerPid, 'SIGTERM')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') {
        throw error
      }
      return true
    }
  }

  const graceDeadline = now() + gracePeriodMs
  while (checkProcessRunning(ownerPid) && now() < graceDeadline) {
    await sleep(Math.min(pollIntervalMs, Math.max(1, graceDeadline - now())))
  }

  if (!checkProcessRunning(ownerPid)) {
    return true
  }

  killProcessTreeIfRunning(ownerPid, 'SIGKILL', dependencies)

  const killDeadline = now() + killWaitMs
  while (checkProcessRunning(ownerPid) && now() < killDeadline) {
    await sleep(Math.min(pollIntervalMs, Math.max(1, killDeadline - now())))
  }

  if (checkProcessRunning(ownerPid)) {
    throw new Error(`Failed to stop ephemeral environment owner process ${ownerPid}.`)
  }

  return true
}

export type StopEphemeralDependencies = TerminateDetachedOwnerDependencies & {
  runtimeLockPath?: string
  setupLockPath?: string
  statePath?: string
  legacyStatePath?: string
  writeOutput?: (output: string) => void
}

async function readEphemeralStateFromPath(statePath: string): Promise<EphemeralEnvironmentState | null> {
  if (statePath === EPHEMERAL_ENV_FILE_PATH) {
    return readEphemeralEnvironmentState()
  }
  let sourceText = ''
  try {
    sourceText = await readFile(statePath, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return null
    }
    throw error
  }
  try {
    const parsed = JSON.parse(sourceText) as Partial<EphemeralEnvironmentState>
    if (!parsed || typeof parsed !== 'object' || parsed.status !== 'running') {
      return null
    }
    if (typeof parsed.baseUrl !== 'string' || parsed.baseUrl.length === 0) {
      return null
    }
    return {
      status: 'running',
      baseUrl: parsed.baseUrl,
      port: typeof parsed.port === 'number' ? parsed.port : 0,
      databaseUrl: typeof parsed.databaseUrl === 'string' ? parsed.databaseUrl : '',
      queueBaseDir: typeof parsed.queueBaseDir === 'string' ? parsed.queueBaseDir : '',
      source: typeof parsed.source === 'string' ? parsed.source : '',
      crudApiCache: typeof parsed.crudApiCache === 'string' ? parsed.crudApiCache : 'true',
      captureScreenshots: typeof parsed.captureScreenshots === 'boolean' ? parsed.captureScreenshots : false,
      startedAt: typeof parsed.startedAt === 'string' ? parsed.startedAt : '',
      ...(typeof parsed.tenantEncryptionKey === 'string' && parsed.tenantEncryptionKey.trim().length > 0
        ? { tenantEncryptionKey: parsed.tenantEncryptionKey.trim() }
        : {}),
      ...(typeof parsed.formsEncryptionMasterKey === 'string' && parsed.formsEncryptionMasterKey.trim().length > 0
        ? { formsEncryptionMasterKey: parsed.formsEncryptionMasterKey.trim() }
        : {}),
      ...(typeof parsed.ownerPid === 'number' && Number.isInteger(parsed.ownerPid) && parsed.ownerPid > 0
        ? { ownerPid: parsed.ownerPid }
        : {}),
      ...(typeof parsed.logPath === 'string' && parsed.logPath.length > 0 ? { logPath: parsed.logPath } : {}),
    }
  } catch {
    return null
  }
}

export async function stopEphemeralEnvironmentForQa(
  rawArgs: string[],
  dependencies: StopEphemeralDependencies = {},
): Promise<StopEphemeralResult | void> {
  const options = parseEphemeralStopOptions(rawArgs)
  const writeOutput = dependencies.writeOutput ?? ((text: string) => console.log(text))
  if (options.help) {
    writeOutput(EPHEMERAL_STOP_USAGE)
    return
  }

  const runtimeLockPath = dependencies.runtimeLockPath ?? EPHEMERAL_RUNTIME_LOCK_PATH
  const setupLockPath = dependencies.setupLockPath ?? EPHEMERAL_ENV_LOCK_PATH
  const statePath = dependencies.statePath ?? EPHEMERAL_ENV_FILE_PATH
  const legacyStatePath = dependencies.legacyStatePath ?? LEGACY_EPHEMERAL_ENV_FILE_PATH
  const checkProcessRunning = dependencies.isProcessRunning ?? isProcessRunning

  const runtimeLockOwner = await readEphemeralRuntimeLockOwner(runtimeLockPath)
  const setupLockOwner = await readEphemeralRuntimeLockOwner(setupLockPath)
  const state = await readEphemeralStateFromPath(statePath)

  const ownerPid = runtimeLockOwner?.pid ?? state?.ownerPid ?? setupLockOwner?.pid ?? null
  let stoppedRunningOwner = false
  if (ownerPid !== null) {
    stoppedRunningOwner = await terminateDetachedOwnerByPid(ownerPid, dependencies)
  }

  let cleanedStaleArtifacts = false
  if (existsSync(statePath)) {
    await rm(statePath, { force: true })
    cleanedStaleArtifacts = true
  }
  if (existsSync(legacyStatePath)) {
    await rm(legacyStatePath, { force: true })
    cleanedStaleArtifacts = true
  }

  for (const lockDir of [runtimeLockPath, setupLockPath]) {
    if (!existsSync(lockDir)) continue
    const lockOwner = await readEphemeralRuntimeLockOwner(lockDir)
    if (!lockOwner || !checkProcessRunning(lockOwner.pid)) {
      await rm(lockDir, { recursive: true, force: true })
      cleanedStaleArtifacts = true
    }
  }

  const result: StopEphemeralResult = {
    status: stoppedRunningOwner || cleanedStaleArtifacts ? 'stopped' : 'already-stopped',
    pid: stoppedRunningOwner ? ownerPid : null,
    baseUrl: state?.baseUrl ?? null,
    statePath,
  }
  writeOutput(formatStopEphemeralResult(result, { json: options.json }))
  return result
}

async function runDetachedEphemeralAppForQa(options: EphemeralAppOptions): Promise<DetachedEphemeralResult> {
  if (options.reuseExisting) {
    const existingState = await readEphemeralEnvironmentState()
    const reusedEnvironment = await tryReuseExistingEnvironment({
      verbose: options.verbose,
      captureScreenshots: options.captureScreenshots,
      forceRebuild: options.forceRebuild,
      reuseExisting: options.reuseExisting,
      logPrefix: 'ephemeral',
      log: (message) => {
        process.stderr.write(`${message}\n`)
      },
    })
    if (reusedEnvironment) {
      const runtimeOwner = await readEphemeralRuntimeLockOwner(EPHEMERAL_RUNTIME_LOCK_PATH)
      const resolvedLogPath =
        existingState?.logPath ?? (existsSync(EPHEMERAL_DETACHED_LOG_PATH) ? EPHEMERAL_DETACHED_LOG_PATH : null)
      const result: DetachedEphemeralResult = {
        status: 'running',
        baseUrl: reusedEnvironment.baseUrl,
        reused: true,
        pid: runtimeOwner?.pid ?? existingState?.ownerPid ?? null,
        logPath: resolvedLogPath,
        statePath: EPHEMERAL_ENV_FILE_PATH,
      }
      console.log(formatDetachedEphemeralResult(result, { json: options.json }))
      return result
    }
  }

  const entrypointScript = process.argv[1]
  if (!entrypointScript) {
    throw new Error('Unable to determine CLI entrypoint path for detached ephemeral start.')
  }

  await mkdir(path.dirname(EPHEMERAL_DETACHED_LOG_PATH), { recursive: true })
  const handshakePath = path.join(
    path.dirname(EPHEMERAL_ENV_FILE_PATH),
    `ephemeral-detach-${process.pid}-${randomBytes(6).toString('hex')}.result.json`,
  )
  const ownerArgs = [
    ...process.execArgv,
    entrypointScript,
    'test:ephemeral',
    ...buildDetachedOwnerArgs(options),
  ]

  const activeRuntimeOwner = await readEphemeralRuntimeLockOwner(EPHEMERAL_RUNTIME_LOCK_PATH)
  const activeSetupOwner = await readEphemeralRuntimeLockOwner(EPHEMERAL_ENV_LOCK_PATH)
  const hasActiveOwner =
    (activeRuntimeOwner !== null && isProcessRunning(activeRuntimeOwner.pid)) ||
    (activeSetupOwner !== null && isProcessRunning(activeSetupOwner.pid))
  const logFd = openSync(EPHEMERAL_DETACHED_LOG_PATH, hasActiveOwner ? 'a' : 'w')
  let ownerProcess: ChildProcess
  try {
    ownerProcess = nodeSpawn(process.execPath, ownerArgs, {
      cwd: projectRootDirectory,
      detached: true,
      windowsHide: true,
      stdio: ['ignore', logFd, logFd],
      env: {
        ...process.env,
        OM_CLI_QUIET: '1',
        [DETACHED_EPHEMERAL_OWNER_ENV_VAR]: '1',
        [DETACHED_EPHEMERAL_RESULT_PATH_ENV_VAR]: handshakePath,
        [DETACHED_EPHEMERAL_LOG_PATH_ENV_VAR]: EPHEMERAL_DETACHED_LOG_PATH,
      },
    })
  } finally {
    closeSync(logFd)
  }

  const ownerPid = ownerProcess.pid
  ownerProcess.unref()
  if (!ownerPid) {
    throw new Error('Failed to spawn detached ephemeral environment owner process.')
  }

  const timeoutMs = resolveDetachedEphemeralTimeoutMs('ephemeral')
  let abortInFlight = false
  const handleAbortSignal = (signal: NodeJS.Signals) => {
    if (abortInFlight) return
    abortInFlight = true
    void (async () => {
      try {
        await terminateDetachedOwnerByPid(ownerPid)
      } catch {}
      await rm(handshakePath, { force: true }).catch(() => undefined)
      process.removeAllListeners(signal)
      process.kill(process.pid, signal)
    })()
  }
  const onSigInt = () => handleAbortSignal('SIGINT')
  const onSigTerm = () => handleAbortSignal('SIGTERM')
  process.once('SIGINT', onSigInt)
  process.once('SIGTERM', onSigTerm)

  try {
    const result = await waitForDetachedEphemeralReady({
      resultPath: handshakePath,
      logPath: EPHEMERAL_DETACHED_LOG_PATH,
      statePath: EPHEMERAL_ENV_FILE_PATH,
      ownerPid,
      timeoutMs,
      onTimeout: async () => {
        try {
          await terminateDetachedOwnerByPid(ownerPid)
        } catch {}
      },
    })
    console.log(formatDetachedEphemeralResult(result, { json: options.json }))
    return result
  } finally {
    process.off('SIGINT', onSigInt)
    process.off('SIGTERM', onSigTerm)
    await rm(handshakePath, { force: true }).catch(() => undefined)
  }
}

export async function runEphemeralAppForQa(rawArgs: string[]): Promise<void> {
  const options = parseEphemeralAppOptions(rawArgs)
  if (options.help) {
    console.log(EPHEMERAL_APP_USAGE)
    return
  }

  if (options.detach) {
    await runDetachedEphemeralAppForQa(options)
    return
  }

  const isDetachedOwner = process.env[DETACHED_EPHEMERAL_OWNER_ENV_VAR] === '1'
  const handshakePath = process.env[DETACHED_EPHEMERAL_RESULT_PATH_ENV_VAR]?.trim() || null
  const detachedLogPath = process.env[DETACHED_EPHEMERAL_LOG_PATH_ENV_VAR]?.trim() || null

  let environment: EphemeralEnvironmentHandle
  try {
    environment = await startEphemeralEnvironment({
      verbose: options.verbose,
      captureScreenshots: options.captureScreenshots,
      forceRebuild: options.forceRebuild,
      reuseExisting: options.reuseExisting,
      logPrefix: 'ephemeral',
    })
  } catch (error) {
    if (isDetachedOwner && handshakePath) {
      const message = error instanceof Error ? error.message : String(error)
      await writeDetachedHandshakeFile(handshakePath, { status: 'failed', error: message }).catch(() => undefined)
    }
    throw error
  }

  if (isDetachedOwner) {
    if (handshakePath) {
      const runtimeOwner = await readEphemeralRuntimeLockOwner(EPHEMERAL_RUNTIME_LOCK_PATH)
      const state = await readEphemeralEnvironmentState()
      const resolvedOwnerPid = environment.ownedByCurrentProcess
        ? process.pid
        : runtimeOwner?.pid ?? state?.ownerPid ?? null
      const resolvedLogPath = environment.ownedByCurrentProcess
        ? detachedLogPath
        : state?.logPath ?? detachedLogPath
      await writeDetachedHandshakeFile(handshakePath, {
        status: 'running',
        baseUrl: environment.baseUrl,
        reused: !environment.ownedByCurrentProcess,
        pid: resolvedOwnerPid,
        logPath: resolvedLogPath,
        statePath: EPHEMERAL_ENV_FILE_PATH,
      })
    }
    if (!environment.ownedByCurrentProcess) {
      console.log(`[ephemeral] Reused existing environment at ${environment.baseUrl}. Detached helper exiting.`)
      return
    }
    console.log(`[ephemeral] Detached owner ready at ${environment.baseUrl} (pid ${process.pid}).`)
    await keepEnvironmentRunningForever()
    return
  }

  console.log(`[ephemeral] Ready for QA exploration at ${environment.baseUrl}`)
  console.log('[ephemeral] Use Playwright MCP against this URL to avoid interference with other local instances.')
  if (!isPreviewDeploymentEnvironment() && !process.env.OM_INIT_ADMIN_PASSWORD) {
    console.log('[ephemeral] Default credentials: admin@acme.com / secret')
  }
  if (environment.ownedByCurrentProcess) {
    console.log('[ephemeral] Press Ctrl+C to stop.')
  } else {
    console.log('[ephemeral] Reused existing environment. Press Ctrl+C to exit without stopping the shared runtime.')
  }

  await keepEnvironmentRunningForever()
}

export async function runInteractiveIntegrationInEphemeralEnvironment(rawArgs: string[]): Promise<void> {
  const options = parseInteractiveIntegrationOptions(rawArgs)
  const environment = await startEphemeralEnvironment({
    verbose: options.verbose,
    captureScreenshots: options.captureScreenshots,
    forceRebuild: options.forceRebuild,
    reuseExisting: options.reuseExisting,
    logPrefix: 'interactive',
  })

  const rl = createInterface({ input, output })
  let specFiles = await listIntegrationSpecFiles()
  let activeFilter = ''

  console.log('[interactive] 🎯 Integration menu ready.')
  if (!environment.ownedByCurrentProcess) {
    console.log('[interactive] 🔁 Reusing existing environment from .ai/qa/ephemeral-env.json.')
  }
  console.log(`[interactive] 🌐 Running against ${environment.baseUrl}`)
  console.log('[interactive] ⌨️ Enter a number to run, type text (for example "crm") to filter, "a" to clear filter, "r" to refresh, "h" for HTML report, "q" to quit.')

  try {
    while (true) {
      const normalizedFilter = activeFilter.trim().toLowerCase()
      const visibleTargets = normalizedFilter.length === 0
        ? specFiles
        : specFiles.filter((target) => {
            const haystack = `${target.path} ${target.description}`.toLowerCase()
            return haystack.includes(normalizedFilter)
          })

      console.log('\n[interactive] 📚 Available targets:')
      if (normalizedFilter.length > 0) {
        console.log(`  🔎 Filter: "${activeFilter}" (${visibleTargets.length}/${specFiles.length})`)
      }
      if (normalizedFilter.length > 0) {
        console.log(`  0) Run all filtered tests (${visibleTargets.length})`)
      } else {
        console.log('  0) Run all tests')
      }
      visibleTargets.forEach((target, index) => {
        console.log(`  ${index + 1}) ${target.path} - ${target.description}`)
      })
      console.log('  h) Open HTML report')
      console.log('  a) Clear filter')
      console.log('  r) Refresh test list')
      console.log('  q) Quit')

      const rawChoice = (await rl.question('\n[interactive] 👉 Select option: ')).trim()
      if (!rawChoice) {
        continue
      }

      const normalizedChoice = rawChoice.toLowerCase()
      if (normalizedChoice === 'q') {
        break
      }
      if (normalizedChoice === 'r') {
        specFiles = await listIntegrationSpecFiles()
        if (activeFilter.trim().length > 0) {
          console.log(`[interactive] 🔄 Refreshed test list (${specFiles.length} files), keeping filter "${activeFilter}".`)
        } else {
          console.log(`[interactive] 🔄 Refreshed test list (${specFiles.length} files).`)
        }
        continue
      }
      if (normalizedChoice === 'a') {
        activeFilter = ''
        console.log('[interactive] 🧹 Filter cleared.')
        console.log(`[interactive] 🔄 Refreshed test list (${specFiles.length} files).`)
        continue
      }
      if (normalizedChoice === 'h') {
        console.log('[interactive] 📊 Opening HTML report...')
        try {
          await openIntegrationHtmlReport(environment)
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          console.error(`[interactive] ❌ Failed to open report: ${message}`)
        }
        continue
      }

      const parsedIndex = Number.parseInt(rawChoice, 10)
      if (!Number.isFinite(parsedIndex) || parsedIndex < 0) {
        activeFilter = rawChoice
        const filteredCount = specFiles.filter((target) => {
          const haystack = `${target.path} ${target.description}`.toLowerCase()
          return haystack.includes(activeFilter.trim().toLowerCase())
        }).length
        if (filteredCount === 0) {
          console.error(`[interactive] ⚠️ No tests matched filter "${activeFilter}".`)
        } else {
          console.log(`[interactive] 🔎 Filtered list to "${activeFilter}" (${filteredCount} matches).`)
        }
        continue
      }

      if (parsedIndex === 0) {
        if (normalizedFilter.length > 0) {
          if (visibleTargets.length === 0) {
            console.error(`[interactive] ⚠️ No tests matched filter "${activeFilter}".`)
            continue
          }
          console.log(
            `[interactive] 🧪 Running ${visibleTargets.length} filtered test(s) for "${activeFilter}"...`,
          )
          try {
            await runPlaywrightSelection(
              environment,
              visibleTargets.map((target) => target.path),
              options,
            )
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            console.error(`[interactive] ❌ Test run failed: ${message}`)
          }
        } else {
          console.log('[interactive] 🧪 Running full integration suite...')
          try {
            await runPlaywrightSelection(environment, null, options)
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            console.error(`[interactive] ❌ Test run failed: ${message}`)
          }
        }
        const nextAction = await promptAfterRun(rl, environment)
        if (nextAction === 'quit') {
          break
        }
        continue
      }

      const selectedTarget = visibleTargets[parsedIndex - 1]
      if (!selectedTarget) {
        console.error(`[interactive] ⚠️ Selection out of range: ${parsedIndex}`)
        continue
      }

      console.log(`[interactive] 🧪 Running ${selectedTarget.path}...`)
      try {
        await runPlaywrightSelection(environment, selectedTarget.path, options)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        console.error(`[interactive] ❌ Test run failed: ${message}`)
      }
      const nextAction = await promptAfterRun(rl, environment)
      if (nextAction === 'quit') {
        break
      }
    }
  } finally {
    rl.close()
    await environment.stop()
  }
}
