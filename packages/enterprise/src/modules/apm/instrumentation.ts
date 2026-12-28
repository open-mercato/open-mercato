import { parseBooleanWithDefault } from '@open-mercato/shared/lib/boolean'

function isApmServerRuntimeEnabled(env: NodeJS.ProcessEnv): boolean {
  return parseBooleanWithDefault(env.OM_ENABLE_ENTERPRISE_MODULES, false)
    && parseBooleanWithDefault(env.OM_ENABLE_ENTERPRISE_MODULES_APM, false)
    && parseBooleanWithDefault(env.OM_APM_ENABLED, true)
}

function isApmStartupFatal(err: unknown): boolean {
  return typeof err === 'object'
    && err !== null
    && (err as { isApmStartupFatal?: unknown }).isApmStartupFatal === true
}

export async function register(): Promise<void> {
  if (!isApmServerRuntimeEnabled(process.env)) return
  try {
    const { startApmRuntime } = await import('./bootstrap')
    await startApmRuntime({ role: 'server' })
  } catch (err) {
    if (isApmStartupFatal(err)) {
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
