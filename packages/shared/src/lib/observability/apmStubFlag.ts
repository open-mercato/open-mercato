import { parseBooleanToken } from '../boolean'

export const PERF_APM_STUB_ENV = 'PERF_APM_STUB'

/**
 * Performance-test switch (perf/apm-variants branch only) for the in-process APM
 * hot-path stub. Hosts check it before dynamically importing the stub, so with
 * the flag unset/off the stub module is never evaluated and no observer is
 * registered on the seams below.
 */
export function isApmStubEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return parseBooleanToken(env[PERF_APM_STUB_ENV]) === true
}
