import { parseBooleanWithDefault } from '@open-mercato/shared/lib/boolean'
import { registerWorkerTelemetryStarter } from '@open-mercato/shared/lib/telemetry/runtime'

/**
 * Zero-dependency lazy worker bootstrap shim for `bootstrap-registrations.generated.ts`.
 *
 * Intentionally imports ONLY `parseBooleanWithDefault` and `registerWorkerTelemetryStarter`
 * — never `pg`, collector, or `./bootstrap` at module evaluation time — so web routes,
 * short CLI commands, and build-enabled/runtime-disabled worker containers incur zero
 * eager bundling or startup cost.
 */
export function registerApmWorkerTelemetry(
  _registration?: unknown,
  env: NodeJS.ProcessEnv = process.env,
): () => void {
  return registerWorkerTelemetryStarter('enterprise-apm', async () => {
    if (
      !parseBooleanWithDefault(env.OM_ENABLE_ENTERPRISE_MODULES, false)
      || !parseBooleanWithDefault(env.OM_ENABLE_ENTERPRISE_MODULES_APM, false)
      || !parseBooleanWithDefault(env.OM_APM_ENABLED, true)
    ) {
      return
    }
    const mod = await import('./bootstrap')
    await mod.startApmRuntime({ role: 'worker', env })
  })
}
