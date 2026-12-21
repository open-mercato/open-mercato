/**
 * CLI binary entry point for @open-mercato/cli package.
 *
 * Called from within a Next.js app directory as: yarn mercato <command>
 * Uses dynamic app resolution to find generated files at .mercato/generated/
 */
import { isTelemetryBackendEnabled } from '@open-mercato/shared/lib/telemetry/runtime'
import { installNextSubpathResolveHook } from '@open-mercato/shared/lib/bootstrap/next-subpath-resolve-hook'
import { isEncryptionPolicyServiceCommand, isHelpRequest, requiresDatabaseRuntimeForMigration, resolveCliBootstrapMode, type CliBootstrapMode } from './lib/cli-bootstrap-mode.js'
import { discoverServerStartServices, sendServerStartDiscovery, takeServerStartDiscoveryRequest, type ServerStartServices } from './lib/server-start-discovery.js'
import { flushBeforeExit } from './lib/flush-before-exit.js'
import { runWithRotationKmsWarningPresentation } from './lib/rotation-kms-warning-presentation.js'
// `run` is imported dynamically inside `main()` so telemetry can initialize
// before the mercato entry (and its Postgres driver) loads — see main().

function assertNode24Runtime(): void {
  const detectedNodeVersion = process.versions.node
  const majorVersion = Number.parseInt(detectedNodeVersion.split('.')[0] ?? '0', 10)
  if (majorVersion >= 24) {
    return
  }
  throw new Error(
    [
      'Unsupported Node.js runtime.',
      `Cause: Detected Node ${detectedNodeVersion}, but Open Mercato requires Node 24.x.`,
      'What to do: switch your shell to Node 24 (for example `nvm use 24`), run `yarn install`, then retry.',
    ].join(' '),
  )
}

async function tryBootstrap(mode: Extract<CliBootstrapMode, 'dev-supervisor' | 'server-start' | 'full'>): Promise<boolean> {
  try {
    // Use the CLI resolver to find the app directory (handles monorepo detection)
    const { createResolver } = await import('./lib/resolver.js')
    const resolver = createResolver()
    const appDir = resolver.getAppDir()
    const { bootstrapQueueProviders } = await import('./lib/queue-provider-manifest.js')
    await bootstrapQueueProviders(appDir)
    const { bootstrapSchedulerTriggerProviders } = await import('./lib/scheduler-provider-manifest.js')
    await bootstrapSchedulerTriggerProviders(appDir)
    const { bootstrapEventTransportProviders } = await import('./lib/event-transport-manifest.js')
    await bootstrapEventTransportProviders(appDir)
    const { bootstrapVectorStoreProviders } = await import('./lib/vector-provider-manifest.js')
    await bootstrapVectorStoreProviders(appDir)

    if (mode === 'server-start') return true

    if (mode === 'dev-supervisor') {
      const {
        canUseLightweightDevSupervisor,
        loadDevSupervisorManifest,
        registerDevSupervisorManifest,
      } = await import(
        './lib/dev-supervisor-manifest.js'
      )
      const manifest = loadDevSupervisorManifest(appDir)
      if (canUseLightweightDevSupervisor(manifest)) {
        registerDevSupervisorManifest(manifest)
        return true
      }
    }

    const { bootstrapFromAppRoot } = await import('@open-mercato/shared/lib/bootstrap/dynamicLoader')
    const { registerCliModules } = await import('./mercato.js')
    const data = await bootstrapFromAppRoot(appDir)
    // Register CLI modules directly to avoid module resolution issues
    registerCliModules(data.modules)
    return true
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    // Check if the error is about missing generated files
    if (
      message.includes('dev-supervisor.generated.json') ||
      (
        message.includes('Cannot find module') &&
        (message.includes('/generated/') || message.includes('.generated') || message.includes('.mercato'))
      )
    ) {
      return false
    }
    // Re-throw other errors
    throw err
  }
}

async function main(): Promise<number> {
  assertNode24Runtime()
  // Commands and workers run in plain Node, where a bare `next/<subpath>` such
  // as `next/dynamic` or `next/link` does not resolve (#7102). Install the
  // retry-with-`.js` hook before any package dist can be imported.
  installNextSubpathResolveHook()
  const requestedBootstrapMode = resolveCliBootstrapMode(process.argv)

  const discoveryChild = requestedBootstrapMode === 'server-start' && takeServerStartDiscoveryRequest()
  if (discoveryChild) process.once('disconnect', () => process.exit(1))

  if (requestedBootstrapMode !== 'none') {
    // Load the app's `.env` BEFORE initTelemetry(): `run()` only dotenv-loads it
    // later (ensureEnvLoaded), which is too late — TELEMETRY_BACKEND set only in
    // `.env` would silently resolve to `noop` for worker/scheduler processes.
    // The loader touches only the resolver + dotenv (no `pg`), preserving the
    // instrumentation load-order guarantee below.
    const { loadAppEnv } = await import('./lib/load-env.js')
    await loadAppEnv()

    const [, , moduleName, commandName, ...args] = process.argv
    const serverStart = requestedBootstrapMode === 'server-start'
    if (!isHelpRequest(args) && (serverStart || isEncryptionPolicyServiceCommand(moduleName, commandName))) {
      const { assertTenantEncryptionKeyConfigured, DEV_SERVER_CHILD_ENV } = await import('@open-mercato/shared/lib/encryption/keyRequirement')
      const startupEnv = serverStart
        ? { ...process.env, NODE_ENV: 'production', [DEV_SERVER_CHILD_ENV]: undefined }
        : process.env
      assertTenantEncryptionKeyConfigured(startupEnv)
    }
  }

  let bootstrapMode = requestedBootstrapMode === 'database-migrate'
    ? (requiresDatabaseRuntimeForMigration() ? 'full' : 'none')
    : requestedBootstrapMode

  if (bootstrapMode === 'dev-supervisor' && requiresDatabaseRuntimeForMigration()) {
    bootstrapMode = 'full'
  }

  let serverStartServices: ServerStartServices | undefined
  if (bootstrapMode === 'server-start') {
    if (discoveryChild || requiresDatabaseRuntimeForMigration()) {
      bootstrapMode = 'full'
    } else {
      const result = await discoverServerStartServices(new URL(import.meta.url), process.argv.slice(2))
      if (result === 'SIGTERM' || result === 'SIGINT') {
        return result === 'SIGINT' ? 130 : 143
      }
      if (result === 'full') bootstrapMode = 'full'
      else serverStartServices = result
    }
  }

  if (bootstrapMode !== 'none') {
    // Initialize telemetry BEFORE bootstrapping the app graph. Bootstrap and the
    // per-command handlers load MikroORM's Postgres driver → `pg`, and the
    // OpenTelemetry pg/undici auto-instrumentation only records spans for a
    // driver required AFTER the SDK has started. Registering here — ahead of any
    // app module — is what lets long-running worker/scheduler processes emit DB
    // spans (not just the bullmq-otel add/process envelope). The package itself
    // is not imported unless an explicit supported backend is selected.
    if (isTelemetryBackendEnabled()) {
      const { initTelemetry } = await import('@open-mercato/telemetry')
      await initTelemetry()
    }

    const bootstrapSucceeded = await tryBootstrap(bootstrapMode)
    if (!bootstrapSucceeded) {
      console.error('╔═══════════════════════════════════════════════════════════════════╗')
      console.error('║  Generated files not found!                                       ║')
      console.error('║                                                                   ║')
      console.error('║  The CLI requires generated files to discover modules.           ║')
      console.error('║  Please run the following command first:                         ║')
      console.error('║                                                                   ║')
      console.error('║    yarn mercato generate                                         ║')
      console.error('║                                                                   ║')
      console.error('╚═══════════════════════════════════════════════════════════════════╝')
      return 1
    }
  }

  // Dynamic import (not a top-level static import) so the mercato entry — and the
  // Postgres driver it pulls in — loads only after initTelemetry() above.
  const { run, getServerStartDiscovery } = await import('./mercato.js')
  let code: number | undefined
  if (discoveryChild) await sendServerStartDiscovery(getServerStartDiscovery())
  else code = await run(process.argv, serverStartServices)
  if (bootstrapMode !== 'none') {
    const { closeSchedulerTriggerProviders } = await import('@open-mercato/scheduler/trigger-provider')
    await closeSchedulerTriggerProviders()
    const { closeQueueProviders } = await import('@open-mercato/queue/driver-runtime')
    await closeQueueProviders()
  }
  // Flush coalesced browser broadcasts, run registered deferred shutdown hooks,
  // then flush telemetry spans/logs for commands that return (workers block
  // forever and run those steps via their own signal shutdown handler instead).
  // Registered hooks (cache, rate limit, events bridge/producer/routed producer,
  // search) do not require open scheduler or queue providers: `events:routed-producer`
  // calls memoized `closeQueueProviders()`, and `events:bridge` calls memoized
  // `closeEventTransports()` after broadcasts have already flushed.
  await flushBeforeExit()
  if (bootstrapMode !== 'none') {
    const { closeEventTransports } = await import('@open-mercato/events/transport')
    await closeEventTransports()
  }
  return code ?? 0
}

runWithRotationKmsWarningPresentation(process.argv, main)
  .finally(async () => {
    // init and maintenance commands can prepare a driver during dispatch, too.
    if (process.env.OM_KMS_DRIVER !== undefined) {
      const { closeKmsDriver } = await import('@open-mercato/shared/lib/encryption/kms-driver')
      await closeKmsDriver()
    }
  })
  .then(
    (code) => process.exit(code),
    (error: unknown) => {
      console.error(error instanceof Error ? error.message : error)
      process.exit(1)
    },
  )
