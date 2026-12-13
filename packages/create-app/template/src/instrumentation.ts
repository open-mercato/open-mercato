import { parseBooleanWithDefault } from '@open-mercato/shared/lib/boolean'
import { isTelemetryBackendEnabled } from '@open-mercato/shared/lib/telemetry/runtime'

export async function register(): Promise<void> {
  // Refuse to serve traffic in production with a missing, placeholder, or too-short JWT signing
  // secret: those tokens are forgeable by anyone who has read the published compose files. Skipped
  // during `next build`, which has no need to sign anything and runs where secrets may be absent.
  if (
    process.env.NEXT_RUNTIME === 'nodejs'
    && process.env.NEXT_PHASE !== 'phase-production-build'
  ) {
    const { assertJwtSecretPolicy } = await import('@open-mercato/shared/lib/auth/jwt')
    try {
      assertJwtSecretPolicy()
    } catch (err) {
      // Next.js reports a throwing instrumentation hook as an unhandled rejection and then leaves
      // the process running, answering 500s — an orchestrator would read that container as healthy
      // and never roll the deployment back. Exit instead, so the misconfiguration is impossible to
      // miss. The message goes straight to stderr because the logger transport may buffer and we
      // are about to terminate.
      const nodeProcess = process
      nodeProcess.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`)
      nodeProcess.exit(1)
    }
  }

  if (process.env.NEXT_RUNTIME === 'nodejs' && process.env.NEXT_PHASE !== 'phase-production-build') {
    const { isApmEnabled, isApmStubEnabled } = await import('@open-mercato/shared/lib/observability/apmStubFlag')
    if (isApmEnabled()) {
      try {
        const { registerApm } = await import('@open-mercato/telemetry/perf/apm-runtime')
        registerApm('web')
      } catch (err) {
        const nodeProcess = process
        nodeProcess.stderr.write(`OM_APM_ENABLED is on but the APM runtime failed to load: ${err instanceof Error ? err.message : String(err)}\n`)
        nodeProcess.exit(1)
      }
    } else if (isApmStubEnabled()) {
      try {
        const { registerApmStub } = await import('@open-mercato/telemetry/perf/apm-stub')
        registerApmStub('web')
      } catch (err) {
        const nodeProcess = process
        nodeProcess.stderr.write(`PERF_APM_STUB is on but the APM stub failed to load: ${err instanceof Error ? err.message : String(err)}\n`)
        nodeProcess.exit(1)
      }
    }
  }

  // dev warmup is handled by the dev runner splash flow.
  // Initialize telemetry (no-op unless TELEMETRY_BACKEND is set). OTEL's NodeSDK
  // is Node-only and incompatible with the edge runtime, so the telemetry
  // bootstrap — which can pull in the SDK — is imported only on the Node.js
  // runtime. The helper owns init + graceful degrade + shutdown flush; a
  // deliberate configuration failure bubbles here so the host exits loudly.
  if (
    process.env.NEXT_RUNTIME === 'nodejs'
    && isTelemetryBackendEnabled()
  ) {
    const { registerTelemetryForNextjs } = await import('@open-mercato/telemetry/nextjs')
    try {
      await registerTelemetryForNextjs()
    } catch (err) {
      const nodeProcess = process
      nodeProcess.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`)
      nodeProcess.exit(1)
    }
  }

  if (process.env.NEXT_RUNTIME === 'nodejs' && process.env.NEXT_PHASE !== 'phase-production-build') {
    const { initializeQueueProviders } = await import('@open-mercato/queue/driver-runtime')
    try {
      const queueManifest = await import('@/.mercato/generated/queue-providers.generated')
      await initializeQueueProviders(queueManifest.queueProviders, {
        qualifications: queueManifest.queueRouteQualifications,
      })
      const { initializeSchedulerTriggerProviders } = await import('@open-mercato/scheduler/trigger-provider')
      const schedulerManifest = await import('@/.mercato/generated/scheduler-providers.generated')
      await initializeSchedulerTriggerProviders(schedulerManifest.schedulerProviders)
    } catch (error) {
      const nodeProcess = process
      nodeProcess.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
      nodeProcess.exit(1)
    }
    const { enabledModuleIds } = await import('@/.mercato/generated/enabled-module-ids.generated')
    if (enabledModuleIds.includes('maintenance')) {
      await import('@open-mercato/enterprise/modules/maintenance/di')
    }

    if (parseBooleanWithDefault(process.env.OM_PROCESS_CONTAINER_ROOT ?? process.env.OM_REQUEST_CONTAINER_MEMO, false)) {
      const { bootstrap } = await import('./bootstrap-api')
      bootstrap()
      const { initializeProcessContainer } = await import('@open-mercato/shared/lib/di/container')
      await initializeProcessContainer()
    }

    // Log-only Vault capability check for the vault+env-fallback mode (D58/D68): web server only,
    // once per process, on its own Vault client, never awaited so it cannot delay readiness. It
    // starts after a delay so the server bundle load does not push its requests past their deadline.
    const { startVaultCapabilityCheck, VAULT_CAPABILITY_CHECK_START_DELAY_MS } = await import('@open-mercato/shared/lib/encryption/kms')
    void startVaultCapabilityCheck({ startDelayMs: VAULT_CAPABILITY_CHECK_START_DELAY_MS })
  }

}
