import { DEV_SERVER_CHILD_ENV } from '@open-mercato/shared/lib/encryption/keyRequirement'

export function buildServerProcessEnvironment(
  environment: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv
/**
 * @deprecated Passing a `warn` callback to `buildServerProcessEnvironment` is a no-op
 * since 0.12.0 after removing the legacy New Relic host-agent preload; earliest-removal=0.13.0.
 * Call `buildServerProcessEnvironment(environment)` with one argument.
 */
export function buildServerProcessEnvironment(
  environment: NodeJS.ProcessEnv,
  warn?: (message: string) => void,
): NodeJS.ProcessEnv
export function buildServerProcessEnvironment(
  environment: NodeJS.ProcessEnv,
  _warn?: (message: string) => void,
): NodeJS.ProcessEnv {
  const runtimeEnv = { ...environment }
  runtimeEnv.NODE_ENV = 'production'
  runtimeEnv.OM_ALLOW_PUBLISHED_DEV_KEY = '0'
  delete runtimeEnv[DEV_SERVER_CHILD_ENV]
  return runtimeEnv
}
