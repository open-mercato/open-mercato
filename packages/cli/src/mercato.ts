import type { Redis as RedisClient } from 'ioredis'
// Note: Generated files and DI container are imported statically to avoid ESM/CJS interop issues.
// Commands that need to run before generation (e.g., `init`) handle missing modules gracefully.

import { deployProviders, selectDeployProvider } from './lib/deploy/providers'
import { getQueueProviderManifestPaths } from './lib/generators/queue-providers'
import { resolveQueueStrategySetting } from '@open-mercato/queue'
import {
  closeQueueProviders,
  describeQueueRouting,
  getExternalQueueStatus,
  isExternalQueueSelected,
  resolveQueueSelection,
} from '@open-mercato/queue/driver-runtime'
import { QueueDriverError } from '@open-mercato/queue/driver'
import { shouldAutoSpawnSchedulerController } from '@open-mercato/scheduler/trigger-provider'
import { closeManagedQueueWorkers, registerWorkerShutdownHook, runWorker } from '@open-mercato/queue/worker'
import { isProductionBuildPhase, startModuleRuntimes } from './lib/module-runtimes'
import { buildServerProcessEnvironment } from './lib/server-process-environment'
import { startDocumentsCollaboration } from './lib/documents-collaboration'
import { applyEnterpriseGdprStartupNotice } from '@open-mercato/shared/lib/enterprise/gdpr-warning-server'
import {
  assertTenantEncryptionKeyConfigured,
  DEV_SERVER_CHILD_ENV,
} from '@open-mercato/shared/lib/encryption/keyRequirement'
import type { Module, ModuleWorker } from '@open-mercato/shared/modules/registry'
import { getCliModules, hasCliModules, registerCliModules } from './registry'
export { getCliModules, hasCliModules, registerCliModules }
import { parseBooleanToken } from '@open-mercato/shared/lib/boolean'
import { createCliMaintenanceClient } from './lib/db/maintenance-client'
import { isEncryptionPolicyServiceCommand, isHelpRequest, requiresDatabaseRuntimeForMigration } from './lib/cli-bootstrap-mode'
export { isHelpRequest } from './lib/cli-bootstrap-mode'
import { runDatabaseTenantSetup } from '@open-mercato/shared/lib/db/setup'
import { runModuleIntegrationPresets } from '@open-mercato/shared/modules/setup'
import { runWithFreshDatabaseExecutionContext, isDatabaseRuntimeEnabled, resolveDatabaseConnectionUrl } from '@open-mercato/shared/lib/db/runtime'
import { runDatabaseCliCommand } from '@open-mercato/shared/lib/db/cli'
import { withSessionRevocationCommand } from './lib/revoke-all-sessions'
import { BOOTSTRAP_DEMO_OWNER } from '@open-mercato/shared/lib/auth/bootstrapDemoOwner'
import { getSslConfig } from '@open-mercato/shared/lib/db/ssl'
import { getPgSessionConfig } from '@open-mercato/shared/lib/db/session'
import { getRedisUrl } from '@open-mercato/shared/lib/redis/connection'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { redactCliArgs, redactCliText } from './lib/cli-output'
import { parseReinstallRedisConnection, resetRedisForReinstall } from './lib/redis-reinstall-reset'
import { formatInitSummary } from './lib/init-summary'
import { shouldEnableLoginDemoAccounts, writeLoginDemoAccountsEnv } from './lib/login-demo-env'
import {
  resolveInitDerivedSecrets,
  resolveInitSuperadminCredentials,
  resolveInitSuperadminDisplayPassword,
  resolveStandaloneDevSuperadminWarning,
} from './lib/init-secrets'
import { createInitTranslator } from './lib/init-i18n'
import {
  decideExistingDatabase,
  formatIncompleteInitializationMessage,
  formatSkipIfInitializedMessage,
  hasIncompleteInitialization,
  openInitializationSession,
  withInitializationClient,
  type InitializationSession,
} from './lib/init-existing-database'
import { assertEphemeralDatabaseConnection, assertEphemeralDatabaseOwnership, readEphemeralDatabaseGuard } from './lib/testing/ephemeral-database-guard'
import {
  resolveAutoSpawnWorkersMode,
  resolveLazySpawnMode,
  resolveLazyPollMs,
  resolveLazyRestart,
} from './lib/auto-spawn-workers'
import { startLazyWorkerSupervisor } from './lib/queue-worker-supervisor'
import { runQueueRedrive } from './lib/queue-redrive'
import { applyEventsSingleDeliveryGuard } from './lib/events-single-delivery'
import { createPerJobWorkerHandler } from './lib/worker-job-handler'
import {
  planWorkerConcurrency,
  resolveWorkerConnectionBudget,
  type WorkerConcurrencyPlan,
} from './lib/worker-connection-budget'
import {
  resolveAutoSpawnSchedulerMode,
  resolveLazySchedulerPollMs,
  resolveLazySchedulerRestart,
} from './lib/auto-spawn-scheduler'
import { probeEnabledSchedules, startLazySchedulerSupervisor } from './lib/scheduler-supervisor'
import {
  startInProcessGenerateWatcher,
  type GenerateWatcherHandle,
} from './lib/in-process-generate-watcher'
import type { GenerateWatchPlan, GenerateWatchSnapshot } from './lib/generate-watch-plan'
import type { GenerateWatchModuleTarget } from './lib/generate-watch-events'
import { readGenerateWatchRequest, runGenerateChildProcess } from './lib/generate-child-process'
import {
  resolveGenerateWatcherMode,
  type GenerateWatcherMode,
} from './lib/in-process-generate-watcher-mode'
import { parseModuleInstallArgs } from './lib/module-install-args'
import type { ModuleCommandResult } from './lib/module-install'
import { resolveNextBuildIdCandidate } from './lib/next-build-id'
import type { ServerStartDiscovery, ServerStartServices } from './lib/server-start-discovery'
import { acquireServerStartLock } from './lib/server-start-lock'
import {
  assertSingleInstanceStrategies,
  readInfraStrategySnapshot,
  resolveEffectiveCacheProviderSnapshot,
} from './lib/single-instance-strategy-guard'
import { createDevEnvReloader, watchDevEnvFiles } from './lib/dev-env-reload'
import { quotePostgresIdentifier } from './lib/db/identifiers'
import { confirmDatabaseReinstall, inspectDatabaseResetTarget, printDatabaseResetTarget } from './lib/db/reset-target'
import { getRegisteredDevSupervisorManifest } from './lib/dev-supervisor-manifest'
import { buildNextDevArgs } from './lib/next-dev-bundler'
import { buildNextStartArgs } from './lib/next-start-args'
// Lazy-imported to avoid pulling in `testcontainers` (devDependency) at startup
const lazyIntegration = () => import('./lib/testing/integration')
import type { ChildProcess } from 'node:child_process'
import path from 'node:path'
import fs from 'node:fs'

let envLoaded = false
let loadedEnvFilePath: string | null = null
const initialProcessEnvironmentEntries = Object.entries(process.env)

async function runWithCapturedExitCode(action: () => Promise<void>): Promise<number> {
  const previousExitCode = process.exitCode
  process.exitCode = undefined

  try {
    await action()
    return process.exitCode ?? 0
  } finally {
    process.exitCode = previousExitCode
  }
}

function getRegisteredCliWorkers(modules: Module[] = getCliModules()): ModuleWorker[] {
  const allWorkers: ModuleWorker[] = []
  for (const mod of modules) {
    if (mod.workers) {
      allWorkers.push(...mod.workers.map((worker) => ({
        ...worker,
        moduleId: worker.moduleId ?? mod.id,
      })))
    }
  }
  return allWorkers
}

/**
 * Picks the abandoned-job callback for a queue from its workers.
 *
 * The numeric queue options merge across a queue's workers with `Math.max`; two callbacks cannot
 * merge, so the first declared one wins. Silence there would make a genuine wiring mistake — two
 * handlers on one queue each expecting to report its abandoned jobs — look like it works while one of
 * them never runs.
 */
export function resolveQueueAbandonHook(
  queueName: string,
  queueWorkers: Array<Pick<ModuleWorker, 'id' | 'onJobAbandoned'>>,
  warn: (message: string) => void = console.warn,
): ModuleWorker['onJobAbandoned'] {
  const declaring = queueWorkers.filter((worker) => worker.onJobAbandoned)
  if (declaring.length > 1) {
    warn(
      `[worker] Queue "${queueName}" has ${declaring.length} workers declaring onJobAbandoned `
      + `(${declaring.map((worker) => worker.id).join(', ')}); using the first and ignoring the rest.`,
    )
  }
  return declaring[0]?.onJobAbandoned
}

/**
 * Resolves the requested concurrency for a queue at worker startup.
 *
 * An explicit `--concurrency=` flag always wins without importing worker modules.
 * Otherwise, each worker with a lazy `resolveConcurrency` resolver evaluates its
 * live `metadata.concurrency` (reading runtime env vars and coded defaults),
 * falling back to its static registry `concurrency` if the resolver fails or
 * returns a non-positive/non-finite value.
 */
export async function resolveQueueConcurrency(
  queueName: string,
  queueWorkers: Array<Pick<ModuleWorker, 'id' | 'concurrency' | 'resolveConcurrency'>>,
  concurrencyOverride?: number,
  warn: (message: string) => void = console.warn,
): Promise<number> {
  if (concurrencyOverride !== undefined) {
    return concurrencyOverride
  }
  const resolvedValues = await Promise.all(
    queueWorkers.map(async (worker) => {
      if (typeof worker.resolveConcurrency === 'function') {
        try {
          const dynamicConcurrency = await worker.resolveConcurrency()
          if (typeof dynamicConcurrency === 'number' && Number.isFinite(dynamicConcurrency)) {
            const floored = Math.floor(dynamicConcurrency)
            if (floored > 0) return floored
          }
        } catch (error) {
          reportTelemetryError(error, {
            module: 'cli',
            code: 'cli.worker_concurrency_resolve_failed',
            attributes: { queueName, workerId: worker.id },
          })
          const message = error instanceof Error ? error.message : String(error)
          warn(
            `[worker] Failed to resolve runtime concurrency for "${worker.id}" on queue "${queueName}" `
            + `(${message}); falling back to ${worker.concurrency}.`,
          )
        }
      }
      return Number.isFinite(worker.concurrency) ? worker.concurrency : 1
    }),
  )
  return Math.max(...resolvedValues, 1)
}

async function stopFailedWorkerGroup(): Promise<void> {
  const { setTimeout } = await import('node:timers/promises')
  const timer = new AbortController()
  const close = (async () => {
    try {
      await closeManagedQueueWorkers()
    } finally {
      await closeQueueProviders()
    }
  })()
  try {
    await Promise.race([
      close.catch(() => undefined),
      setTimeout(12_000, undefined, { signal: timer.signal }),
    ])
  } finally {
    timer.abort()
  }
}

function shouldEmbedLocalSchedulerInSharedWorker(env: NodeJS.ProcessEnv = process.env): boolean {
  return parseBooleanToken(env.OM_DEV_EMBED_SCHEDULER_IN_SHARED_WORKER) === true
}

export function padByCodePointWidth(value: string, targetWidth: number): string {
  const valueWidth = [...value].length
  if (valueWidth >= targetWidth) return value
  return `${value}${' '.repeat(targetWidth - valueWidth)}`
}

type ErrorWithCause = {
  message?: string
  code?: string
  cause?: unknown
  errors?: unknown[]
}

const TURBOPACK_CORRUPTION_PATTERNS = [
  'Failed to restore task data (corrupted database or bug)',
  'Unable to open static sorted file',
  'TurbopackInternalError',
]

// Next.js gives up on `.mercato/next/dev/lock` after 1000ms, so a dev server
// that lost a startup race against a still-shutting-down sibling needs a
// slightly longer pause before the retry can win the lock.
const DEV_COLD_START_RETRY_DELAY_MS = 1500

const BUILTIN_CLI_MODULE_IDS = new Set(['queue', 'generate', 'deploy', 'db', 'server', 'test', 'theme'])

function collectNestedErrors(error: unknown, seen = new Set<unknown>()): ErrorWithCause[] {
  if (!error || seen.has(error)) {
    return []
  }

  seen.add(error)

  if (typeof error !== 'object') {
    return [{ message: String(error) }]
  }

  const current = error as ErrorWithCause
  const nested: ErrorWithCause[] = [current]

  if (Array.isArray(current.errors)) {
    for (const item of current.errors) {
      nested.push(...collectNestedErrors(item, seen))
    }
  }

  if (current.cause) {
    nested.push(...collectNestedErrors(current.cause, seen))
  }

  return nested
}

function getDatabaseTargetLabel(): string {
  const rawUrl = process.env.DATABASE_URL?.trim()
  if (!rawUrl) {
    return 'the database configured by DATABASE_URL'
  }

  try {
    const parsed = new URL(rawUrl)
    const host = parsed.hostname || 'localhost'
    const port = parsed.port || '5432'
    const database = parsed.pathname.replace(/^\/+/, '') || '(default database)'
    return `PostgreSQL at ${host}:${port}/${database}`
  } catch {
    return 'the database configured by DATABASE_URL'
  }
}

function getFallbackErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  const nestedErrors = collectNestedErrors(error)

  return nestedErrors
    .map((item) => item.message?.trim() ?? '')
    .find((item) => item.length > 0)
    ?? (typeof message === 'string' && message.trim().length > 0 ? message : 'Unknown error')
}

function detectDatabaseConnectionIssue(
  error: unknown,
): { target: string; reason: 'refused the connection' | 'could not be resolved' } | null {
  const nestedErrors = collectNestedErrors(error)
  const hasConnectionRefused = nestedErrors.some((item) =>
    item.code === 'ECONNREFUSED' || /ECONNREFUSED|Connection refused|connect ECONNREFUSED/i.test(item.message || ''),
  )
  const hasDnsFailure = nestedErrors.some((item) =>
    item.code === 'ENOTFOUND'
      || item.code === 'EAI_AGAIN'
      || /ENOTFOUND|EAI_AGAIN|getaddrinfo/i.test(item.message || ''),
  )

  if (!hasConnectionRefused && !hasDnsFailure) {
    return null
  }

  return {
    target: getDatabaseTargetLabel(),
    reason: hasConnectionRefused ? 'refused the connection' : 'could not be resolved',
  }
}

function formatCliFailureMessage(modName: string, cmdName: string, error: unknown): string {
  const fallbackMessage = getFallbackErrorMessage(error)
  if (modName === 'entities' && cmdName === 'rotate-encryption-key' && process.env.OM_ROTATION_PROGRESS !== 'json') {
    return fallbackMessage.replace(/^\[internal\] /, '')
  }
  const databaseIssue = detectDatabaseConnectionIssue(error)

  const isDatabaseCommand = modName === 'db' && ['migrate', 'generate', 'greenfield'].includes(cmdName)
  const isDatabaseBackedRuntimeCommand =
    (modName === 'queue' && ['worker', 'status', 'clear'].includes(cmdName)) ||
    (modName === 'scheduler' && ['start'].includes(cmdName)) ||
    (modName === 'configs' && ['cache'].includes(cmdName))

  if (isDatabaseCommand && databaseIssue) {
    return `${databaseIssue.target} is not reachable: it ${databaseIssue.reason}. Start the database service or fix DATABASE_URL in .env, then retry \`yarn db:${cmdName}\`.`
  }

  if (isDatabaseBackedRuntimeCommand && databaseIssue) {
    return `${databaseIssue.target} is not reachable: it ${databaseIssue.reason}. This command needs PostgreSQL. Start the database service or fix DATABASE_URL in .env, then retry \`yarn mercato ${modName} ${cmdName}\`.`
  }

  return fallbackMessage
}

// Options that carry key material or credentials in every command that accepts them, so the
// echoed command line must never reproduce their values: argv is world-readable through
// `ps`/`/proc`, and this line additionally lands in terminal scrollback and CI logs.
const SENSITIVE_MODULE_CLI_OPTIONS = new Set([
  '--old-key',
  '--oldKey',
  '--password',
  '--api-key',
  '--apiKey',
])

// `--key` is ambiguous: it is a base64 encryption key in `seeds encrypt|decrypt|load` but a
// custom-field key in `entities add-field`, so it is redacted only where it means a secret.
const SENSITIVE_MODULE_CLI_OPTIONS_BY_COMMAND = new Map<string, string[]>([
  ['seeds:encrypt', ['--key']],
  ['seeds:decrypt', ['--key']],
  ['seeds:load', ['--key']],
])

function getSensitiveModuleCliOptions(commandKey: string): ReadonlySet<string> {
  const sensitive = new Set(SENSITIVE_MODULE_CLI_OPTIONS)
  for (const option of SENSITIVE_MODULE_CLI_OPTIONS_BY_COMMAND.get(commandKey) ?? []) sensitive.add(option)
  return sensitive
}

function formatInitFailureMessage(error: unknown): string {
  const fallbackMessage = getFallbackErrorMessage(error)
  const databaseIssue = detectDatabaseConnectionIssue(error)

  if (databaseIssue) {
    return `${databaseIssue.target} is not reachable: it ${databaseIssue.reason}. Start PostgreSQL or fix DATABASE_URL in .env, then retry \`yarn initialize\`.`
  }

  return fallbackMessage
}

// `create: false` only probes `pg_database` and never issues `CREATE DATABASE` — used by
// the ordinary (non-reinstall) init flow to decide *whether* a fresh database is about to
// be created, before credentials are validated. Creating eagerly there would persist a new
// database for a rejected fresh init with a missing/placeholder production password (#8974).
async function ensureDatabaseExists(dbUrl: string, options: { create?: boolean; databaseName?: string } = {}): Promise<boolean> {
  if (isDatabaseRuntimeEnabled()) return true
  const { create = true } = options
  let parsed: URL
  try {
    parsed = new URL(dbUrl)
  } catch {
    return true
  }

  const dbName = options.databaseName ?? parsed.pathname.replace(/^\/+/, '')
  if (!dbName) return true

  const maintenanceUrl = new URL(dbUrl)
  maintenanceUrl.pathname = '/postgres'

  const { Client } = await import('pg')
  const adminClient = new Client({ connectionString: maintenanceUrl.toString(), ssl: getSslConfig(), ...getPgSessionConfig() })

  try {
    await adminClient.connect()

    const result = await adminClient.query('SELECT 1 FROM pg_database WHERE datname = $1', [dbName])
    if (result.rows.length > 0) return true
    if (!create) return false

    console.log(`   Database "${dbName}" does not exist. Attempting to create it...`)
    try {
      await adminClient.query(`CREATE DATABASE ${quotePostgresIdentifier(dbName)}`)
      console.log(`   Database "${dbName}" created successfully.`)
      return true
    } catch (createError: unknown) {
      const msg = createError instanceof Error ? createError.message : String(createError)
      console.error(`   Failed to create database "${dbName}": ${msg}`)
      console.error(``)
      console.error(`   To create the database manually, connect to PostgreSQL and run:`)
      console.error(``)
      console.error(`     CREATE DATABASE "${dbName}";`)
      console.error(``)
      console.error(`   Or from the command line (as a superuser or the owner):`)
      console.error(``)
      console.error(`     createdb "${dbName}"`)
      console.error(``)
      console.error(`   On Windows with the default postgres user:`)
      console.error(``)
      console.error(`     psql -U postgres -c "CREATE DATABASE \\"${dbName}\\";"`)
      return false
    }
  } catch {
    return true
  } finally {
    try { await adminClient.end() } catch {}
  }
}

function isTurbopackCacheCorruption(output: string): boolean {
  return TURBOPACK_CORRUPTION_PATTERNS.some((pattern) => output.includes(pattern))
}

function removeTurbopackDevCache(appDir: string): void {
  fs.rmSync(path.join(appDir, '.mercato', 'next', 'dev'), { recursive: true, force: true })
}

export function emitCreatedEnvNotice(envPath: string, options: { quiet?: boolean } = {}): void {
  const writeNotice = options.quiet ? console.error : console.log
  writeNotice('')
  writeNotice('⚠️  No .env was found, so one was created from .env.example.')
  writeNotice(`   ${envPath}`)
  writeNotice('   A unique tenant encryption key was generated; keep it — data encrypted with it is unreadable without it.')
  writeNotice('   It carries the example placeholders — review DATABASE_URL and secrets before continuing.')
  writeNotice('')
}

async function ensureEnvLoaded(options: { createIfMissing?: boolean; quiet?: boolean } = {}) {
  if (envLoaded) return
  envLoaded = true
  const quietDotenv =
    options.quiet === true ||
    process.env.DOTENV_CONFIG_QUIET === '1' ||
    process.env.DOTENV_CONFIG_QUIET === 'true'

  // Try to find and load .env from the app directory
  // First, try to find the app directory via resolver
  try {
    const { createResolver } = await import('./lib/resolver.js')
    const resolver = createResolver()
    const appDir = resolver.getAppDir()

    // Load .env from app directory if it exists
    const envPath = path.join(appDir, '.env')
    if (
      options.createIfMissing !== false &&
      !fs.existsSync(envPath) &&
      process.env.NODE_ENV !== 'production'
    ) {
      const examplePath = path.join(appDir, '.env.example')
      if (fs.existsSync(examplePath)) {
        const { createEnvFileFromExample } = await import('./lib/env-example.js')
        createEnvFileFromExample(examplePath, envPath)
        emitCreatedEnvNotice(envPath, { quiet: quietDotenv })
      }
    }
    if (fs.existsSync(envPath)) {
      const dotenv = await import('dotenv')
      dotenv.config({ path: envPath, quiet: quietDotenv })
      loadedEnvFilePath = envPath
      return
    }
  } catch {
    // Resolver might fail during early init, fall back to default behavior
  }

  // Preserve dotenv/config's environment/argv options in the cwd fallback.
  const previousDotenvQuiet = process.env.DOTENV_CONFIG_QUIET
  try {
    if (quietDotenv) process.env.DOTENV_CONFIG_QUIET = 'true'
    await import('dotenv/config')
  } catch {
    // Environment loading remains best effort.
  } finally {
    if (quietDotenv) {
      if (previousDotenvQuiet === undefined) delete process.env.DOTENV_CONFIG_QUIET
      else process.env.DOTENV_CONFIG_QUIET = previousDotenvQuiet
    }
  }
}

/** The app `.env` that {@link ensureEnvLoaded} loaded, or null when it fell back to the cwd `dotenv/config`. */
export function getLoadedEnvFilePath(): string | null {
  return loadedEnvFilePath
}

/**
 * `mercato init` tenant-key gate: fills an empty key on a fresh install (D31, D40), then checks
 * the key source (Step 10). Returns an exit code to stop with, or null to continue.
 */
async function runInitEncryptionGate(options: { reinstall: boolean }): Promise<number | null> {
  const { fillFreshInstallEncryptionKey } = await import('./lib/fresh-install-encryption-key')
  const fill = await fillFreshInstallEncryptionKey({ envPath: loadedEnvFilePath, reinstall: options.reinstall })
  const [{ resolveEncryptionUnavailablePolicy }, { runInitEncryptionPreflight }, { HashicorpVaultKmsService }] = await Promise.all([
    import('@open-mercato/shared/lib/encryption/toggles'),
    import('./lib/init-encryption-preflight'),
    import('@open-mercato/shared/lib/encryption/kms'),
  ])
  const result = await runInitEncryptionPreflight({
    policy: resolveEncryptionUnavailablePolicy(),
    envPath: loadedEnvFilePath,
    fill,
    prepareDriver: async () => {
      const [{ createResolver }, { generateKmsDrivers }, { prepareKmsDriverFromAppRoot }] = await Promise.all([
        import('./lib/resolver'),
        import('./lib/generators'),
        import('@open-mercato/shared/lib/bootstrap/dynamicLoader'),
      ])
      const resolver = createResolver()
      await generateKmsDrivers({ resolver, quiet: true })
      await prepareKmsDriverFromAppRoot(resolver.getAppDir())
    },
    createVaultClient: () => new HashicorpVaultKmsService(),
  })
  const print = result.status === 'abort' ? console.error : result.status === 'warn' ? console.warn : console.log
  for (const line of result.lines) print(line)
  return result.status === 'abort' ? result.exitCode : null
}

function resolveInstalledBinary(baseDirs: string[], relativeBinPath: string): string {
  const checked = new Set<string>()
  for (const baseDir of baseDirs) {
    const candidate = path.join(baseDir, 'node_modules', relativeBinPath)
    checked.add(candidate)
    if (fs.existsSync(candidate)) return candidate
  }
  throw new Error(
    `Could not find installed binary "${relativeBinPath}". Checked: ${Array.from(checked).join(', ')}`,
  )
}

type ManagedProcessExitResult = {
  label: string
  code: number | null
  signal: NodeJS.Signals | null
}

type DevServerRestartResult = {
  label: string
  restart: true
  filePath: string
}

type DevServerExitResult = ManagedProcessExitResult | DevServerRestartResult

function resolveDevRuntimeBaseUrl(environment: NodeJS.ProcessEnv = process.env): string {
  const configured =
    environment.APP_URL
    ?? environment.NEXT_PUBLIC_APP_URL
    ?? environment.NEXTAUTH_URL
  if (configured?.trim()) {
    return configured.trim().replace(/\/+$/, '')
  }
  return `http://localhost:${environment.PORT?.trim() || '3000'}`
}

function writeDevSplashChildState(state: Record<string, unknown>): void {
  if (process.env.OM_DEV_SPLASH_RUNTIME_WRAPPER === '1') return
  const stateFile = process.env.OM_DEV_SPLASH_CHILD_STATE_FILE
  if (!stateFile?.trim()) return

  try {
    fs.mkdirSync(path.dirname(stateFile), { recursive: true })
    fs.writeFileSync(stateFile, `${JSON.stringify({
      mode: process.env.OM_DEV_SPLASH_MODE || 'dev',
      failed: false,
      failureLines: [],
      failureCommand: null,
      ...state,
    }, null, 2)}\n`)
  } catch {
    // Splash state is best-effort; terminal logs remain authoritative.
  }
}

function writeDevSplashRuntimeStarting(detail = 'Starting Next.js dev server'): void {
  writeDevSplashChildState({
    phase: 'Preparing app runtime',
    detail,
    ready: false,
    readyUrl: null,
    loginUrl: null,
    progressLabel: 'Launching app runtime',
    activity: detail,
  })
}

function resolveSplashProgressFallback(): { current: number; total: number } {
  const current = Number.parseInt(process.env.OM_DEV_SPLASH_STAGE_CURRENT ?? '', 10)
  const total = Number.parseInt(process.env.OM_DEV_SPLASH_STAGE_TOTAL ?? '', 10)
  if (Number.isFinite(current) && Number.isFinite(total) && total > 0) {
    return { current, total }
  }
  if (process.env.OM_DEV_SPLASH_MODE === 'greenfield' || process.env.OM_DEV_SPLASH_MODE === 'setup') {
    return { current: 5, total: 5 }
  }
  return { current: 3, total: 3 }
}

function writeDevSplashRuntimeRestarting(reason: string): void {
  const progress = resolveSplashProgressFallback()
  writeDevSplashChildState({
    phase: 'App runtime is restarting',
    detail: `Reason: ${reason}`,
    ready: false,
    readyUrl: null,
    loginUrl: null,
    progressCurrent: progress.current,
    progressTotal: progress.total,
    progressLabel: 'Restarting app runtime',
    activity: `App runtime restart: ${reason}`,
  })
}

function writeDevSplashRuntimeReady(reason?: string): void {
  const readyUrl = resolveDevRuntimeBaseUrl()
  const progress = resolveSplashProgressFallback()
  writeDevSplashChildState({
    phase: 'App is ready',
    detail: reason ? `Restart completed after ${reason}` : 'Next.js dev server is ready',
    ready: true,
    readyUrl,
    loginUrl: `${readyUrl}/login`,
    progressCurrent: progress.current,
    progressTotal: progress.total,
    progressPercent: 100,
    progressLabel: 'App is ready',
    activity: reason ? `Restart completed after ${reason}` : 'App runtime is ready',
  })
}

function resolveDevWarmupReadyTimeoutMs(environment: NodeJS.ProcessEnv = process.env): number {
  const parsed = Number.parseInt(environment.OM_DEV_WARMUP_READY_TIMEOUT_MS ?? '', 10)
  if (Number.isFinite(parsed) && parsed >= 0) return parsed
  return 300_000
}

async function waitForDevWarmupReadyFile(
  filePath: string | undefined,
  options: {
    timeoutMs?: number
    signal?: AbortSignal
  } = {},
): Promise<'ready' | 'timeout' | 'aborted'> {
  const normalized = filePath?.trim()
  if (!normalized) return 'ready'
  const timeoutMs = options.timeoutMs ?? resolveDevWarmupReadyTimeoutMs()
  const startedAt = Date.now()

  while (true) {
    if (options.signal?.aborted) return 'aborted'
    try {
      if (fs.existsSync(normalized)) return 'ready'
    } catch {
      // Keep polling; the runtime wrapper owns this best-effort marker.
    }
    if (timeoutMs >= 0 && Date.now() - startedAt >= timeoutMs) return 'timeout'
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
}

type ModuleCommandLookupResult =
  | {
      status: 'ok'
      module: Module
      command: NonNullable<Module['cli']>[number]
    }
  | {
      status: 'missing-module' | 'missing-cli' | 'missing-command'
    }

function waitForManagedProcessExit(proc: ChildProcess, label: string): Promise<ManagedProcessExitResult> {
  return new Promise((resolve) => {
    proc.on('exit', (code, signal) => {
      resolve({ label, code, signal })
    })
  })
}

function isExpectedManagedExitSignal(signal: NodeJS.Signals | null): boolean {
  return signal === 'SIGINT' || signal === 'SIGTERM'
}

const SHUTDOWN_SIGNAL_EXIT_CODES = new Set([130, 143])

function isExpectedManagedExit(
  result: ManagedProcessExitResult,
  options: { stopping?: boolean } = {},
): boolean {
  if (isExpectedManagedExitSignal(result.signal)) return true

  // Queue workers handle SIGINT/SIGTERM themselves so they can close queue
  // resources before exiting. That graceful path calls process.exit(0), which
  // reports as { code: 0, signal: null } to the supervising server process.
  if (options.stopping !== true) return false
  return result.code === 0 || (result.code !== null && SHUTDOWN_SIGNAL_EXIT_CODES.has(result.code))
}

function formatManagedProcessExitStatus(result: ManagedProcessExitResult): string {
  if (typeof result.code === 'number') {
    return `exit code ${result.code}`
  }
  if (result.signal) {
    return `signal ${result.signal}`
  }
  return 'an unknown status'
}

function createManagedProcessExitError(result: ManagedProcessExitResult): Error {
  return new Error(`[server] ${result.label} exited unexpectedly with ${formatManagedProcessExitStatus(result)}.`)
}

function isDevServerRestartResult(result: DevServerExitResult): result is DevServerRestartResult {
  return 'restart' in result && result.restart === true
}

function formatQueueWorkerLabel(queueNames: string[]): string {
  if (queueNames.length === 0) return 'Queue worker'
  const sorted = [...queueNames].sort((a, b) => a.localeCompare(b))
  const preview = sorted.length > 4 ? `${sorted.slice(0, 4).join(', ')}, +${sorted.length - 4} more` : sorted.join(', ')
  return `Queue worker (${preview})`
}

/**
 * Fit the requested per-queue worker concurrency to the worker process's DB
 * connection budget and log the resolved plan. Since each job runs in its own
 * request container (one pooled connection per in-flight job), the sum of worker
 * concurrency is the worker's peak connection demand — it MUST stay within the
 * pool so background jobs cannot starve the request/onboarding path that shares
 * the same database.
 */
async function resolveWorkerBudgetPlan(
  requestedByQueue: { queue: string; concurrency: number }[],
): Promise<WorkerConcurrencyPlan> {
  const { resolvePoolConfig } = await import('@open-mercato/shared/lib/db/mikro')
  const poolMax = resolvePoolConfig(process.env).poolMax
  const budget = resolveWorkerConnectionBudget(process.env, poolMax)
  const plan = planWorkerConcurrency(requestedByQueue, budget)

  console.log(
    `[worker] DB connection budget: ${plan.budget} (pool max ${poolMax}); ` +
      `requested Σconcurrency ${plan.totalRequested}, effective ${plan.totalEffective}`,
  )
  if (plan.clamped) {
    const perQueue = plan.entries
      .map((entry) => `${entry.queue}=${entry.effective}/${entry.requested}`)
      .join(', ')
    console.warn(
      `[worker] Worker concurrency clamped to fit the DB connection budget (${plan.budget}): ${perQueue}. ` +
        `Raise DB_POOL_MAX or set OM_WORKERS_DB_CONNECTION_BUDGET to change this. ` +
        `Keep web_pool_max + worker_pool_max + overhead <= Postgres max_connections.`,
    )
  }
  if (plan.belowQueueFloor) {
    console.warn(
      `[worker] DB connection budget (${plan.budget}) is smaller than the number of queues ` +
        `(${requestedByQueue.length}); every queue runs at concurrency 1 and total demand ` +
        `(${plan.totalEffective}) still exceeds the budget. Raise DB_POOL_MAX.`,
    )
  }
  return plan
}

function lookupModuleCommand(
  allModules: Module[],
  moduleName: string,
  commandName: string,
): ModuleCommandLookupResult {
  const mod = allModules.find((entry) => entry.id === moduleName)
  if (!mod) {
    return { status: 'missing-module' }
  }

  if (!mod.cli || mod.cli.length === 0) {
    return { status: 'missing-cli' }
  }

  const command = mod.cli.find((entry) => entry.command === commandName)
  if (!command) {
    return { status: 'missing-command' }
  }

  return {
    status: 'ok',
    module: mod,
    command,
  }
}

export function getServerStartDiscovery(): ServerStartDiscovery {
  const modules = getCliModules()
  if (isDatabaseRuntimeEnabled() || modules.some((module) => module.id === 'server')) return 'full'
  return {
    workers: getRegisteredCliWorkers(modules).map(({ id, moduleId, queue, concurrency }) => ({
      id, moduleId, queue, concurrency,
    })),
    schedulerStartStatus: lookupModuleCommand(modules, 'scheduler', 'start').status,
  }
}

function describeMissingModuleCommand(result: Exclude<ModuleCommandLookupResult, { status: 'ok' }>): string {
  switch (result.status) {
    case 'missing-module':
      return 'module not enabled'
    case 'missing-cli':
      return 'module has no CLI commands'
    case 'missing-command':
      return 'command not found'
  }
}

function ensureNextBuildIdInConfiguredDistDir(appDir: string): void {
  const configuredDistDir = path.join(appDir, '.mercato', 'next')
  const configuredBuildIdPath = path.join(configuredDistDir, 'BUILD_ID')
  const configuredBuildId = resolveNextBuildIdCandidate(configuredDistDir)
  if (configuredBuildId) {
    if (!fs.existsSync(configuredBuildIdPath)) {
      fs.mkdirSync(path.dirname(configuredBuildIdPath), { recursive: true })
      fs.writeFileSync(configuredBuildIdPath, configuredBuildId, 'utf8')
      console.warn('[server] Reconstructed BUILD_ID inside .mercato/next from existing build artifacts.')
    }
    return
  }

  const fallbackDistDir = path.join(appDir, '.next')
  const fallbackBuildId = resolveNextBuildIdCandidate(fallbackDistDir)
  if (!fallbackBuildId) {
    return
  }

  fs.mkdirSync(path.dirname(configuredBuildIdPath), { recursive: true })
  fs.writeFileSync(configuredBuildIdPath, fallbackBuildId, 'utf8')
  console.warn(
    '[server] Recovered BUILD_ID from .next build artifacts into .mercato/next to match the configured distDir.',
  )
}

function printModuleCommandResult(result: ModuleCommandResult, alreadyEnabledNote?: string): void {
  if (!result.registrationChanged) {
    console.log(`\nℹ️  Module "${result.moduleId}" from "${result.from}" is already enabled in modules.ts. Nothing to change.`)
    if (alreadyEnabledNote) {
      console.log(alreadyEnabledNote)
    }
    console.log('')
    return
  }

  console.log(`\n✅ Module "${result.moduleId}" enabled from ${result.from}.\n`)
  console.log('Next steps:')
  console.log('  1. Review generated files if needed: .mercato/generated/')
  console.log('  2. Start dev:                         yarn dev')
}

async function handleDirectEjectCommand(args: string[]): Promise<number> {
  const { createResolver } = await import('./lib/resolver')
  const { listEjectableModules, ejectModule } = await import('./lib/eject')
  const resolver = createResolver()
  const commandArgs = args.filter(Boolean)
  const isList = commandArgs.includes('--list') || commandArgs.includes('-l')
  const moduleId = isList ? undefined : commandArgs.find((arg) => !arg.startsWith('-'))

  if (isList || !moduleId) {
    const ejectable = listEjectableModules(resolver)
    if (ejectable.length === 0) {
      console.log('No ejectable modules found.')
    } else {
      console.log('Ejectable modules:\n')
      for (const mod of ejectable) {
        const desc = mod.description ? ` — ${mod.description}` : ''
        console.log(`  ${mod.id} (from: ${mod.from})${desc}`)
      }
      console.log('\nUsage: yarn mercato eject <moduleId>')
    }
    return 0
  }

  console.log(`Ejecting module "${moduleId}"...`)
  ejectModule(resolver, moduleId)
  console.log(`\n✅ Module "${moduleId}" ejected successfully!\n`)
  console.log('Next steps:')
  console.log('  1. Run generators:  yarn mercato generate all')
  console.log(`  2. Customize:       edit src/modules/${moduleId}/`)
  console.log('  3. Start dev:       yarn dev')
  return 0
}

// Helper to run a CLI command directly (without spawning a process)
async function runModuleCommand(
  allModules: Module[],
  moduleName: string,
  commandName: string,
  args: string[] = [],
  options: { optional?: boolean; silentOptional?: boolean } = {},
): Promise<boolean> {
  const resolved = lookupModuleCommand(allModules, moduleName, commandName)
  if (resolved.status !== 'ok') {
    if (options.optional) {
      if (!options.silentOptional) {
        console.log(`⏭️  Skipping "${moduleName}:${commandName}" — ${describeMissingModuleCommand(resolved)}`)
      }
      return false
    }
    switch (resolved.status) {
      case 'missing-module':
        throw new Error(`Module not found: "${moduleName}"`)
      case 'missing-cli':
        throw new Error(`Module "${moduleName}" has no CLI commands`)
      case 'missing-command':
        throw new Error(`Command "${commandName}" not found in module "${moduleName}"`)
    }
  }

  await runDatabaseCliCommand(resolved.command, args, `${moduleName}:${commandName}`)
  return true
}

async function runPostGenerateStructuralInvalidation(quiet: boolean): Promise<void> {
  try {
    const { createResolver } = await import('./lib/resolver')
    const resolver = createResolver()
    const appDir = resolver.getAppDir()
    const hasConfigsModule = resolver.loadEnabledModules().some((module) => module.id === 'configs')

    if (!hasConfigsModule) {
      if (!quiet) {
        console.log('[generate] Skipping structural invalidation: the "configs" module is not enabled in this app.')
      }
      return
    }

    const { runPostGenerateStructuralInvalidation: invalidate } = await import('./lib/post-generate-invalidation')
    if (!quiet) {
      console.log('[generate] Invalidating generated structure...')
    }
    const result = await invalidate(appDir)
    if (!quiet) {
      if (result.cacheError) {
        console.log(`[generate] Structural cache purge skipped: ${formatCliFailureMessage('configs', 'cache', result.cacheError)}`)
      }
      if (result.generatedFilesError) {
        console.log(`[generate] Generated artifact refresh skipped: ${formatCliFailureMessage('generate', 'refresh', result.generatedFilesError)}`)
      }
      console.log(
        `[generate] Structural invalidation completed (${result.cacheEntriesDeleted} cache entr${result.cacheEntriesDeleted === 1 ? 'y' : 'ies'}, ${result.generatedFilesTouched.length} generated artifact${result.generatedFilesTouched.length === 1 ? '' : 's'} refreshed).`,
      )
    }
  } catch (error) {
    if (!quiet) {
      const message = formatCliFailureMessage('configs', 'cache', error)
      console.log(`[generate] Skipping structural invalidation: ${message}`)
    }
  }
}


async function runGeneratorSuiteWithStructuralInvalidation(
  quiet: boolean,
  plan?: GenerateWatchPlan,
  onOpenApiCascade?: (reason: string) => void,
): Promise<void> {
  // Keep the generator/compiler graph out of ordinary CLI and server bootstrap.
  const { runGenerateWatchSuite } = await import('./lib/generate-watch-runner')
  const generatedFilesChanged = await runGenerateWatchSuite(quiet, plan, undefined, onOpenApiCascade)
  if (!generatedFilesChanged) {
    if (!quiet) {
      console.log('[generate] Generated outputs unchanged; skipping structural invalidation.')
    }
    return
  }
  await runPostGenerateStructuralInvalidation(quiet)
}

async function runWatchGeneratorSuite(plan: GenerateWatchPlan | undefined, logCascade: boolean): Promise<void> {
  // Keep resolver setup behind command dispatch; other CLI modes do not need it.
  const { resolveEnvironment } = await import('./lib/resolver')
  const { rootDir, appDir } = resolveEnvironment()
  await runGenerateChildProcess({
    mercatoBin: resolveInstalledBinary([rootDir, appDir], '@open-mercato/cli/bin/mercato'),
    cwd: process.cwd(),
    quiet: true,
    watchRequest: { plan, logCascade },
  })
}

/** Shared snapshot and event runtime for standalone and embedded watchers. */
async function createGenerateWatchRuntime(quiet = false) {
  // Compiler-backed discovery is only needed by the generation watcher.
  const [
    { createResolver },
    {
      collectGenerateWatchStructureSnapshot,
      createGenerateWatchStructureCache,
      diffGenerateWatchStructureSnapshots,
    },
    { planGenerateWatchChanges },
    { createGenerateWatchChangeSignal, resolveGenerateWatchTargets },
    { resolveStandaloneSourceMirrorBase },
    { getOpenApiWatchInputs },
    { getWebResearchAdapterWatchInputs },
    { getCacheProviderManifestPaths },
    { getKmsDriverManifestPaths },
    { getOcrProviderManifestPaths },
    { getBackupStorageProviderManifestPaths },
    { getStorageProviderManifestPaths },
    { getSearchTokenProviderManifestPaths },
    { getFulltextProviderManifestPaths },
    { getSchedulerProviderManifestPaths },
    { getRateLimitAdmissionProviderManifestPaths },
    { getRateLimitProviderManifestPaths },
    { getEventTransportProviderManifestPaths },
    { getVectorProviderManifestPaths },
  ] = await Promise.all([
    import('./lib/resolver'),
    import('./lib/generate-watch-structure'),
    import('./lib/generate-watch-plan'),
    import('./lib/generate-watch-events'),
    import('./lib/generators/scanner'),
    import('./lib/generators/openapi'),
    import('./lib/generators/web-research-adapters'),
    import('./lib/generators/cache-providers'),
    import('./lib/generators/kms-drivers'),
    import('./lib/generators/ocr-providers'),
    import('./lib/generators/backup-storage-providers'),
    import('./lib/generators/storage-providers'),
    import('./lib/generators/search-token-providers'),
    import('./lib/generators/fulltext-providers'),
    import('./lib/generators/scheduler-providers'),
    import('./lib/generators/rate-limit-admission-providers'),
    import('./lib/generators/rate-limit-providers'),
    import('./lib/generators/event-transport-providers'),
    import('./lib/generators/vector-providers'),
  ])

  let latestSnapshot: GenerateWatchSnapshot | undefined
  const structureCache = createGenerateWatchStructureCache()

  const collectWatchState = () => {
    const resolver = createResolver()
    const moduleRoots: Array<GenerateWatchModuleTarget & { moduleId: string; from?: string }> = []
    const additionalInputs = new Set<string>()
    const outputDirectories = new Set<string>([resolver.getOutputDir()])
    for (const directory of [resolver.getRootDir(), resolver.getAppDir()]) {
      for (const fileName of ['package.json', 'tsconfig.json', 'tsconfig.base.json', 'yarn.lock', 'package-lock.json', 'pnpm-lock.yaml']) {
        additionalInputs.add(path.join(directory, fileName))
      }
    }
    const adapterInputs = getWebResearchAdapterWatchInputs(resolver)
    const openapiInputs = getOpenApiWatchInputs(resolver)
    const watchAppPackageFallbacks = resolver.isMonorepo()
    for (const entry of resolver.loadEnabledModules()) {
      if (watchAppPackageFallbacks) {
        outputDirectories.add(resolver.getPackageOutputDir(entry.from ?? '@open-mercato/core'))
      }
      const roots = resolver.getModulePaths(entry)
      const watchPackageBase = entry.from !== '@app' || watchAppPackageFallbacks
      // Monorepo modules generate from source; their compiled dist trees are build output.
      const compiledBase = watchAppPackageFallbacks && !roots.pkgBase.includes(`${path.sep}dist${path.sep}`) ? [] : ['dist']
      const additionalModuleBases = watchPackageBase
        ? ['src', ...compiledBase].map((folder) => path.join(resolver.getPackageRoot(entry.from), folder, 'modules', entry.id))
        : []
      moduleRoots.push({
        ...roots,
        moduleId: entry.id,
        from: entry.from,
        watchPackageBase,
        additionalModuleBases,
      })
    }
    return {
      modulesFile: resolver.getModulesConfigPath(),
      moduleRoots,
      additionalInputs: [...additionalInputs],
      openapiInputs,
      webResearchAdapterInputs: adapterInputs.manifestPaths,
      webResearchAdapterFullReasons: adapterInputs.fullReasons,
      cacheProviderInputs: getCacheProviderManifestPaths(resolver.getAppDir()),
      kmsDriverInputs: getKmsDriverManifestPaths(resolver.getAppDir()),
      ocrProviderInputs: getOcrProviderManifestPaths(resolver.getAppDir()),
      queueProviderInputs: getQueueProviderManifestPaths(resolver.getAppDir()),
      backupStorageProviderInputs: getBackupStorageProviderManifestPaths(resolver.getAppDir()),
      storageProviderInputs: getStorageProviderManifestPaths(resolver.getAppDir()),
      searchTokenProviderInputs: getSearchTokenProviderManifestPaths(resolver.getAppDir()),
      fulltextProviderInputs: getFulltextProviderManifestPaths(resolver.getAppDir()),
      schedulerProviderInputs: getSchedulerProviderManifestPaths(resolver.getAppDir()),
      rateLimitAdmissionProviderInputs: getRateLimitAdmissionProviderManifestPaths(resolver.getAppDir()),
      rateLimitProviderInputs: getRateLimitProviderManifestPaths(resolver.getAppDir()),
      eventTransportProviderInputs: getEventTransportProviderManifestPaths(resolver.getAppDir()),
      vectorProviderInputs: getVectorProviderManifestPaths(resolver.getAppDir()),
      shallowDirectories: adapterInputs.directoryPaths,
      appSourceDir: path.join(resolver.getAppDir(), 'src'),
      outputDir: resolver.getOutputDir(),
      outputDirectories: [...outputDirectories].sort((left, right) => left.localeCompare(right)),
    }
  }

  return {
    computeStructureChecksum: () =>
      collectGenerateWatchStructureSnapshot(collectWatchState(), structureCache).checksum,
    incremental: {
      capture: () => {
        latestSnapshot = collectGenerateWatchStructureSnapshot(collectWatchState(), structureCache)
        return latestSnapshot
      },
      plan: (previous: GenerateWatchSnapshot, next: GenerateWatchSnapshot) =>
        planGenerateWatchChanges(diffGenerateWatchStructureSnapshots(previous, next), next.fullReasons),
    },
    changeSignal: createGenerateWatchChangeSignal({
      onSkippedDirectory: quiet
        ? undefined
        : (directory) => console.log(`[generate:watch] Skipping missing watch directory: ${directory}`),
      getWatchTargets: () => resolveGenerateWatchTargets({
        ...collectWatchState(),
        snapshot: latestSnapshot,
        resolveSourceMirrorBase: resolveStandaloneSourceMirrorBase,
      }),
    }),
  }
}

// Build all CLI modules (registered + built-in)
async function buildAllModules(): Promise<Module[]> {
  const modules = getCliModules()

  // Load optional app-level CLI commands
  let appCli: any[] = []
  try {
    const dynImport: any = (Function('return import') as any)()
    const app = await dynImport.then((f: any) => f('@/cli')).catch(() => null)
    if (app && Array.isArray(app?.default)) appCli = app.default
  } catch {}

  const all = modules.slice()

  if (appCli.length) all.push({ id: 'app', cli: appCli } as any)

  return all
}

// Top-level commands that return before the module dispatcher and therefore never reach its
// generic help branch. Without an entry here, `mercato init --help` runs a full install.
const TOP_LEVEL_COMMAND_HELP: Record<string, string[]> = {
  init: [
    'Usage: mercato init [--reinstall|-r [--yes]] [--skip-if-initialized] [--no-examples] [--no-demo-users] [--stresstest [--lite] [--count=<n>]]',
    'Initializes this app: installs dependencies, runs generators, applies migrations and seeds data.',
    createInitTranslator(process.env)('cli.reset.reinstallHelp'),
  ],
  'agentic:init': [
    'Usage: mercato agentic:init [--force]',
    'Scaffolds the agentic harness (AGENTS.md, .ai/ config and skills) into this app.',
  ],
  'seed:defaults': [
    'Usage: mercato seed:defaults [--module <moduleId>]',
    'Runs every enabled module\'s seedDefaults hook, or only the named module\'s.',
    'Integration env presets (applyIntegrationPresets) run only for tenant UUIDs listed in OM_INTEGRATION_PRESET_TENANTS.',
  ],
  'umes:list': [
    'Usage: mercato umes:list',
    'Lists the extension points every enabled module declares.',
  ],
  'umes:inspect': [
    'Usage: mercato umes:inspect --module <moduleId>',
    'Prints the extension surface a single module declares.',
  ],
  'umes:check': [
    'Usage: mercato umes:check',
    'Validates declared extension points against the modules that implement them.',
  ],
}

// A help invocation must never materialize .env from .env.example — asking what the flags are
// should not mutate the working tree, least of all with the example's placeholder DATABASE_URL.
// `module search` and `module info` only read the catalog, so they never create .env either, and
// their output stays clean: dotenv prints its `injected env` line on stdout, which breaks
// `--json | jq` and agents that parse the tools@1 contract. Any `--json` run stays quiet.
export function resolveEnvBootstrapOptions(parts: string[]): { createIfMissing: boolean; quiet: boolean } {
  const first = parts[0]
  const opaqueEnvCommand = first === 'deploy' || first === 'telemetry' || first === 'theme'
  const readOnlyModuleCommand = (first === 'module' && (parts[1] === 'search' || parts[1] === 'info'))
    || (first === 'documents' && parts[1] === 'doctor')
  const uiBlocksCommand = first === 'ui'
  const jsonOutput = parts.includes('--json')
  const ephemeralStop =
    first === 'test:ephemeral:stop' ||
    (first === 'test:ephemeral' && parts[1] === 'stop') ||
    (first === 'test' && (parts[1] === 'ephemeral:stop' || (parts[1] === 'ephemeral' && parts[2] === 'stop')))
  const detachedEphemeral =
    ephemeralStop ||
    (first === 'test:ephemeral' && parts.includes('--detach')) ||
    (first === 'test' && parts[1] === 'ephemeral' && parts.includes('--detach'))
  const quietGeneration = first === 'generate' && (parts.includes('--quiet') || parts.includes('-q'))
  const helpRequested = isHelpRequest(parts)
  return {
    createIfMissing: !helpRequested && !opaqueEnvCommand && !readOnlyModuleCommand && !uiBlocksCommand && !ephemeralStop,
    quiet: helpRequested || opaqueEnvCommand || readOnlyModuleCommand || uiBlocksCommand || jsonOutput || detachedEphemeral || quietGeneration,
  }
}

export async function run(argv = process.argv, serverStartServices?: ServerStartServices) {
  const [, , ...parts] = argv
  const [first, second, ...remaining] = parts
  const quietGeneration = first === 'generate' && (parts.includes('--quiet') || parts.includes('-q'))
  // Help must never have side effects: it must not create .env, and must not fall through
  // to the command it is asking about.
  const helpRequested = isHelpRequest(parts)
  if (first !== 'deploy') await ensureEnvLoaded(resolveEnvBootstrapOptions(parts))
  const serverStart = first === 'server' && second === 'start'
  if (!helpRequested && (serverStart || isEncryptionPolicyServiceCommand(first, second))) {
    const { assertEncryptionKeyPolicy, isPublishedEncryptionKeyError } = await import('@open-mercato/shared/lib/encryption/keyPolicy')
    if (serverStart) delete process.env.OM_ALLOW_PUBLISHED_DEV_KEY
    try {
      assertEncryptionKeyPolicy(serverStart ? { ...process.env, NODE_ENV: 'production' } : process.env)
    } catch (error) {
      if (!isPublishedEncryptionKeyError(error)) throw error
      process.stderr.write(`${error.message}\n`)
      return 1
    }
  }


  // Object.hasOwn, not a truthiness check: the map is indexed with raw user input, and an
  // inherited Object.prototype member (`constructor`, `toString`, …) would otherwise pass the
  // guard and then fail to iterate instead of reporting the module as not found.
  if (helpRequested && first && Object.hasOwn(TOP_LEVEL_COMMAND_HELP, first)) {
    for (const line of TOP_LEVEL_COMMAND_HELP[first]) console.log(`  ${line}`)
    return 0
  }

  if (first === 'init') return runInit(parts)

  // Handle agentic:init command (bootstrap-free)
  if (first === 'agentic:init') {
    const { runAgenticInit } = await import('./lib/agentic-init')
    const exitCode = await runAgenticInit(parts.slice(1))
    return exitCode
  }

  // Handle telemetry command (bootstrap-free) — wires @open-mercato/telemetry
  // into an app scaffolded before telemetry existed.
  if (first === 'telemetry') {
    if (second === 'init') {
      const { runTelemetryInit } = await import('./lib/telemetry-init')
      return runTelemetryInit(remaining.filter(Boolean))
    }
    console.log('Usage: yarn mercato telemetry init [--dry-run]')
    console.log('  Wires @open-mercato/telemetry into this app (package.json, .env,')
    console.log('  instrumentation.ts, next.config.ts, and the API dispatcher).')
    console.log('  Idempotent and safe to re-run. Use --dry-run to preview changes.')
    return second && second !== 'help' && second !== '--help' && second !== '-h' ? 1 : 0
  }

  if (first === 'ui') {
    try {
      const { createResolver } = await import('./lib/resolver')
      const { resolveInstalledPackageRoot } = await import('./lib/module-package')
      const { runUiCommand } = await import('./lib/ui-blocks-command')
      const { UI_PACKAGE_NAME } = await import('./lib/ui-blocks-source')
      const resolver = createResolver()
      return runUiCommand(
        parts.slice(1),
        { appDir: resolver.getAppDir(), uiPackageRoot: resolveInstalledPackageRoot(resolver, UI_PACKAGE_NAME) },
        { log: (message) => console.log(message), error: (message) => console.error(message) },
      )
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error)
      console.error(`UI command failed: ${message}`)
      return 1
    }
  }

  if (first === 'module') {
    try {
      const subcommand = second
      const commandArgs = remaining.filter(Boolean)

      if (!subcommand || subcommand === 'help' || subcommand === '--help' || subcommand === '-h') {
        console.log('Usage: yarn mercato module <add|enable|eject|search|info|list|doctor|scaffold> ...')
        console.log('  yarn mercato module add <packageSpec> [--module <moduleId>] [--eject] [--allow-third-party]')
        console.log('  yarn mercato module enable <packageName> [--module <moduleId>] [--eject] [--allow-third-party]')
        console.log('  yarn mercato module eject <moduleId>')
        console.log('  yarn mercato module search [<query>] [--category <id>] [--kind <kind>] [--all-lines] [--limit <n>] [--json]')
        console.log('  yarn mercato module info <package-or-module-id> [--json]')
        console.log('  yarn mercato module list [--all] [--json]')
        console.log('  yarn mercato module doctor [--strict] [--json]')
        console.log('  yarn mercato module scaffold <moduleId> --entity <entity> --fields "<fields>" [--with-ui] [--target app|packages/core] [--features-prefix <prefix>] [--dry-run]')
        return 0
      }

      if (subcommand === 'list' || subcommand === 'doctor') {
        const { runModuleDiagnostics } = await import('./lib/module-diagnostics')
        return runModuleDiagnostics(subcommand, commandArgs)
      }

      if (subcommand === 'search' || subcommand === 'info') {
        const { runModuleSearch, runModuleInfo } = await import('./lib/module-search')
        const { readEnabledModules } = await import('./lib/modules-config')
        const deps = { readEnabledModules }
        return subcommand === 'search' ? await runModuleSearch(commandArgs, deps) : await runModuleInfo(commandArgs, deps)
      }

      if (subcommand === 'add') {
        const { createResolver } = await import('./lib/resolver')
        const { addOfficialModule } = await import('./lib/module-install')
        const { packageSpec, eject, moduleId, allowThirdParty } = parseModuleInstallArgs(commandArgs)

        if (!packageSpec) {
          console.error('Usage: yarn mercato module add <packageSpec> [--module <moduleId>] [--eject] [--allow-third-party]')
          return 1
        }

        const result = await addOfficialModule(createResolver(), packageSpec, eject, moduleId ?? undefined, allowThirdParty)
        printModuleCommandResult(result, 'If yarn add changed the package version, run "yarn mercato generate" to refresh generated files.')
        return 0
      }

      if (subcommand === 'enable') {
        const packageName = commandArgs.find((arg) => !arg.startsWith('-'))
        if (!packageName) {
          console.error('Usage: yarn mercato module enable <packageName> [--module <moduleId>] [--eject] [--allow-third-party]')
          return 1
        }

        const { createResolver } = await import('./lib/resolver')
        const { enableOfficialModule } = await import('./lib/module-install')
        const { moduleId, eject, allowThirdParty } = parseModuleInstallArgs(commandArgs)
        const result = await enableOfficialModule(createResolver(), packageName, moduleId ?? undefined, eject, allowThirdParty)
        printModuleCommandResult(result)
        return 0
      }

      if (subcommand === 'eject') {
        return handleDirectEjectCommand(commandArgs)
      }

      if (subcommand === 'scaffold') {
        const { runModuleScaffold } = await import('./lib/scaffold')
        return await runModuleScaffold(commandArgs)
      }

      console.error(`Unknown module subcommand "${subcommand}".`)
      return 1
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error)
      console.error(`❌ Module command failed: ${message}`)
      return 1
    }
  }

  // Handle eject command directly (bootstrap-free)
  if (first === 'eject') {
    try {
      return handleDirectEjectCommand(parts.slice(1))
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error)
      console.error(`❌ Eject failed: ${message}`)
      return 1
    }
  }

  // Handle UMES commands (bootstrap-free)
  if (first === 'umes:list') {
    const { runUmesList } = await import('./lib/umes/list')
    await runUmesList()
    return 0
  }

  if (first === 'umes:inspect') {
    const moduleArg = second === '--module' ? remaining[0] : second
    if (!moduleArg) {
      console.error('Usage: yarn mercato umes:inspect --module <moduleId>')
      return 1
    }
    const { runUmesInspect } = await import('./lib/umes/inspect')
    return runWithCapturedExitCode(() => runUmesInspect(moduleArg))
  }

  if (first === 'umes:check') {
    const { runUmesCheck } = await import('./lib/umes/check')
    return runWithCapturedExitCode(() => runUmesCheck())
  }

  if (first === 'seed:defaults') {
    await ensureEnvLoaded()
    const moduleFilter = parts.includes('--module') ? parts[parts.indexOf('--module') + 1] : null

    try {
      const [{ bootstrapFromAppRoot }, { createResolver }] = await Promise.all([
        import('@open-mercato/shared/lib/bootstrap/dynamicLoader'),
        import('./lib/resolver'),
      ])
      const resolver = createResolver()
      const data = await bootstrapFromAppRoot(resolver.getAppDir())
      registerCliModules(data.modules)
      const allModules = getCliModules()

      const modulesToSeed = moduleFilter
        ? allModules.filter((mod) => mod.id === moduleFilter)
        : allModules

      if (moduleFilter && modulesToSeed.length === 0) {
        console.error(`❌ Module "${moduleFilter}" not found.`)
        return 1
      }

      const { createRequestContainer } = await import('@open-mercato/shared/lib/di/container')
      const seedContainer = await runWithFreshDatabaseExecutionContext({ kind: 'maintenance', tenantId: null, source: 'cli', operation: 'seed-bootstrap' }, () => createRequestContainer())
      const seedEm = seedContainer.resolve('em') as any

      const { Organization } = await import('@open-mercato/core/modules/directory/data/entities')
      const orgs = !isDatabaseRuntimeEnabled() ? await seedEm.find(Organization, { deletedAt: null }, { populate: ['tenant'] as const }) : await runWithFreshDatabaseExecutionContext({ kind: 'maintenance', tenantId: null, source: 'cli', operation: 'seed-discovery' }, async () => {
        const discovery = await createRequestContainer()
        try { return await discovery.resolve<import('@mikro-orm/postgresql').EntityManager>('em').find(Organization, { deletedAt: null }, { populate: ['tenant'] as const }) } finally { await discovery.dispose() }
      })

      if (orgs.length === 0) {
        console.error('❌ No organizations found. Run yarn initialize first.')
        return 1
      }

      console.log(`📚 Running seed:defaults for ${orgs.length} org(s)...\n`)
      for (const org of orgs) {
        const tenantId = String(org.tenant.id)
        const organizationId = String(org.id)
        const seedCtx = {
          em: seedEm,
          tenantId,
          organizationId,
          container: seedContainer,
          creationSource: 'seed-defaults' as const,
        }

        console.log(`  🏢 org=${organizationId} tenant=${tenantId}`)
        for (const mod of modulesToSeed) {
          if (mod.setup?.seedDefaults) {
            console.log(`    📦 ${mod.id}...`)
            await runDatabaseTenantSetup(seedCtx, (context) => mod.setup!.seedDefaults!(context))
          }
        }

        const hasPresetHooks = modulesToSeed.some((mod) => typeof mod.setup?.applyIntegrationPresets === 'function')
        const presetResult = await runModuleIntegrationPresets({
          modules: modulesToSeed,
          context: seedCtx,
          invoke: async (mod, hook, context) => {
            console.log(`    🔌 ${mod.id} (integration preset)...`)
            await runDatabaseTenantSetup(context, (dbContext) => hook(dbContext))
          },
        })
        if (hasPresetHooks && !presetResult.applied) {
          console.log('    ⏭️  Skipping integration env presets (tenant not listed in OM_INTEGRATION_PRESET_TENANTS)')
        }

        const { ensureCustomRoleAcls } = await import('@open-mercato/core/modules/auth/lib/setup-app')
        await runDatabaseTenantSetup({ em: seedEm, tenantId, organizationId }, (context) => ensureCustomRoleAcls(context.em, tenantId, allModules))
      }

      console.log('\n✅ seed:defaults complete.')
      return 0
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error)
      console.error(`❌ seed:defaults failed: ${message}`)
      return 1
    }
  }

  const command = resolveCliCommand(parts)
  const { modName } = command
  let { cmdName, rest } = command

  // Load modules from registered CLI modules
  const modules = getCliModules()

  // Load optional app-level CLI commands lazily without static import resolution
  let appCli: any[] = []
  if (!BUILTIN_CLI_MODULE_IDS.has(modName)) {
    try {
      const dynImport: any = (Function('return import') as any)()
      const app = await dynImport.then((f: any) => f('@/cli')).catch(() => null)
      if (app && Array.isArray(app?.default)) appCli = app.default
    } catch { /* @/cli may not exist in standalone apps — safe to ignore */ }
  }
  const all = withSessionRevocationCommand(modules)

  all.push(
    buildDeployCliModule(),
    buildThemeCliModule(),
    buildQueueCliModule(),
    buildEventsCliModule(),
    buildGenerateCliModule(),
    buildDatabaseCliModule(),
    buildServerCliModule(serverStartServices),
    buildTestCliModule(),
  )
  if (appCli.length) all.push({ id: 'app', cli: appCli } as any)

  const quietEphemeralMachineOutput =
    modName === 'test' &&
    (cmdName === 'ephemeral:stop' ||
      (cmdName === 'ephemeral' && (rest.includes('--detach') || rest.includes('--json') || isHelpRequest(rest))))
  const quietBanner = process.env.OM_CLI_QUIET === '1' || quietGeneration || quietEphemeralMachineOutput
  const banner = '🧩 Open Mercato CLI'
  if (!quietBanner) {
    const header = [
      '╔═══════════════════════╗',
      `║  ${banner.padEnd(21)}║`,
      '╚═══════════════════════╝',
    ].join('\n')
    console.log(header)
  }
  const pad = (s: string) => `  ${s}`

  if (!modName || modName === 'help' || modName === '--help' || modName === '-h') {
    console.log(pad('Usage: ✨ mercato <module> <command> [args]'))
    const list = all
      .filter((m) => m.cli && m.cli.length)
      .map((m) => `• ${m.id}: ${m.cli!.map((c) => `"${c.command}"`).join(', ')}`)
    if (list.length) {
      console.log('\n' + pad('Available:'))
      console.log(list.map(pad).join('\n'))
    } else {
      console.log(pad('🌀 No CLI commands available'))
    }
    return 0
  }

  const mod = all.find((m) => m.id === modName)
  if (!mod) {
    if (modName === 'maintenance') {
      console.error('Maintenance mode requires the Enterprise maintenance module. Set OM_ENABLE_ENTERPRISE_MODULES=true and regenerate the app after enabling Enterprise.')
      return 1
    }
    console.error(`❌ Module not found: "${modName}"`)
    return 1
  }
  if (!mod.cli || mod.cli.length === 0) {
    console.error(`🚫 Module "${modName}" has no CLI commands`)
    return 1
  }
  if (modName === 'deploy' && (!cmdName || cmdName.startsWith('-'))) {
    const usage = `Usage: mercato deploy <${deployProviders.map((provider) => provider.command).join('|')}> [options]`
    if (helpRequested) {
      console.log(pad(usage))
      return 0
    }
    if (!process.stdin.isTTY || !process.stdout.isTTY) {
      console.error(usage)
      return 1
    }
    rest = parts.slice(1)
    const selected = await selectDeployProvider()
    if (!selected) return 0
    cmdName = selected
  }
  if (!cmdName) {
    console.log(pad(`Commands for "${modName}": ${mod.cli.map((c) => c.command).join(', ')}`))
    return 1
  }
  // A help flag in the command slot (`mercato db --help`) asks what this module offers.
  if (isHelpRequest([cmdName])) {
    console.log(pad(`Usage: ✨ mercato ${modName} <command> [args]`))
    console.log(pad(`Commands for "${modName}": ${mod.cli.map((c) => c.command).join(', ')}`))
    return 0
  }
  const cmd = mod.cli.find((c) => c.command === cmdName)
  if (!cmd) {
    if (modName === 'deploy') {
      console.error(`Unknown deployment provider. Available: ${mod.cli.map((command) => command.command).join(', ')}`)
      return 1
    }
    console.error(`🤔 Unknown command "${cmdName}". Available: ${mod.cli.map((c) => c.command).join(', ')}`)
    return 1
  }

  // `--help` must describe the command, never run it. Commands that parse the flag themselves
  // opt out via `handlesHelp` so their own richer usage text still wins.
  if (isHelpRequest(rest) && !cmd.handlesHelp) {
    console.log(pad(`Usage: ✨ mercato ${modName} ${cmdName} [args]`))
    if (cmd.help) {
      console.log('')
      for (const line of cmd.help.split('\n')) console.log(pad(line))
    }
    console.log('')
    console.log(pad(`Commands for "${modName}": ${mod.cli.map((c) => c.command).join(', ')}`))
    return 0
  }

  if (modName === 'deploy' && cmdName === 'railway') await ensureEnvLoaded(resolveEnvBootstrapOptions(parts))
  const documentsDoctor = modName === 'documents' && cmdName === 'doctor'
  const quietCommandWrapper = quietGeneration || quietEphemeralMachineOutput || documentsDoctor
  if (!quietCommandWrapper) console.log('')
  const started = Date.now()
  const sensitiveOptions = getSensitiveModuleCliOptions(`${modName}:${cmdName}`)
  if (!quietCommandWrapper) {
    const commandArgs = modName === 'deploy' && cmdName === 'railway'
      ? (await import('./lib/deploy/railway/options')).redactRailwayCliArgs(rest)
      : rest
    const loggedArgs = modName === 'deploy' && cmdName === 'vercel' ? [] : redactCliArgs(rest, sensitiveOptions)
      .map((argument, index) => argument === rest[index] ? commandArgs[index]! : argument)
    console.log(`🚀 Running ${modName}:${cmdName} ${redactCliText(loggedArgs.join(' '), [], {})}`)
  }
  try {
    if (isEncryptionPolicyServiceCommand(modName, cmdName)) assertTenantEncryptionKeyConfigured()
    const commandExitCode = await runWithCapturedExitCode(async () => {
      if (!documentsDoctor) return runDatabaseCliCommand(cmd, rest, `${modName}:${cmdName}`)
      const { resolveEnvironment } = await import('./lib/resolver')
      const previousRoot = process.env.DOCUMENTS_COLLAB_APP_ROOT
      process.env.DOCUMENTS_COLLAB_APP_ROOT = resolveEnvironment().appDir
      try {
        await runDatabaseCliCommand(cmd, rest, `${modName}:${cmdName}`)
      } finally {
        if (previousRoot === undefined) delete process.env.DOCUMENTS_COLLAB_APP_ROOT
        else process.env.DOCUMENTS_COLLAB_APP_ROOT = previousRoot
      }
    })
    if (!quietCommandWrapper && (modName !== 'deploy' || cmdName !== 'railway')) {
      const ms = Date.now() - started
      console.log(`⏱️ Done in ${ms}ms`)
    }
    return commandExitCode
  } catch (error: unknown) {
    const message = redactCliText(
      formatCliFailureMessage(modName, cmdName, error),
      rest,
      process.env,
      sensitiveOptions,
    )
    if (modName === 'entities' && cmdName === 'rotate-encryption-key' && process.env.OM_ROTATION_PROGRESS === 'json') {
      process.stderr.write(JSON.stringify({
        schemaVersion: 1,
        type: 'phase.changed',
        runId: 'rotation',
        phase: 'rotation.failed',
        entity: message,
        rowsDone: '0',
        rowsTotal: '0',
        rowsTotalExact: false,
        bytesDone: '0',
        chunksDone: 0,
        at: new Date().toISOString(),
      }) + '\n')
    } else {
      console.error(`💥 Failed: ${message}`)
    }
    return 1
  }
}

const TEST_COMMAND_ALIASES = new Map([
  ['test:integration', 'integration'],
  ['test:ephemeral', 'ephemeral'],
  ['test:ephemeral:stop', 'ephemeral:stop'],
  ['test:integration:interactive', 'interactive'],
  ['test:integration:coverage', 'coverage'],
  ['test:integration:spec-coverage', 'spec-coverage'],
])

function resolveCliCommand(parts: string[]) {
  const [first, second, ...remaining] = parts
  if (first === 'test' && second === 'ephemeral' && remaining[0] === 'stop') {
    return { modName: 'test', cmdName: 'ephemeral:stop', rest: remaining.slice(1) }
  }
  if (first === 'test:ephemeral' && second === 'stop') {
    return { modName: 'test', cmdName: 'ephemeral:stop', rest: remaining }
  }

  const alias = TEST_COMMAND_ALIASES.get(first)
  if (alias) {
    return { modName: 'test', cmdName: alias, rest: second === undefined ? [] : [second, ...remaining] }
  }
  if (first === 'reindex') {
    return { modName: 'query_index', cmdName: 'reindex', rest: second === undefined ? remaining : [second, ...remaining] }
  }
  return { modName: first, cmdName: first === 'generate' && !second ? 'all' : second, rest: remaining }
}

async function runInit(parts: string[]): Promise<number> {
  const { execSync } = await import('child_process')

  console.log('🚀 Initializing Open Mercato app...\n')

  let initializationSession: InitializationSession | undefined
  try {
    const initArgs = parts.slice(1).filter(Boolean)
    const reinstall = initArgs.includes('--reinstall') || initArgs.includes('-r')
    const ephemeralDatabaseGuard = readEphemeralDatabaseGuard(initArgs)
    if (ephemeralDatabaseGuard) {
      assertEphemeralDatabaseConnection(ephemeralDatabaseGuard, process.env.DATABASE_URL)
      const { Client } = await import('pg')
      const verificationClient = new Client({ connectionString: process.env.DATABASE_URL, ssl: getSslConfig(), ...getPgSessionConfig(), connectionTimeoutMillis: 5000 })
      try {
        await verificationClient.connect()
        await assertEphemeralDatabaseOwnership(ephemeralDatabaseGuard, verificationClient)
      } finally {
        await verificationClient.end()
      }
    }
    process.env.OM_INIT_FLOW = 'true'
    if (reinstall) {
      process.env.OM_INIT_REINSTALL = 'true'
    } else if (process.env.OM_INIT_REINSTALL) {
      delete process.env.OM_INIT_REINSTALL
    }
    const skipIfInitialized = initArgs.includes('--skip-if-initialized')
    // Only --reinstall needs credentials resolved up front, since it drops every table
    // before this point is reached. Ordinary init (with or without --skip-if-initialized)
    // defers credential resolution until after the existing-users check below ONLY when the
    // target database already exists, so a preserved production database without its init
    // marker still reaches the recoverable "existing user(s)" abort instead of failing on a
    // missing/placeholder password first. A genuinely fresh database (one that does not
    // exist yet) still validates credentials before anything is created — see the
    // non-creating ensureDatabaseExists probe below.
    let credentials = reinstall ? resolveInitSuperadminCredentials(initArgs) : undefined
    const skipExamples = initArgs.includes('--no-examples')
    const skipDemoUsers = initArgs.includes('--no-demo-users')
    const stressTestEnabled =
      initArgs.includes('--stresstest') || initArgs.includes('--stress-test')
    const stressTestLite =
      initArgs.includes('--lite') ||
      initArgs.includes('--stress-lite') ||
      initArgs.some((arg) => arg.startsWith('--payload=lite') || arg.startsWith('--mode=lite'))
    let stressTestCount = 6000
    for (let i = 0; i < initArgs.length; i += 1) {
      const arg = initArgs[i]
      const countPrefixes = ['--count=', '--stress-count=', '--stresstest-count=']
      const matchedPrefix = countPrefixes.find((prefix) => arg.startsWith(prefix))
      if (matchedPrefix) {
        const value = arg.slice(matchedPrefix.length)
        const parsed = Number.parseInt(value, 10)
        if (Number.isFinite(parsed) && parsed > 0) {
          stressTestCount = parsed
          break
        }
      }
      if (arg === '--count' || arg === '--stress-count' || arg === '--stresstest-count' || arg === '-n') {
        const next = initArgs[i + 1]
        if (next && !next.startsWith('-')) {
          const parsed = Number.parseInt(next, 10)
          if (Number.isFinite(parsed) && parsed > 0) {
            stressTestCount = parsed
            break
          }
        }
      }
      if (arg.startsWith('-n=')) {
        const value = arg.slice(3)
        const parsed = Number.parseInt(value, 10)
        if (Number.isFinite(parsed) && parsed > 0) {
          stressTestCount = parsed
          break
        }
      }
    }
    console.log(`🔄 Reinstall mode: ${reinstall ? 'enabled' : 'disabled'}`)
    console.log(`🎨 Example content: ${skipExamples ? 'skipped (--no-examples)' : 'enabled'}`)
    console.log(`👤 Demo accounts (admin@/employee@): ${skipDemoUsers ? 'skipped (--no-demo-users)' : 'enabled'}`)
    console.log(
      `🏋️ Stress test dataset: ${
        stressTestEnabled
          ? `enabled (target ${stressTestCount} contacts${stressTestLite ? ', lite payload' : ''})`
          : 'disabled'
      }`
    )

    if (reinstall) {
      // Load env variables so DATABASE_URL is available
      await ensureEnvLoaded()
      const selection = resolveQueueSelection()
      if (selection.mode === 'npm') {
        throw new Error('[internal] Database reinstall is unavailable with active npm queue routes. Drain and reconcile those routes before switching to Local or BullMQ.')
      }
      const dbUrl = process.env.DATABASE_URL
      if (!dbUrl) {
        console.error('DATABASE_URL is not set. Aborting reinstall.')
        return 1
      }
      const yes = initArgs.includes('--yes')
      const runtimeEnabled = isDatabaseRuntimeEnabled()
      const maintenanceUrl = runtimeEnabled ? resolveDatabaseConnectionUrl('maintenance', dbUrl) : dbUrl
      let client = await createCliMaintenanceClient(dbUrl, { pinned: true })
      try {
        let missingDatabase: string | undefined
        try {
          await client.connect()
        } catch (error) {
          if (ephemeralDatabaseGuard || runtimeEnabled || (error as { code?: string })?.code !== '3D000') throw error
          missingDatabase = decodeURIComponent(new URL(dbUrl).pathname.replace(/^\/+/, ''))
          if (!missingDatabase) throw error
          printDatabaseResetTarget(maintenanceUrl, missingDatabase, null, 0)
          if (!await confirmDatabaseReinstall(missingDatabase, yes)) return 1
          const encryptionExit = await runInitEncryptionGate({ reinstall: true })
          if (encryptionExit !== null) return encryptionExit
          if (!await ensureDatabaseExists(dbUrl, { databaseName: missingDatabase })) return 1
          await client.end()
          client = await createCliMaintenanceClient(dbUrl, { pinned: true })
          await client.connect()
        }
        if (ephemeralDatabaseGuard) {
          assertEphemeralDatabaseConnection(ephemeralDatabaseGuard, dbUrl)
          await assertEphemeralDatabaseOwnership(ephemeralDatabaseGuard, client)
        }
        const { database, schema, tables } = await inspectDatabaseResetTarget(client)
        const dropTargets = new Set(tables)
        if (schema !== null) {
          const quotedSchema = quotePostgresIdentifier(schema)
          for (const table of ['vector_search', 'vector_search_migrations']) {
            const exists = await client.query<{ regclass: string | null }>(
              'SELECT to_regclass($1) AS regclass',
              [`${quotedSchema}.${quotePostgresIdentifier(table)}`],
            )
            if (exists.rows[0]?.regclass) dropTargets.add(table)
          }
        }
        printDatabaseResetTarget(maintenanceUrl, database, schema, dropTargets.size)
        if (missingDatabase !== undefined) {
          if (missingDatabase !== database || dropTargets.size > 0) {
            console.error(createInitTranslator(process.env)('cli.reset.reinstallTargetChanged'))
            return 1
          }
        } else {
          if (!await confirmDatabaseReinstall(database, yes)) return 1
          const encryptionExit = await runInitEncryptionGate({ reinstall: true })
          if (encryptionExit !== null) return encryptionExit
        }

        if (schema === null || dropTargets.size === 0) {
          console.log(`   No tables found in current schema.`)
        } else {
          let dropped = 0
          await client.query('BEGIN')
          try {
            for (const t of dropTargets) {
              await client.query(`DROP TABLE IF EXISTS ${quotePostgresIdentifier(schema)}.${quotePostgresIdentifier(t)} CASCADE`)
              dropped += 1
            }
            await client.query('COMMIT')
            console.log(`   Dropped ${dropped} tables.`)
          } catch (e) {
            await client.query('ROLLBACK')
            throw e
          }
        }
      } finally {
        try { await client.end() } catch {}
      }
      // Also flush Redis when configured. Skip silently if no URL is set —
      // a stray ioredis client with auto-reconnect would otherwise spam
      // ETIMEDOUT errors for the rest of the process lifetime.
      const redisUrl = getRedisUrl()
      if (redisUrl && !ephemeralDatabaseGuard) {
        let redis: RedisClient | undefined
        try {
          const redisConnection = parseReinstallRedisConnection(redisUrl)
          const Redis = (await import('ioredis')).default
          redis = new Redis({
            ...redisConnection,
            lazyConnect: true,
            connectTimeout: 3000,
            maxRetriesPerRequest: 1,
            retryStrategy: () => null,
            enableOfflineQueue: false,
          })
          redis.on('error', () => {})
          await redis.connect()
          await redis.select(redisConnection.db)
          const reset = await resetRedisForReinstall(redis)
          console.log(reset.kind === 'flushed'
            ? createInitTranslator(process.env)('cli.reset.redisDatabaseFlushed', { database: redisConnection.db })
            : `   Redis keys under REDIS_KEY_PREFIX "${reset.prefix}" cleared (${reset.deletedKeys}); other keys left untouched.`)
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err)
          console.log(`   Redis flush skipped (${message}).`)
        } finally {
          try { redis?.disconnect() } catch {}
        }
      } else if (ephemeralDatabaseGuard) {
        console.log('[internal] Redis flush skipped: ephemeral database initialization does not own Redis.')
      } else {
        console.log('   Redis flush skipped (REDIS_URL not configured).')
      }
      console.log('✅ Database cleared. Proceeding with fresh initialization...\n')
    }

    if (!reinstall) {
      await ensureEnvLoaded()
      const dbUrl = process.env.DATABASE_URL
      if (!dbUrl) {
        console.error('DATABASE_URL is not set. Aborting initialization.')
        return 1
      }

      // Read-only probe first: a database that already exists may hold the preserved
      // production data this flow needs to recover (the existing-users check below), so
      // credential validation stays deferred for it. A database that does NOT exist yet is
      // a genuinely fresh init — validate credentials before creating anything, so a
      // rejected fresh init (missing/placeholder production password) never leaves a new
      // empty database behind (#8974).
      if (!ephemeralDatabaseGuard) {
        const databaseAlreadyExists = await ensureDatabaseExists(dbUrl, { create: false })
        if (!databaseAlreadyExists) {
          credentials = resolveInitSuperadminCredentials(initArgs)
          const created = await ensureDatabaseExists(dbUrl, { create: true })
          if (!created) return 1
        }
      }
      const client = await createCliMaintenanceClient(dbUrl)
      try {
        await client.connect()
        const tableCheck = await client.query<{ regclass: string | null }>(
          `SELECT to_regclass('users') AS regclass`,
        )
        const countResult = tableCheck.rows[0]?.regclass
          ? await client.query<{ count: string }>('SELECT COUNT(*)::text AS count FROM users')
          : null
        const existingUsersCount = Number.parseInt(countResult?.rows[0]?.count ?? '0', 10)
        if (existingUsersCount > 0 && await hasIncompleteInitialization(client)) {
          console.error(formatIncompleteInitializationMessage(dbUrl))
          return 1
        }
        const existingDatabase = decideExistingDatabase(existingUsersCount, skipIfInitialized)
        if (existingDatabase === 'skip') {
          for (const line of formatSkipIfInitializedMessage(existingUsersCount, dbUrl)) console.log(line)
          return 0
        }
        if (existingDatabase === 'abort') {
          console.error(
            `❌ Initialization aborted: found ${existingUsersCount} existing user(s) in the database.`,
          )
          console.error(
            '   To reset and initialize from scratch, run: yarn mercato init --reinstall',
          )
          console.error('   Standalone shortcut: yarn setup --reinstall')
          console.error('   Shortcut script: yarn reinstall')
          return 1
        }
      } finally {
        try {
          await client.end()
        } catch {}
      }
      const encryptionExit = await runInitEncryptionGate({ reinstall: false })
      if (encryptionExit !== null) return encryptionExit
    }

    const { email, password, skipPasswordPolicy, isDemoOwner } = credentials ?? resolveInitSuperadminCredentials(initArgs)

    // Step 1: Run generators directly (no process spawn)
    console.log('🔧 Preparing modules (registry, entities, DI)...')
    const { createResolver } = await import('./lib/resolver')
    const { generateEntityIds, generateModuleRegistries, generateModuleEntities, generateModuleDi, generateModuleInstrumentation, generateModulePackageSources, generateOpenApi, generateWebResearchAdapters, generateCacheProviders, generateKmsDrivers, generateOcrProviders, generateQueueProviders, generateBackupStorageProviders, generateStorageProviders, generateSearchTokenProviders, generateFulltextProviders, generateSchedulerProviders, generateRateLimitAdmissionProviders, generateRateLimitProviders, generateEventTransportProviders, generateVectorProviders } = await import('./lib/generators')
    const resolver = createResolver()
    await generateEntityIds({ resolver, quiet: true })
    await generateModuleRegistries({ resolver, quiet: true })
    await generateModuleEntities({ resolver, quiet: true })
    await generateModuleDi({ resolver, quiet: true })
    await generateModuleInstrumentation({ resolver, quiet: true })
    await generateModulePackageSources({ resolver, quiet: true })
    await generateWebResearchAdapters({ resolver, quiet: true })
    await generateCacheProviders({ resolver, quiet: true })
    await generateKmsDrivers({ resolver, quiet: true })
    await generateOcrProviders({ resolver, quiet: true })
    await generateQueueProviders({ resolver, quiet: true })
    await generateBackupStorageProviders({ resolver, quiet: true })
    await generateStorageProviders({ resolver, quiet: true })
    await generateSearchTokenProviders({ resolver, quiet: true })
    await generateFulltextProviders({ resolver, quiet: true })
    await generateSchedulerProviders({ resolver, quiet: true })
    await generateRateLimitAdmissionProviders({ resolver, quiet: true })
    await generateRateLimitProviders({ resolver, quiet: true })
    await generateEventTransportProviders({ resolver, quiet: true })
    await generateVectorProviders({ resolver, quiet: true })
    await generateOpenApi({ resolver, quiet: true })
    console.log('✅ Modules prepared\n')

    // Step 3: Apply database migrations directly
    console.log('📊 Applying database migrations...')
    const { dbMigrate } = await import('./lib/db')
    await dbMigrate(resolver)
    console.log('✅ Migrations applied\n')

    // Step 4: Bootstrap to register modules and entity IDs
    // Use the shared dynamicLoader which compiles TypeScript files on-the-fly
    console.log('🔗 Bootstrapping application...')
    const { bootstrapFromAppRoot } = await import('@open-mercato/shared/lib/bootstrap/dynamicLoader')
    const bootstrapData = await bootstrapFromAppRoot(resolver.getAppDir())
    // Register CLI modules directly (bootstrapFromAppRoot returns the data for this purpose)
    registerCliModules(bootstrapData.modules)
    console.log('✅ Bootstrap complete\n')

    // Step 5: Build all modules for CLI commands
    const allModules = await buildAllModules()

    const dbUrl = process.env.DATABASE_URL
    if (!dbUrl) throw new Error('[internal] DATABASE_URL is missing after initialization preflight')
    const session = await openInitializationSession(dbUrl)
    initializationSession = session
    if (session.clearedInterruptedAttempt) {
      console.log(createInitTranslator(process.env)('cli.init.messages.interruptedAttemptCleared'))
    }
    const runBeforeUsersExist = async (action: () => Promise<unknown>) => {
      try {
        await action()
      } catch (error) {
        await session.cancelWithoutUsers()
        throw error
      }
    }

    // Step 6: Restore configuration defaults
    if (allModules.some((module) => module.id === 'configs')) {
      console.log('⚙️  Restoring module defaults...')
      await runBeforeUsersExist(() => runModuleCommand(allModules, 'configs', 'restore-defaults', []))
      console.log('✅ Module defaults restored\n')
    }

    // Step 7: Setup RBAC (tenant/org, users, ACLs)
    const findArgValue = (names: string[], fallback: string) => {
      for (const name of names) {
        const match = initArgs.find((arg) => arg.startsWith(name))
        if (match) {
          const value = match.slice(name.length)
          if (value) return value
        }
      }
      return fallback
    }
    const orgName = findArgValue(['--org=', '--orgName='], 'Acme Corp')
    const derivedSecrets = resolveInitDerivedSecrets({ email, env: process.env })
    const isProduction = (process.env.NODE_ENV ?? '').trim().toLowerCase() === 'production'
    const adminEmailDerived = derivedSecrets.adminEmail
    const employeeEmailDerived = derivedSecrets.employeeEmail
    if (!skipDemoUsers && isProduction && adminEmailDerived && derivedSecrets.adminPassword) {
      process.env.OM_INIT_ADMIN_PASSWORD = derivedSecrets.adminPassword
    }
    if (!skipDemoUsers && isProduction && employeeEmailDerived && derivedSecrets.employeePassword) {
      process.env.OM_INIT_EMPLOYEE_PASSWORD = derivedSecrets.employeePassword
    }
    // Symmetrical with the passwords above: setupInitialTenant derives admin/employee
    // emails from a hardcoded DEFAULT_DERIVED_EMAIL_DOMAIN ('acme.com') when these are
    // unset, so without this the summary banner (which reads adminEmailDerived/
    // employeeEmailDerived directly) and the actually-seeded accounts silently disagree
    // for any --email domain other than acme.com (#5806). Skip when --no-demo-users
    // is set or when the derived address already belongs to the setup owner.
    const primaryEmailLower = email.trim().toLowerCase()
    if (
      !skipDemoUsers &&
      adminEmailDerived &&
      adminEmailDerived.trim().toLowerCase() !== primaryEmailLower
    ) {
      process.env.OM_INIT_ADMIN_EMAIL = adminEmailDerived
    }
    if (
      !skipDemoUsers &&
      employeeEmailDerived &&
      employeeEmailDerived.trim().toLowerCase() !== primaryEmailLower
    ) {
      process.env.OM_INIT_EMPLOYEE_EMAIL = employeeEmailDerived
    }
    const roles = findArgValue(['--roles='], 'superadmin,admin,employee')
    console.log('🔐 Setting up RBAC and users...')
    // Run auth setup command via CLI
    const setupArgs = [
      '--orgName', orgName,
      '--email', email,
      '--password', password,
      '--roles', roles,
    ]
    if (!skipDemoUsers) {
      // `mercato init` is the dev/demo bootstrap flow — it explicitly wants
      // the derived admin@/employee@ demo accounts. Standalone callers of
      // `mercato auth setup` must opt in themselves; without this flag the
      // setup command no longer seeds those accounts by default.
      // `--no-demo-users` opts a caller (e.g. a production `init`) out of them.
      setupArgs.push('--include-demo-users')
    }
    if (skipPasswordPolicy) {
      setupArgs.push('--skip-password-policy')
    }
    if (isDemoOwner) Object.defineProperty(setupArgs, BOOTSTRAP_DEMO_OWNER, { value: true })
    await runBeforeUsersExist(() => runModuleCommand(allModules, 'auth', 'setup', setupArgs))
    const initializedOrganization = await withInitializationClient(dbUrl, async (client) => {
      const orgResult = await client.query<{ tenant_id: string; org_id: string }>(
        `SELECT o.id AS org_id, o.tenant_id FROM organizations o
           JOIN users u ON u.organization_id = o.id
           LIMIT 1`,
      )
      return orgResult.rows[0]
    })
    const tenantId = initializedOrganization?.tenant_id
    const orgId = initializedOrganization?.org_id
    if (!tenantId || !orgId) {
      throw new Error('Auth setup failed to create a tenant/org. Aborting init.')
    }
    console.log('✅ RBAC setup complete:', { tenantId, organizationId: orgId }, '\n')

    console.log('🎛️  Seeding feature toggle defaults...')
    if (await runModuleCommand(allModules, 'feature_toggles', 'seed-defaults', [], { optional: true })) {
      console.log('🎛️  ✅ Feature toggle defaults seeded\n')
    } else {
      console.log('')
    }

    if (tenantId) {
      console.log('👥 Seeding tenant-scoped roles...')
      await runModuleCommand(allModules, 'auth', 'seed-roles', ['--tenant', tenantId])
      console.log('🛡️ ✅ Roles seeded\n')
    } else {
      console.log('⚠️  Skipping role seeding because tenant ID was not available.\n')
    }

    if (orgId && tenantId) {
      if (reinstall) {
        console.log('🧩 Reinstalling custom field definitions...')
        await runModuleCommand(allModules, 'entities', 'reinstall', ['--tenant', tenantId])
        console.log('🧩 ✅ Custom field definitions reinstalled\n')
      }

      const parsedEncryption = parseBooleanToken(process.env.TENANT_DATA_ENCRYPTION ?? 'yes')
      const encryptionEnabled = parsedEncryption === null ? true : parsedEncryption
      if (encryptionEnabled) {
        console.log('🔒 Seeding encryption defaults...')
        await runModuleCommand(allModules, 'entities', 'seed-encryption', ['--tenant', tenantId, '--org', orgId])
        console.log('🔒 ✅ Encryption defaults seeded\n')
      } else {
        console.log('⚠️  TENANT_DATA_ENCRYPTION disabled; skipping encryption defaults.\n')
      }

      // Seed module defaults (structural data: dictionaries, tax rates, units, etc.)
      console.log('📚 Seeding module defaults...')
      const { createRequestContainer } = await import('@open-mercato/shared/lib/di/container')
      const seedContainer = await runWithFreshDatabaseExecutionContext({ kind: 'maintenance', tenantId: null, source: 'cli', operation: 'seed-bootstrap' }, () => createRequestContainer())
      const seedEm = seedContainer.resolve('em') as any
      const seedCtx = {
        em: seedEm,
        tenantId,
        organizationId: orgId,
        container: seedContainer,
        creationSource: 'initialize' as const,
      }
      for (const mod of allModules) {
        if (mod.setup?.seedDefaults) {
          console.log(`  📦 ${mod.id}...`)
          await runDatabaseTenantSetup(seedCtx, (context) => mod.setup!.seedDefaults!(context))
        }
      }
      console.log('✅ Module defaults seeded\n')

      const presetModules = allModules.filter((mod) => typeof mod.setup?.applyIntegrationPresets === 'function')
      if (presetModules.length > 0) {
        let printedPresetHeader = false
        const presetResult = await runModuleIntegrationPresets({
          modules: presetModules,
          context: seedCtx,
          invoke: async (mod, hook, context) => {
            if (!printedPresetHeader) {
              console.log('🔌 Applying integration environment presets...')
              printedPresetHeader = true
            }
            console.log(`  📦 ${mod.id}...`)
            await runDatabaseTenantSetup(context, (dbContext) => hook(dbContext))
          },
        })
        if (presetResult.executedModules.length > 0) {
          console.log('✅ Integration environment presets applied\n')
        }
      }

      // Seed ACLs for custom roles created by app modules in seedDefaults.
      // ensureDefaultRoleAcls runs before seedDefaults (in setupTenantAndPrimaryUser),
      // so custom roles don't exist yet at that point. This second pass picks them up.
      const { ensureCustomRoleAcls } = await import('@open-mercato/core/modules/auth/lib/setup-app')
      await runDatabaseTenantSetup({ em: seedEm, tenantId, organizationId: orgId }, (context) => ensureCustomRoleAcls(context.em, tenantId, allModules))

      if (skipExamples) {
        console.log('🚫 Example data seeding skipped (--no-examples)\n')
      } else {
        // Seed example data (demo products, customers, orders, etc.)
        console.log('🎨 Seeding example data...')
        for (const mod of allModules) {
          if (mod.setup?.seedExamples) {
            console.log(`  📦 ${mod.id}...`)
            await runDatabaseTenantSetup(seedCtx, (context) => mod.setup!.seedExamples!(context))
          }
        }
        console.log('✅ Example data seeded\n')
      }

      if (stressTestEnabled) {
        console.log(
          `🏋️  Seeding stress test customers${stressTestLite ? ' (lite payload)' : ''}...`
        )
        const stressArgs = ['--tenant', tenantId, '--org', orgId, '--count', String(stressTestCount)]
        if (stressTestLite) stressArgs.push('--lite')
        if (await runModuleCommand(allModules, 'customers', 'seed-stresstest', stressArgs, { optional: true })) {
          console.log(`✅ Stress test customers seeded (requested ${stressTestCount})\n`)
        } else {
          console.log('')
        }
      }

      console.log('🧩 Enabling default dashboard widgets...')
      if (await runModuleCommand(allModules, 'dashboards', 'seed-defaults', ['--tenant', tenantId], { optional: true })) {
        console.log('✅ Dashboard widgets enabled\n')
      } else {
        console.log('')
      }

      console.log('📊 Enabling analytics widgets for admin and employee roles...')
      if (await runModuleCommand(allModules, 'dashboards', 'enable-analytics-widgets', [
        '--tenant',
        tenantId,
        '--roles',
        'admin,employee',
      ], { optional: true })) {
        console.log('✅ Analytics widgets enabled for roles\n')
      } else {
        console.log('')
      }

    } else {
      console.log('⚠️  Could not get organization ID or tenant ID, skipping seeding steps\n')
    }

    console.log('🧠 Building search indexes...')
    const vectorArgs = tenantId
      ? ['--tenant', tenantId, ...(orgId ? ['--org', orgId] : [])]
      : ['--purgeFirst=false']
    if (await runModuleCommand(allModules, 'search', 'reindex', vectorArgs, { optional: true })) {
      console.log('✅ Search indexes built\n')
    } else {
      console.log('')
    }

    console.log('🔍 Rebuilding query indexes...')
    const queryIndexArgs = ['--force', ...(tenantId ? ['--tenant', tenantId] : [])]
    if (await runModuleCommand(allModules, 'query_index', 'reindex', queryIndexArgs, { optional: true })) {
      console.log('✅ Query indexes rebuilt\n')
    } else {
      console.log('')
    }

    await session.complete()

    if (shouldEnableLoginDemoAccounts({ env: process.env, skipDemoUsers })) {
      try {
        const envPath = path.join(resolver.getAppDir(), '.env')
        if (writeLoginDemoAccountsEnv(envPath, { tenantId, organizationId: orgId })) {
          console.log('🔐 Demo accounts enabled on the login page for this tenant (.env)\n')
        }
      } catch (error: unknown) {
        console.warn('⚠️  Could not enable demo accounts on the login page:', error instanceof Error ? error.message : String(error))
      }
    }

    const createdUsers: Array<{ label: string; icon: string; email: string; password: string }> = []
    const pushUser = (label: string, icon: string, value: string | null, password: string) => {
      if (!value) return
      if (createdUsers.some((entry) => entry.email.toLowerCase() === value.toLowerCase())) return
      createdUsers.push({ label, icon, email: value, password })
    }
    pushUser('Superadmin', '👑', email, password)
    if (!skipDemoUsers) {
      pushUser('Admin', '🧰', adminEmailDerived, derivedSecrets.adminPassword ?? password)
      pushUser('Employee', '👷', employeeEmailDerived, derivedSecrets.employeePassword ?? password)
    }
    console.log(`🎉 ${createInitTranslator(process.env)('cli.init.complete')}\n`)
    const summaryColor = parseBooleanToken(process.env.OM_INIT_SUMMARY_COLOR)
    const summaryColumns = Number(process.env.OM_INIT_SUMMARY_COLUMNS ?? process.stdout.columns)
    const integrationMode = parseBooleanToken(process.env.OM_INTEGRATION_TEST) === true
    const summary = formatInitSummary({
      users: createdUsers.map((entry) => ({
        ...entry,
        password: integrationMode
          ? '[redacted]'
          : isProduction
            ? entry.email.toLowerCase() === email.toLowerCase() ? resolveInitSuperadminDisplayPassword(entry.password) : '****'
            : entry.password,
      })),
      autoStart: parseBooleanToken(process.env.OM_INIT_DEV_AUTOSTART) === true,
      columns: summaryColumns,
      color: process.env.NO_COLOR === undefined && (summaryColor ?? (Boolean(process.stdout.isTTY) || parseBooleanToken(process.env.FORCE_COLOR) === true)),
    })
    for (const line of summary) console.log(line)
    const standaloneDevWarning = !ephemeralDatabaseGuard && resolveStandaloneDevSuperadminWarning({ email, password })
    if (standaloneDevWarning && !resolver.isMonorepo()) console.warn(standaloneDevWarning)

    return 0
  } catch (error: unknown) {
    console.error('❌ Initialization failed:', redactCliText(formatInitFailureMessage(error), parts))
    return 1
  } finally {
    await initializationSession?.close().catch(() => undefined)
  }
}

function buildDeployCliModule(): Module {
  return { id: 'deploy', cli: [...deployProviders] } as Module
}

function buildThemeCliModule(): Module {
  return {
    id: 'theme',
    cli: [
      {
        command: 'init',
        run: async (args: string[]) => {
          const { runThemeInit } = await import('./lib/theme/init')
          const exitCode = await runThemeInit(args)
          if (exitCode !== 0) {
            throw new Error('theme init failed — see the report above.')
          }
        },
      },
    ],
  } as Module
}

function buildQueueCliModule(): Module {
  return {
    id: 'queue',
    cli: [
      {
        command: 'worker',
        run: async (args: string[]) => {
          const isAllQueues = args.includes('--all')
          const runSchedulerInWorker = isAllQueues && args.includes('--with-scheduler')
          const queueName = isAllQueues ? null : args[0]

          // Collect all discovered workers from modules
          const allWorkers = getRegisteredCliWorkers()
          const discoveredQueues = [...new Set(allWorkers.map((w) => w.queue))]

          if (!queueName && !isAllQueues) {
            console.error('Usage: mercato queue worker <queueName> | --all')
            console.error('Example: mercato queue worker events')
            console.error('Example: mercato queue worker --all')
            if (discoveredQueues.length > 0) {
              console.error(`Discovered queues: ${discoveredQueues.join(', ')}`)
            }
            return
          }

          const concurrencyArg = args.find((a) => a.startsWith('--concurrency='))
          const concurrencyOverride = concurrencyArg ? Number(concurrencyArg.split('=')[1]) : undefined

          if (isAllQueues) {
            // Run workers for all discovered queues
            if (discoveredQueues.length === 0) {
              console.error('[worker] No queues discovered from CLI modules.')
              console.error('[worker] Run `yarn generate` and verify `.mercato/generated/modules.cli.generated.ts` contains worker entries.')
              return
            }

            const { createRequestContainer } = await import('@open-mercato/shared/lib/di/container')

            // Fit Σconcurrency to the worker's DB connection budget before
            // starting any worker, so the per-job containers (one connection each)
            // can never over-subscribe the pool the request path shares.
            const requestedByQueue = await Promise.all(
              discoveredQueues.map(async (queue) => {
                const queueWorkers = allWorkers.filter((w) => w.queue === queue)
                return {
                  queue,
                  concurrency: await resolveQueueConcurrency(queue, queueWorkers, concurrencyOverride),
                }
              }),
            )
            const requestedByQueueMap = new Map(
              requestedByQueue.map((entry) => [entry.queue, entry.concurrency]),
            )
            const budgetPlan = await resolveWorkerBudgetPlan(requestedByQueue)
            const effectiveByQueue = new Map(
              budgetPlan.entries.map((entry) => [entry.queue, entry.effective]),
            )

            console.log(`[worker] Starting workers for all queues: ${discoveredQueues.join(', ')}`)

            // An external consumer can exit independently of the shared worker process.
            // Forward that exit so the supervisor can restart the entire cohort.
            const unexpectedStop = Promise.withResolvers<never>()
            void unexpectedStop.promise.catch(() => undefined)
            const workerPromises = discoveredQueues.map(async (queue) => {
              const queueWorkers = allWorkers.filter((w) => w.queue === queue)
              const concurrency =
                effectiveByQueue.get(queue) ??
                requestedByQueueMap.get(queue) ??
                concurrencyOverride ??
                Math.max(...queueWorkers.map((w) => w.concurrency), 1)
              const maxStalledCount = Math.max(...queueWorkers.map((w) => w.maxStalledCount ?? 1), 1)
              const lockDuration = Math.max(...queueWorkers.map((w) => w.lockDuration ?? 0), 0) || undefined
              const onJobAbandoned = resolveQueueAbandonHook(queue, queueWorkers)

              console.log(`[worker] Starting "${queue}" with ${queueWorkers.length} handler(s), concurrency: ${concurrency}`)

              await runWorker({
                queueName: queue,
                concurrency,
                lockDuration,
                maxStalledCount,
                onJobAbandoned,
                background: true,
                onUnexpectedStop: unexpectedStop.reject,
                handler: createPerJobWorkerHandler(queueWorkers, createRequestContainer),
              })
            })

            try {
              await Promise.race([Promise.all(workerPromises), unexpectedStop.promise])
            } catch (error) {
              await stopFailedWorkerGroup()
              throw error
            }

            if (runSchedulerInWorker) {
              const queueStrategy = resolveQueueStrategySetting()
              if (queueStrategy !== 'local') {
                throw new Error('[worker] --with-scheduler is supported only with QUEUE_STRATEGY=local.')
              }
              const schedulerContainer = await createRequestContainer()
              const localScheduler = schedulerContainer.resolve('localSchedulerService') as {
                start?: () => Promise<void>
                stop?: () => Promise<void>
              } | undefined
              if (!localScheduler?.start || !localScheduler.stop) {
                throw new Error('[worker] Local scheduler service is unavailable.')
              }
              await localScheduler.start()
              registerWorkerShutdownHook(async () => {
                await localScheduler.stop?.()
              })
              console.log('[worker] Local scheduler started in the shared worker process.')
            }

            // SPEC-072 — module runtimes, once per process. After the queue workers are bound so
            // a runtime may rely on them, and before the process announces itself as up.
            //
            // Only on `--all`: that is the process a deployment runs and the one `server start`
            // spawns. A single-queue worker is a targeted invocation, and starting every module's
            // runtime in each of N of them would run N copies of each.
            //
            // The build-phase guard is always false here — NEXT_PHASE is set by Next, not by a
            // worker — and is kept so the check lives with the runner rather than being reinvented
            // by the Next-side entry, where module code really is evaluated during `next build`.
            if (!isProductionBuildPhase()) {
              const runtimes = await startModuleRuntimes({
                modules: getCliModules(),
                container: await createRequestContainer(),
                role: 'worker',
              })
              if (runtimes.started.length > 0) registerWorkerShutdownHook(() => runtimes.stop())
            }

            console.log('[worker] All workers started. Press Ctrl+C to stop')

            try {
              await unexpectedStop.promise
            } finally {
              await stopFailedWorkerGroup()
            }
          } else {
            // Find workers for this specific queue
            const queueWorkers = allWorkers.filter((w) => w.queue === queueName)

            if (queueWorkers.length > 0) {
              // Use discovered workers
              const { createRequestContainer } = await import('@open-mercato/shared/lib/di/container')
              const requested = await resolveQueueConcurrency(queueName!, queueWorkers, concurrencyOverride)
              // Bound a single-queue run to the connection budget too, so it can
              // never check out more pooled connections than the worker pool holds.
              const budgetPlan = await resolveWorkerBudgetPlan([{ queue: queueName!, concurrency: requested }])
              const concurrency = budgetPlan.entries[0]?.effective ?? requested
              const maxStalledCount = Math.max(...queueWorkers.map((w) => w.maxStalledCount ?? 1), 1)
              const lockDuration = Math.max(...queueWorkers.map((w) => w.lockDuration ?? 0), 0) || undefined
              const onJobAbandoned = resolveQueueAbandonHook(queueName!, queueWorkers)

              console.log(`[worker] Found ${queueWorkers.length} worker(s) for queue "${queueName}"`)

              await runWorker({
                queueName: queueName!,
                concurrency,
                lockDuration,
                maxStalledCount,
                onJobAbandoned,
                handler: createPerJobWorkerHandler(queueWorkers, createRequestContainer),
              })
            } else {
              console.error(`No workers found for queue "${queueName}"`)
              if (discoveredQueues.length > 0) {
                console.error(`Available queues: ${discoveredQueues.join(', ')}`)
              }
            }
          }
        },
      },
      {
        command: 'clear',
        run: async (args: string[]) => {
          const queueName = args[0]
          if (!queueName) {
            console.error('Usage: mercato queue clear <queueName>')
            return
          }

          if (isExternalQueueSelected(queueName)) {
            await closeQueueProviders()
            throw new QueueDriverError('unsupported_operation', { queueName })
          }
          const { createQueue, resolveQueueStrategy } = await import('@open-mercato/queue')
          const queue = createQueue(queueName, resolveQueueStrategy())

          const res = await queue.clear()
          await queue.close()
          console.log(`Cleared queue "${queueName}", removed ${res.removed} jobs`)
        },
      },
      {
        command: 'status',
        run: async (args: string[]) => {
          const queueName = args[0]
          if (!queueName) {
            console.error('Usage: mercato queue status <queueName>')
            return
          }

          if (isExternalQueueSelected(queueName)) {
            try {
              const status = await getExternalQueueStatus(queueName)
              if (!status) throw new QueueDriverError('not_ready', { queueName })
              console.log(`Queue "${status.queueName}" status (${status.packageName}):`)
              if (!Object.keys(status.metrics).length) console.log('  Metrics: unavailable')
              for (const [metric, value] of Object.entries(status.metrics)) {
                console.log(`  ${metric}: ${value ?? 'unavailable'}`)
              }
              return
            } finally {
              await closeQueueProviders()
            }
          }
          const { createQueue, resolveQueueStrategy } = await import('@open-mercato/queue')
          const queue = createQueue(queueName, resolveQueueStrategy())

          const counts = await queue.getJobCounts()
          console.log(`Queue "${queueName}" status:`)
          console.log(`  Waiting:   ${counts.waiting}`)
          console.log(`  Active:    ${counts.active}`)
          console.log(`  Completed: ${counts.completed}`)
          console.log(`  Failed:    ${counts.failed}`)
          await queue.close()
        },
      },
      {
        command: 'routing',
        run: async () => {
          try {
            const queues = [...new Set(getRegisteredCliWorkers().map((worker) => worker.queue))]
            const routing = await describeQueueRouting(queues)
            console.log(JSON.stringify(routing, null, 2))
            if (routing.selection.mode === 'npm') {
              const externalQueues = routing.routes
                .filter((route) => route.transport === routing.selection.packageName)
                .map((route) => route.queueName)
              if (externalQueues.length > 0) {
                console.error(
                  `Verify producers for external queues (${externalQueues.join(', ')}) before cutover. ` +
                  'Publish with createRoutedQueueProducer. A createModuleQueue producer will reject enqueue; ' +
                  'remove its route from QUEUE_ROUTES if it still uses the baseline producer.',
                )
              }
            }
          } finally {
            await closeQueueProviders()
          }
        },
      },
      {
        command: 'redrive',
        run: runQueueRedrive,
      },
      {
        command: 'prune-failed',
        help: [
          'Usage: mercato queue prune-failed [--queue <name> | --all] [--dry-run]',
          'Prunes expired failed queue jobs (async) or quarantined queue files (local) without starting workers.',
          'Retention window is controlled by QUEUE_FAILED_JOB_RETENTION_HOURS (default 168; 0 disables age pruning).',
        ].join('\n'),
        run: async (args: string[]) => {
          let queueName: string | undefined
          let allQueues = false
          let dryRun = false

          for (let index = 0; index < args.length; index += 1) {
            const arg = args[index]!
            if (arg === '--all') {
              allQueues = true
              continue
            }
            if (arg === '--dry-run') {
              dryRun = true
              continue
            }
            if (arg === '--queue') {
              const next = args[index + 1]
              if (!next || next.startsWith('-')) {
                throw new Error('[internal] Usage: mercato queue prune-failed [--queue <name> | --all] [--dry-run]')
              }
              if (queueName !== undefined) {
                throw new Error('[internal] Specify --queue at most once. Usage: mercato queue prune-failed [--queue <name> | --all] [--dry-run]')
              }
              queueName = next
              index += 1
              continue
            }
            if (arg.startsWith('--queue=')) {
              const value = arg.slice('--queue='.length).trim()
              if (!value) {
                throw new Error('[internal] Usage: mercato queue prune-failed [--queue <name> | --all] [--dry-run]')
              }
              if (queueName !== undefined) {
                throw new Error('[internal] Specify --queue at most once. Usage: mercato queue prune-failed [--queue <name> | --all] [--dry-run]')
              }
              queueName = value
              continue
            }
            throw new Error(`[internal] Unknown argument "${arg}". Usage: mercato queue prune-failed [--queue <name> | --all] [--dry-run]`)
          }

          if (queueName && allQueues) {
            throw new Error('[internal] Cannot combine --queue and --all. Usage: mercato queue prune-failed [--queue <name> | --all] [--dry-run]')
          }

          try {
            const { pruneFailedQueues } = await import('@open-mercato/queue')
            const knownQueueNames = [...new Set(getRegisteredCliWorkers().map((worker) => worker.queue))]
            const report = await pruneFailedQueues({
              queueName,
              all: queueName ? false : true,
              dryRun,
              knownQueueNames,
            })

            if (report.retentionHours === null) {
              console.log(
                'Failed-job age retention is disabled (QUEUE_FAILED_JOB_RETENTION_HOURS=0, count-only mode). No failed entries pruned.',
              )
              return
            }

            if (report.queues.length === 0) {
              console.log(`No queues found to prune (strategy=${report.strategy}, retention=${report.retentionHours}h).`)
              return
            }

            const modeLabel = report.dryRun ? 'dry-run' : 'pruned'
            for (const item of report.queues) {
              if (item.skipped) {
                console.log(`  ${item.queue}: skipped (${item.reason})`)
                continue
              }
              const skippedAbandonedSuffix = item.skippedUnacknowledgedAbandoned > 0
                ? `, skippedUnacknowledgedAbandoned=${item.skippedUnacknowledgedAbandoned}`
                : ''
              const truncatedSuffix = item.truncated ? ', truncated=true' : ''
              console.log(
                `  ${item.queue}: scanned=${item.scanned}, eligible=${item.eligible}, removed=${item.removed}${skippedAbandonedSuffix}${truncatedSuffix}`,
              )
            }
            console.log(
              `Queue failed-job retention (${modeLabel}, strategy=${report.strategy}, retention=${report.retentionHours}h): ` +
              `queues=${report.queues.length - report.skippedQueues}, scanned=${report.totalScanned}, ` +
              `eligible=${report.totalEligible}, removed=${report.totalRemoved}` +
              (report.totalSkippedUnacknowledgedAbandoned > 0
                ? `, skippedUnacknowledgedAbandoned=${report.totalSkippedUnacknowledgedAbandoned}`
                : '') +
              (report.skippedQueues > 0 ? `, skippedQueues=${report.skippedQueues}` : ''),
            )
          } finally {
            await closeQueueProviders()
          }
        },
      },
    ],
  } as any
}

function buildEventsCliModule(): Module {
  return {
    id: 'events',
    cli: [
      {
        command: 'emit',
        run: async (args: string[]) => {
          const eventName = args[0]
          if (!eventName) {
            console.error('Usage: mercato events emit <event> [jsonPayload] [--persistent|-p]')
            return
          }
          const persistent = args.includes('--persistent') || args.includes('-p')
          const payloadArg = args[1] && !args[1].startsWith('--') ? args[1] : undefined
          let payload: any = {}
          if (payloadArg) {
            try { payload = JSON.parse(payloadArg) } catch { payload = payloadArg }
          }
          const { createRequestContainer } = await import('@open-mercato/shared/lib/di/container')
          const container = await createRequestContainer()
          const bus = (container.resolve('eventBus') as any)
          await bus.emit(eventName, payload, { persistent })
          console.log(`Emitted "${eventName}"${persistent ? ' (persistent)' : ''}`)
        },
      },
      {
        command: 'clear',
        run: async () => {
          const { createRequestContainer } = await import('@open-mercato/shared/lib/di/container')
          const container = await createRequestContainer()
          const bus = (container.resolve('eventBus') as any)
          const res = await bus.clearQueue()
          console.log(`Cleared events queue, removed ${res.removed} events`)
        },
      },
    ],
  } as any
}

function buildGenerateCliModule(): Module {
  return {
    id: 'generate',
    cli: [
      {
        command: 'all',
        run: async (args: string[]) => {
          const quiet = args.includes('--quiet') || args.includes('-q')

          if (!quiet) console.log('Running all generators...')
          const watchRequest = readGenerateWatchRequest()
          await runGeneratorSuiteWithStructuralInvalidation(quiet, watchRequest?.plan,
            watchRequest?.logCascade
              ? (reason) => console.log(`[generate:watch] Cascading; groups=openapi; reason=${reason}`)
              : undefined)
          if (!quiet) {
            try {
              const { buildModuleIndex, inactiveModuleDependencies } = await import('./lib/module-index')
              const inactive = inactiveModuleDependencies(buildModuleIndex(undefined, false)).length
              if (inactive > 0) console.log(`[generate] ${inactive} inactive optional module capabilities. Run yarn mercato module doctor.`)
            } catch {
              // Module diagnostics are informational and must not make generate fail.
            }
            console.log('All generators completed.')
          }
        },
      },
      {
        command: 'watch',
        run: async (args: string[]) => {
          const quiet = args.includes('--quiet') || args.includes('-q')
          const skipInitial = args.includes('--skip-initial')
          const intervalArg = args.find((arg) => arg.startsWith('--interval='))
          const parsedInterval = intervalArg ? Number.parseInt(intervalArg.split('=')[1] ?? '', 10) : NaN
          const intervalMs = Number.isFinite(parsedInterval) && parsedInterval >= 250 ? parsedInterval : 1000

          const generateWatchRuntime = await createGenerateWatchRuntime(quiet)
          const watcher = startInProcessGenerateWatcher({
            pollMs: intervalMs,
            skipInitial,
            quiet,
            ...generateWatchRuntime,
            runGenerators: async (_reason, plan) => {
              await runWatchGeneratorSuite(plan, !quiet)
            },
          })

          const shutdownSignals: NodeJS.Signals[] = ['SIGINT', 'SIGTERM']
          let shuttingDown = false
          const handleSignal = () => {
            if (shuttingDown) return
            shuttingDown = true
            void watcher.close()
          }
          for (const signal of shutdownSignals) {
            process.once(signal, handleSignal)
          }

          // The watcher's polling timer is `unref()`-ed so the event loop
          // would otherwise exit immediately for a standalone CLI invocation.
          // `keepAlive` holds the loop open until a shutdown signal calls
          // `watcher.close()`, which resolves `watcher.done`.
          const keepAlive = setInterval(() => {}, 1 << 30)
          try {
            await watcher.done
          } finally {
            clearInterval(keepAlive)
            for (const signal of shutdownSignals) {
              process.removeListener(signal, handleSignal)
            }
          }
        },
      },
      {
        command: 'entity-ids',
        run: async (args: string[]) => {
          const { createResolver } = await import('./lib/resolver')
          const { generateEntityIds } = await import('./lib/generators')
          const resolver = createResolver()
          await generateEntityIds({ resolver, quiet: args.includes('--quiet') })
        },
      },
      {
        command: 'audit-auth-routes',
        help: 'Lists authentication modes for discovered module API routes.',
        run: async () => {
          const { createResolver } = await import('./lib/resolver')
          const { auditApiRouteAuth } = await import('./lib/generators/module-registry')
          const entries = await auditApiRouteAuth(createResolver())
          for (const { path, method, mode } of entries) {
            const label = mode === undefined ? 'staff (default)' : mode === true ? 'staff' : mode === false ? 'public / legacy' : mode
            console.log(`${method}	${path}	${label}`)
          }
        },
      },
      {
        command: 'registry',
        run: async (args: string[]) => {
          const { createResolver } = await import('./lib/resolver')
          const { generateModulePackageSources, generateModuleRegistries } = await import('./lib/generators')
          const resolver = createResolver()
          await generateModuleRegistries({ resolver, quiet: args.includes('--quiet') })
          await generateModulePackageSources({ resolver, quiet: args.includes('--quiet') })
        },
      },
      {
        command: 'entities',
        run: async (args: string[]) => {
          const { createResolver } = await import('./lib/resolver')
          const { generateModuleEntities } = await import('./lib/generators')
          const resolver = createResolver()
          await generateModuleEntities({ resolver, quiet: args.includes('--quiet') })
        },
      },
      {
        command: 'di',
        run: async (args: string[]) => {
          const { createResolver } = await import('./lib/resolver')
          const { generateModuleDi } = await import('./lib/generators')
          const resolver = createResolver()
          await generateModuleDi({ resolver, quiet: args.includes('--quiet') })
        },
      },
      {
        command: 'instrumentation',
        run: async (args: string[]) => {
          const { createResolver } = await import('./lib/resolver')
          const { generateModuleInstrumentation } = await import('./lib/generators')
          const resolver = createResolver()
          await generateModuleInstrumentation({ resolver, quiet: args.includes('--quiet') })
        },
      },
    ],
  } as any
}

function buildDatabaseCliModule(): Module {
  return {
    id: 'db',
    cli: [
      {
        command: 'generate',
        help: 'Generates a migration per module from the current ORM entities and refreshes each\nmodule\'s .snapshot-open-mercato.json. Writes files only — nothing is applied.',
        run: async () => {
          const { createResolver } = await import('./lib/resolver')
          const { dbGenerate } = await import('./lib/db')
          const resolver = createResolver()
          await dbGenerate(resolver)
        },
      },
      {
        command: 'migrate',
        databaseAccess: 'maintenance',
        help: 'Applies every pending migration using the configured database connection.\nTenant boundaries use the maintenance login. This mutates the database — check .env before running it.',
        run: async () => {
          if (requiresDatabaseRuntimeForMigration() && !isDatabaseRuntimeEnabled()) {
            throw new Error('[internal] Tenant boundaries were requested but are not registered. Enable the tenant_boundaries module and run yarn generate before migrating.')
          }
          const { createResolver } = await import('./lib/resolver')
          const { dbMigrate } = await import('./lib/db')
          const resolver = createResolver()
          await dbMigrate(resolver)
        },
      },
      {
        command: 'greenfield',
        help: 'Drops tables in the current schema, regenerates migrations, and applies them.\nDisplays the reset target and requires --yes (-y) to proceed.',
        run: async (args: string[]) => {
          const { createResolver } = await import('./lib/resolver')
          const { dbGreenfield } = await import('./lib/db')
          const resolver = createResolver()
          const yes = args.includes('--yes') || args.includes('-y')
          await dbGreenfield(resolver, { yes })
        },
      },
    ],
  } as any
}

function watchServerShutdown(stop: () => void): () => void {
  process.on('SIGTERM', stop)
  process.on('SIGINT', stop)
  return () => {
    process.off('SIGTERM', stop)
    process.off('SIGINT', stop)
  }
}

function buildServerCliModule(serverStartServices?: ServerStartServices): Module {
  return {
    id: 'server',
    cli: [
      {
        command: 'dev',
        run: async () => {
          const { spawn } = await import('child_process')
          const { resolveEnvironment } = await import('./lib/resolver')
          const env = resolveEnvironment()
          const appDir = env.appDir
          const nodeModulesBases = Array.from(new Set([env.rootDir, appDir]))

          let processes: ChildProcess[] = []
          let didRetryCorruptedTurbopackCache = false
          let didRetryFailedColdStart = false
          let stopping = false
          let devRestartPromiseResolve: ((result: DevServerRestartResult) => void) | null = null
          let activeLazySupervisor: ReturnType<typeof startLazyWorkerSupervisor> | null = null
          let activeLazySchedulerSupervisor: ReturnType<typeof startLazySchedulerSupervisor> | null = null
          let activeGenerateWatcher: GenerateWatcherHandle | null = null
          let collaboration: ReturnType<typeof startDocumentsCollaboration> = null
          let lastRestartReason: string | null = null
          const generateWatcherMode: GenerateWatcherMode = resolveGenerateWatcherMode(process.env)
          const envReloader = createDevEnvReloader(appDir, process.env, initialProcessEnvironmentEntries)
          // The CLI binary registers this primitive manifest before dispatching
          // `server dev`. Direct `run()` callers keep the existing module-registry
          // fallback for backward compatibility and focused unit tests.
          const devSupervisorManifest = getRegisteredDevSupervisorManifest()

          function cleanup() {
            console.log('[server] Shutting down...')
            void collaboration?.close()
            for (const proc of processes) {
              if (!proc.killed && proc.exitCode === null && proc.signalCode === null) {
                proc.kill('SIGTERM')
              }
            }
            if (activeLazySupervisor) {
              void activeLazySupervisor.close().catch(() => undefined)
            }
            if (activeLazySchedulerSupervisor) {
              void activeLazySchedulerSupervisor.close().catch(() => undefined)
            }
            if (activeGenerateWatcher) {
              void activeGenerateWatcher.close().catch(() => undefined)
            }
          }

          async function cleanupAndWait() {
            cleanup()
            await collaboration?.close()
            collaboration = null
            // Wait for all child processes to fully exit so they can release lock files
            await Promise.all(
              processes.map(
                (proc) =>
                  new Promise<void>((resolve) => {
                    if (proc.exitCode !== null || proc.signalCode !== null) return resolve()
                    proc.on('exit', () => resolve())
                  })
              )
            )
            if (activeLazySupervisor) {
              try {
                await activeLazySupervisor.close()
              } catch {
                // Supervisor close errors should not block dev runtime cleanup.
              }
              activeLazySupervisor = null
            }
            if (activeLazySchedulerSupervisor) {
              try {
                await activeLazySchedulerSupervisor.close()
              } catch {
                // Scheduler supervisor close errors should not block dev runtime cleanup.
              }
              activeLazySchedulerSupervisor = null
            }
            if (activeGenerateWatcher) {
              try {
                await activeGenerateWatcher.close()
              } catch {
                // In-process generate watcher close errors must never block dev shutdown.
              }
              activeGenerateWatcher = null
            }
            // Safety net: remove Next.js dev lock file in case the child didn't clean up
            const lockFile = path.join(appDir, '.mercato', 'next', 'dev', 'lock')
            try {
              fs.unlinkSync(lockFile)
            } catch {
              // Lock file may already be removed by Next.js — ignore
            }
            processes = []
          }

          console.log('[server] Starting Open Mercato in dev mode...')

          // Ensure module-package-sources.css exists before Next.js starts
          const { createResolver: createResolverForSources } = await import('./lib/resolver')
          const { generateModulePackageSources } = await import('./lib/generators')
          await generateModulePackageSources({ resolver: createResolverForSources(), quiet: true })

          const nextBin = resolveInstalledBinary(nodeModulesBases, 'next/dist/bin/next')
          const mercatoBin = resolveInstalledBinary(nodeModulesBases, '@open-mercato/cli/bin/mercato')

          const stopEnvWatcher = watchDevEnvFiles(appDir, (filePath) => {
            devRestartPromiseResolve?.({
              label: 'Environment file change',
              restart: true,
              filePath,
            })
          })
          const waitForDevRestart = (): Promise<DevServerRestartResult> =>
            new Promise((resolve) => {
              devRestartPromiseResolve = resolve
            })

          const startNextDev = (runtimeEnv: NodeJS.ProcessEnv): {
            exitPromise: Promise<ManagedProcessExitResult>
            readyPromise: Promise<void>
          } => {
            let readyResolve: () => void = () => undefined
            const readyPromise = new Promise<void>((resolve) => {
              readyResolve = resolve
            })
            const exitPromise = new Promise<ManagedProcessExitResult>((resolve) => {
              const nextDevCommand = buildNextDevArgs(nextBin, runtimeEnv)
              const bundlerLabel = nextDevCommand.bundler === 'webpack' ? 'Webpack' : 'Turbopack'
              writeDevSplashRuntimeStarting(
                lastRestartReason
                  ? `Restarting Next.js dev server (${bundlerLabel}). Reason: ${lastRestartReason}`
                  : `Starting Next.js dev server (${bundlerLabel})`,
              )
              const nextProcess = spawn('node', nextDevCommand.args, {
                stdio: ['inherit', 'pipe', 'pipe'],
                env: { ...runtimeEnv, NODE_ENV: 'development' },
                cwd: appDir,
              })
              processes.push(nextProcess)

              let combinedOutput = ''
              let reportedReady = false
              const appendOutput = (chunk: string) => {
                combinedOutput += chunk
                if (combinedOutput.length > 32_768) {
                  combinedOutput = combinedOutput.slice(-32_768)
                }
                if (!reportedReady && /\bready in\b/i.test(chunk)) {
                  reportedReady = true
                  writeDevSplashRuntimeReady(lastRestartReason ?? undefined)
                  lastRestartReason = null
                  readyResolve()
                }
              }

              nextProcess.stdout?.on('data', (chunk: Buffer | string) => {
                const text = typeof chunk === 'string' ? chunk : chunk.toString()
                process.stdout.write(text)
                appendOutput(text)
              })
              nextProcess.stderr?.on('data', (chunk: Buffer | string) => {
                const text = typeof chunk === 'string' ? chunk : chunk.toString()
                process.stderr.write(text)
                appendOutput(text)
              })

              nextProcess.on('exit', async (code, signal) => {
                if (!stopping && !didRetryCorruptedTurbopackCache && isTurbopackCacheCorruption(combinedOutput)) {
                  didRetryCorruptedTurbopackCache = true
                  lastRestartReason = 'corrupted Turbopack dev cache'
                  writeDevSplashRuntimeRestarting(lastRestartReason)
                  console.log('[server] Detected corrupted Turbopack dev cache. Clearing .mercato/next/dev and restarting Next.js once...')
                  removeTurbopackDevCache(appDir)
                  const restarted = startNextDev(runtimeEnv)
                  restarted.readyPromise.then(readyResolve)
                  return resolve(await restarted.exitPromise)
                }
                // A dev server that dies before it ever reported "ready in" lost a
                // startup race rather than crashing on user code: a sibling instance
                // still holding the dev lock, a port that is about to free up, or a
                // bundler init hiccup on a cold cache. Those all clear on their own,
                // which is why a second `yarn dev` usually succeeds — retry once here
                // so the first run succeeds too.
                if (
                  !didRetryFailedColdStart
                  && !reportedReady
                  && !stopping
                  && typeof code === 'number'
                  && code !== 0
                ) {
                  didRetryFailedColdStart = true
                  lastRestartReason = 'a failed cold start'
                  writeDevSplashRuntimeRestarting(lastRestartReason)
                  console.log(`[server] Next.js dev server exited before becoming ready (exit code ${code}). Retrying once...`)
                  await new Promise((wake) => setTimeout(wake, DEV_COLD_START_RETRY_DELAY_MS))
                  if (!stopping) {
                    const restarted = startNextDev(runtimeEnv)
                    restarted.readyPromise.then(readyResolve)
                    return resolve(await restarted.exitPromise)
                  }
                }
                resolve({
                  label: 'Next.js dev server',
                  code,
                  signal,
                })
              })
            })
            return { exitPromise, readyPromise }
          }

          const stopWatchingShutdown = watchServerShutdown(() => {
            stopping = true
            cleanup()
          })
          try {
            while (!stopping) {
              envReloader.reload()
              const runtimeEnv = buildServerProcessEnvironment(process.env)
              runtimeEnv[DEV_SERVER_CHILD_ENV] = String(process.pid)
              runtimeEnv.OM_ALLOW_PUBLISHED_DEV_KEY = '1'
              applyEnterpriseGdprStartupNotice(runtimeEnv, { appDir, warn: console.warn })
              // buildServerProcessEnvironment forces NODE_ENV=production, so the
              // logging facade's dev defaults (pretty output, debug level) never
              // apply to the spawned Next.js/worker/scheduler processes on their
              // own — default them here for the dev command, respecting explicit
              // user overrides.
              if (runtimeEnv.OM_LOG_PRETTY === undefined) runtimeEnv.OM_LOG_PRETTY = '1'
              if (runtimeEnv.OM_LOG_LEVEL === undefined) runtimeEnv.OM_LOG_LEVEL = 'debug'
              const autoSpawnWorkersMode = resolveAutoSpawnWorkersMode(process.env)
              // Guard the default-on events single-delivery: if this process runs
              // no events worker, fall back to safe inline dual-dispatch so
              // persistent side effects are never silently dropped. Mutates both
              // process.env (in-process bus) and runtimeEnv (spawned workers) so
              // they agree.
              applyEventsSingleDeliveryGuard({ processEnv: process.env, runtimeEnv, autoSpawnWorkersMode })
              const autoSpawnSchedulerMode = resolveAutoSpawnSchedulerMode(process.env)
              const queueStrategy = resolveQueueStrategySetting()
              const schedulerStartStatus = devSupervisorManifest?.schedulerStartStatus
                ?? lookupModuleCommand(getCliModules(), 'scheduler', 'start').status
              const embedSchedulerInSharedWorker =
                shouldEmbedLocalSchedulerInSharedWorker(process.env)
                && !process.env.OM_SCHEDULER_TRIGGER_PROVIDER?.trim()
                && queueStrategy === 'local'
                && autoSpawnWorkersMode === 'lazy'
                && resolveLazySpawnMode(process.env) === 'shared'
                && autoSpawnSchedulerMode !== 'off'
                && schedulerStartStatus === 'ok'
              const restartPromise = waitForDevRestart()
              const webEnv = { ...runtimeEnv, NODE_ENV: 'development' } satisfies NodeJS.ProcessEnv
              collaboration = startDocumentsCollaboration(appDir, webEnv)
              await collaboration?.ready
              if (stopping) break
              const nextRuntime = startNextDev(webEnv)
              const backgroundStartAbort = new AbortController()
              const cancelBackgroundStart = () => backgroundStartAbort.abort()
              nextRuntime.exitPromise.finally(cancelBackgroundStart)
              restartPromise.then(cancelBackgroundStart)
              let backgroundExitResolve: (result: ManagedProcessExitResult) => void = () => undefined
              const backgroundExitPromise = new Promise<ManagedProcessExitResult>((resolve) => {
                backgroundExitResolve = resolve
              })
              const managedExitPromises: Promise<DevServerExitResult>[] = [
                nextRuntime.exitPromise,
                restartPromise,
                backgroundExitPromise,
              ]

              const startBackgroundServices = async () => {
                if (stopping || backgroundStartAbort.signal.aborted) return

                // Keep first-route compilation responsive: greenfield setup can
                // leave vector/fulltext jobs ready. When the dev wrapper is
                // active, wait for its /login + /backend warmup marker before
                // workers and scheduler begin consuming CPU and database I/O.
                const warmupReady = await waitForDevWarmupReadyFile(process.env.OM_DEV_WARMUP_READY_FILE, {
                  timeoutMs: resolveDevWarmupReadyTimeoutMs(process.env),
                  signal: backgroundStartAbort.signal,
                })
                if (warmupReady === 'aborted' || stopping || backgroundStartAbort.signal.aborted) return
                if (warmupReady === 'timeout') {
                  console.warn('[server] Timed out waiting for dev warmup marker; starting background services anyway.')
                }

                if (autoSpawnWorkersMode !== 'off') {
                  const discoveredWorkers = devSupervisorManifest?.workers ?? getRegisteredCliWorkers()
                  const discoveredWorkerQueues = [...new Set(discoveredWorkers.map((worker) => worker.queue))]
                  if (discoveredWorkerQueues.length === 0) {
                    const workerRegistryFile = devSupervisorManifest
                      ? 'dev-supervisor.generated.json'
                      : 'modules.cli.generated.ts'
                    console.error(`[server] AUTO_SPAWN_WORKERS is enabled, but no queues were discovered from CLI modules. Run \`yarn generate\` and verify \`.mercato/generated/${workerRegistryFile}\` contains worker entries. Continuing without auto-spawned workers.`)
                  } else if (autoSpawnWorkersMode === 'lazy') {
                    const lazySpawnMode = resolveLazySpawnMode(process.env)
                    const lazyModeHint = lazySpawnMode === 'shared'
                      ? 'shared worker mode — one `queue worker --all` process; set OM_AUTO_SPAWN_WORKERS_LAZY_MODE=per-queue to change'
                      : 'per-queue worker mode — one process per queue; set OM_AUTO_SPAWN_WORKERS_LAZY_MODE=shared to change'
                    console.log(`[server] Lazy worker auto-spawn enabled — workers will start on first job (${discoveredWorkerQueues.length} queue(s) watched, ${lazyModeHint}).`)
                    activeLazySupervisor = startLazyWorkerSupervisor({
                      mercatoBin,
                      appDir,
                      runtimeEnv,
                      workers: discoveredWorkers,
                      pollMs: resolveLazyPollMs(process.env),
                      restartOnUnexpectedExit: resolveLazyRestart(process.env),
                      spawnMode: lazySpawnMode,
                      ...(embedSchedulerInSharedWorker
                        ? {
                            sharedWorkerArgs: ['--with-scheduler'],
                            shouldStartSharedWorker: async () => {
                              const schedules = await probeEnabledSchedules(runtimeEnv)
                              return !schedules.error && schedules.enabledSchedules > 0
                            },
                            ...(resolveLazySchedulerRestart(process.env)
                              ? {
                                  shouldRestartSharedWorker: async () => {
                                    const schedules = await probeEnabledSchedules(runtimeEnv)
                                    return !schedules.error && schedules.enabledSchedules > 0
                                  },
                                }
                              : {}),
                          }
                        : {}),
                    })
                  } else {
                    console.log('[server] Eager worker auto-spawn enabled - starting workers for all queues...')
                    const workerProcess = spawn(process.execPath, [mercatoBin, 'queue', 'worker', '--all'], {
                      stdio: 'inherit',
                      env: runtimeEnv,
                      cwd: appDir,
                    })
                    processes.push(workerProcess)
                    waitForManagedProcessExit(workerProcess, formatQueueWorkerLabel(discoveredWorkerQueues)).then(backgroundExitResolve)
                  }
                }

                if (embedSchedulerInSharedWorker && activeLazySupervisor) {
                  console.log('[server] Local scheduler will run inside the lazy shared worker process.')
                } else if (autoSpawnSchedulerMode !== 'off' && shouldAutoSpawnSchedulerController(process.env)) {
                  if (schedulerStartStatus !== 'ok') {
                    console.log(`[server] Skipping scheduler auto-start — ${describeMissingModuleCommand({ status: schedulerStartStatus })}`)
                  } else if (autoSpawnSchedulerMode === 'lazy') {
                    console.log('[server] Lazy scheduler auto-spawn enabled - scheduler will start when an enabled schedule exists.')
                    activeLazySchedulerSupervisor = startLazySchedulerSupervisor({
                      mercatoBin,
                      appDir,
                      runtimeEnv,
                      pollMs: resolveLazySchedulerPollMs(process.env),
                      restartOnUnexpectedExit: resolveLazySchedulerRestart(process.env),
                    })
                  } else {
                    console.log('[server] Eager scheduler auto-spawn enabled - starting scheduler polling engine...')
                    const schedulerProcess = spawn(process.execPath, [mercatoBin, 'scheduler', 'start'], {
                      stdio: 'inherit',
                      env: runtimeEnv,
                      cwd: appDir,
                    })
                    processes.push(schedulerProcess)
                    waitForManagedProcessExit(schedulerProcess, 'Scheduler polling engine').then(backgroundExitResolve)
                  }
                }
              }
              nextRuntime.readyPromise.then(() => {
                void startBackgroundServices()
              })

              if (generateWatcherMode === 'in-process') {
                // Keep the event watcher here, but evaluate each generation in
                // a fresh one-shot child so imported module revisions do not
                // accumulate in this long-lived supervisor.
                console.log('[server] In-process generate watcher enabled — structural changes regenerate in a one-shot child.')
                const generateWatchRuntime = await createGenerateWatchRuntime()
                activeGenerateWatcher = startInProcessGenerateWatcher({
                  // `--skip-initial` equivalent: `yarn dev` always runs an
                  // initial `mercato generate` before reaching the server
                  // command, so the watcher must not re-run generators at
                  // boot time. Otherwise dev startup pays a generator pass
                  // twice in a row.
                  skipInitial: true,
                  quiet: false,
                  ...generateWatchRuntime,
                  runGenerators: async (_reason, plan) => {
                    await runWatchGeneratorSuite(plan, true)
                  },
                })
              } else {
                console.log('[server] Legacy out-of-process generate watcher selected via OM_DEV_GENERATE_WATCH_MODE=legacy — expect the dev orchestrator to spawn `mercato generate watch --skip-initial`.')
              }

              const firstExit = await Promise.race(managedExitPromises)
              if (isDevServerRestartResult(firstExit)) {
                lastRestartReason = `${firstExit.label.toLowerCase()} (${path.basename(firstExit.filePath)})`
                writeDevSplashRuntimeRestarting(lastRestartReason)
              }
              await cleanupAndWait()
              devRestartPromiseResolve = null

              if (isDevServerRestartResult(firstExit)) {
                console.log(`[server] Detected ${firstExit.label.toLowerCase()} (${path.basename(firstExit.filePath)}). Restarting app runtime...`)
                continue
              }

              if (!isExpectedManagedExit(firstExit, { stopping })) {
                throw createManagedProcessExitError(firstExit)
              }

              stopping = true
            }
          } finally {
            stopEnvWatcher()
            await collaboration?.close()
            stopWatchingShutdown()
          }
        },
      },
      {
        command: 'start',
        run: async () => {
          const { spawn } = await import('child_process')
          const { resolveEnvironment } = await import('./lib/resolver')
          const env = resolveEnvironment()
          const appDir = env.appDir
          const nodeModulesBases = Array.from(new Set([env.rootDir, appDir]))

          const processes: ChildProcess[] = []
          const autoSpawnWorkersMode = resolveAutoSpawnWorkersMode(process.env)
          const autoSpawnSchedulerMode = resolveAutoSpawnSchedulerMode(process.env)
          const queueStrategy = resolveQueueStrategySetting()
          const runtimeEnv = buildServerProcessEnvironment(process.env)
          assertTenantEncryptionKeyConfigured(runtimeEnv)
          // Guard the default-on events single-delivery (see the dev `server`
          // command): fall back to safe inline dual-dispatch when this process
          // runs no events worker, keeping process.env and runtimeEnv in sync.
          applyEventsSingleDeliveryGuard({ processEnv: process.env, runtimeEnv, autoSpawnWorkersMode })
          // Throws on single-instance strategies under a multi-instance topology,
          // aborting before the start lock is acquired or any process is spawned.
          const cacheProvider = await resolveEffectiveCacheProviderSnapshot(appDir, runtimeEnv)
          assertSingleInstanceStrategies(runtimeEnv, {
            snapshot: readInfraStrategySnapshot(runtimeEnv, { cacheProvider }),
          })
          const schedulerStartStatus = serverStartServices?.schedulerStartStatus
            ?? lookupModuleCommand(getCliModules(), 'scheduler', 'start').status
          const serverStartLock = acquireServerStartLock(appDir, {
            port: runtimeEnv.PORT ?? process.env.PORT ?? null,
          })
          let activeLazySupervisor: ReturnType<typeof startLazyWorkerSupervisor> | null = null
          let activeLazySchedulerSupervisor: ReturnType<typeof startLazySchedulerSupervisor> | null = null
          let stopping = false
          let collaboration: ReturnType<typeof startDocumentsCollaboration> = null

          function cleanup() {
            console.log('[server] Shutting down...')
            void collaboration?.close()
            for (const proc of processes) {
              if (!proc.killed && proc.exitCode === null && proc.signalCode === null) {
                proc.kill('SIGTERM')
              }
            }
            if (activeLazySupervisor) {
              void activeLazySupervisor.close().catch(() => undefined)
            }
            if (activeLazySchedulerSupervisor) {
              void activeLazySchedulerSupervisor.close().catch(() => undefined)
            }
          }

          async function cleanupAndWait() {
            cleanup()
            await collaboration?.close()
            collaboration = null
            await Promise.all(
              processes.map(
                (proc) =>
                  new Promise<void>((resolve) => {
                    if (proc.exitCode !== null || proc.signalCode !== null) return resolve()
                    proc.on('exit', () => resolve())
                  })
              )
            )
            if (activeLazySupervisor) {
              try {
                await activeLazySupervisor.close()
              } catch {
                // Supervisor close errors should not block server shutdown.
              }
              activeLazySupervisor = null
            }
            if (activeLazySchedulerSupervisor) {
              try {
                await activeLazySchedulerSupervisor.close()
              } catch {
                // Scheduler supervisor close errors should not block server shutdown.
              }
              activeLazySchedulerSupervisor = null
            }
          }

          const stopWatchingShutdown = watchServerShutdown(() => {
            stopping = true
            cleanup()
          })

          try {
            console.log('[server] Starting Open Mercato in production mode...')
            applyEnterpriseGdprStartupNotice(runtimeEnv, { appDir, warn: console.warn })

            const nextBin = resolveInstalledBinary(nodeModulesBases, 'next/dist/bin/next')
            const mercatoBin = resolveInstalledBinary(nodeModulesBases, '@open-mercato/cli/bin/mercato')
            ensureNextBuildIdInConfiguredDistDir(appDir)
            const webEnv = { ...runtimeEnv }
            collaboration = startDocumentsCollaboration(appDir, webEnv)
            await collaboration?.ready
            if (stopping) return
            // Start Next.js production server
            const nextProcess = spawn('node', buildNextStartArgs(nextBin, webEnv), {
              stdio: 'inherit',
              env: webEnv,
              cwd: appDir,
            })
            processes.push(nextProcess)
            const managedExitPromises: Promise<ManagedProcessExitResult>[] = [
              waitForManagedProcessExit(nextProcess, 'Next.js production server'),
            ]

            // Start workers if enabled
            if (autoSpawnWorkersMode !== 'off') {
              const discoveredWorkers = serverStartServices?.workers ?? getRegisteredCliWorkers()
              const discoveredWorkerQueues = [...new Set(discoveredWorkers.map((worker) => worker.queue))]
              if (discoveredWorkerQueues.length === 0) {
                console.error('[server] AUTO_SPAWN_WORKERS is enabled, but no queues were discovered from CLI modules. Run `yarn generate` and verify `.mercato/generated/modules.cli.generated.ts` contains worker entries. Continuing without auto-spawned workers.')
              } else if (autoSpawnWorkersMode === 'lazy') {
                const lazySpawnMode = resolveLazySpawnMode(process.env)
                const lazyModeHint = lazySpawnMode === 'shared'
                  ? 'shared worker mode — one `queue worker --all` process; set OM_AUTO_SPAWN_WORKERS_LAZY_MODE=per-queue to change'
                  : 'per-queue worker mode — one process per queue; set OM_AUTO_SPAWN_WORKERS_LAZY_MODE=shared to change'
                console.log(`[server] Lazy worker auto-spawn enabled — workers will start on first job (${discoveredWorkerQueues.length} queue(s) watched, ${lazyModeHint}).`)
                activeLazySupervisor = startLazyWorkerSupervisor({
                  mercatoBin,
                  appDir,
                  runtimeEnv,
                  workers: discoveredWorkers,
                  pollMs: resolveLazyPollMs(process.env),
                  restartOnUnexpectedExit: resolveLazyRestart(process.env),
                  spawnMode: lazySpawnMode,
                })
              } else {
                console.log('[server] Eager worker auto-spawn enabled - starting workers for all queues...')
                const workerProcess = spawn('node', [mercatoBin, 'queue', 'worker', '--all'], {
                  stdio: 'inherit',
                  env: runtimeEnv,
                  cwd: appDir,
                })
                processes.push(workerProcess)
                managedExitPromises.push(waitForManagedProcessExit(workerProcess, formatQueueWorkerLabel(discoveredWorkerQueues)))
              }
            }

            if (autoSpawnSchedulerMode !== 'off' && shouldAutoSpawnSchedulerController(process.env)) {
              if (schedulerStartStatus !== 'ok') {
                console.log(`[server] Skipping scheduler auto-start — ${describeMissingModuleCommand({ status: schedulerStartStatus })}`)
              } else if (autoSpawnSchedulerMode === 'lazy') {
                console.log('[server] Lazy scheduler auto-spawn enabled - scheduler will start when an enabled schedule exists.')
                activeLazySchedulerSupervisor = startLazySchedulerSupervisor({
                  mercatoBin,
                  appDir,
                  runtimeEnv,
                  pollMs: resolveLazySchedulerPollMs(process.env),
                  restartOnUnexpectedExit: resolveLazySchedulerRestart(process.env),
                })
              } else {
                console.log('[server] Eager scheduler auto-spawn enabled - starting scheduler polling engine...')
                const schedulerProcess = spawn('node', [mercatoBin, 'scheduler', 'start'], {
                  stdio: 'inherit',
                  env: runtimeEnv,
                  cwd: appDir,
                })
                processes.push(schedulerProcess)
                managedExitPromises.push(waitForManagedProcessExit(schedulerProcess, 'Scheduler polling engine'))
              }
            }

            const firstExit = await Promise.race(managedExitPromises)

            await cleanupAndWait()

            if (!isExpectedManagedExit(firstExit, { stopping })) {
              throw createManagedProcessExitError(firstExit)
            }
          } finally {
            await collaboration?.close()
            stopWatchingShutdown()
            serverStartLock.release()
          }
        },
      },
    ],
  } as any
}

function buildTestCliModule(): Module {
  return {
    id: 'test',
    cli: [
      {
        command: 'integration',
        run: async (args: string[]) => {
          await (await lazyIntegration()).runIntegrationTestsInEphemeralEnvironment(args)
        },
      },
      {
        command: 'ephemeral',
        handlesHelp: true,
        run: async (args: string[]) => {
          await (await lazyIntegration()).runEphemeralAppForQa(args)
        },
      },
      {
        command: 'ephemeral:stop',
        handlesHelp: true,
        run: async (args: string[]) => {
          await (await lazyIntegration()).stopEphemeralEnvironmentForQa(args)
        },
      },
      {
        command: 'interactive',
        run: async (args: string[]) => {
          await (await lazyIntegration()).runInteractiveIntegrationInEphemeralEnvironment(args)
        },
      },
      {
        command: 'coverage',
        run: async (args: string[]) => {
          await (await lazyIntegration()).runIntegrationCoverageReport(args)
        },
      },
      {
        command: 'spec-coverage',
        run: async (args: string[]) => {
          await (await lazyIntegration()).runIntegrationSpecCoverageReport(args)
        },
      },
      {
        command: 'record-build-env',
        run: async (args: string[]) => {
          await (await lazyIntegration()).runRecordPrebuiltBuildEnvironment(args)
        },
      },
    ],
  } as any
}
