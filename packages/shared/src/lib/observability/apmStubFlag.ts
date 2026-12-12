import { parseBooleanToken } from '../boolean'
import { createLogger } from '../logger'

export const PERF_APM_STUB_ENV = 'PERF_APM_STUB'

const WARNED_KEY = Symbol.for('open-mercato.observability.apmStubFlag.warned')

type GlobalWithApmStubFlagWarning = typeof globalThis & {
  [WARNED_KEY]?: true
}

function warnUnrecognizedValue(value: string): void {
  const scope = globalThis as GlobalWithApmStubFlagWarning
  if (scope[WARNED_KEY]) return
  scope[WARNED_KEY] = true
  createLogger('apm-stub').warn('Unknown PERF_APM_STUB; the APM stub stays off', {
    value,
    allowed: 'on|off (or another boolean token)',
  })
}

/**
 * Performance-test switch (perf/apm-variants branch only) for the in-process APM
 * hot-path stub. Hosts check it before dynamically importing the stub, so with
 * the flag unset/off the stub module is never evaluated and no observer is
 * registered on the seams below. An unrecognised non-empty value stays off and
 * logs one warning per process.
 */
export function isApmStubEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env[PERF_APM_STUB_ENV]
  const parsed = parseBooleanToken(raw)
  if (parsed === null && typeof raw === 'string' && raw.trim()) warnUnrecognizedValue(raw)
  return parsed === true
}

/** Test-only: allow the one-time warning to fire again. */
export function resetApmStubFlagWarning(): void {
  const scope = globalThis as GlobalWithApmStubFlagWarning
  delete scope[WARNED_KEY]
}

export const OM_APM_ENABLED_ENV = 'OM_APM_ENABLED'

/**
 * Phase 0 PoC switch (poc/apm-phase0 branch only) for the full variant-D APM
 * path with I/O to a dedicated database. Checked by hosts before the dynamic
 * import, so with the flag off nothing from the APM runtime is evaluated.
 */
export function isApmEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return parseBooleanToken(env[OM_APM_ENABLED_ENV]) === true
}
