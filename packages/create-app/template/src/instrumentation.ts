import { parseBooleanWithDefault } from '@open-mercato/shared/lib/boolean'
import { isTelemetryBackendEnabled } from '@open-mercato/shared/lib/telemetry/runtime'

export async function register(): Promise<void> {
  // Refuse to serve traffic in production with a missing, placeholder, or too-short JWT signing
  // secret: those tokens are forgeable by anyone who has read the published compose files. Skipped
  // during `next build`, which has no need to sign anything and runs where secrets may be absent.
  // Refuse to serve traffic when tenant data encryption is on without a key source.
  if (
    process.env.NEXT_RUNTIME === 'nodejs'
    && process.env.NEXT_PHASE !== 'phase-production-build'
  ) {
    const { assertJwtSecretPolicy } = await import('@open-mercato/shared/lib/auth/jwt')
    try {
      assertJwtSecretPolicy()
      const { assertEncryptionKeyPolicy } = await import('@open-mercato/shared/lib/encryption/keyPolicy')
      assertEncryptionKeyPolicy()
      const { assertTenantEncryptionKeyConfigured } = await import('@open-mercato/shared/lib/encryption/keyRequirement')
      assertTenantEncryptionKeyConfigured()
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
      const { setRateLimitProviderRegistrations, prepareRateLimitProviderSelection } = await import('@open-mercato/shared/lib/ratelimit/provider')
      const rateLimitManifest = await import('@/.mercato/generated/rate-limit-providers.generated')
      setRateLimitProviderRegistrations(rateLimitManifest.rateLimitProviders)
      await prepareRateLimitProviderSelection()
      const {
        prepareRateLimitAdmissionProvider,
        readSelectedRateLimitAdmissionProviderId,
        setRateLimitAdmissionProviderManifestLoader,
      } = await import('@open-mercato/shared/lib/ratelimit/admission')
      if (readSelectedRateLimitAdmissionProviderId()) {
        setRateLimitAdmissionProviderManifestLoader(() => import('@/.mercato/generated/rate-limit-admission-providers.generated'))
        await prepareRateLimitAdmissionProvider()
      }
      const { initializeEventTransports } = await import('@open-mercato/events/transport')
      const eventTransportManifest = await import('@/.mercato/generated/event-transport-providers.generated')
      await initializeEventTransports(eventTransportManifest.eventTransportProviders)
      const vectorManifest = await import('@/.mercato/generated/vector-providers.generated')
      if (vectorManifest.vectorProviders.length > 0 || process.env.VECTOR_STORE_PROVIDER?.trim()) {
        const { initializeVectorStoreProviders } = await import('@open-mercato/search/vector/provider')
        await initializeVectorStoreProviders(vectorManifest.vectorProviders)
      }
      const fulltextManifest = await import('@/.mercato/generated/fulltext-providers.generated')
      if (
        fulltextManifest.fulltextProviders.length > 0
        || process.env.FULLTEXT_DRIVER?.trim()
        || process.env.MEILISEARCH_HOST?.trim()
      ) {
        const { initializeFulltextProviders } = await import('@open-mercato/search/fulltext/provider')
        await initializeFulltextProviders(fulltextManifest.fulltextProviders)
      }
    } catch (error) {
      const nodeProcess = process
      nodeProcess.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
      nodeProcess.exit(1)
    }
    const { moduleInstrumentationHooks } = await import('@/.mercato/generated/instrumentation-hooks.generated')
    for (const hook of moduleInstrumentationHooks) {
      await hook()
    }
    if (
      enabledModuleIds.includes('apm')
      && parseBooleanWithDefault(process.env.OM_ENABLE_ENTERPRISE_MODULES, false)
      && parseBooleanWithDefault(process.env.OM_ENABLE_ENTERPRISE_MODULES_APM, false)
      && parseBooleanWithDefault(process.env.OM_APM_ENABLED, true)
    ) {
      // Load Enterprise APM lazily at runtime only when enabled, keeping public-only
      // TypeScript and Next.js builds free of static Enterprise imports.
      const apmBootstrapSpecifier = ['@open-mercato', 'enterprise', 'modules', 'apm', 'bootstrap'].join('/')
      try {
        const apmMod = await import(/* webpackIgnore: true */ /* turbopackIgnore: true */ apmBootstrapSpecifier)
        await apmMod.startApmRuntime({ role: 'server' })
      } catch (err) {
        if (
          typeof err === 'object'
          && err !== null
          && (err as { isApmStartupFatal?: unknown }).isApmStartupFatal === true
        ) {
          const nodeProcess = process
          nodeProcess.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`)
          nodeProcess.exit(1)
        }
        try {
          const [{ createLogger }, { reportTelemetryError }] = await Promise.all([
            import('@open-mercato/shared/lib/logger'),
            import('@open-mercato/shared/lib/telemetry/runtime'),
          ])
          const safeMessage =
            err instanceof Error
              ? err.message.replace(/(\b[a-z][a-z0-9+.-]*:\/\/|\/\/)([^/\s?#]*@)/gi, '$1[redacted]@')
              : String(err)
          const safeErr = new Error(safeMessage)
          createLogger('apm').child({ component: 'instrumentation' }).warn(
            'Enterprise APM runtime failed to start; continuing fail-open',
            { err: safeErr },
          )
          reportTelemetryError(safeErr, { module: 'apm', code: 'apm.server_bootstrap_failed' })
        } catch {
          // Never block server startup if fail-open telemetry logging itself fails.
        }
      }
    }

    const processContainerEnabled = parseBooleanWithDefault(process.env.OM_PROCESS_CONTAINER_ROOT ?? process.env.OM_REQUEST_CONTAINER_MEMO, false)
    const passwordScheduleConfigured = process.env.OM_PASSWORD_VERIFY_SCHEDULE !== undefined
    if (processContainerEnabled || passwordScheduleConfigured) {
      try {
        const { bootstrap } = await import('./bootstrap-api')
        bootstrap()
        const { initializeProcessContainer, createRequestContainer } = await import('@open-mercato/shared/lib/di/container')
        if (processContainerEnabled) await initializeProcessContainer()
        if (passwordScheduleConfigured) {
          const readinessContainer = await createRequestContainer()
          try {
            const { getPasswordHasher } = await import('@open-mercato/shared/lib/auth/passwordHasher')
            const hasher = getPasswordHasher()
            if (!hasher.prepare) throw new Error('[internal] Configured password verification schedule requires startup preparation support')
            await hasher.prepare()
          } finally {
            await readinessContainer.dispose()
          }
        }
      } catch (error) {
        if (!passwordScheduleConfigured) throw error
        const nodeProcess = process
        nodeProcess.stderr.write('[internal] Password verification startup preparation failed; check configuration and adapter readiness.\n')
        nodeProcess.exit(1)
      }
    }

    // Log-only Vault capability check for the vault+env-fallback mode (D58/D68): web server only,
    // once per process, on its own Vault client, never awaited so it cannot delay readiness. It
    // starts after a delay so the server bundle load does not push its requests past their deadline.
    const { startVaultCapabilityCheck, VAULT_CAPABILITY_CHECK_START_DELAY_MS } = await import('@open-mercato/shared/lib/encryption/kms')
    void startVaultCapabilityCheck({ startDelayMs: VAULT_CAPABILITY_CHECK_START_DELAY_MS })

    const { emitEnterpriseGdprStartupNoticeOnce } = await import('@open-mercato/shared/lib/enterprise/gdpr-warning-server')
    emitEnterpriseGdprStartupNoticeOnce({ env: process.env })
  }

}
